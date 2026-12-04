"""영상 소스. 무엇이든 H.264 한 장씩(hub)과 풀린 화면(검출용)을 내놓는다.

    T10Source     조종기 USB. 카메라가 보낸 H.264 를 **그대로** 넘긴다
    MediaSource   맥 카메라나 영상 파일. 리허설용이고 맥의 하드웨어로 압축한다
"""
from __future__ import annotations

import sys
import threading
import time

from .detect import DetectWorker
from .hub import DETS, VIDEO, Hub

CAMERA_LOST_S = 3.0


class Clock:
    """들쭉날쭉한 도착 시각을 고른 간격으로 편다. 무선이라 한꺼번에 몰려올 때가 많다."""

    def __init__(self):
        self.t = None
        self.gap = 1 / 20

    def stamp(self, now: float) -> float:
        if self.t is None or abs(now - self.t) > 1.0:
            self.t = now
            return now
        self.gap += 0.03 * (min(max(now - self.t, 0.0), 0.2) - self.gap)
        want = self.t + self.gap
        self.t = max(self.t + 0.002, want + 0.12 * (now - want))
        return self.t


def is_key(data: bytes) -> bool:
    """SPS(7) 나 IDR(5) 이 들어 있으면 여기서부터 풀 수 있다."""
    i = data.find(b"\0\0\1")
    while 0 <= i < len(data) - 3:
        kind = data[i + 3] & 31
        if kind in (5, 7):
            return True
        if kind == 1:
            return False
        i = data.find(b"\0\0\1", i + 3)
    return False


class Source:
    name = ""
    hfov = 70.0

    def __init__(self, detect: bool = False, detector=None, det_fps: float = 8.0):
        self.hub = Hub(source=self.name, detect=detect, hfov=self.hfov)
        self.worker = (DetectWorker(lambda t, o: self.hub.publish_json(DETS, t, o),
                                    detector, det_fps) if detect else None)
        self.last_error: str | None = "영상을 기다립니다"
        self._stop = threading.Event()
        self._latest = None
        self._mjpeg = 0
        self._seen = 0.0
        self._cv = threading.Condition()

    def start(self):
        threading.Thread(target=self._loop, daemon=True).start()
        return self

    def stop(self):
        self._stop.set()
        if self.worker:
            self.worker.stop()

    def ok(self) -> bool:
        return time.monotonic() - self._seen < CAMERA_LOST_S

    def wants_pictures(self) -> bool:
        """화면을 풀어야 하는가. 중계만 할 때는 압축을 풀지 않는다 — 그래서 가볍다."""
        return self.worker is not None or self._mjpeg > 0

    def _picture(self, t: float, frame):
        self._seen = time.monotonic()
        self.last_error = None
        if self.worker:
            self.worker.offer(t, frame)
        with self._cv:
            self._latest = (t, frame)
            self._cv.notify_all()

    def jpegs(self, quality: int, width: int, patience: float = 5.0):
        """WebCodecs 를 못 쓰는 브라우저용. 보는 사람이 있을 때만 압축한다."""
        import io
        with self._cv:
            self._mjpeg += 1
            seen = self._latest[0] if self._latest else None
        try:
            while True:
                with self._cv:
                    if not self._cv.wait_for(
                            lambda: self._latest and self._latest[0] != seen, patience):
                        return
                    seen, pic = self._latest
                kw = {}
                if width and pic.width > width:
                    kw = {"width": width, "height": pic.height * width // pic.width // 2 * 2}
                out = io.BytesIO()
                pic.to_image(**kw).save(out, "JPEG", quality=quality)
                yield out.getvalue()
        finally:
            with self._cv:
                self._mjpeg -= 1


class T10Source(Source):
    name = "skydroid-t10"
    hfov = 88.0                 # 2.8 mm · 1/2.7" 렌즈 표기에서 계산. 실측하면 --hfov 로

    def __init__(self, path=None, opener=None, setup=(), **kw):
        super().__init__(**kw)
        self.path, self._setup = path, tuple(setup)
        self._opener = opener or self._open

    def _open(self):
        from hardware import skydroid_t10 as t10
        path = self.path or t10.find_port()
        if not path:
            raise OSError("T10 이 USB 에 없습니다")
        return t10.open_port(path)

    def _loop(self):
        from hardware import skydroid_t10 as t10
        while not self._stop.is_set():
            port = None
            try:
                port = self._opener()
                link, dec, clock = t10.T10Link(port), t10.H264Decoder(), Clock()
                for cmd in self._setup:
                    link.command(cmd)
                for chunk in link.video():
                    if self._stop.is_set():
                        break
                    for data, pics in (dec.units(chunk, self.wants_pictures()) if chunk else ()):
                        t = clock.stamp(time.monotonic())
                        self._seen = time.monotonic()
                        self.last_error = None
                        self.hub.publish(VIDEO, t, data, is_key(data))
                        if pics:
                            self._picture(t, pics[-1])
            except Exception as e:                    # 뽑혔거나 포트를 다른 앱이 쥐었다
                self.last_error = f"{type(e).__name__}: T10 연결을 확인하세요"
                print(f"  T10: {e}", file=sys.stderr)
                self._stop.wait(1.0)
            finally:
                if port is not None:
                    port.close()


class MediaSource(Source):
    """맥 카메라 번호 또는 영상 파일(끝나면 처음부터)."""

    def __init__(self, what: str, fps: float = 30.0, kbps: int = 2500, encoder=None, **kw):
        self.file = not str(what).isdigit()
        self.name = "file" if self.file else "local-camera"
        self.what, self.fps, self.kbps = str(what), fps, kbps
        self.encoder = encoder
        super().__init__(**kw)

    def _input(self):
        import av
        if self.file:
            return av.open(self.what)
        if sys.platform == "darwin":
            return av.open(self.what, format="avfoundation",
                           options={"framerate": "30", "pixel_format": "nv12"})
        return av.open(f"/dev/video{self.what}", format="v4l2")

    def _encoder(self, frame):
        import av
        from fractions import Fraction
        names = [self.encoder] if self.encoder else (
            ["h264_videotoolbox", "libx264"] if sys.platform == "darwin" else ["libx264"])
        for n in names:
            try:
                c = av.CodecContext.create(n, "w")
                c.width, c.height = frame.width // 2 * 2, frame.height // 2 * 2
                c.pix_fmt = "yuv420p"
                c.time_base = Fraction(1, 90000)
                c.framerate = Fraction(int(self.fps))
                c.bit_rate = self.kbps * 1000
                c.gop_size = int(self.fps)
                c.max_b_frames = 0
                c.options = ({"tune": "zerolatency", "preset": "veryfast",
                              "x264-params": "repeat-headers=1:annexb=1"} if n == "libx264"
                             else {"realtime": "1", "allow_sw": "1"})
                c.open()
                return c
            except Exception as e:
                err = e
        raise err

    def _loop(self):
        while not self._stop.is_set():
            try:
                with self._input() as src:
                    self._play(src)
            except Exception as e:
                self.last_error = f"영상을 열지 못했습니다: {e}"
                print("  " + self.last_error, file=sys.stderr)
                self._stop.wait(1.0)

    def _play(self, src):
        enc, t0, first, head = None, time.monotonic(), None, b""
        clock = Clock()
        for frame in src.decode(video=0):
            if self._stop.is_set():
                return
            if self.file:
                ft = float(frame.time or 0)
                first = ft if first is None else first
                wait = t0 + ft - first - time.monotonic()
                if wait > 0:
                    self._stop.wait(wait)
                t = t0 + ft - first
            else:
                t = clock.stamp(time.monotonic())
            pic = frame.reformat(format="yuv420p", width=frame.width // 2 * 2,
                                 height=frame.height // 2 * 2)
            if enc is None:
                enc = self._encoder(pic)
                head = annexb(bytes(enc.extradata or b""))
            pic.pts = int((t - t0) * 90000)
            pic.time_base = enc.time_base
            pic.pict_type = 0
            for pkt in enc.encode(pic):
                data = annexb(bytes(pkt))
                key = bool(pkt.is_keyframe) or is_key(data)
                if key and head and not has_sps(data):
                    data = head + data
                self.hub.publish(VIDEO, t, data, key)
            self._picture(t, pic)


def has_sps(data: bytes) -> bool:
    i = data.find(b"\0\0\1")
    while 0 <= i < len(data) - 3:
        if data[i + 3] & 31 == 7:
            return True
        i = data.find(b"\0\0\1", i + 3)
    return False


def annexb(data: bytes) -> bytes:
    """길이 머리(AVCC)로 온 것을 시작 표지(Annex B)로 바꾼다. 이미 Annex B 면 그대로."""
    if not data or data[:3] == b"\0\0\1" or data[:4] == b"\0\0\0\1":
        return data
    out = bytearray()
    if data[0] == 1 and len(data) > 7 and data[4] & 0xFC == 0xFC:       # avcC 꾸러미
        i = 6
        for many in (data[5] & 31, None):
            if many is None:
                many, i = data[i], i + 1
            for _ in range(many):
                n = int.from_bytes(data[i:i + 2], "big")
                out += b"\0\0\0\1" + data[i + 2:i + 2 + n]
                i += 2 + n
        return bytes(out)
    i = 0
    while i + 4 <= len(data):
        n = int.from_bytes(data[i:i + 4], "big")
        if n <= 0 or i + 4 + n > len(data):
            return data
        out += b"\0\0\0\1" + data[i + 4:i + 4 + n]
        i += 4 + n
    return bytes(out)

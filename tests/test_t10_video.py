"""T10 영상 수신 점검 — 조종기 없이 돈다.

가짜 T10 은 실물처럼 **물어볼 때만** 512 바이트로 답한다. 응답을 흘리거나 자르고,
재전송 질의(00)를 받으면 같은 응답을 다시 준다.
"""
import importlib.util
import pathlib
import threading
import urllib.request
from fractions import Fraction
from http.server import ThreadingHTTPServer

import pytest

from hardware import skydroid_t10 as t10

ROOT = pathlib.Path(__file__).resolve().parent.parent


class FakeT10:
    def __init__(self, stream: bytes, faults=None, loop=False):
        self.stream, self.pos, self.loop = stream, 0, loop
        self.faults = dict(faults or {})      # 질의 번호 → "drop" | "cut" | "junk"
        self.n = 0
        self.last = None
        self.out = b""
        self.requests = []

    def write(self, b):
        self.requests.append(bytes(b))
        if b[3] == 0x55 or self.last is None:
            if self.loop and self.pos >= len(self.stream):
                self.pos = 0
            part = self.stream[self.pos:self.pos + t10.MAX_PAYLOAD]
            self.pos += len(part)
            self.last = (bytes((0xFF, len(part) >> 8, len(part) & 0xFF, t10.VIDEO))
                         + part.ljust(t10.MAX_PAYLOAD, b"\0"))
        fault = self.faults.get(self.n)
        self.n += 1
        self.out += {None: self.last, "drop": b"", "cut": self.last[:300],
                     "junk": b"\x11" * t10.FRAME}[fault]
        return len(b)

    def read(self, n):
        r, self.out = self.out[:n], self.out[n:]
        return r

    def reset_input_buffer(self):
        self.out = b""

    def close(self):
        pass


def encode(frames=40, w=640, h=360):
    av = pytest.importorskip("av")
    import numpy as np
    c = av.CodecContext.create("libx264", "w")
    c.width, c.height, c.pix_fmt = w, h, "yuv420p"
    c.time_base = Fraction(1, 15)
    c.options = {"tune": "zerolatency", "preset": "ultrafast", "g": "10",
                 "x264-params": "repeat-headers=1:annexb=1"}
    out = b""
    for i in range(frames):
        img = np.zeros((h, w, 3), np.uint8)
        img[:, (i * 13) % w:(i * 13) % w + 60] = (40, 200, 90)
        f = av.VideoFrame.from_ndarray(img, format="rgb24")
        f.pts = i
        out += b"".join(bytes(p) for p in c.encode(f))
    return out + b"".join(bytes(p) for p in c.encode(None))


def drain(fake, polls):
    link = t10.T10Link(fake, sleep=lambda s: None)
    got = b"".join(c for c, _ in zip(link.video(), range(polls)))
    return link, got


def test_request_bytes_match_the_vendor_sdk():
    assert t10.poll_request(True) == bytes.fromhex("ff02005500a5")
    assert t10.poll_request(False) == bytes.fromhex("ff02000000a5")


def test_response_parsing_rejects_anything_malformed():
    good = bytes((0xFF, 0x00, 0x03, t10.VIDEO)) + b"abc".ljust(508, b"\0")
    assert t10.parse_response(good) == (t10.VIDEO, b"abc")
    assert t10.parse_response(good[:-1]) is None
    assert t10.parse_response(b"\x00" + good[1:]) is None
    assert t10.parse_response(good[:3] + b"\x42" + good[4:]) is None
    long = bytes((0xFF, 0xFF, 0xFF, t10.VIDEO)) + b"x" * 508
    assert len(t10.parse_response(long)[1]) == 508


def test_stream_survives_lost_cut_and_garbled_responses():
    data = bytes(i * 7 % 251 for i in range(508 * 40))
    fake = FakeT10(data, {3: "drop", 9: "cut", 10: "cut", 20: "junk"})
    link, got = drain(fake, 60)
    assert got == data
    assert (link.stats.silent, link.stats.bad) == (1, 3)
    assert fake.requests[4][3] == 0x00          # 놓친 다음에는 재전송을 청한다
    assert fake.requests[5][3] == 0x55


def test_h264_decodes_to_every_picture():
    h264 = encode(40)
    _, got = drain(FakeT10(h264), len(h264) // 508 + 1)
    dec = t10.H264Decoder()
    pics = dec.feed(got)
    assert got == h264 and dec.errors == 0
    assert len(pics) >= 39                       # 마지막 장은 다음 시작표지를 기다린다
    assert (pics[0].width, pics[0].height) == (640, 360)


def test_decoder_recovers_after_corruption():
    h264 = bytearray(encode(40))
    h264[3000:3600] = b"\x5a" * 600
    assert len(t10.H264Decoder().feed(bytes(h264))) >= 20


def load_server():
    spec = importlib.util.spec_from_file_location("serve_web", ROOT / "scripts" / "serve_web.py")
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


@pytest.fixture
def server():
    made = []

    def start(opener, **kw):
        sw = load_server()
        from live.sources import T10Source
        cam = T10Source(opener=opener, detect=False).start()
        srv = ThreadingHTTPServer(("127.0.0.1", 0), sw.make_handler(cam, **kw))
        srv.daemon_threads = True
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        made.append((srv, cam))
        return f"http://127.0.0.1:{srv.server_port}"
    yield start
    for srv, cam in made:
        cam.stop()
        srv.shutdown()


def test_t10_to_browser_end_to_end(server):
    h264 = encode(40)
    base = server(lambda: FakeT10(h264, {5: "drop"}, loop=True))
    r = urllib.request.urlopen(base + "/camera.mjpg", timeout=10)
    assert r.headers["Content-Type"].startswith("multipart/x-mixed-replace")
    buf = b""
    while buf.count(b"\xff\xd9") < 5:
        buf += r.read(4096)
    a = buf.index(b"\xff\xd8")
    import io
    from PIL import Image
    im = Image.open(io.BytesIO(buf[a:buf.index(b"\xff\xd9", a) + 2]))
    assert im.size == (640, 360)
    r.close()


def test_viewer_limit_turns_away_the_extra_viewer(server):
    h264 = encode(20)
    base = server(lambda: FakeT10(h264, loop=True), max_viewers=1)
    first = urllib.request.urlopen(base + "/camera.mjpg", timeout=10)
    first.read(2000)
    with pytest.raises(urllib.error.HTTPError) as e:
        urllib.request.urlopen(base + "/camera.mjpg", timeout=10)
    assert e.value.code == 503
    first.close()


def test_public_state_hides_addresses(server):
    base = server(lambda: FakeT10(b""))
    body = urllib.request.urlopen(base + "/api/state", timeout=5).read().decode()
    assert "/dev/" not in body and "http" not in body


def test_static_files_cannot_escape_docs(server):
    base = server(lambda: FakeT10(b""))
    with pytest.raises(urllib.error.HTTPError) as e:
        urllib.request.urlopen(base + "/..%2fscripts/act.py", timeout=5)
    assert e.value.code == 404

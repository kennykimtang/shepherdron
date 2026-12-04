#!/usr/bin/env python3
"""노트북에서 docs/ 사이트를 띄우고 드론 영상과 검출 결과를 실시간으로 흘린다.

    SKYDROID 카메라 → 수신기 → T10 조종기 → USB → 이 스크립트 → 브라우저
    폰도 파이도 거치지 않는다. 규약은 hardware/skydroid_t10.py 에 적었다.

내보내는 것
    /live          H.264 원본 + 검출 결과 (live/hub.py). 재압축하지 않는다
    /camera.mjpg   WebCodecs 를 못 쓰는 브라우저용. 보는 사람이 있을 때만 만든다
    맥은 **중계만** 한다. 검출은 보는 사람의 브라우저가 한다. --detect 를 주면 맥이
    한 번 검출해 모두와 나눈다(방문자는 가벼워지고 맥은 무거워진다).

구동부 버튼 (--actuator)
    공개 포트(8080)에는 구동부로 가는 길이 없다. 버튼은 **조종자 포트**
    http://localhost:8081 에만 나오고, 이 포트는 127.0.0.1 로만 열린다.
    Funnel 로 온 요청도 127.0.0.1 에서 온 것처럼 보이므로 주소로는 못 가른다.
    그래서 포트를 나눴다. **8081 을 funnel · serve 에 걸지 않는다.**

사용법
    ./.venv/bin/python scripts/serve_web.py --t10             # T10 직결 (포트 자동)
    ./.venv/bin/python scripts/serve_web.py --t10 --cam-fps 30 --cam-kbps 1200
                                                              # 카메라 프레임률을 올린다
    ./.venv/bin/python scripts/serve_web.py --t10 --actuator  # 구동부 버튼까지
    ./.venv/bin/python scripts/serve_web.py --device 0        # 맥 카메라로 리허설
    ./.venv/bin/python scripts/serve_web.py --file clip.mp4   # 영상 파일로 리허설
    ./.venv/bin/python scripts/serve_web.py --camera http://.../stream.mjpeg  # 안드로이드 화면/MJPEG 중계
    ./.venv/bin/python scripts/serve_web.py --camera rtsp://.../live          # 안드로이드 RTSP 중계
    ./.venv/bin/python scripts/serve_web.py                   # **평소** — 폰을 스스로 찾는다
"""
from __future__ import annotations

import argparse
import json
import pathlib
import re
import secrets
import socket
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
DOCS = ROOT / "docs"

TYPES = {
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
    ".onnx": "application/octet-stream", ".wasm": "application/wasm",
    ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml",
    ".ico": "image/x-icon", ".map": "application/json",
}

BOUNDARY = "FRAME"


class Upstream:
    """다른 기기가 HTTP 로 뿌리는 영상을 한 연결로 받아 모든 시청자와 나눈다."""

    name = "http-relay"
    hub = None
    worker = None
    hfov = None
    crop = None

    def __init__(self, url: str, fps: float, timeout: float):
        self.url = url
        self.interval = 1.0 / max(0.1, fps)
        self.timeout = timeout
        self.last_error: str | None = "영상을 기다립니다"
        self._stop = threading.Event()
        self._cv = threading.Condition()
        self._latest: tuple[int, bytes] | None = None
        self._seq = 0
        self._seen = 0.0
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()

    def ok(self) -> bool:
        return time.monotonic() - self._seen < 3.0

    def start(self):
        with self._lock:
            if self._thread is None:
                self._thread = threading.Thread(target=self._loop, daemon=True)
                self._thread.start()
        return self

    def stop(self):
        self._stop.set()
        with self._cv:
            self._cv.notify_all()

    def jpegs(self, quality=0, width=0, patience: float = 5.0):
        self.start()
        seen = 0
        while not self._stop.is_set():
            with self._cv:
                if not self._cv.wait_for(
                        lambda: self._stop.is_set() or (self._latest and self._latest[0] != seen),
                        patience):
                    return
                if self._stop.is_set():
                    return
                seen, jpg = self._latest
            yield jpg

    def _publish(self, jpg: bytes):
        if not jpg or not jpg.startswith(b"\xff\xd8"):
            return
        self._seen = time.monotonic()
        self.last_error = None
        with self._cv:
            self._seq += 1
            self._latest = (self._seq, jpg)
            self._cv.notify_all()

    def _open(self):
        req = urllib.request.Request(self.url, headers={"User-Agent": "shepherdron/1.0"})
        return urllib.request.urlopen(req, timeout=self.timeout)

    def _loop(self):
        """끊기면 알아서 다시 붙는다. 시청자가 여러 명이어도 폰에는 한 번만 연결한다."""
        while not self._stop.is_set():
            r = None
            try:
                r = self._open()
                ctype = (r.headers.get("Content-Type") or "").lower()
                if "text/html" in ctype:
                    self.last_error = "HTML 응답입니다 — /stream.mjpeg 또는 /video 경로를 붙이세요"
                    self._stop.wait(1.0)
                    continue
                if "multipart" in ctype:
                    for jpg in self._stream(r):
                        if self._stop.is_set():
                            return
                        self._publish(jpg)
                else:
                    self._publish(r.read())
                    r.close()
                    r = None
                    while not self._stop.wait(self.interval):
                        r = self._open()
                        self._publish(r.read())
                        r.close()
                        r = None
            except (urllib.error.URLError, OSError, TimeoutError) as e:
                self.last_error = str(e)
                self._stop.wait(1.0)
            finally:
                if r is not None:
                    try:
                        r.close()
                    except OSError:
                        pass

    @staticmethod
    def _stream(r):
        """multipart 를 경계 대신 JPEG 표지(FFD8…FFD9)로 자른다.

        docs/mjpeg.js 와 같은 방식이다. 경계 문자열이 서버마다 달라도 통한다.
        """
        buf = b""
        while True:
            # read(n) 은 n 을 채울 때까지 기다려 한 장의 꼬리가 다음 장까지 늦어진다
            chunk = r.read1(65536) if hasattr(r, "read1") else r.read(8192)
            if not chunk:
                return
            buf += chunk
            while True:
                a = buf.find(b"\xff\xd8")
                if a < 0:
                    buf = buf[-1:]
                    break
                z = buf.find(b"\xff\xd9", a + 2)
                if z < 0:
                    buf = buf[a:]
                    break
                yield buf[a:z + 2]
                buf = buf[z + 2:]


class PhoneScreen(Upstream):
    """T10 을 꽂은 안드로이드 폰의 ScreenStream. 주소를 적지 않는다 — 스스로 찾는다.

    폰 핫스팟이면 맥의 기본 게이트웨이가 곧 폰이고, 기체 AP 면 10.42.0.190 이었다.
    이 둘만 본다. 같은 망의 다른 기기는 두드리지 않는다 — 캠퍼스망에서는 남의
    기기이고, 남의 ScreenStream 화면이 우리 사이트에 뜰 수도 있다.
    """

    name = "phone-screen"
    hfov = 88.0
    PORT = 8080
    LAST = "10.42.0.190"
    ASPECT = 1320 / 540
    CROP = [190 / 1320, 2 / 540, 956 / 1320, 536 / 540]      # 이 폰 화면에서 영상 자리

    def __init__(self, fps: float, timeout: float, port: int = PORT):
        super().__init__("", fps, timeout)
        self.phone_port = port
        self.crop = self.CROP

    @staticmethod
    def _run(*cmd) -> str:
        import subprocess
        try:
            return subprocess.run(cmd, capture_output=True, text=True, timeout=3).stdout
        except (OSError, subprocess.TimeoutExpired):
            return ""

    def candidates(self) -> list[str]:
        out = [self.url.split("/")[2].split(":")[0]] if self.url else []
        out += re.findall(r"gateway: ([0-9.]+)", self._run("route", "-n", "get", "default"))
        out.append(self.LAST)
        return list(dict.fromkeys(out))

    def _is_phone(self, host: str) -> bool:
        try:
            req = urllib.request.Request(f"http://{host}:{self.phone_port}/favicon.ico", method="HEAD")
            with urllib.request.urlopen(req, timeout=1.5) as r:
                return r.headers.get("Server") == "ScreenStream"
        except urllib.error.HTTPError as e:
            return e.headers.get("Server") == "ScreenStream"
        except (OSError, ValueError):
            return False

    def _open(self):
        for host in self.candidates():
            if self._is_phone(host):
                url = f"http://{host}:{self.phone_port}/mjpeg"
                if url != self.url:
                    print(f"  폰을 찾았습니다  {host}", flush=True)
                self.url = url
                return super()._open()
        raise OSError("폰을 찾지 못했습니다 — 같은 Wi-Fi 인지, ScreenStream 이 켜졌는지 확인하세요")


def make_handler(up, max_viewers: int = 20, link=None, quality: int = 70, width: int = 960):
    """link 를 주면 조종자용이다. 공개용에는 절대 주지 않는다."""
    token = secrets.token_urlsafe(24)
    slots = threading.BoundedSemaphore(max_viewers)

    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        server_version = "shepherdron"
        timeout = 20                                  # 멈춘 시청자가 자리를 붙들지 못하게

        def log_message(self, fmt, *a):          # 접근 로그는 조용히
            pass

        def do_GET(self):                        # noqa: N802
            path = self.path.split("?", 1)[0]
            if path == "/api/state":
                # 공개될 수 있는 응답이다. 주소나 장치 경로를 싣지 않는다
                self._json({"source": up.name if up else None, "camera": bool(up),
                            "ok": bool(up) and up.ok(),
                            "live": bool(up and up.hub), "detect": bool(up and up.worker),
                            "hfov": getattr(up, "hfov", None),
                            "crop": getattr(up, "crop", None),
                            "cropAspect": getattr(up, "ASPECT", None),
                            "operator": link is not None})
            elif path == "/api/actuator" and link is not None:
                if self._local():
                    link.touch()
                    self._json({**link.snapshot(), "token": token})
            elif path == "/live":
                self._viewer(self._live)
            elif path == "/camera.mjpg":
                self._viewer(self._stream)
            else:
                self._static(path)

        def _local(self) -> bool:
            """이 맥의 조종 화면에서 온 요청인가. 아니면 403."""
            port = self.server.server_port
            hosts = {f"localhost:{port}", f"127.0.0.1:{port}"}
            origin = self.headers.get("Origin")
            ok = (self.client_address[0] == "127.0.0.1"
                  and self.headers.get("Host") in hosts            # DNS 리바인딩 차단
                  and (origin is None or origin in {f"http://{h}" for h in hosts})
                  and not any(k.lower().startswith(("x-forwarded", "forwarded", "tailscale-"))
                              for k in self.headers))
            if not ok:
                self.send_error(403)
            return ok

        def do_POST(self):                       # noqa: N802
            if link is None or self.path != "/api/actuator":
                self.close_connection = True
                self.send_error(404)
                return
            try:
                n = int(self.headers.get("Content-Length", 0))
            except ValueError:
                n = -1
            if not 0 < n <= 200:
                self.close_connection = True
                self.send_error(400)
                return
            raw = self.rfile.read(n)
            if not self._local():
                return
            if not secrets.compare_digest(self.headers.get("X-Shepherdron", ""), token):
                self.send_error(403)
                return
            try:
                cmd = json.loads(raw)["cmd"]
                link.touch()
                sent = link.send(cmd)
            except (ValueError, KeyError, TypeError):
                self.send_error(400)
                return
            self._json({**link.snapshot(), "sent": sent})

        def _json(self, obj):
            body = json.dumps(obj, ensure_ascii=False).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _static(self, path):
            rel = path.lstrip("/") or "index.html"
            try:
                f = (DOCS / rel).resolve()
                f.relative_to(DOCS.resolve())        # 경로 탈출 차단
                data = f.read_bytes()
            except (ValueError, OSError):
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Type", TYPES.get(f.suffix, "application/octet-stream"))
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _viewer(self, serve):
            if up is None or (serve == self._live and not up.hub):
                self.send_error(503, "camera not configured")
                return
            if not slots.acquire(blocking=False):
                self.send_error(503, "too many viewers")
                return
            self.close_connection = True              # 길이를 모르는 응답이라 끝나면 닫는다
            try:
                serve()
            except (BrokenPipeError, ConnectionResetError, TimeoutError):
                pass                                  # 브라우저가 떠난 것뿐이다
            finally:
                slots.release()

        def _live(self):
            v = up.hub.join(video="v=0" not in self.path)
            try:
                self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                # 커널이 몇 초씩 쌓아 두면 느린 시청자를 알아챌 수 없다
                self.connection.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 128 * 1024)
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Accel-Buffering", "no")
                self.send_header("Connection", "close")
                self.end_headers()
                for chunk in v.records():
                    self.wfile.write(chunk)
            finally:
                up.hub.leave(v)

        def _stream(self):
            self.send_response(200)
            self.send_header("Content-Type",
                             f"multipart/x-mixed-replace; boundary={BOUNDARY}")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            for jpg in up.jpegs(quality, width):
                self.wfile.write(
                    f"--{BOUNDARY}\r\nContent-Type: image/jpeg\r\n"
                    f"Content-Length: {len(jpg)}\r\n\r\n".encode() + jpg + b"\r\n")

    return H


def lan_ip() -> str:
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


def parse_crop(text: str) -> list[float]:
    """'956x536+190+2@1320x540' → 화면 비율 [x, y, w, h]"""
    m = re.fullmatch(r"(\d+)x(\d+)\+(\d+)\+(\d+)@(\d+)x(\d+)", text.strip())
    if not m:
        raise argparse.ArgumentTypeError("가로x세로+왼쪽+위@전체가로x전체세로 꼴로 적으세요")
    w, h, x, y, W, H = map(int, m.groups())
    if not (w > 0 and h > 0 and x + w <= W and y + h <= H):
        raise argparse.ArgumentTypeError("자를 곳이 화면을 벗어납니다")
    return [x / W, y / H, w / W, h / H]


def open_camera(cfg):
    """CLI 인자에서 영상 소스를 연다."""
    kw = dict(detect=cfg.detect, det_fps=cfg.det_fps)
    if cfg.t10 or cfg.device is not None or cfg.file:
        from live import sources
        if cfg.hfov:
            sources.T10Source.hfov = sources.MediaSource.hfov = sources.StreamSource.hfov = cfg.hfov
        if cfg.t10:
            from hardware.skydroid_t10 import video_command
            setup = [video_command(cfg.cam_fps, cfg.cam_kbps)] if cfg.cam_fps else []
            return sources.T10Source(None if cfg.t10 == "auto" else cfg.t10, setup=setup, **kw)
        return sources.MediaSource(cfg.file or str(cfg.device), **kw)
    if cfg.camera:
        url = cfg.camera.strip()
        low = url.lower().split("?", 1)[0]
        is_http = low.startswith(("http://", "https://"))
        is_video_stream = not is_http or low.endswith((".m3u8", ".ts", ".h264", ".mp4"))
        if is_video_stream or cfg.detect:
            from live import sources
            if cfg.hfov:
                sources.StreamSource.hfov = cfg.hfov
            return sources.StreamSource(url, timeout=cfg.timeout, **kw)
        up = Upstream(url, cfg.fps, cfg.timeout)
        up.hfov, up.crop = cfg.hfov, cfg.crop
        return up
    up = PhoneScreen(cfg.fps, cfg.timeout)
    up.hfov = cfg.hfov or up.hfov
    return up


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--t10", nargs="?", const="auto", metavar="포트",
                   help="T10 조종기 USB 직결. 포트를 안 주면 자동으로 찾는다")
    p.add_argument("--device", type=int, help="맥에 달린 카메라 번호")
    p.add_argument("--file", help="영상 파일 (끝나면 처음부터)")
    p.add_argument("--cam-fps", type=int, help="T10 카메라 프레임률 5~30 (안 주면 카메라 설정 그대로)")
    p.add_argument("--cam-kbps", type=int, default=1200, help="--cam-fps 와 함께. 200~2000")
    p.add_argument("--hfov", type=float, help="카메라 수평 화각(도)")
    p.add_argument("--detect", action="store_true", help="맥이 검출해서 나눠 준다 (맥 GPU 사용)")
    p.add_argument("--det-fps", type=float, default=8.0)
    p.add_argument("--camera", help="안드로이드 폰 등의 HTTP MJPEG 또는 RTSP/UDP 스트림 주소")
    p.add_argument("--crop", type=parse_crop, metavar="956x536+190+2@1320x540",
                   help="--camera 화면에서 영상 자리만 쓴다 (폰 화면 공유의 검은 띠·단추 제거)")
    p.add_argument("--host", default="0.0.0.0",
                   help="Funnel 로만 공개할 때는 127.0.0.1")
    p.add_argument("--port", type=int, default=8080)
    p.add_argument("--actuator", action="store_true",
                   help="조종자 포트를 열어 구동부 버튼을 쓴다")
    p.add_argument("--operator-port", type=int, default=8081)
    p.add_argument("--width", type=int, default=960, help="MJPEG 로 볼 때의 가로 크기")
    p.add_argument("--max-viewers", type=int, default=20)
    p.add_argument("--fps", type=float, default=15.0)
    p.add_argument("--quality", type=int, default=70, help="MJPEG 로 볼 때의 JPEG 품질")
    p.add_argument("--timeout", type=float, default=5.0)
    cfg = p.parse_args()

    if not DOCS.is_dir():
        print(f"docs/ 를 찾을 수 없습니다: {DOCS}", file=sys.stderr)
        return 1

    up = open_camera(cfg)
    if up is not None:
        up.start()
    srv = ThreadingHTTPServer((cfg.host, cfg.port), make_handler(up, cfg.max_viewers, None, cfg.quality, cfg.width))
    srv.daemon_threads = True

    link = None
    if cfg.actuator:
        from hardware.actuator_ssh import ActuatorLink
        link = ActuatorLink()
        op = ThreadingHTTPServer(("127.0.0.1", cfg.operator_port),
                                 make_handler(up, cfg.max_viewers, link, cfg.quality, cfg.width))
        op.daemon_threads = True
        threading.Thread(target=op.serve_forever, daemon=True).start()
        print(f"  조종자      http://localhost:{cfg.operator_port}   (이 맥에서만, 공개 금지)")
    print(f"  사이트      http://localhost:{cfg.port}")
    if cfg.host == "0.0.0.0":
        print(f"  같은 Wi-Fi  http://{lan_ip()}:{cfg.port}")
    print(f"  카메라      {up.name if up else '(지정 안 됨 — 사이트만 서빙)'}")
    print("  Ctrl+C 로 종료", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n종료")
    finally:
        if up:
            up.stop()
        if link:
            link.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())

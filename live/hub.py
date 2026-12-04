"""영상과 검출 결과를 한 줄기로 시청자에게 나눠 준다.

왜 MJPEG 가 아닌가
    카메라는 이미 H.264 로 압축해서 보낸다(약 0.9 Mbps). 그것을 풀어 JPEG 로 다시
    누르면 14 Mbps 가 되고 화질은 떨어진다. 받은 그대로 흘려보내면 재압축도 손실도
    없고, 브라우저는 하드웨어로 푼다.

왜 그냥 HTTP 인가
    웹소켓이나 WebRTC 없이 응답 하나를 길게 흘린다. Tailscale Funnel 을 그대로
    지나가고, 표준 라이브러리만으로 된다.

기록 하나   [종류 1][표시 1][길이 4][시각 8(double, 초)] + 내용     (빅엔디언)
    종류    0 인사(JSON) · 1 영상(H.264 한 장) · 2 검출(JSON)
    표시    1 = 키프레임
"""
from __future__ import annotations

import json
import struct
import threading
from collections import deque

HELLO, VIDEO, DETS = 0, 1, 2
HEAD = struct.Struct(">BBId")
MAX_QUEUE_S = 1.5           # 이만큼 밀리면 다음 키프레임까지 건너뛴다
MAX_GOP = 400


def record(kind: int, t: float, body: bytes, key: bool = False) -> bytes:
    return HEAD.pack(kind, 1 if key else 0, len(body), t) + body


class Viewer:
    def __init__(self, hub: "Hub", video: bool):
        self.hub, self.video = hub, video
        self.q: deque = deque()
        self.cv = threading.Condition()
        self.skipping = False
        self.dropped = 0

    def put(self, kind, t, rec, key):
        with self.cv:
            if kind == VIDEO:
                if not self.video:
                    return
                if self.skipping:
                    if not key:
                        self.dropped += 1
                        return
                    self.skipping = False
                else:
                    # 밀린 정도는 영상끼리 잰다. 맨 앞의 HELLO 는 시각이 0 이라 기준이 못 된다
                    oldest = next((q[1] for q in self.q if q[0] == VIDEO), None)
                    if oldest is not None and t - oldest > MAX_QUEUE_S:
                        # 느린 시청자다. 옛 장면을 이어 보내면 점점 늦어지기만 한다
                        self.dropped += sum(1 for q in self.q if q[0] == VIDEO)
                        self.q = deque(q for q in self.q if q[0] == HELLO)
                        if not key:
                            self.skipping = True
                            self.dropped += 1
                            return
            self.q.append((kind, t, rec))
            self.cv.notify()

    def records(self, patience: float = 8.0):
        while True:
            with self.cv:
                if not self.cv.wait_for(lambda: self.q, timeout=patience):
                    return
                out = [self.q.popleft()[2] for _ in range(min(len(self.q), 64))]
            yield b"".join(out)


class Hub:
    def __init__(self, **hello):
        self.hello = hello
        self.lock = threading.Lock()
        self.viewers: set[Viewer] = set()
        self.gop: list = []
        self.frames = 0

    def publish(self, kind: int, t: float, body: bytes, key: bool = False):
        rec = record(kind, t, body, key)
        with self.lock:
            if kind == VIDEO:
                self.frames += 1
                if key:
                    self.gop = []
                if key or self.gop:
                    self.gop.append((kind, t, rec, key))
                    if len(self.gop) > MAX_GOP:
                        self.gop = []
            viewers = list(self.viewers)
        for v in viewers:
            v.put(kind, t, rec, key)

    def publish_json(self, kind: int, t: float, obj):
        self.publish(kind, t, json.dumps(obj, separators=(",", ":")).encode())

    def join(self, video: bool = True) -> Viewer:
        v = Viewer(self, video)
        hello = record(HELLO, 0.0, json.dumps(self.hello).encode())
        with self.lock:
            v.q.append((HELLO, 0.0, hello))
            if video:
                # 키프레임부터 지금까지를 한꺼번에 준다. 기다리지 않고 바로 뜬다
                now = self.gop[-1][1] if self.gop else 0.0
                for kind, _, rec, _ in self.gop:
                    v.q.append((kind, now, rec))
                v.skipping = not self.gop
            self.viewers.add(v)
        return v

    def leave(self, v: Viewer):
        with self.lock:
            self.viewers.discard(v)

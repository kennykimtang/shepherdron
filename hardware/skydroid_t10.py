"""Skydroid T10 조종기의 USB 포트에서 기체 카메라 영상을 받는다.

T10 은 UVC 카메라가 아니다. USB 로는 CP2102N 시리얼(10c4:ea60) 하나만 보이고,
그 시리얼 위로 H.264 가 온다. 드라이버는 macOS 기본 것을 그대로 쓴다.

규약 (공식 앱과 Skydroid SDK 의 바이트코드에서 확인)
    4,000,000 bps 8N1. **질의–응답**이라 듣기만 하면 아무것도 오지 않는다.

    질의   FF 02 00 <55|00> <길이> <종류> [데이터]
           0200 은 받을 크기(512). 55 는 정상, 00 은 직전 응답을 못 받았다는 뜻
    응답   FF <길이 상위> <길이 하위> <종류> <508바이트>     항상 512 바이트
    종류   A5 영상(H.264 Annex B) · A3 데이터 · A7 GPS · A1 디버그

기본은 질의만 보낸다. 카메라 설정(AT 명령)은 command() 로 시킨 것만 보낸다.

점검
    ./.venv/bin/python -m hardware.skydroid_t10
"""
from __future__ import annotations

import sys
import time
from dataclasses import dataclass
from typing import Callable, Iterator, Optional

BAUD = 4_000_000
VID, PID = 0x10C4, 0xEA60
FRAME = 512
HEADER = 4
MAX_PAYLOAD = FRAME - HEADER

VIDEO, DATA, GPS, DEBUG = 0xA5, 0xA3, 0xA7, 0xA1
KINDS = (VIDEO, DATA, GPS, DEBUG)

READ_TIMEOUT_S = 0.06      # 공식 앱은 20 ms + 이어 받기 40 ms
RETRY_WAIT_S = 0.02
IDLE_WAIT_S = 0.001


def poll_request(ok: bool) -> bytes:
    """빈 질의. ok=False 면 직전 응답을 다시 달라는 뜻이다."""
    return bytes((0xFF, 0x02, 0x00, 0x55 if ok else 0x00, 0x00, VIDEO))


def command_request(ok: bool, text: str) -> bytes:
    """카메라 설정(AT 명령)을 실은 질의. 응답은 빈 질의와 같다."""
    body = text.encode("ascii")
    if not 0 < len(body) <= 250:
        raise ValueError("명령은 1~250 바이트")
    return bytes((0xFF, 0x02, 0x00, 0x55 if ok else 0x00, len(body), VIDEO)) + body


def video_command(fps: int, kbps: int) -> str:
    """공식 앱이 쓰는 것과 같은 꼴. -p2 는 HD, -g8 은 공식 앱 값 그대로다."""
    if not (5 <= fps <= 30 and 200 <= kbps <= 2000):
        raise ValueError("fps 5~30, kbps 200~2000")
    return f"AT+VIDEO -m0 -p2 -f{fps} -b{kbps} -e1 -g8\r\n"


def parse_response(buf: bytes) -> Optional[tuple[int, bytes]]:
    """(종류, 내용). 512 바이트가 아니거나 머리가 틀리면 None."""
    if len(buf) != FRAME or buf[0] != 0xFF or buf[3] not in KINDS:
        return None
    n = min((buf[1] << 8) | buf[2], MAX_PAYLOAD)
    return buf[3], buf[HEADER:HEADER + n]


@dataclass
class Stats:
    polls: int = 0
    good: int = 0
    silent: int = 0        # 한 바이트도 안 옴
    bad: int = 0           # 짧거나 머리가 틀림
    video_bytes: int = 0


def find_port() -> Optional[str]:
    from serial.tools import list_ports
    for p in list_ports.comports():
        if (p.vid, p.pid) == (VID, PID):
            return p.device
    return None


def open_port(path: str):
    import serial
    return serial.Serial(path, BAUD, bytesize=8, parity="N", stopbits=1,
                         timeout=READ_TIMEOUT_S, write_timeout=1.0, exclusive=True)


class T10Link:
    """열린 포트 하나. read(n) · write(b) · reset_input_buffer() 만 있으면 된다."""

    def __init__(self, port, sleep: Callable[[float], None] = time.sleep):
        self.port = port
        self.stats = Stats()
        self._ok = True
        self._sleep = sleep
        self._cmds: list[str] = []

    def command(self, text: str):
        command_request(True, text)              # 잘못된 명령은 여기서 걸린다
        self._cmds.append(text)

    def poll(self) -> Optional[tuple[int, bytes]]:
        self.port.write(command_request(self._ok, self._cmds.pop(0)) if self._cmds
                        else poll_request(self._ok))
        self.stats.polls += 1
        buf = self.port.read(FRAME)
        got = parse_response(buf)
        if got is None:
            if buf:
                self.stats.bad += 1
            else:
                self.stats.silent += 1
            # 어긋난 채로 이어 읽으면 영영 못 맞춘다. 버리고 다시 달라고 한다
            self._sleep(RETRY_WAIT_S)
            self.port.reset_input_buffer()
            self._ok = False
            return None
        self._ok = True
        self.stats.good += 1
        if got[0] == VIDEO:
            self.stats.video_bytes += len(got[1])
        return got

    def video(self) -> Iterator[bytes]:
        """H.264 조각을 끝없이 내놓는다. 올 것이 없으면 빈 바이트열."""
        while True:
            got = self.poll()
            if got and got[0] == VIDEO and got[1]:
                yield got[1]
            else:
                if got:
                    self._sleep(IDLE_WAIT_S)
                yield b""


class H264Decoder:
    """Annex B 조각을 넣으면 완성된 화면(av.VideoFrame)이 나온다."""

    def __init__(self):
        import av
        self._av = av
        self.errors = 0
        self._ctx = av.CodecContext.create("h264", "r")
        # 스레드로 나눠 풀면 그만큼 화면이 늦게 나온다
        self._ctx.thread_count = 1
        self._ctx.flags |= av.codec.context.Flags.low_delay

    def units(self, data: bytes, decode: bool = True):
        """(압축된 한 장, 풀린 화면들)을 차례로 내놓는다. 압축본은 손대지 않은 원본이다.

        decode=False 면 한 장씩 자르기만 한다. 다시 켜면 다음 키프레임부터 풀린다."""
        for pkt in self._ctx.parse(data):
            raw = bytes(pkt)
            if not decode:
                yield raw, []
                continue
            try:
                pics = self._ctx.decode(pkt)
            except self._av.error.FFmpegError:
                self.errors += 1        # 무선이라 깨질 수 있다. 다음 키프레임에서 돌아온다
                pics = []
            yield raw, pics

    def feed(self, data: bytes) -> list:
        return [p for _, pics in self.units(data) for p in pics]


def check(path: Optional[str] = None, seconds: float = 8.0) -> int:
    """포트를 열어 영상이 오는지 보고, 첫 화면을 파일로 남긴다."""
    path = path or find_port()
    if not path:
        print("T10 을 찾지 못했습니다 (CP2102N 10c4:ea60). USB 연결을 확인하세요.")
        return 1
    print(f"포트 {path}  {BAUD:,} bps")
    try:
        port = open_port(path)
    except Exception as e:
        print(f"포트를 열지 못했습니다: {e}")
        return 1
    with port:
        link, dec = T10Link(port), H264Decoder()
        frames, first, raw = 0, None, bytearray()
        end = time.monotonic() + seconds
        for chunk in link.video():
            if chunk:
                if len(raw) < 1_000_000:
                    raw += chunk
                for f in dec.feed(chunk):
                    frames += 1
                    first = first or f
            if time.monotonic() >= end:
                break
    s = link.stats
    print(f"질의 {s.polls} · 정상 {s.good} · 무응답 {s.silent} · 깨짐 {s.bad}")
    print(f"영상 {s.video_bytes:,} 바이트 ({s.video_bytes * 8 / seconds / 1000:.0f} kbps) · "
          f"화면 {frames}장 ({frames / seconds:.1f} fps) · 디코딩 오류 {dec.errors}")
    if first is not None:
        first.to_image().save("t10_first_frame.jpg")
        print(f"해상도 {first.width}x{first.height} — t10_first_frame.jpg 저장")
        print("판정: 영상 수신 정상")
        return 0
    if raw:
        with open("t10_raw.h264", "wb") as fp:
            fp.write(raw)
        print("판정: 영상 바이트는 오지만 화면이 안 풀립니다 — t10_raw.h264 저장")
    elif s.good:
        print("판정: T10 은 응답하지만 영상이 비어 있습니다 — 기체 전원과 링크를 확인하세요")
    elif s.bad:
        print("판정: 바이트는 오는데 형식이 다릅니다 — 속도 또는 포트를 확인하세요")
    else:
        print("판정: 응답이 없습니다 — T10 전원과 꽂은 포트를 확인하세요")
    return 2


if __name__ == "__main__":
    sys.exit(check(sys.argv[1] if len(sys.argv) > 1 else None))

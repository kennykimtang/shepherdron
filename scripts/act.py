#!/usr/bin/env python3
"""L9110 2채널 리니어 액추에이터 수동 제어 — Shepherdron 전개 구동부.

배선 (2026-11-30 확정, shepherdron 파이)
    물리 11 (GPIO17) → A-1A      물리 15 (GPIO22) → B-1A
    물리 13 (GPIO27) → A-1B      물리 16 (GPIO23) → B-1B
    물리  9 (GND)    → 건전지 − (드라이버 GND 와 공통 접지)
    드라이버 VCC ← AA 4개 6 V +

왜 구동이 비동기인가
    손으로 조작하려면 도는 중에도 입력을 받아야 한다. 명령은 모터를 켜고 즉시
    프롬프트로 돌아오고, 멈추는 일은 `s` 나 워치독이 한다.

왜 워치독이 있는가
    L9110 은 채널당 연속 800 mA 다. 액추에이터가 끝에 닿은 뒤에도 계속 물리면
    스톨 전류가 이를 넘는다. SSH 가 끊기거나 `s` 를 깜빡해도 MAX_RUN_S 안에
    반드시 선다.

--pipe (웹 조종 화면이 SSH 로 부르는 모드)
    한 줄에 명령 하나를 받고 상태를 JSON 한 줄로 답한다. `k` 가 DEADMAN_S 넘게
    끊기면 스스로 선다. Wi-Fi 가 끊겨 SSH 가 죽은 줄 모르는 동안에도 마찬가지다.

왜 종료할 때 핀을 LOW 로 붙들어 두는가
    gpiozero 는 끝날 때 핀을 입력으로 푼다. 풀린 선은 떠서 한쪽만 HIGH 로 읽힐 수
    있고(2026-11-30 실측 22=lo 23=hi), 그것은 구동 신호와 같다.

왜 멈출 때 코스트인가
    스크류 구동이라 자기 잠금이 된다. 양쪽 LOW 면 그대로 선다. L9110 은 양쪽
    HIGH 가 관통 전류를 만들 수 있어 브레이크를 쓰지 않는다.
"""
from __future__ import annotations

import atexit
import json
import select
import shutil
import signal
import subprocess
import sys
import termios
import threading
import time
import tty

from gpiozero import Motor

# ── 핀 (BCM) ────────────────────────────────────────────────────────────
A_IA, A_IB = 17, 27     # 물리 11, 13 — 액추에이터 1
B_IA, B_IB = 22, 23     # 물리 15, 16 — 액추에이터 2

MAX_RUN_S = 30.0        # 한 번의 구동이 넘을 수 없는 한계
JOG_PULSE_S = 0.35      # 조그 모드에서 키 한 번이 유지하는 시간
TICK_S = 0.05           # 워치독 점검 주기
DEADMAN_S = 1.5         # --pipe 에서 이만큼 소식이 없으면 선다
REVERSE_GAP_S = 0.2     # 방향을 바꿀 때 쉬는 시간. 돌던 모터를 바로 뒤집지 않는다

# 2026-11-30 드라이버 교체로 A 채널 복구. 다시 고장나면 True 로 돌릴 것.
A_CHANNEL_BROKEN = False


class Channel:
    """L9110 한 채널. extend=확장, retract=수축."""

    def __init__(self, name: str, ia: int, ib: int, enabled: bool = True):
        self.name = name
        self.enabled = enabled
        self._m = Motor(forward=ia, backward=ib, pwm=False) if enabled else None
        self.state = "정지"

    def drive(self, action: str):
        if not self._m:
            return
        if self.state == ("수축" if action == "extend" else "확장"):
            self.stop()
            time.sleep(REVERSE_GAP_S)
        if action == "extend":
            self._m.forward()
            self.state = "확장"
        else:
            self._m.backward()
            self.state = "수축"

    def stop(self):
        if self._m:
            self._m.stop()
        self.state = "정지"

    def close(self):
        if self._m:
            self._m.close()

    @property
    def moving(self) -> bool:
        return self.state != "정지"


class Controller:
    """구동을 비동기로 걸고, 워치독이 제한 시간에 끊는다."""

    def __init__(self, channels: list[Channel]):
        self.channels = channels
        self._lock = threading.RLock()     # 시그널 처리기가 같은 스레드에서 다시 잡는다
        self._deadline = 0.0
        self._deadman = 0.0                # 0 이면 쓰지 않는다
        self._alive = 0.0
        self._closed = False
        self._stop_evt = threading.Event()
        self._t = threading.Thread(target=self._watchdog, daemon=True)
        self._t.start()

    def _watchdog(self):
        while not self._stop_evt.wait(TICK_S):
            with self._lock:
                now = time.monotonic()
                lost = self._deadman and now - self._alive > self._deadman
                if self._deadline and (now >= self._deadline or lost):
                    self._deadline = 0.0
                    for c in self.channels:
                        c.stop()

    def arm_deadman(self, secs: float):
        with self._lock:
            self._deadman = secs
            self._alive = time.monotonic()

    def keepalive(self):
        with self._lock:
            self._alive = time.monotonic()

    def start(self, targets: list[Channel], action: str, secs: float) -> str:
        live = [c for c in targets if c.enabled]
        skipped = [c.name for c in targets if not c.enabled]
        with self._lock:
            for c in self.channels:
                if c not in live:
                    c.stop()
            for c in live:
                c.drive(action)
            self._deadline = time.monotonic() + secs if live else 0.0
        msg = ""
        if skipped:
            msg += f"건너뜀(채널 손상): {', '.join(skipped)}  "
        if not live:
            return msg + "구동할 채널이 없습니다."
        verb = "확장" if action == "extend" else "수축"
        return msg + f"{', '.join(c.name for c in live)} {verb} 중 — 최대 {secs:.1f}초, 's' 로 정지"

    def stop_all(self, *_):
        with self._lock:
            self._deadline = 0.0
            for c in self.channels:
                c.stop()

    def remaining(self) -> float:
        with self._lock:
            return max(0.0, self._deadline - time.monotonic()) if self._deadline else 0.0

    def status(self) -> str:
        parts = [f"{c.name}={c.state}" + ("" if c.enabled else "(비활성)") for c in self.channels]
        left = self.remaining()
        tail = f"  남은 시간 {left:.1f}초" if left else ""
        return "  ".join(parts) + tail

    def shutdown(self):
        self._stop_evt.set()
        with self._lock:
            self.stop_all()
            if self._closed:
                return
            self._closed = True
            for c in self.channels:
                c.close()
            if shutil.which("pinctrl"):
                subprocess.run(["pinctrl", "set", f"{A_IA},{A_IB},{B_IA},{B_IB}", "op", "dl"],
                               check=False)


def clamp(raw: str | None, default: float) -> float:
    if raw is None:
        return default
    try:
        s = float(raw)
    except ValueError:
        print(f"  시간을 숫자로 못 읽었습니다: {raw!r} — {default}초 사용")
        return default
    if s <= 0:
        return default
    return min(s, MAX_RUN_S)


HELP = f"""\
명령 — 입력하면 바로 돌기 시작하고 프롬프트가 돌아옵니다
  1e [초] / 1r [초]   액추에이터 1 확장 / 수축
  2e [초] / 2r [초]   액추에이터 2 확장 / 수축
  e  [초] / r  [초]   둘 다 확장 / 수축
  s                   즉시 정지
  st                  현재 상태
  j                   조그 모드 (키를 누르는 동안만 움직임)
  ?                   도움말          q   종료

초를 생략하면 {MAX_RUN_S:.0f}초까지 계속 돕니다. 's' 를 누르거나 끝에 닿으면 멈춥니다.\
"""

JOG_HELP = f"""\
── 조그 모드 ── 키를 누르고 있는 동안만 움직입니다 (떼면 {JOG_PULSE_S}초 내 정지)
  w / s : 액추에이터 2 확장 / 수축
  i / k : 액추에이터 1 확장 / 수축
  스페이스 : 즉시 정지
  x 또는 ESC : 조그 모드 나가기\
"""


def jog(ctl: Controller, a: Channel, b: Channel):
    """터미널을 cbreak 로 두고 키 입력을 그대로 받는다.

    키를 누르고 있으면 터미널 자동 반복이 같은 문자를 계속 보낸다. 그때마다
    데드라인을 JOG_PULSE_S 만큼 밀어 연속 구동처럼 보이게 하고, 떼면 워치독이
    그 시간 안에 멈춘다.
    """
    if not sys.stdin.isatty():
        print("  조그 모드는 대화식 터미널에서만 됩니다.")
        return
    keymap = {"w": (b, "extend"), "s": (b, "retract"),
              "i": (a, "extend"), "k": (a, "retract")}
    print(JOG_HELP)
    fd = sys.stdin.fileno()
    saved = termios.tcgetattr(fd)
    try:
        tty.setcbreak(fd)
        while True:
            if not select.select([sys.stdin], [], [], TICK_S)[0]:
                continue
            ch = sys.stdin.read(1)
            if ch in ("x", "\x1b", "\x03", "\x04"):
                break
            if ch == " ":
                ctl.stop_all()
                sys.stdout.write("\r  정지                    ")
                sys.stdout.flush()
                continue
            if ch not in keymap:
                continue
            chan, action = keymap[ch]
            if not chan.enabled:
                sys.stdout.write(f"\r  {chan.name} 비활성 (채널 손상)   ")
                sys.stdout.flush()
                continue
            ctl.start([chan], action, JOG_PULSE_S)
            verb = "확장" if action == "extend" else "수축"
            sys.stdout.write(f"\r  {chan.name} {verb} ▶            ")
            sys.stdout.flush()
    finally:
        termios.tcsetattr(fd, termios.TCSADRAIN, saved)
        ctl.stop_all()
        print("\n  조그 모드 종료 — 정지")


def pipe(ctl: Controller, table: dict) -> int:
    """웹 조종 화면용. 사람이 읽을 글은 내지 않는다."""
    ctl.arm_deadman(DEADMAN_S)
    out = threading.Lock()

    def report(**extra):
        with out:
            print(json.dumps({
                "channels": {c.name[0]: {"state": c.state, "enabled": c.enabled}
                             for c in ctl.channels},
                "left": round(ctl.remaining(), 1), **extra}, ensure_ascii=False), flush=True)

    def ticker():
        while not ctl._stop_evt.wait(0.5):
            report()

    report(ready=True)
    threading.Thread(target=ticker, daemon=True).start()
    for line in sys.stdin:                     # SSH 가 끊기면 EOF 로 빠져나온다
        cmd = line.strip()
        if cmd == "k":
            ctl.keepalive()
        elif cmd == "s":
            ctl.stop_all()
            report()
        elif cmd in table:
            ctl.keepalive()
            targets, action = table[cmd]
            ctl.start(targets, action, MAX_RUN_S)
            report()
    ctl.shutdown()
    return 0


def main() -> int:
    a = Channel("1(A)", A_IA, A_IB, enabled=not A_CHANNEL_BROKEN)
    b = Channel("2(B)", B_IA, B_IB)
    ctl = Controller([a, b])

    atexit.register(ctl.shutdown)
    signal.signal(signal.SIGTERM, lambda *_: (ctl.shutdown(), sys.exit(0)))
    signal.signal(signal.SIGHUP, lambda *_: (ctl.shutdown(), sys.exit(0)))

    table = {
        "1e": ([a], "extend"), "1r": ([a], "retract"),
        "2e": ([b], "extend"), "2r": ([b], "retract"),
        "e": ([a, b], "extend"), "r": ([a, b], "retract"),
    }

    if sys.argv[1:] == ["--pipe"]:
        return pipe(ctl, table)

    # 비대화식 한 방 실행: python3 act2.py 2e 3
    if len(sys.argv) > 1:
        cmd = sys.argv[1].lower()
        if cmd == "s":
            ctl.stop_all()
            print("정지")
            return 0
        if cmd not in table:
            print(HELP)
            return 2
        targets, action = table[cmd]
        secs = clamp(sys.argv[2] if len(sys.argv) > 2 else None, 3.0)
        print(ctl.start(targets, action, secs))
        time.sleep(secs)       # 한 방 실행은 끝날 때까지 기다렸다 종료
        ctl.stop_all()
        print("정지")
        return 0

    if A_CHANNEL_BROKEN:
        print("주의: 액추에이터 1(A 채널)은 드라이버 손상으로 비활성입니다. 2(B) 만 동작합니다.")
    print(HELP)
    while True:
        try:
            line = input("act> ").strip().lower()
        except (EOFError, KeyboardInterrupt):
            print()
            break
        if not line:
            continue
        parts = line.split()
        cmd, arg = parts[0], (parts[1] if len(parts) > 1 else None)

        if cmd in ("q", "quit", "exit"):
            break
        if cmd == "s":
            ctl.stop_all()
            print("  정지")
        elif cmd in ("st", "status"):
            print("  " + ctl.status())
        elif cmd == "j":
            jog(ctl, a, b)
        elif cmd in ("?", "h", "help"):
            print(HELP)
        elif cmd in table:
            targets, action = table[cmd]
            print("  " + ctl.start(targets, action, clamp(arg, MAX_RUN_S)))
        else:
            print(f"  모르는 명령: {cmd}   ('?' 로 도움말)")

    ctl.shutdown()
    print("종료 — 모든 채널 정지")
    return 0


if __name__ == "__main__":
    sys.exit(main())

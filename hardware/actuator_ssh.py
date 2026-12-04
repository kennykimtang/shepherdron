"""SSH 로 파이의 act.py --pipe 를 붙들고 구동부에 명령을 넘긴다.

조종 화면이 열려 있는 동안만 붙는다. GPIO 는 한 프로세스만 쥘 수 있어서, 늘 붙어
있으면 터미널에서 쓰는 `act` 가 열리지 않는다.
"""
from __future__ import annotations

import json
import subprocess
import threading
import time
from typing import Optional, Sequence

COMMANDS = ("1e", "1r", "2e", "2r", "e", "r", "s", "k")
HOSTS = ("pi", "pi-ap")             # ~/.ssh/config. Tailscale 먼저, 안 되면 AP 직결
IDLE_S = 8.0                        # 조종 화면이 이만큼 조용하면 SSH 를 놓는다
READY_S = 12.0                      # 이 안에 준비 신호가 없으면 다음 경로로
STALE_S = 2.5                       # 파이 소식이 이만큼 없으면 끊긴 것으로 본다


def ssh_argv(host: str) -> list[str]:
    return ["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=6",
            "-o", "ServerAliveInterval=2", "-o", "ServerAliveCountMax=2",
            "-o", "RemoteCommand=none", host, "python3 -u ~/act2.py --pipe"]


def explain(text: str) -> str:
    """SSH·파이가 뱉은 말을 조종자가 할 일로 옮긴다."""
    t = text.lower()
    if "busy" in t or "already in use" in t:
        return "파이에서 다른 act 가 구동부를 쥐고 있습니다. 그 창을 닫으세요"
    if "host key" in t:
        return "파이의 호스트 키가 다릅니다. 다른 장비이거나 카드를 다시 구웠습니다"
    if "permission denied" in t:
        return "파이가 SSH 키를 받지 않습니다"
    if "no such file" in t or "조그 모드" in text:
        return "파이의 act 가 옛 버전입니다. 배포가 필요합니다"
    return "파이에 닿지 않습니다. 전원과 Wi-Fi 를 확인하세요"


class ActuatorLink:
    def __init__(self, routes: Optional[Sequence[Sequence[str]]] = None):
        self.routes = [list(r) for r in (routes or [ssh_argv(h) for h in HOSTS])]
        self._lock = threading.Lock()
        self._proc: Optional[subprocess.Popen] = None
        self._state: dict = {}
        self._heard = 0.0
        self._touched = 0.0
        self._note = "연결 전"
        self._wake = threading.Event()
        self._stop = threading.Event()
        threading.Thread(target=self._run, daemon=True).start()

    # ── 조종 화면이 부르는 것 ────────────────────────────────
    def touch(self):
        self._touched = time.monotonic()
        self._wake.set()

    def connected(self) -> bool:
        return self._proc is not None and time.monotonic() - self._heard < STALE_S

    def snapshot(self) -> dict:
        ok = self.connected()
        return {"connected": ok, "note": "" if ok else self._note,
                **(self._state if ok else {"channels": {}, "left": 0})}

    def send(self, cmd: str) -> bool:
        if cmd not in COMMANDS:
            raise ValueError(cmd)
        with self._lock:
            p = self._proc
            # 정지는 소식이 늦어도 보낸다
            if p is None or (cmd != "s" and not self.connected()):
                return False
            try:
                p.stdin.write(cmd + "\n")
                p.stdin.flush()
                return True
            except OSError:
                return False

    def close(self):
        self._stop.set()
        self._wake.set()
        self._drop()

    # ── 붙고 놓기 ────────────────────────────────────────────
    def _wanted(self) -> bool:
        return not self._stop.is_set() and time.monotonic() - self._touched < IDLE_S

    def _run(self):
        while not self._stop.is_set():
            self._wake.wait()
            self._wake.clear()
            while self._wanted():
                for argv in self.routes:
                    if not self._wanted() or self._session(argv):
                        break
                else:
                    self._stop.wait(2.0)

    def _session(self, argv) -> bool:
        """한 번 붙었다가 끊길 때까지. 준비 신호까지 갔으면 True."""
        try:
            p = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=subprocess.STDOUT, text=True, bufsize=1)
        except OSError as e:
            self._note = str(e)
            return False
        self._note = "연결하는 중"
        noise: list[str] = []
        ready = threading.Event()

        def read():
            for line in p.stdout:
                try:
                    msg = json.loads(line)
                    assert "channels" in msg
                except (ValueError, AssertionError, TypeError):
                    noise.append(line)
                    del noise[:-40]
                    continue
                self._state = {"channels": msg["channels"], "left": msg["left"]}
                self._heard = time.monotonic()
                if not ready.is_set():
                    self._proc = p
                    ready.set()

        t = threading.Thread(target=read, daemon=True)
        t.start()
        began = time.monotonic()
        while p.poll() is None and self._wanted():
            now = time.monotonic()
            if not ready.is_set() and now - began > READY_S:
                break
            if ready.is_set() and now - self._heard > STALE_S * 2:
                break
            time.sleep(0.1)
        self._drop(p)
        t.join(1.0)
        self._note = "연결이 끊겼습니다" if ready.is_set() else explain("".join(noise))
        return ready.is_set()

    def _drop(self, p=None):
        with self._lock:
            p = p or self._proc
            self._proc = None
        if p is None:
            return
        try:
            p.stdin.close()              # 파이 쪽 act 는 EOF 를 보고 멈춘 뒤 끝난다
            p.wait(2.0)
        except (OSError, subprocess.TimeoutExpired):
            p.kill()

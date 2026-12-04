"""구동부 버튼 점검 — 실제 act.py 를 가짜 핀으로 돌려 브라우저 요청부터 핀까지 본다."""
import http.client
import importlib.util
import json
import os
import pathlib
import subprocess
import sys
import threading
import time
from http.server import ThreadingHTTPServer

import pytest

from hardware.actuator_ssh import ActuatorLink, explain, ssh_argv

ROOT = pathlib.Path(__file__).resolve().parent.parent
STUB = '''
import os
def w(s):
    with open(os.environ["PINLOG"], "a") as f: f.write(s + "\\n")
class Motor:
    def __init__(self, forward, backward, pwm): self.p = (forward, backward); self.v = (0, 0); self._w()
    def _w(self): w("%d=%d %d=%d" % (self.p[0], self.v[0], self.p[1], self.v[1]))
    def forward(self): self.v = (1, 0); self._w()
    def backward(self): self.v = (0, 1); self._w()
    def stop(self): self.v = (0, 0); self._w()
    def close(self): w("close %d" % self.p[0])
'''


@pytest.fixture
def pins(tmp_path, monkeypatch):
    (tmp_path / "gpiozero.py").write_text(STUB)
    (tmp_path / "bin").mkdir()
    p = tmp_path / "bin" / "pinctrl"
    p.write_text('#!/bin/sh\necho "pinctrl $*" >> "$PINLOG"\n')
    p.chmod(0o755)
    log = tmp_path / "pins.log"
    log.touch()
    monkeypatch.setenv("PINLOG", str(log))
    monkeypatch.setenv("PYTHONPATH", str(tmp_path))
    monkeypatch.setenv("PATH", f"{tmp_path / 'bin'}:{os.environ['PATH']}")
    return log


ARGV = [sys.executable, "-u", str(ROOT / "scripts" / "act.py"), "--pipe"]


def until(f, secs=6.0):
    end = time.monotonic() + secs
    while time.monotonic() < end:
        if f():
            return True
        time.sleep(0.03)
    return False


def level(log):
    """마지막으로 쓴 핀 값."""
    v = {}
    for line in log.read_text().splitlines():
        for part in line.split():
            if "=" in part:
                k, x = part.split("=")
                v[int(k)] = int(x)
    return v


@pytest.fixture
def operator(pins):
    spec = importlib.util.spec_from_file_location("serve_web", ROOT / "scripts" / "serve_web.py")
    sw = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(sw)
    link = ActuatorLink([ARGV])
    servers = []
    for kw in ({"link": link}, {}):
        s = ThreadingHTTPServer(("127.0.0.1", 0), sw.make_handler(None, **kw))
        s.daemon_threads = True
        threading.Thread(target=s.serve_forever, daemon=True).start()
        servers.append(s)

    class Op:
        port, public = servers[0].server_port, servers[1].server_port
        token = ""
        log = pins

        def call(self, method, body=None, port=None, **headers):
            port = port or self.port
            c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            c.request(method, "/api/actuator", body, {"Host": f"localhost:{port}", **headers})
            r = c.getresponse()
            data = r.read()
            c.close()
            return r.status, (json.loads(data) if r.status == 200 else None)

        def send(self, cmd):
            return self.call("POST", json.dumps({"cmd": cmd}), **{"X-Shepherdron": self.token})

        def connect(self):
            def ready():
                _, s = self.call("GET")
                self.token = s["token"]
                return s["connected"]
            assert until(ready)
            return self
    op = Op()
    op.link = link
    yield op
    link.close()
    for s in servers:
        s.shutdown()


def test_buttons_reach_the_right_pins(operator):
    op = operator.connect()
    for cmd, want in (("1e", {17: 1, 27: 0}), ("1r", {17: 0, 27: 1}),
                      ("2e", {22: 1, 23: 0}), ("2r", {22: 0, 23: 1}),
                      ("e", {17: 1, 27: 0, 22: 1, 23: 0}), ("r", {17: 0, 27: 1, 22: 0, 23: 1})):
        assert op.send(cmd)[1]["sent"]
        assert until(lambda: want.items() <= level(op.log).items()), cmd
    op.send("s")
    assert until(lambda: set(level(op.log).values()) == {0})


def test_stops_by_itself_when_the_operator_goes_silent(operator):
    op = operator.connect()
    op.send("2e")
    assert until(lambda: level(op.log).get(22) == 1)
    t = time.monotonic()
    assert until(lambda: level(op.log).get(22) == 0, 4)
    assert time.monotonic() - t < 2.2


def test_keepalive_keeps_it_moving(operator):
    op = operator.connect()
    op.send("2e")
    for _ in range(8):
        time.sleep(0.4)
        op.send("k")
    assert level(op.log)[22] == 1


def test_killed_connection_stops_and_holds_pins_low(operator):
    op = operator.connect()
    op.send("1e")
    assert until(lambda: level(op.log).get(17) == 1)
    op.link.close()
    assert until(lambda: "pinctrl set 17,27,22,23 op dl" in op.log.read_text())
    assert level(op.log)[17] == 0


def test_reversing_passes_through_stop(operator):
    op = operator.connect()
    op.send("1e")
    op.send("1r")
    assert until(lambda: "17=0 27=1" in op.log.read_text())
    lines = [x for x in op.log.read_text().splitlines() if x.startswith("17=")]
    assert lines[lines.index("17=0 27=1") - 1] == "17=0 27=0"


def test_public_port_has_no_actuator(operator):
    op = operator.connect()
    assert op.call("GET", port=op.public)[0] == 404
    assert op.call("POST", '{"cmd":"e"}', port=op.public, **{"X-Shepherdron": op.token})[0] == 404
    assert 1 not in level(op.log).values()


@pytest.mark.parametrize("headers", [
    {"Host": "macbookpro.tailc27a54.ts.net"},           # 실수로 8081 을 공개한 경우
    {"X-Forwarded-For": "203.0.113.9"},
    {"Tailscale-Funnel-Request": "?1"},
    {"Origin": "https://evil.example"},
    {"Host": "evil.example:8081"},                      # DNS 리바인딩
])
def test_outside_requests_are_refused(operator, headers):
    op = operator.connect()
    assert op.call("POST", '{"cmd":"e"}', **{"X-Shepherdron": op.token, **headers})[0] == 403
    assert op.call("GET", **headers)[0] == 403
    assert 1 not in level(op.log).values()


def test_token_and_command_are_checked(operator):
    op = operator.connect()
    assert op.call("POST", '{"cmd":"e"}')[0] == 403
    assert op.call("POST", '{"cmd":"e"}', **{"X-Shepherdron": "x"})[0] == 403
    for body in ('{"cmd":"reboot"}', '{"cmd":"e\\n1r"}', '{"cmd":["e"]}', "[]", "x"):
        assert op.call("POST", body, **{"X-Shepherdron": op.token})[0] == 400
    assert 1 not in level(op.log).values()


def test_unreachable_pi_is_reported_not_hidden(pins):
    link = ActuatorLink([["sh", "-c", "echo 'Operation timed out' >&2; exit 255"]])
    link.touch()
    assert until(lambda: "닿지 않습니다" in link.snapshot()["note"])
    assert not link.snapshot()["connected"] and not link.send("e")
    link.close()


def test_ssh_never_asks_and_ignores_remote_command():
    a = ssh_argv("pi")
    assert "BatchMode=yes" in a and "RemoteCommand=none" in a
    assert "다른 act" in explain("lgpio.error: 'GPIO busy'")


def test_one_shot_cli_still_works(pins):
    r = subprocess.run(ARGV[:3] + ["2e", "0.3"], capture_output=True, text=True, timeout=10)
    assert r.returncode == 0 and level(pins)[22] == 0
    assert "pinctrl set" in pins.read_text()

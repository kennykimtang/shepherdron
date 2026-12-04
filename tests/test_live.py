"""실시간 전송 · 추적 · 자동 원근 보정 점검. 카메라도 모델도 없이 가볍게 돈다."""
import json
import pathlib
import shutil
import subprocess
import time

import numpy as np
import pytest

from live.detect import nms
from live.hub import DETS, HEAD, HELLO, VIDEO, Hub
from live.sources import Clock, annexb, has_sps, is_key
from tests.test_t10_video import FakeT10, encode

ROOT = pathlib.Path(__file__).resolve().parent.parent
DOCS = ROOT / "docs"


def split(buf):
    out = []
    while buf:
        kind, key, n, t = HEAD.unpack_from(buf)
        out.append((kind, bool(key), t, buf[HEAD.size:HEAD.size + n]))
        buf = buf[HEAD.size + n:]
    return out


def drain(v):
    return split(b"".join(r for _, _, r in v.q))


def test_new_viewer_starts_at_the_last_keyframe():
    h = Hub(source="x")
    for i in range(10):
        h.publish(VIDEO, i / 30, b"k" if i in (0, 6) else b"d", i in (0, 6))
    got = drain(h.join())
    assert got[0][0] == HELLO
    assert [g[1] for g in got[1:]] == [True, False, False, False]
    assert got[1][2] == pytest.approx(6 / 30)


def test_slow_viewer_skips_to_a_keyframe_instead_of_lagging():
    h = Hub()
    v = h.join()
    for i in range(90):                                   # 3초 동안 아무것도 안 읽는다
        h.publish(VIDEO, i / 30, b"x", i % 30 == 0)
    got = [g for g in drain(v) if g[0] == VIDEO]
    assert v.dropped > 0
    assert got[0][1] is True                              # 키프레임부터라 바로 풀린다
    assert got[-1][2] - got[0][2] < 1.6
    assert got[-1][2] == pytest.approx(89 / 30)


def test_detections_only_viewer_gets_no_video():
    h = Hub()
    v = h.join(video=False)
    h.publish(VIDEO, 0, b"k", True)
    h.publish_json(DETS, 0, {"d": []})
    assert [g[0] for g in drain(v)] == [HELLO, DETS]


def test_clock_smooths_bursty_arrivals():
    rng = np.random.default_rng(0)
    c, out, last = Clock(), [], 0.0
    for i in range(400):
        last = max(last, i / 30 + rng.random() * 0.08)
        out.append(c.stamp(last))
    gaps = np.diff(out[60:])
    assert (gaps > 0).all()
    assert gaps.std() < 0.006 and abs(gaps.mean() - 1 / 30) < 0.001


def test_keyframe_and_annexb_helpers():
    sps, idr, p = b"\0\0\0\1\x67abc", b"\0\0\0\1\x65xyz", b"\0\0\0\1\x41ppp"
    assert is_key(sps + idr) and is_key(idr) and not is_key(p)
    assert has_sps(sps + idr) and not has_sps(idr)
    assert annexb(b"\0\0\0\4\x65xyz") == idr
    assert annexb(idr) == idr


def test_nms_keeps_neighbours_and_drops_duplicates():
    b = np.array([[0, 0, 10, 10], [1, 0, 11, 10], [9, 0, 19, 10]], float)
    assert sorted(nms(b, np.array([.9, .8, .7]))) == [0, 2]


def test_relay_passes_h264_untouched_and_without_decoding(monkeypatch):
    from hardware import skydroid_t10 as t10
    from live.sources import T10Source
    monkeypatch.setattr("live.hub.MAX_QUEUE_S", 99)       # 여기서는 안 읽고 모으기만 한다
    h264 = encode(40)
    calls = []
    real = t10.H264Decoder.units

    def spy(self, data, decode=True):
        calls.append(decode)
        return real(self, data, decode)
    monkeypatch.setattr(t10.H264Decoder, "units", spy)
    src = T10Source(opener=lambda: FakeT10(h264))
    v = src.hub.join()
    src.start()
    end = time.monotonic() + 8
    while time.monotonic() < end and src.hub.frames < 38:
        time.sleep(0.02)
    src.stop()
    got = [g for g in drain(v) if g[0] == VIDEO]
    body = b"".join(g[3] for g in got)
    assert len(got) >= 38 and h264.startswith(body)       # 한 바이트도 안 바뀐다
    assert got[0][1] and not any(calls)                   # 풀지 않았다


def test_camera_command_matches_the_vendor_app():
    from hardware.skydroid_t10 import command_request, video_command
    c = video_command(30, 1200)
    assert c == "AT+VIDEO -m0 -p2 -f30 -b1200 -e1 -g8\r\n"
    assert command_request(True, c) == bytes((255, 2, 0, 0x55, len(c), 0xA5)) + c.encode()
    for bad in ((0, 900), (60, 900), (30, 99999)):
        with pytest.raises(ValueError):
            video_command(*bad)


NODE = r"""
import { HeadTracker } from %s; import { Records, Pacer, codecOf } from %s; import * as V from %s;
const out = {};
{ const t = new HeadTracker(), D = (x, s = .6) => ({ bbox: [x, 100, 20, 24], score: s }); const n = [];
  for (let i = 0; i < 12; i++) {
    const d = [D(100 + i * 3)]; if (i !== 6 && i !== 7) d.push(D(300, i > 3 ? .1 : .4)); if (i === 5) d.push(D(600, .3));
    n.push(t.update(d, i / 10).at(i / 10).length); }
  out.counts = n;                                   // 놓친 장면에도 2명, 한 번 튄 것은 안 센다
  const a = t.at(1.05)[0].x, b = t.at(1.1)[0].x; out.between = b > a;
  out.ids = new Set(t.at(1.1).map((p) => p.id)).size; }
{ const t = new HeadTracker(); let ok = true;       // 기체가 홱 돌아 화면 전체가 밀려도 같은 사람
  const g = []; for (let i = 0; i < 12; i++) g.push([80 + i * 60, 100 + (i %% 3) * 60]);
  const at = (s) => g.map(([x, y]) => ({ bbox: [x + s, y, 20, 24], score: .7 }));
  for (let i = 0; i < 5; i++) t.update(at(0), i / 8);
  const before = t.at(.5).map((p) => p.id).sort().join(); t.update(at(26), 5 / 8);
  out.pan = t.at(5 / 8).map((p) => p.id).sort().join() === before; }
{ const enc = (k, key, t, b) => { const u = new Uint8Array(14 + b.length), d = new DataView(u.buffer);
    u[0] = k; u[1] = key; d.setUint32(2, b.length); d.setFloat64(6, t); u.set(b, 14); return u; };
  const all = [...enc(1, 1, 1.5, [1, 2, 3]), ...enc(2, 0, 2.5, [9])], r = new Records(), got = [];
  for (const x of all) got.push(...r.push(Uint8Array.of(x)));
  out.rec = got.map((x) => [x.kind, x.key, x.t, [...x.body]]); }
out.codec = codecOf(Uint8Array.of(0, 0, 0, 1, 0x67, 0x64, 0, 0x1f, 1, 2));
{ const p = new Pacer(); let s = 7, last = 0; const R = () => (s = (s * 16807) %% 2147483647) / 2147483647;
  const ev = []; for (let i = 0; i < 600; i++) { last = Math.max(last, i / 30 + R() * .1); ev.push([last, i / 30]); }
  let k = 0, miss = 0, n = 0, prev = -1, back = 0;
  for (let now = 0; now < 20; now += 1 / 60) {
    while (k < ev.length && ev[k][0] <= now) { p.arrived(ev[k][1], ev[k][0]); k++; }
    if (now < 3) continue; const w = p.target(now); if (w < prev) back++; prev = w; n++;
    if (k && ev[k - 1][1] < w - 1 / 30) miss++; }
  out.pace = { miss: miss / n, back, latency: p.latency }; }
{ let s = 1; const R = () => (s = (s * 16807) %% 2147483647) / 2147483647,
    N = () => Math.sqrt(-2 * Math.log(R())) * Math.cos(6.2832 * R());
  const W = 1280, H = 720, f = W / 2 / Math.tan(44 * Math.PI / 180); out.dens = [];
  for (const [Z, deg] of [[3.4, 30], [3.4, 45], [6, 45], [10, 50]]) for (const D of [1, 4]) {
    const p = deg * Math.PI / 180, c = Math.cos(p), q = Math.sin(p), P = [], g = 1 / Math.sqrt(D);
    const pr = (X, Y, z) => { const d = z - Z, zc = Y * c - d * q; return [W / 2 + f * X / zc, H / 2 + f * (-Y * q - d * c) / zc, zc]; };
    for (let Y = .3; Y < Math.min(25, Z * 4); Y += g) for (let X = -20; X < 20; X += g) {
      const x = X + N() * g * .15, y = Y + N() * g * .15, [u, v, z] = pr(x, y, 1.5); if (z < .4) continue;
      const a = f / z * Math.hypot(.23 * c, .19 * q) * (1 + N() * .1), b = f / z * .17;
      if (u < b || u > W - b || v < a || v > H - a || a < 7) continue;
      P.push({ x: u, y: v + a / 2, boxH: a, bbox: [u - b / 2, v - a / 2, b, a] }); }
    const A = new V.AutoPlane({ hfov: 88 }); for (let t = 0; t < 3; t += .4) A.update(P, W, H, t);
    const m = (F) => { const L = F.perPerson.map((x) => x.density).sort((a, b) => a - b); return L[L.length >> 1] / D; };
    const yy = Z / Math.tan(p) - .8, Q = [[-1.5, yy + 2], [1.5, yy + 2], [1.5, yy], [-1.5, yy]].map(([x, y]) => pr(x, y, 0).slice(0, 2));
    const G = V.GroundPlane.fromQuad(Q, 3, 2).setCamera(W, H);
    out.dens.push([m(V.densityField(P, .75, null, A, W, H)), m(V.densityField(P, .75, null, G, W, H)), G.cam ? G.cam.z / Z : 0, A.sol.d - deg]); } }
console.log(JSON.stringify(out));
"""


@pytest.mark.skipif(shutil.which("node") is None, reason="node 가 없다")
def test_browser_logic_in_node(tmp_path):
    u = [json.dumps((DOCS / f).as_uri()) for f in ("tracker.js", "live.js", "vision.js")]
    f = tmp_path / "t.mjs"
    f.write_text(NODE % tuple(u), encoding="utf-8")
    r = subprocess.run(["node", str(f)], capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stderr
    o = json.loads(r.stdout)
    assert o["counts"][4:] == [2] * 8 and o["between"] and o["ids"] == 2
    assert o["pan"]
    assert o["rec"] == [[1, True, 1.5, [1, 2, 3]], [2, False, 2.5, [9]]]
    assert o["codec"] == "avc1.64001f"
    assert o["pace"]["miss"] < 0.03 and o["pace"]["back"] == 0 and o["pace"]["latency"] < 0.25
    for auto, ground, height, deg in o["dens"]:
        assert 0.75 < auto < 1.25 and 0.75 < ground < 1.25
        assert 0.9 < height < 1.1 and abs(deg) <= 8

"""docs/broadcast.js — 방송 대기 · 시작 · 끊김 · 재접속, 폰 화면 자르기."""
import shutil
import subprocess
from pathlib import Path

import pytest

DOCS = Path(__file__).resolve().parent.parent / "docs"

JS = r"""
import assert from "node:assert";
import { Broadcast, cropRect, blackBars } from "%s";
const zz = (ms) => new Promise((r) => setTimeout(r, ms));

assert.deepEqual(cropRect(1320, 540), [190, 2, 956, 536]);
assert.deepEqual(cropRect(2640, 1080), [380, 4, 1912, 1072]);
assert.equal(cropRect(1280, 720), null);              // 모르는 비율은 그대로
const b = cropRect(1280, 720, true);                  // 16:9 에 담긴 폰 화면
assert.ok(b[1] > 95 && b[1] + b[3] < 625 && Math.abs(b[2] / b[3] - 956 / 536) < 0.02);
const pic = (f) => { const a = new Uint8Array(64 * 36 * 4);
  for (let y = 0; y < 36; y++) for (let x = 0; x < 64; x++) a.fill(f(y), (y * 64 + x) * 4, (y * 64 + x) * 4 + 4); return a; };
assert.equal(blackBars(pic((y) => (y < 5 || y >= 31 ? 0 : 120)), 64, 36), true);
assert.equal(blackBars(pic(() => 120), 64, 36), false);
assert.equal(blackBars(pic(() => 3), 64, 36), null);  // 밤이면 판단하지 않는다

let made = 0, frames = 0, push = null;
class Fake extends EventTarget {
  constructor() { super(); made++; this.connections = new Map(); }
  async connect() {}
  async disconnect() {}
  async view() {                                      // 방송이 늦게 와서 null 로 끝난 경우
    push = () => {
      const track = Object.assign(new EventTarget(), { kind: "video" });
      const pc = { getReceivers: () => [], getStats: async () => new Map([["v",
        { id: "v", type: "inbound-rtp", kind: "video", framesDecoded: frames += 20, bytesReceived: frames * 1000 }]]) };
      this.connections.set("u", { viewer: { pc } });
      this.dispatchEvent(Object.assign(new Event("track"), { detail: { track, uuid: "u" } }));
      return track;
    };
    return null;
  }
}
const seen = [];
const bc = new Broadcast({ sdk: async () => Fake, onState: (s) => seen.push(s) }).start();
await zz(200);
assert.deepEqual(seen, ["connecting", "waiting"]);
const t = push();
await zz(2300);
assert.equal(seen.at(-1), "live");
t.dispatchEvent(new Event("ended"));
await zz(3200);
assert.equal(made, 2);                                // 스스로 다시 붙는다
assert.equal(seen.at(-1), "lost");                    // 곧바로 '대기 중' 이라 하지 않는다
push();
await zz(2300);
assert.equal(seen.at(-1), "live");
assert.equal(bc.reconnects, 1);
bc.stop();
"""


@pytest.mark.skipif(not shutil.which("node"), reason="node 없음")
def test_broadcast():
    js = JS % (DOCS / "broadcast.js").as_uri()
    r = subprocess.run(["node", "--input-type=module", "-e", js],
                       capture_output=True, text=True, timeout=40)
    assert r.returncode == 0, r.stderr

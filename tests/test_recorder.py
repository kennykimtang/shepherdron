"""docs/recorder.js — 녹화 파일 형식 고르기, 이름, CSV 한 줄."""
import shutil
import subprocess
from pathlib import Path

import pytest

DOCS = Path(__file__).resolve().parent.parent / "docs"

JS = r"""
import assert from "node:assert";
import { pickMime, extOf, stamp, clock, csvRow, CSV_HEAD } from "%s";

assert.equal(pickMime((m) => m.startsWith("video/webm")), "video/webm;codecs=vp9");
assert.equal(pickMime((m) => m === "video/mp4"), "video/mp4");
assert.equal(pickMime(() => false), "");
assert.equal(extOf("video/mp4;codecs=avc1"), "mp4");
assert.equal(extOf("video/webm;codecs=vp9"), "webm");
assert.equal(stamp(new Date(2026, 11, 3, 9, 5, 7)), "20261203-090507");
assert.equal(clock(65), "01:05");
assert.equal(clock(3725), "1:02:05");
const d = new Date(Date.UTC(2026, 11, 3, 5, 0, 0));
const row = csvRow(d, 12.34, { count: 37, peak: 2.416, mean: 0.9, level: "약간 붐빔", fps: 29.6, mbps: 2.45, net: "live" });
assert.equal(row, "2026-12-03T05:00:00.000Z,12.3,37,2.42,0.90,약간 붐빔,30,2.5,live");
assert.equal(csvRow(d, 0, {}).split(",").length, CSV_HEAD.split(",").length);   // 값이 없어도 칸 수는 같다
assert.ok(csvRow(d, 0, { level: 'a,q' }).includes(String.fromCharCode(34) + 'a,q' + String.fromCharCode(34)));   // 쉼표가 든 값은 따옴표로 감싼다
console.log("ok");
"""


@pytest.mark.skipif(shutil.which("node") is None, reason="node 없음")
def test_recorder_helpers():
    js = JS % (DOCS / "recorder.js").as_uri()
    r = subprocess.run(["node", "--input-type=module", "-e", js], capture_output=True, text=True, timeout=30)
    assert r.returncode == 0, r.stderr
    assert r.stdout.strip() == "ok"

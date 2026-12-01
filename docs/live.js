/* 실시간 영상 재생기 — live/hub.py 가 흘리는 H.264 와 검출 결과를 받는다.
 *
 * 왜 부드러운가
 *   1. 카메라 원본 H.264 를 하드웨어로 푼다(WebCodecs). 재압축이 없다.
 *   2. 무선은 들쭉날쭉 도착한다. 도착 편차를 재서 딱 그만큼만 늦춰 두고(보통
 *      0.1~0.3 초) 찍힌 간격 그대로 튼다. 화면은 검출을 기다리지 않는다.
 *   3. 검출 결과는 찍힌 시각을 달고 온다. 늦춰 둔 사이에 도착하므로 그 장면에
 *      정확히 겹치고, 검출 사이는 추적기가 이어 준다.
 *
 * parse() 와 Pacer 는 브라우저 API 를 쓰지 않아 node 에서 검증한다.
 */
export const HELLO = 0, VIDEO = 1, DETS = 2;
const HEAD = 14, MAX_REC = 8 << 20;

export class Records {
  constructor() { this.buf = new Uint8Array(1 << 16); this.n = 0; }
  push(chunk) {
    if (this.n + chunk.length > this.buf.length) {
      const b = new Uint8Array(Math.max(this.buf.length * 2, this.n + chunk.length));
      b.set(this.buf.subarray(0, this.n)); this.buf = b;
    }
    this.buf.set(chunk, this.n); this.n += chunk.length;
    const out = [];
    let o = 0;
    const dv = new DataView(this.buf.buffer);
    while (this.n - o >= HEAD) {
      const len = dv.getUint32(o + 2);
      if (len > MAX_REC) throw new Error("줄기가 깨졌습니다");
      if (this.n - o < HEAD + len) break;
      out.push({ kind: this.buf[o], key: this.buf[o + 1] === 1, t: dv.getFloat64(o + 6),
                 body: this.buf.slice(o + HEAD, o + HEAD + len) });
      o += HEAD + len;
    }
    if (o) { this.buf.copyWithin(0, o, this.n); this.n -= o; }
    return out;
  }
}

/* 도착 편차를 보고 얼마나 늦춰 틀지 정한다. 시각은 모두 초. */
export class Pacer {
  constructor({ min = 0.05, max = 0.8 } = {}) { Object.assign(this, { min, max }); this.reset(); }
  reset() { this.s = []; this.delay = null; this.last = 0; }
  /* 찍힌 시각 pts 인 것이 now 에 쓸 수 있게 됐다 */
  arrived(pts, now) {
    this.s.push([now, now - pts]);
    while (this.s.length > 400 || (this.s.length > 8 && this.s[0][0] < now - 6)) this.s.shift();
  }
  /* 지금 틀어야 할 pts */
  target(now) {
    if (!this.s.length) return -Infinity;
    const d = this.s.map((x) => x[1]).sort((a, b) => a - b);
    const lo = d[0], hi = d[Math.min(d.length - 1, Math.floor(d.length * 0.97))];
    const want = lo + Math.min(this.max, Math.max(this.min, hi - lo + 0.02));
    if (this.delay == null || Math.abs(want - this.delay) > 1.2) this.delay = want;
    else {
      // 빨리 감거나 늦추는 게 눈에 띄지 않게 조금씩만 옮긴다
      const dt = Math.min(0.1, Math.max(0, now - this.last));
      const rate = want > this.delay ? 0.25 : 0.06;
      const step = Math.max(-rate * dt, Math.min(rate * dt, want - this.delay));
      this.delay += step;
    }
    this.last = now;
    return now - this.delay;
  }
  get latency() { return this.delay == null || !this.s.length ? 0 : this.delay - Math.min(...this.s.map((x) => x[1])); }
}

export function codecOf(u8) {
  for (let i = 0; i + 7 < u8.length; i++) {
    if (u8[i] === 0 && u8[i + 1] === 0 && u8[i + 2] === 1 && (u8[i + 3] & 31) === 7) {
      return "avc1." + [4, 5, 6].map((k) => u8[i + k].toString(16).padStart(2, "0")).join("");
    }
  }
  return null;
}

export const canDecode = () =>
  typeof VideoDecoder !== "undefined" && typeof EncodedVideoChunk !== "undefined";

export class LivePlayer {
  constructor({ video = true, onHello, onDets, url = "/live" } = {}) {
    Object.assign(this, { wantVideo: video, onHello, onDets, url });
    this.on = false;
    this.reset();
  }
  reset() {
    this.q = []; this.cur = null; this.curT = null;
    this.pace = new Pacer(); this.dec = null; this.codec = null; this.needKey = true;
    this.got = 0; this.shown = 0; this.late = 0; this.bytes = 0; this.lastAt = 0;
    this.reconnects = 0; this.broken = null; this.faults = 0; this.soft = false;
  }
  start() { this.on = true; this.lastAt = performance.now(); this.#run(); return this; }
  stop() {
    this.on = false; this.ctl?.abort();
    for (const f of this.q) f.close();
    this.q = []; this.cur?.close(); this.cur = null;
    try { this.dec?.close(); } catch (_) {}
    this.dec = null;
  }

  async #run() {
    while (this.on) {
      const ctl = this.ctl = new AbortController();
      let watch = null;
      try {
        const res = await fetch(`${this.url}?v=${this.wantVideo ? 1 : 0}`, { cache: "no-store", signal: ctl.signal });
        if (!res.ok || !res.body) { this.broken = res.status; throw new Error(`HTTP ${res.status}`); }
        this.broken = null;
        const rd = res.body.getReader(), rec = new Records();
        this.needKey = true;
        let beat = performance.now();
        watch = setInterval(() => { if (performance.now() - beat > 4000) ctl.abort(); }, 1000);
        while (this.on) {
          const { done, value } = await rd.read();
          if (done) break;
          beat = performance.now();
          this.bytes += value.length;
          const list = rec.push(value);
          const tail = list.length > 12;               // 처음 붙으며 밀린 것을 한꺼번에 받았다
          for (const r of list) this.#take(r, tail);
        }
      } catch (_) { /* 아래에서 다시 붙는다 */ }
      clearInterval(watch);
      if (!this.on) return;
      this.reconnects++;
      await new Promise((ok) => setTimeout(ok, 600));
    }
  }

  #take(r, tail) {
    if (r.kind === VIDEO) this.#decode(r, tail);
    else if (r.kind === DETS) {
      const o = JSON.parse(new TextDecoder().decode(r.body));
      if (!tail) this.pace.arrived(r.t, performance.now() / 1000);
      this.onDets?.(r.t, o);
    } else if (r.kind === HELLO) this.onHello?.(JSON.parse(new TextDecoder().decode(r.body)));
  }

  #decode(r, tail) {
    if (r.key) {
      const c = codecOf(r.body);
      if (c && (c !== this.codec || !this.dec || this.dec.state !== "configured")) this.#open(c);
      if (c) this.needKey = false;
    }
    if (this.needKey || !this.dec || this.dec.state !== "configured") return;
    if (this.dec.decodeQueueSize > 30) { this.needKey = true; this.late++; return; }
    this.fresh = tail ? null : r.t;
    try {
      this.dec.decode(new EncodedVideoChunk({ type: r.key ? "key" : "delta",
                                              timestamp: Math.round(r.t * 1e6), data: r.body }));
    } catch (_) { this.needKey = true; }
  }

  #open(codec) {
    try { this.dec?.close(); } catch (_) {}
    this.codec = codec;
    this.dec = new VideoDecoder({
      output: (f) => {
        const t = f.timestamp / 1e6, now = performance.now();
        this.got++; this.lastAt = now;
        if (this.fresh != null && t >= this.fresh - 0.5) this.pace.arrived(t, now / 1000);
        this.q.push(f);
        if (this.q.length > 45) { this.q.shift().close(); this.late++; }
      },
      // 하드웨어는 무선에서 조금만 깨져도 손을 놓는다. 소프트웨어는 그 자리만 뭉개고 간다
      error: () => { this.needKey = true; this.codec = null; if (++this.faults >= 2) this.soft = true; },
    });
    this.dec.configure({ codec, optimizeForLatency: true, hardwareAcceleration: this.soft ? "prefer-software" : "no-preference" });
  }

  /* 화면을 그릴 때마다 부른다. 지금 보여 줄 프레임(없으면 null). */
  frame(now = performance.now() / 1000) {
    const want = this.pace.target(now);
    let pick = -1;
    for (let i = 0; i < this.q.length && this.q[i].timestamp / 1e6 <= want; i++) pick = i;
    if (pick < 0 && !this.cur && this.q.length) pick = 0;
    if (pick >= 0) {
      for (let i = 0; i < pick; i++) { this.q[i].close(); this.late++; }
      this.cur?.close();
      this.cur = this.q[pick]; this.curT = this.cur.timestamp / 1e6;
      this.q.splice(0, pick + 1);
      this.shown++;
    }
    return this.cur;
  }
}

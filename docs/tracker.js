/* 머리 추적 — 프레임마다 따로 판정한 검출을 시간으로 잇는다.
 *
 * 무엇이 좋아지는가
 *   1. 잠깐 놓친 사람이 사라지지 않는다. 이미 보던 자리면 낮은 점수도 받아 주고
 *      (ByteTrack 방식), 그래도 없으면 coastS 동안 마지막 속도로 이어 준다.
 *   2. 한 장에만 튀어나온 오검출은 사람으로 세지 않는다.
 *   3. at(t) 가 검출과 검출 사이를 이어 주므로 박스가 영상 프레임률로 움직인다.
 *
 * 기체가 움직이면 화면 전체가 밀린다. 짝지은 머리들의 이동 중앙값으로 그 몫을
 * 먼저 빼고 나서 잇는다. 브라우저 API 를 쓰지 않으므로 node 에서 검증한다.
 */
export const BIRTH = 0.14;       // 새 사람으로 받는 점수
export const KEEP = 0.08;        // 이미 보던 사람이면 이 점수까지 받는다
export const TRUST = 0.14;       // 여러 장에 걸친 평균 점수가 이 이상이면 사람으로 치고
export const DOUBT = 0.10;       // 이 아래로 내려가야 거둔다. 둘을 벌려 두어야 깜빡이지 않는다
const SURE = 0.55;               // 이 이상이면 한 번만 봐도 사람으로 친다

export class HeadTracker {
  constructor({ coastS = 0.45, birth = BIRTH, keep = KEEP, trust = TRUST,
                doubt = DOUBT, minHits = 3 } = {}) {
    Object.assign(this, { coastS, birth, keep, trust, doubt, minHits });
    this.reset();
  }
  reset() { this.tr = []; this.t = null; this.id = 0; this.mx = 0; this.my = 0; }

  /* dets : [{ bbox:[x,y,w,h], score }] · t 초 */
  update(dets, t) {
    const dt = this.t == null ? 0 : t - this.t;
    if (dt < 0 || dt > 2) this.reset();
    this.t = t;
    const D = dets.filter((d) => d.score >= this.keep)
      .map((d) => ({ cx: d.bbox[0] + d.bbox[2] / 2, cy: d.bbox[1] + d.bbox[3] / 2,
                     w: d.bbox[2], h: d.bbox[3], s: d.score }));
    const P = this.tr;
    for (const k of P) {
      const e = Math.min(t - k.t, this.coastS);
      k.px = k.cx + k.vx * e; k.py = k.cy + k.vy * e;
    }
    const strong = D.filter((d) => d.s >= this.birth);
    const weak = D.filter((d) => d.s < this.birth);

    // 화면 전체 이동. 첫 짝은 넉넉히 짓고 중앙값만 쓴다.
    const free = new Set(P);
    const loose = this.#pair(P, strong, 1.6);
    if (loose.length >= 4) {
      const mx = med(loose.map(([k, d]) => d.cx - k.px)), my = med(loose.map(([k, d]) => d.cy - k.py));
      for (const k of P) { k.px += mx; k.py += my; }
      this.mx = dt > 0 ? mx / dt : 0; this.my = dt > 0 ? my / dt : 0;
    }
    const used = new Set();
    const take = (pairs) => {
      for (const [k, d] of pairs) {
        free.delete(k); used.add(d);
        const e = Math.max(1e-3, t - k.t), a = 0.75;
        k.q = [k.t, k.cx, k.cy, k.w, k.h];
        const nx = k.px + a * (d.cx - k.px), ny = k.py + a * (d.cy - k.py);
        k.vx += 0.5 * ((nx - k.cx) / e - k.vx); k.vy += 0.5 * ((ny - k.cy) / e - k.vy);
        k.cx = nx; k.cy = ny;
        k.w += 0.35 * (d.w - k.w); k.h += 0.35 * (d.h - k.h);
        k.s += 0.4 * (d.s - k.s); k.t = t; k.hits++; k.miss = 0;
      }
    };
    take(this.#pair([...free], strong, 0.9));
    take(this.#pair([...free], weak, 0.7));

    for (const d of strong) if (!used.has(d)) {
      this.tr.push({ id: ++this.id, cx: d.cx, cy: d.cy, w: d.w, h: d.h, s: d.s, t,
                     vx: this.mx, vy: this.my, hits: 1, miss: 0, born: t, q: null });
    }
    for (const k of free) { k.miss++; k.s *= 0.93; }     // 안 보인 동안 믿음이 조금씩 준다
    this.tr = this.tr.filter((k) => {
      const age = t - k.t;
      if (k.hits < 2) return age <= 0.25;                 // 한 번뿐이면 곧 버린다
      return age <= Math.min(this.coastS, 0.15 + 0.12 * k.hits);
    });
    this.#dedupe();
    for (const k of this.tr) {
      if (!k.on) k.on = k.hits >= this.minHits ? k.s >= this.trust : k.s >= SURE;
      else if (k.s < this.doubt) k.on = false;
    }
    return this;
  }

  /* 한 머리에 줄이 둘 붙으면 오래되고 확실한 쪽만 남긴다. */
  #dedupe() {
    const T = [...this.tr].sort((a, b) => a.cx - b.cx);
    for (const k of T) k.dup = false;
    for (let i = 0; i < T.length; i++) {
      for (let j = i + 1; j < T.length && T[j].cx - T[i].cx < Math.max(T[i].w, T[j].w); j++) {
        const a = T[i], b = T[j];
        const w = Math.min(a.cx + a.w / 2, b.cx + b.w / 2) - Math.max(a.cx - a.w / 2, b.cx - b.w / 2);
        const h = Math.min(a.cy + a.h / 2, b.cy + b.h / 2) - Math.max(a.cy - a.h / 2, b.cy - b.h / 2);
        if (w <= 0 || h <= 0 || w * h < 0.55 * Math.min(a.w * a.h, b.w * b.h)) continue;
        const va = a.s * Math.min(a.hits, 8) / (1 + a.miss), vb = b.s * Math.min(b.hits, 8) / (1 + b.miss);
        (va >= vb ? b : a).dup = true;
      }
    }
    this.tr = this.tr.filter((k) => !(k.dup && k.miss > 1));
  }

  #pair(P, D, reach) {
    const c = [];
    for (const k of P) for (const d of D) {
      const size = Math.max(k.h, k.w, 4), r = d.h / Math.max(1, k.h);
      if (r < 0.5 || r > 2) continue;
      const g = Math.hypot(d.cx - k.px, d.cy - k.py) / size;
      if (g < reach) c.push([g + 0.3 * Math.abs(Math.log(r)), k, d]);
    }
    c.sort((a, b) => a[0] - b[0]);
    const a = new Set(), b = new Set(), out = [];
    for (const [, k, d] of c) if (!a.has(k) && !b.has(d)) { a.add(k); b.add(d); out.push([k, d]); }
    return out;
  }

  /* t 시각의 사람들. 검출 사이는 잇고, 검출이 늦으면 속도로 조금 내다본다. */
  at(t = this.t) {
    const out = [];
    for (const k of this.tr) {
      if (k.dup || !k.on) continue;
      let cx, cy, w = k.w, h = k.h;
      if (k.q && t < k.t && k.t > k.q[0]) {
        const u = Math.max(0, (t - k.q[0]) / (k.t - k.q[0]));
        cx = k.q[1] + u * (k.cx - k.q[1]); cy = k.q[2] + u * (k.cy - k.q[2]);
        w = k.q[3] + u * (k.w - k.q[3]); h = k.q[4] + u * (k.h - k.q[4]);
      } else {
        const e = Math.min(Math.max(0, t - k.t), 0.35);
        cx = k.cx + k.vx * e; cy = k.cy + k.vy * e;
      }
      out.push({ id: k.id, score: k.s, x: cx, y: cy + h / 2, boxH: h,
                 bbox: [cx - w / 2, cy - h / 2, w, h] });
    }
    return out;
  }
}

function med(a) { a.sort((x, y) => x - y); return a[a.length >> 1]; }

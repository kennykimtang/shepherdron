/* 드론 방송 받기 — 폰이 인터넷으로 올린 영상을 WebRTC 로 받는다.
 *
 *   드론 → T10 → 폰(VDO.Ninja 앱 화면 공유) ──인터넷──> 이 페이지
 *
 * 보는 사람은 고를 것이 없다. 방송이 없으면 기다리고, 시작되면 저절로 붙고,
 * 끊기면 다시 붙는다. 이 파일은 DOM 을 쓰지 않으므로 node 에서 검증한다.
 *
 * id 는 폰 앱의 Stream ID 칸에 넣는 값과 글자까지 같아야 한다. 공개 저장소라
 * 비밀이 아니다 — 방송하지 않는 동안 남이 같은 이름으로 방송할 수 있다.
 */
export const STREAM = { id: "dronecam_k7m2q9", password: "", hfov: 88 };

const SDK_URL = "https://cdn.jsdelivr.net/npm/@vdoninja/sdk@1.6.2/vdoninja-sdk.min.js";
const SDK_SRI = "sha384-iXIABSAjT3iB+DUdaYjt8O02v1Qnggw0AevOH7rex+pKdKkhGEpgK18V796ri4Tf";

let sdkP = null;
export function loadSdk() {
  sdkP ||= new Promise((ok, no) => {
    const s = document.createElement("script");
    s.src = SDK_URL; s.integrity = SDK_SRI; s.crossOrigin = "anonymous";
    s.onload = () => (self.VDONinjaSDK ? ok(self.VDONinjaSDK) : no(new Error("SDK 없음")));
    s.onerror = () => { s.remove(); no(new Error("SDK 를 받지 못함")); };
    document.head.appendChild(s);
  }).catch((e) => { sdkP = null; throw e; });
  return sdkP;
}

/* 폰 화면에는 영상 양옆에 검은 띠가 있다. 영상 자리만 [x, y, w, h] (화소)로 돌려준다.
 * 화면 비율이 아는 것과 다르면 자르지 않는다 — 잘못 자르느니 통째로 보는 편이 낫다.
 * boxed 는 16:9 로 담겨 위아래에 검은 띠가 붙은 경우다(blackBars 로 잰다). */
const PHONE = 1320 / 540;
const AREA = [190 / 1320, 2 / 540, 956 / 1320, 536 / 540];
export function cropRect(w, h, boxed = false) {
  if (!w || !h) return null;
  let y0 = 0, hh = h;
  if (boxed && w / h < PHONE) { hh = w / PHONE; y0 = (h - hh) / 2; }
  if (Math.abs(w / hh / PHONE - 1) > 0.02) return null;
  return [AREA[0] * w, y0 + AREA[1] * hh, AREA[2] * w, AREA[3] * hh].map(Math.round);
}

/* 위아래 검은 띠가 있는가. rgba 는 w×h 로 줄인 화면.
 * 가운데까지 어두우면 그냥 어두운 장면이므로 띠로 보지 않는다(null = 모름). */
export function blackBars(rgba, w, h) {
  const bar = Math.floor(((h - w / PHONE) / 2) * 0.8);
  if (bar < 1) return false;
  let edge = 0, ne = 0, mid = 0, nm = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4, v = Math.max(rgba[i], rgba[i + 1], rgba[i + 2]);
      if (y < bar || y >= h - bar) { edge += v; ne++; }
      else { mid += v; nm++; }
    }
  }
  if (mid / nm < 30) return null;
  return edge / ne < 10;
}

/* 상태 : connecting → waiting(방송 없음) → live ⇄ lost */
export class Broadcast {
  constructor({ stream = STREAM, sdk = loadSdk, onState, onTrack, onStats,
                hidden = () => false, viewEveryMs = 20000, stallMs = 8000 } = {}) {
    Object.assign(this, { stream, sdk, onState, onTrack, onStats, hidden, viewEveryMs, stallMs });
    this.on = false; this.gen = 0; this.state = ""; this.vdo = null; this.reconnects = 0;
    this.wait = null; this.kick = null;
  }

  start() {
    if (!this.on) { this.on = true; this.#run(++this.gen); }
    return this;
  }

  stop() {
    this.on = false; this.gen++;
    this.kick?.();
    this.#close();
  }

  #set(s) { if (s !== this.state) { this.state = s; this.onState?.(s); } }

  #close() {
    const v = this.vdo; this.vdo = null;
    try { v?.disconnect?.()?.catch?.(() => {}); } catch (_) {}
  }

  #sleep(ms) {
    return new Promise((ok) => {
      const t = setTimeout(ok, ms);
      this.kick = () => { clearTimeout(t); ok(); };
    });
  }

  async #run(gen) {
    let fails = 0, was = false;
    const alive = () => this.on && gen === this.gen;
    while (alive()) {
      this.#set(was ? "lost" : "connecting");
      const r = await this.#session(alive).catch(() => "error");
      if (!alive()) return;
      if (this.state === "waiting") was = false;
      this.#close();
      if (r === "dropped") { was = true; fails = 0; this.reconnects++; }
      else { fails++; if (fails > 3) was = false; }
      // 여럿이 한꺼번에 다시 붙지 않게 조금씩 어긋나게 기다린다
      await this.#sleep(Math.min(15000, 1000 * 2 ** Math.min(fails, 4)) * (0.7 + Math.random() * 0.6));
    }
  }

  /* 접속 한 번. 영상이 왔다가 끊기면 "dropped", 신호 서버가 끊기면 "error". */
  async #session(alive) {
    const SDK = await this.sdk();
    if (!alive()) return "stopped";
    const vdo = new SDK({ salt: "vdo.ninja", password: this.stream.password || undefined,
                          maxReconnectAttempts: 0 });
    this.vdo = vdo;
    let pc = null, track = null, ended = false, closed = false, count = -1, bytes = 0, at = 0, seenAt = 0;
    vdo.addEventListener("track", (e) => {
      const t = e.detail?.track;
      if (!alive() || vdo !== this.vdo || t?.kind !== "video") return;
      pc = vdo.connections?.get?.(e.detail.uuid)?.viewer?.pc || pc;   // 늦게 온 방송은 view() 가 못 돌려준다
      track = t; ended = false; count = -1; seenAt = performance.now();
      t.addEventListener?.("ended", () => { if (t === track) ended = true; });
      this.onTrack?.(t);
    });
    vdo.addEventListener("disconnected", () => { closed = true; });
    await vdo.connect();

    const bornAt = performance.now();
    let askedAt = -Infinity, asking = false;
    const ask = async () => {
      asking = true; askedAt = performance.now();
      try { pc = (await vdo.view(this.stream.id, { audio: false, video: true, downloads: false })) || pc; }
      catch (_) { /* 아래에서 다시 청한다 */ }
      asking = false;
    };
    while (alive()) {
      const now = performance.now();
      if (!track) {
        if (closed) return "error";
        if (!asking && now - askedAt > this.viewEveryMs) ask();
        if (this.state !== "lost" || now - bornAt > 12000) this.#set("waiting");
      } else {
        if (ended) return "dropped";
        const s = pc && (await readStats(pc));
        if (!alive()) return "stopped";
        if (s) {
          if (s.frames > count) {
            const dt = at ? (now - at) / 1000 : 0;
            if (count >= 0 && dt > 0) {
              this.onStats?.({ fps: (s.frames - count) / dt, kbps: ((s.bytes - bytes) * 8) / 1000 / dt,
                               relay: s.relay, reconnects: this.reconnects });
            }
            if (count < 0) smooth(pc);
            count = s.frames; seenAt = now;
            if (count > 0) this.#set("live");
          }
          bytes = s.bytes; at = now;
        }
        if (this.hidden()) seenAt = now;             // 가려진 창은 풀지 않을 수 있다
        else if (now - seenAt > this.stallMs) return "dropped";
        else if (this.state === "live" && now - seenAt > 2500) this.#set("lost");
      }
      await this.#sleep(1000);
    }
    return "stopped";
  }
}

/* 조금 모았다 튼다. 무선이 잠깐 흔들려도 화면이 멈추지 않게 하는 값이다. */
function smooth(pc) {
  for (const r of pc.getReceivers?.() || []) {
    if (r.track?.kind === "video" && "jitterBufferTarget" in r) {
      try { r.jitterBufferTarget = 200; } catch (_) {}
    }
  }
}

async function readStats(pc) {
  const rep = await pc.getStats().catch(() => null);
  if (!rep) return null;
  let out = null, pair = null;
  const byId = new Map();
  rep.forEach((r) => {
    byId.set(r.id, r);
    if (r.type === "inbound-rtp" && r.kind === "video") out = { frames: r.framesDecoded || 0, bytes: r.bytesReceived || 0 };
    if (r.type === "candidate-pair" && r.nominated && r.state === "succeeded") pair = r;
  });
  if (out) {
    out.relay = [pair?.localCandidateId, pair?.remoteCandidateId]
      .some((id) => byId.get(id)?.candidateType === "relay");
  }
  return out;
}

/* 녹화 — 보는 사람의 브라우저에서 세 가지를 남긴다.
 *
 *   분석 화면  영상 + 박스 + 밀집도 색 + 아래 정보줄(시각·인원·밀집도·등급)
 *   원본 영상  폰이 보낸 그대로(받은 스트림을 다시 담는다)
 *   기록 CSV   1 초마다 인원수와 밀집도
 *
 * 메모리에 다 쌓으면 길게 찍을 때 탭이 죽는다. 그래서 segMin 분마다 끊어서
 * 바로 내려받고 새로 시작한다. 서버로는 아무것도 보내지 않는다.
 * 브라우저 API 를 쓰는 부분은 Recorder 뿐이고, 나머지는 node 에서 검증한다. */

export const SEG_MIN = 10;

export function pickMime(isOk) {
  for (const m of ["video/mp4;codecs=avc1.42E01F", "video/mp4",
                   "video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"]) {
    if (isOk(m)) return m;
  }
  return "";
}
export const extOf = (mime) => (mime.startsWith("video/mp4") ? "mp4" : "webm");

const pad = (n) => String(n).padStart(2, "0");
export function stamp(d) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
         `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
export function clock(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
  return (h ? `${h}:${pad(m)}` : pad(m)) + `:${pad(s)}`;
}

export const CSV_HEAD = "시각,경과초,인원,최고밀집도(명/㎡),평균밀집도(명/㎡),등급,수신fps,수신Mbps,연결";
export function csvRow(d, elapsed, s) {
  const f = (v, k) => (Number.isFinite(v) ? v.toFixed(k) : "");
  const esc = (v) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return [d.toISOString(), elapsed.toFixed(1), Number.isFinite(s.count) ? s.count : "",
          f(s.peak, 2), f(s.mean, 2), esc(s.level || ""), f(s.fps, 0), f(s.mbps, 1),
          esc(s.net || "")].join(",");
}

export class Recorder {
  /* view   : 분석 화면 캔버스
   * raw    : () => 지금 받는 MediaStream 이나 null
   * status : () => { count, peak, mean, level, levelColor, fps, mbps, net }
   * onTick : (경과초) => void — 버튼 시간 표시용 */
  constructor({ view, raw, status, onTick, segMin = SEG_MIN, fps = 30 }) {
    Object.assign(this, { view, raw, status, onTick, segMin, fps });
    this.on = false;
  }

  static supported() {
    return typeof MediaRecorder !== "undefined" &&
           typeof HTMLCanvasElement !== "undefined" && "captureStream" in HTMLCanvasElement.prototype;
  }

  start() {
    if (this.on) return;
    this.on = true;
    this.t0 = performance.now(); this.d0 = new Date();
    this.mime = pickMime((m) => MediaRecorder.isTypeSupported(m));
    this.cv = document.createElement("canvas");
    this.ctx = this.cv.getContext("2d");
    this.rows = [CSV_HEAD]; this.part = 0;
    this.#draw();
    this.#segment();
    this.timer = setInterval(() => this.#tick(), 1000);
    // 탭이 뒤로 가면 rAF 가 멈추므로 그림은 타이머로 그린다
    this.painter = setInterval(() => this.#draw(), 1000 / this.fps);
  }

  stop() {
    if (!this.on) return;
    this.on = false;
    clearInterval(this.timer); clearInterval(this.painter);
    this.#closeSegment(true);
  }

  elapsed() { return (performance.now() - this.t0) / 1000; }

  #segment() {
    this.part++;
    this.segAt = performance.now();
    const vs = this.cv.captureStream(this.fps);
    this.recs = [this.#rec(vs, "분석", 4_000_000)];
    const raw = this.raw?.();
    this.rawSrc = raw || null;
    if (raw && raw.getVideoTracks().some((t) => t.readyState === "live")) {
      this.recs.push(this.#rec(new MediaStream(raw.getVideoTracks()), "원본", 3_000_000));
    }
  }

  #rec(stream, kind, bps) {
    const opt = { videoBitsPerSecond: bps };
    if (this.mime) opt.mimeType = this.mime;
    const r = new MediaRecorder(stream, opt), chunks = [], part = this.part;
    r.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    r.onstop = () => {
      if (!chunks.length) return;
      const type = r.mimeType || this.mime || "video/webm";
      const name = this.#nameFor(kind, extOf(type), part);
      save(new Blob(chunks, { type }), name);
    };
    r.start(1000);
    return r;
  }

  #nameFor(kind, ext, part) {
    return `shepherdron-${stamp(this.d0)}-${kind}-${String(part).padStart(2, "0")}.${ext}`;
  }

  #closeSegment(final) {
    for (const r of this.recs || []) { try { if (r.state !== "inactive") r.stop(); } catch (_) {} }
    this.recs = [];
    if (final) {
      save(new Blob(["﻿" + this.rows.join("\n") + "\n"], { type: "text/csv" }),
           `shepherdron-${stamp(this.d0)}-기록.csv`);
    }
  }

  #tick() {
    const el = this.elapsed();
    this.rows.push(csvRow(new Date(), el, this.status() || {}));
    this.onTick?.(el);
    const raw = this.raw?.() || null;
    // 재접속으로 스트림이 바뀌었거나 구간 시간이 차면 파일을 끊고 새로 연다
    const segFull = performance.now() - this.segAt >= this.segMin * 60_000;
    if (segFull || raw !== this.rawSrc) { this.#closeSegment(false); this.#segment(); }
  }

  #draw() {
    const v = this.view, W = v.width || 1280, H = v.height || 720;
    const bar = Math.max(28, Math.round(H * 0.06)), cv = this.cv, c = this.ctx;
    if (cv.width !== W || cv.height !== H + bar) { cv.width = W; cv.height = H + bar; }
    c.fillStyle = "#000"; c.fillRect(0, 0, W, H + bar);
    if (v.width) c.drawImage(v, 0, 0);
    const s = this.status() || {}, fs = Math.round(bar * 0.5);
    c.fillStyle = "#0d1115"; c.fillRect(0, H, W, bar);
    c.font = `500 ${fs}px ui-monospace, Menlo, monospace`;
    c.textBaseline = "middle";
    const y = H + bar / 2, now = new Date();
    const parts = [
      [`${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`, "#e6eaee"],
      [`인원 ${Number.isFinite(s.count) ? s.count : "—"}명`, "#e6eaee"],
      [`최고 ${Number.isFinite(s.peak) ? s.peak.toFixed(1) : "—"} 명/㎡`, s.levelColor || "#e6eaee"],
      [s.level || "", s.levelColor || "#8c96a0"],
    ];
    let x = Math.round(bar * 0.4);
    for (const [t, col] of parts) {
      if (!t) continue;
      c.fillStyle = col; c.fillText(t, x, y);
      x += c.measureText(t).width + fs * 1.4;
    }
    c.fillStyle = "#e5484d"; c.textAlign = "right";
    c.fillText(`● REC ${clock(this.elapsed())}`, W - bar * 0.4, y);
    c.textAlign = "left";
  }
}

function save(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

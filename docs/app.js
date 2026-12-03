/* Shepherdron 웹 데모 — 카메라 · 검출 · 화면.
 * 판단 로직은 vision.js 에 있고, 그쪽은 노트북 파이썬 코드와 같은 수식을 쓴다.
 */
import * as V from "./vision.js";
import { Detector, modelCached } from "./detector.js";
import { MjpegSplitter, jpegSize } from "./mjpeg.js";
import { WorkerDetector } from "./detect-client.js";
import { HeadTracker, presetFromQuery } from "./tracker.js";
const DET = presetFromQuery(location.search);
/* 등급 = 가까이 붙은 무리의 평균 간격(m). [관심, 주의, 경계, 심각] 이 되는 간격.
 * 경계는 3명, 심각은 4명 이상 무리여야 한다. 시연용 — 공식 기준이 아니다.
 * ?gap=1.2,0.9,0.7,0.5 처럼 내림차순 네 개로 바꿀 수 있다. */
const GAPS = (() => {
  const g = (new URLSearchParams(location.search).get("gap") || "").split(",").map(Number);
  return g.length === 4 && g.every((v, i) => v > 0 && (!i || v < g[i - 1])) ? g : V.DEFAULT_GAPS;
})();
/* 밀집도 색과 추이 그래프의 눈금(명/㎡). 등급은 위 GAPS 로 정한다.
 * ?tiers=0.5,1,1.5,2 처럼 오름차순 네 개로 바꿀 수 있다. */
const TIERS = (() => {
  const t = (new URLSearchParams(location.search).get("tiers") || "").split(",").map(Number);
  return t.length === 4 && t.every((v, i) => v > 0 && (!i || v > t[i - 1])) ? t : [0.5, 1, 1.5, 2];
})();
import { LivePlayer, canDecode } from "./live.js";
import { Broadcast, STREAM, cropRect, blackBars } from "./broadcast.js";
import { Recorder, clock } from "./recorder.js";
import { hostDisplay, joinAsCamera, cameraUrl, drawQr, readCode } from "./link.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
/* 색은 CSS 토큰에서 읽는다. 캔버스가 라이트/다크 테마를 따라가게 하려는 것이다. */
const T = {};
function readTokens() {
  const cs = getComputedStyle(document.documentElement);
  const g = (k, f) => (cs.getPropertyValue(k).trim() || f);
  T.accent = g("--accent", "#2A6AB0");
  T.ink = g("--ink", "#1D2125");
  T.ink2 = g("--ink2", "#5A6169");
  T.ink3 = g("--ink3", "#8A9199");
  T.edge = g("--edge", "#E2E4E8");
  T.edge2 = g("--edge2", "#EDEEF1");
  T.card = g("--card", "#FFFFFF");
  T.soft = g("--accent-soft", "#EAF1F9");
  T.sunk = g("--sunk", "#FAFAFB");
  T.video = g("--video", "#121417");
}
const FONT = '"Pretendard Variable","Pretendard",system-ui,sans-serif';
readTokens();
matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", readTokens);

const S = {
  running: false, stream: null, model: null,
  heat: true, boxes: true, roi: null, areaM2: null, tiles: 1,
  hfov: 70, sigma: 0.75, tiers: TIERS,
  hot: new V.HotspotFilter(), hotPx: new V.HotspotFilter(), lastBearing: null,
  auto: new V.AutoPlane({ hfov: 70 }), track: new HeadTracker(DET), detQ: [], remote: false, detAt: 0,
  ground: new V.GroundPlane(), mem: new V.BearingMemory(), calib: null,
  sync: false, detReady: false,
  level: new V.LevelFilter(8),
  alert: new V.AlertDebouncer(15, 0.6, 0.25, 4),
  mission: new V.Mission(),
  peaks: [], counts: [], levels: [], active: [],
  log: [], lastMsn: "IDLE", lastLv: 0,
  fps: 0, lastT: 0, srcLabel: "대기", live: false, lastActive: false,
  det: null, link: null, every: 1, lastPeople: [], pairTimer: 0,
  view: null, dps: 0, rot: 0, phoneRot: null, rotManual: false,
};

/* ── 밀집도 컬러맵 (파이썬과 같은 정지점) ── */
/* 히트맵 램프는 등급 색(vision.js LEVELS)을 그대로 쓴다. 화면의 색과 범례가
 * 어긋나지 않아야 관객이 색을 읽을 수 있다. 0 = 1단계 경계, 1 = 마지막 경계. */
const STOPS = [
  [0.00, V.LEVELS[0].color], [0.25, V.LEVELS[1].color], [0.50, V.LEVELS[2].color],
  [0.75, V.LEVELS[3].color], [1.00, V.LEVELS[4].color], [1.50, "#7E2F29"],
];
const LUT_MAX = 1.5;
const hex = (c) => [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];
const LUT = (() => {
  const out = new Uint8Array(256 * 3), st = STOPS.map(([t, c]) => [t, hex(c)]);
  for (let i = 0; i < 256; i++) {
    const t = (i / 255) * LUT_MAX;
    let c = st[st.length - 1][1];
    for (let k = 0; k < st.length - 1; k++) {
      const [t0, c0] = st[k], [t1, c1] = st[k + 1];
      if (t >= t0 && t <= t1) {
        const f = t1 === t0 ? 0 : (t - t0) / (t1 - t0);
        c = [0, 1, 2].map((j) => Math.round(c0[j] + (c1[j] - c0[j]) * f));
        break;
      }
    }
    out[i * 3] = c[0]; out[i * 3 + 1] = c[1]; out[i * 3 + 2] = c[2];
  }
  return out;
})();

/* ── 카메라 ── */
async function listCams() {
  try {
    const devs = (await navigator.mediaDevices.enumerateDevices())
      .filter((d) => d.kind === "videoinput");
    const sel = $("camSel");
    sel.innerHTML = "";
    if (!devs.length) { sel.innerHTML = "<option>카메라 없음</option>"; return; }
    sel.hidden = devs.length < 2;
    devs.forEach((d, i) => {
      const o = document.createElement("option");
      o.value = d.deviceId;
      o.textContent = d.label || `카메라 ${i + 1}`;
      sel.appendChild(o);
    });
  } catch (_) { /* 권한 전에는 목록이 비어 있을 수 있다 */ }
}

const canDisplayShare = () =>
  !!navigator.mediaDevices?.getDisplayMedia &&
  !/Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

async function startScreenShare() {
  if (!canDisplayShare()) {
    return fail("이 브라우저는 화면 공유를 지원하지 않습니다. 폰 화면을 중계하려면 serve_web.py --camera 를 쓰세요.");
  }
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 24 } },
      audio: false,
    });
    stopSrc();
    S.stream = stream;
    const track = stream.getVideoTracks()[0];
    if (track) {
      track.contentHint = "detail";
      track.addEventListener("ended", () => {
        if (S.stream === stream) $("btnSource").click();
      });
    }
    const v = $("video");
    v.srcObject = stream; v.loop = false;
    await v.play();
    S.srcLabel = track?.label || "화면 공유";
    S.live = true;
    $("camName").textContent = S.srcLabel;
    begin();
  } catch (e) {
    if (e?.name === "NotAllowedError" || e?.name === "AbortError") return;
    fail(`화면 공유를 열지 못했습니다 (${e.name}).`);
  }
}

async function startCam() {
  if (!navigator.mediaDevices?.getUserMedia) {
    return fail("이 브라우저는 카메라를 지원하지 않습니다. 영상 파일을 열어 주세요.");
  }
  try {
    const id = $("camSel").value;
    const c = { width: { ideal: 1280 }, height: { ideal: 720 } };
    if (id) c.deviceId = { exact: id }; else c.facingMode = { ideal: "environment" };
    stopSrc();
    S.stream = await navigator.mediaDevices.getUserMedia({ video: c, audio: false });
    const v = $("video");
    v.srcObject = S.stream; v.loop = false;
    await v.play();
    await listCams();
    S.srcLabel = $("camSel").selectedOptions[0]?.textContent || "카메라";
    S.live = true;
    $("camName").textContent = S.srcLabel;
    begin();
  } catch (e) {
    fail(`카메라를 열지 못했습니다 (${e.name}). 다른 앱이 쓰고 있는지, ` +
         `주소가 https 인지 확인하세요. 영상 파일로도 시연할 수 있습니다.`);
  }
}

function openFile(f) {
  stopSrc();
  const v = $("video");
  v.srcObject = null; v.src = URL.createObjectURL(f); v.loop = true;
  // 아이폰 HEVC(.mov) 처럼 브라우저가 못 푸는 형식이면 조용히 멈추지 않고 알린다.
  const bad = () => fail(`이 영상은 이 브라우저에서 재생되지 않습니다 (${esc(f.name)}). ` +
    `아이폰 영상(HEVC)이면 MP4(H.264)로 바꿔서 여세요. 시연은 기체 카메라로 합니다.`);
  v.onerror = bad;
  v.play().catch((e) => { if (e?.name !== "AbortError") bad(); });
  S.srcLabel = f.name; S.live = false;
  $("camName").textContent = f.name;
  v.addEventListener("loadedmetadata",
    () => autoOrient(v.videoWidth, v.videoHeight, null), { once: true });
  begin();
}

/* <video> 를 비운다. src="" 를 넣으면 브라우저가 페이지 주소를 영상으로 읽으려다
 * 미디어 오류("aborted due to a corruption problem…")를 낸다. 속성을 지워야 한다. */
function clearVideo(v = $("video")) {
  v.onerror = null;
  v.pause?.();
  v.srcObject = null;
  v.removeAttribute("src");
  v.load();
}

function stopSrc() {
  if (S.stream) { S.stream.getTracks().forEach((t) => t.stop()); S.stream = null; }
  stopPi();
}

/* 무대 위 겹침을 막는다. 한 번에 하나만 뜬다. */
function stage(which, html) {
  for (const id of ["start", "pair", "msg"]) $(id).hidden = id !== which;
  if (which === "msg" && html) $("msg").innerHTML = html;
}

function fail(text) {
  stage("msg", `<b>시작하지 못했습니다</b><span>${text}</span>`);
}

/* 실행 중에만 보이는 조작 */
function showRunControls(on) {
  const ids = S.viewer ? ["btnHeat", "btnBox", "btnCamFull", "btnRec"] : ["btnDispatch", "vr1", "btnHeat", "btnBox",
                    "btnRot", "btnCamFull", "btnRec", "btnSync", "areaIn", "btnGround",
                    "gW", "gH", "tileSel", "everySel"];
  for (const id of ids) { const el = $(id); if (el) el.hidden = !on; }   // 예전 화면이 캐시돼 버튼이 없어도 멈추지 않는다
}

/* 검출기를 만든다. 되도록 워커에서 — 화면 스레드를 비워 두어야 영상이 안 끊긴다.
 * 워커를 못 띄우는 브라우저면 지금처럼 화면 스레드에서 돈다. */
async function makeDetector(onP) {
  if (typeof Worker !== "undefined" && typeof OffscreenCanvas !== "undefined") {
    try { return await new WorkerDetector().load(onP); }
    catch (e) { console.warn("검출 워커 실패 — 화면 스레드로 돌린다", e); }
  }
  return await new Detector().load(onP);
}

/* 모델은 페이지당 한 번만 올린다. 미리 올리던 중이면 그걸 기다린다. */
function ensureDet(note) {
  S.detNote = note || null;          // 진행 문구는 지금 보고 있는 쪽으로 보낸다
  if (!S.detP) {
    S.detP = makeDetector((t) => S.detNote?.(t))
      .then((d) => {
        S.det = d;
        addLog(`검출 준비 · 머리 검출 ${d.backend}` + (d.worker ? " · 별도 스레드" : " · 화면 스레드")
               + (d.cached ? " · 저장된 모델" : ""));
        return d;
      })
      .catch((e) => { S.detP = null; throw e; });
  }
  return S.detP;
}

async function begin() {
  S.track.reset(); S.auto.reset(); S.detQ = []; S.view = null;
  if (!S.det && !S.remote) {
    const cached = await modelCached();
    const sub = cached
      ? "저장해 둔 인식 모델을 불러옵니다."
      : "인식 모델을 처음 한 번만 내려받습니다 (약 11 MB). 다음부터는 바로 뜹니다.";
    const note = (t) => stage("msg", `<b>${t}</b><span>${sub}</span>`);
    note(cached ? "모델 불러오는 중" : "준비 중");
    try { await ensureDet(note); }
    catch (e) { return fail(`인식 모델을 준비하지 못했습니다. ${e.message}`); }
    finally { S.detNote = null; }
  }
  stage(null);
  showRunControls(true);
  $("tacEmpty").hidden = true; $("tacCv").hidden = false;
  $("msnEmpty").hidden = true;
  if (!S.running) {
    S.running = true; drawLoop(); detectLoop();
  }
}

/* ── 드론 방송 (공개 페이지) ──
 * 링크를 연 사람은 고를 것도 누를 것도 없다. 영상을 먼저 띄우고 검출은 준비되는
 * 대로 붙인다. 검출을 못 돌리는 기기에서도 영상은 나온다. */
const NET = { on: false, link: null, state: "", vt: 0, cbAt: 0, rx: null, boxed: null, boxAt: 0, note: "" };

function netName() {
  $("camName").textContent = "드론 카메라" + (NET.note ? ` · ${NET.note}` : "");
}

function netBlank() {                              // 옛 숫자를 지금 값처럼 두지 않는다
  for (const id of ["rCount", "rArea", "rDens", "rPeak"]) $(id).textContent = "—";
  $("lvTxt").textContent = "—"; $("lvTxt").style.color = "";
  [...$("lvBar").children].forEach((el) => { el.style.background = T.edge; });
  S.view = null; S.detReady = false; S.lastPeople = []; S.lastActive = false;
  S.track.reset(); S.auto.reset(); S.mem.reset();
}

/* 모델은 방송이 있을 때만 새로 받는다(11 MB). 저장돼 있으면 미리 올려 둔다. */
function netDetector() {
  if (S.det) return;
  ensureDet((t) => { NET.note = t; netName(); })
    .then(() => { NET.note = ""; netName(); })
    .catch((e) => { NET.note = "이 기기에서는 인원 분석을 할 수 없습니다"; netName(); addLog(`검출 준비 실패 · ${e.message}`); })
    .finally(() => { S.detNote = null; });
}

function netCrop(v) {
  const w = v.videoWidth, h = v.videoHeight, now = performance.now();
  const key = `${w}x${h}`;
  if (NET.boxKey !== key) { NET.boxKey = key; NET.boxed = null; NET.boxAt = 0; }
  if (NET.boxed === null && w > h && now - NET.boxAt > 500) {
    NET.boxAt = now;
    const bw = 64, bh = Math.max(8, Math.round((64 * h) / w));
    const c = Object.assign(document.createElement("canvas"), { width: bw, height: bh });
    const g = c.getContext("2d", { willReadFrequently: true });
    g.drawImage(v, 0, 0, bw, bh);
    NET.boxed = blackBars(g.getImageData(0, 0, bw, bh).data, bw, bh);
  }
  return cropRect(w, h, NET.boxed === true);
}

const NET_MSG = {
  connecting: ["드론 영상에 연결하는 중", "잠시만 기다려 주세요."],
  waiting: ["방송 대기 중", "드론이 촬영을 시작하면 이 화면에 자동으로 나옵니다."],
  lost: ["영상이 잠시 끊겼습니다", "자동으로 다시 연결하고 있습니다."],
};
function netState(st) {
  const was = NET.state; NET.state = st;
  if (st === "live") {
    NET.vt = performance.now() / 1000;
    stage(null); showRunControls(true);
    $("tacEmpty").hidden = true; $("tacCv").hidden = false;
    if (was !== "live") addLog(was === "lost" ? "영상 복구" : "드론 영상 시작", T.accent);
    netDetector();
    if (!S.running) { S.running = true; drawLoop(); detectLoop(); }
    return;
  }
  if (was === "live") { addLog("영상 끊김"); netBlank(); }
  const [a, b] = NET_MSG[st];
  stage("msg", `<b>${a}</b><span>${b}</span>`);
}

function netTrack(track) {
  const v = $("video");
  v.removeAttribute("src"); v.loop = false; v.muted = true;
  v.srcObject = new MediaStream([track]);
  NET.cbAt = 0; NET.boxed = null; NET.boxKey = "";
  // 재생을 막는 기기(아이폰 절전 모드 등)는 한 번 눌러야 한다
  v.play().catch((e) => {
    if (e?.name !== "NotAllowedError") return;
    stage("msg", "<b>화면을 누르면 재생됩니다</b><span>이 기기가 자동 재생을 막고 있습니다.</span>");
    $("stage").addEventListener("click", () => v.play().then(() => NET.state === "live" && stage(null)).catch(() => {}), { once: true });
  });
  if (v.requestVideoFrameCallback && !NET.rvfc) {
    NET.rvfc = true;
    const tick = () => { NET.vt = performance.now() / 1000; NET.cbAt = performance.now(); v.requestVideoFrameCallback(tick); };
    v.requestVideoFrameCallback(tick);
  }
}

function startNet() {
  S.viewer = true; NET.on = true; S.live = true;
  S.srcLabel = "드론 카메라";
  S.hfov = STREAM.hfov; S.auto.hfov = STREAM.hfov;
  document.body.classList.add("viewer");
  netBlank(); netName();
  modelCached().then((c) => c && netDetector()).catch(() => {});
  // ?id=폰앱에보이는ID 로 열면 그 방송을 받는다. 앱에서 ID 를 못 맞췄을 때 쓴다.
  const q = new URLSearchParams(location.search), qid = (q.get("id") || "").trim();
  const stream = /^[A-Za-z0-9_-]{1,64}$/.test(qid) ? { ...STREAM, id: qid, password: q.get("pw") || "" } : STREAM;
  NET.link = new Broadcast({ stream, onState: netState, onTrack: netTrack, hidden: () => document.hidden,
                             onStats: (s) => { NET.rx = s; } }).start();
}

/* ── 로그 ── */
function addLog(text, color) {
  const d = new Date();
  const t = [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, "0")).join(":");
  S.log.unshift({ t, text, color: color || T.ink3 });
  if (S.log.length > 40) S.log.pop();
  $("logRt").textContent = `${S.log.length}건`;
  $("logEmpty").hidden = true;
  $("logList").innerHTML = S.log.map((e) =>
    `<div class="e"><time>${e.t}</time>` +
    `<span class="dot" style="background:${e.color}"></span>` +
    `<span class="x">${esc(e.text)}</span></div>`).join("");
}

/* ── 루프 ──
 * 그리기와 검출을 분리한다. 한 루프에서 await 로 묶으면 검출이 느린 만큼
 * 영상도 멈춰 버린다. 검출은 되는 대로 돌리고, 화면은 마지막 결과를 쓴다.
 */
let panelAt = 0, drawnT = null;
function drawLoop() {
  const ms = performance.now(), now = ms / 1000;
  if (PI.live?.wantVideo) {                        // 찍힌 간격대로 틀 장면을 고른다
    const f = PI.live.frame(now);
    if (f) { PI.frame = f; PI.lastAt = PI.live.lastAt; }
  }
  const v = FS();
  if (S.running && fready(v) && fw(v)) {
    const vt = shownTime(now);                     // 지금 화면에 뜨는 장면이 찍힌 시각
    const fresh = vt !== drawnT;
    if (S.remote) feedDets(vt);
    if (fresh) {
      if (S.lastT) S.fps = S.fps * 0.9 + (1 / Math.max(1e-3, now - S.lastT)) * 0.1;
      S.lastT = now; drawnT = vt;
      // 맥이 검출하고 돌릴 것도 없으면 옮겨 그릴 이유가 없다
      const src = S.remote && S.rot % 360 === 0 ? v : uprightFrame(v);
      const people = S.detReady ? S.track.at(vt) : [];
      const hold = S.sync && !S.remote && S.detReady;
      const shown = hold ? showCv : src;
      drawView(shown, fw(shown), fh(shown), hold ? S.lastPeople : people, S.view?.roi || null);
    }
    if (S.view && ms - panelAt > 125) {            // 숫자와 지도는 초당 8번이면 충분하다
      panelAt = ms;
      drawTac(S.view.pic); drawTrend(); writePanels(S.view.roi, S.view.pic);
    }
  }
  requestAnimationFrame(drawLoop);
}

function shownTime(now) {
  // 새 장면이 왔을 때만 그린다. 알림을 주지 않는 브라우저면 매번 그린다
  if (NET.on) return performance.now() - NET.cbAt < 700 ? NET.vt : NET.state === "live" ? now : NET.vt;
  if (PI.live?.wantVideo && PI.on) return PI.live.curT ?? now;
  if (PI.on) return PI.lastAt / 1000;
  return now;
}

/* 서버 검출을 화면 시각에 맞춰 추적기에 넣는다. 하나 앞선 것까지 넣어야 사이를 이을 수 있다. */
function feedDets(vt) {
  if (!PI.live.wantVideo) vt = Infinity;           // 영상과 시계가 달라 온 대로 쓴다
  while (S.detQ.length && (S.track.t == null || S.track.t < vt)) {
    const { t, o } = S.detQ.shift();
    const preds = o.d.map(([x, y, w, h, score]) => ({ bbox: [x, y, w, h], score }));
    S.srcW = o.w; S.srcH = o.h;
    S.track.update(turn(preds, o.w, o.h), t);
    S.detReady = true;
    const now = performance.now() / 1000;
    S.dps = S.detAt ? S.dps * 0.9 + 0.1 / Math.max(1e-3, now - S.detAt) : 0;
    S.detAt = now;
    if (now - (S.anaAt || 0) > 0.12) {
      S.anaAt = now;
      S.lastPeople = S.track.at(t);
      const swap = S.rot % 180 !== 0;
      analyse(swap ? o.h : o.w, swap ? o.w : o.h, now);
    }
  }
}

/* 서버는 카메라 원본 방향으로 검출한다. 화면을 돌려 보고 있으면 좌표도 돌린다. */
function turn(preds, W, H) {
  const r = ((S.rot % 360) + 360) % 360;
  if (!r) return preds;
  return preds.map(({ bbox: [x, y, w, h], score }) => ({ score, bbox:
    r === 90 ? [H - y - h, x, h, w] : r === 180 ? [W - x - w, H - y - h, w, h] : [y, W - x - w, h, w] }));
}

async function detectLoop() {
  while (S.running) {
    if (S.remote) { await sleep(300); continue; }
    const v = FS();
    if (!S.det || !fready(v) || !fw(v) || !srcCv.width) { await sleep(60); continue; }
    const t0 = performance.now(), vt = shownTime(t0 / 1000);
    if (S.track.t === vt) { await sleep(8); continue; }       // 같은 장면을 두 번 보지 않는다
    if (detCv.width !== srcCv.width || detCv.height !== srcCv.height) {
      detCv.width = srcCv.width; detCv.height = srcCv.height;
    }
    detCtx.drawImage(srcCv, 0, 0);
    try {
      const epoch = NET.state;
      const preds = await S.det.detect(detCv, { tiles: S.tiles, conf: DET.keep, iouThr: 0.5 });
      if (NET.on && (epoch !== "live" || NET.state !== "live")) continue;   // 끊긴 장면의 결과는 버린다
      S.track.update(preds, vt);
      S.lastPeople = S.track.at(vt);
    } catch (_) { await sleep(120); continue; }
    const dt = (performance.now() - t0) / 1000;
    S.dps = S.dps ? S.dps * 0.8 + (1 / Math.max(1e-3, dt)) * 0.2 : 1 / dt;

    analyse(detCv.width, detCv.height, performance.now() / 1000);
    if (S.sync) {
      if (showCv.width !== detCv.width || showCv.height !== detCv.height) {
        showCv.width = detCv.width; showCv.height = detCv.height;
      }
      showCtx.drawImage(detCv, 0, 0);
    }
    S.detReady = true;
    // 초당 8번이면 충분하다. 추적기가 사이를 이으므로 더 돌려 봐야 뜨거워지기만 한다
    const rest = Math.max(0, 1000 / 8 - dt * 1000, S.viewer && dt > 0.25 ? dt * 500 : 0) + (S.every - 1) * 33;
    await sleep(rest);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* 검출 결과 한 벌에 대한 판단. 화면 그리기와 분리돼 있다. */
function analyse(W, H, now) {
  const people = S.lastPeople;
  // 촬영 구역의 실제 면적을 넣어 두면 픽셀당 미터를 바로 역산한다. 머리 박스
  // 크기로 추정하는 것보다 정확해서, 값이 있으면 그쪽을 쓴다.
  const mPerPx = S.areaM2 ? Math.sqrt(S.areaM2 / V.polygonAreaPx(S.roi, W, H)) : null;
  // 지면 보정이 있으면 그걸 가장 먼저 쓴다. 비스듬히 내려다본 화면에서
  // 축척 하나로 퉁치면 가까운 쪽이 실제보다 한산하게 나온다.
  // 보정이 없으면 머리 크기의 원근에서 카메라 각도와 높이를 풀어 쓴다.
  S.auto.update(people, W, H, now);
  if (S.auto.ok) S.auto.rescale(S.roi || [[0, 0], [W - 1, 0], [W - 1, H - 1], [0, H - 1]], S.areaM2);
  const gp = S.ground.ok ? S.ground : S.auto.ok ? S.auto : null;
  const field = V.densityField(people, S.sigma, gp ? null : mPerPx, gp, W, H);
  const roi = V.analyzeRoi(field, S.roi, W, H,
                           { tiers: S.tiers, areaM2: S.areaM2, ground: gp });
  // 등급은 사람 사이 간격으로 정한다(시연용). 밀집도 숫자와 색은 그대로 둔다.
  const sp = V.spacingLevel(people, { mPerPx, ground: gp, gaps: GAPS });
  roi.level = sp.level; roi.gap = sp.gap;
  if (sp.center) roi.peakPoint = sp.center;
  roi.level = S.level.update(roi.level);
  // 화면 표시도 같은 이유로 걸러 준다. 단위가 픽셀이라 문턱을 화면폭에 맞춘다.
  S.hotPx.deadbandM = W * 0.012; S.hotPx.jumpM = W * 0.06;
  roi.peakPoint = S.hotPx.update(roi.peakPoint, now);
  const pic = V.buildPicture(people, W, S.sigma, S.hfov,
    { mPerPx, prevBearing: S.lastBearing, ground: gp, memory: S.mem, t: now });
  S.lastBearing = pic.evacuation ? pic.evacuation.bearing : null;
  // 목표는 걸러서 쓴다. 검출이 한둘 바뀔 때마다 그대로 따라가면 기체가 떤다.
  pic.hotspot = S.hot.update(pic.hotspot, now);

  const active = S.alert.update(roi.level >= 3, now);
  // 공개 화면은 보기만 한다. 모의 임무를 실제 기체 상태처럼 보이면 안 된다
  if (!S.viewer) S.mission.update(active && !S.lastActive, active, roi.count, pic.hotspot, now);
  S.lastActive = active;

  push(S.peaks, roi.peakDensity); push(S.counts, roi.count);
  push(S.levels, roi.level); push(S.active, S.mission.state !== "IDLE");

  if (roi.level !== S.lastLv) {
    const L = V.levelInfo(roi.level);
    addLog(`${V.levelTag(roi.level)} · 국부 최대 ${roi.peakDensity.toFixed(1)} 명/㎡`,
           L.color);
    S.lastLv = roi.level;
  }
  if (S.mission.state !== S.lastMsn) {
    addLog(`임무 ${V.MISSION[S.mission.state]} · ${S.mission.reason}`, T.accent);
    S.lastMsn = S.mission.state;
  }
  S.link?.report?.({ n: roi.count, peak: +roi.peakDensity.toFixed(2),
                     lv: V.levelTag(roi.level), msn: V.MISSION[S.mission.state] });
  S.mPerPx = gp ? null : mPerPx; S.gp = gp;
  S.heatNew = true;
  S.view = { roi, pic, field, people };
}

const push = (a, v) => { a.push(v); if (a.length > 240) a.shift(); };

/* ── 지면 보정 ──
 * 바닥 직사각형의 네 모서리를 찍고 실제 치수를 넣으면 원근이 풀린다.
 * 찍는 순서는 좌상 → 우상 → 우하 → 좌하. 파이썬판 calibrate_ground.py 와 같다. */
const CALIB_LABEL = ["좌상", "우상", "우하", "좌하"];

function drawCalib(ctx, W) {
  const pts = S.calib ? S.calib.pts : (S.ground.ok ? S.ground.quad : null);
  if (!pts || !pts.length) return;
  const live = !!S.calib;
  const r = Math.max(4, W / 180), lw = Math.max(2, W / 500);
  ctx.save();
  ctx.strokeStyle = live ? T.accent : T.ink3;
  ctx.lineWidth = lw;
  ctx.setLineDash(live ? [lw * 3, lw * 2] : []);
  ctx.beginPath();
  pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  if (pts.length === 4) ctx.closePath();
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = live ? T.accent : T.ink3;
  pts.forEach(([x, y]) => { ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fill(); });
  ctx.restore();
}

function calibClick(e) {
  if (!S.calib) return;
  const cv = $("view"), b = cv.getBoundingClientRect();
  if (!b.width || !b.height) return;
  S.calib.pts.push([(e.clientX - b.left) * (cv.width / b.width),
                    (e.clientY - b.top) * (cv.height / b.height)]);
  if (S.calib.pts.length < 4) { calibHint(); return; }
  const w = parseFloat($("gW").value), h = parseFloat($("gH").value);
  if (!(w > 0) || !(h > 0)) {
    addLog("가로와 세로를 미터로 넣어 주세요", T.warn || T.accent);
    S.calib.pts.pop(); calibHint(); return;
  }
  const gp = V.GroundPlane.fromQuad(S.calib.pts, w, h).setCamera($("view").width, $("view").height);
  if (!gp.ok) {
    addLog("네 점이 사각형을 이루지 않습니다. 다시 찍어 주세요", T.warn || T.accent);
    S.calib.pts = []; calibHint(); return;
  }
  gp.quad = S.calib.pts;
  S.ground = gp; S.calib = null; S.mem.reset();
  $("btnGround").setAttribute("aria-pressed", "false");
  addLog(`지면 보정 완료 · ${w}×${h} m = ${(w * h).toFixed(0)} ㎡`, T.accent);
  calibHint();
}

function calibHint() {
  const el = $("calibHint");
  if (!el) return;
  if (S.calib) {
    el.hidden = false;
    el.textContent = `바닥 사각형 ${CALIB_LABEL[S.calib.pts.length]} 모서리를 클릭하세요`;
  } else el.hidden = true;
}

/* ── 영상 방향 ──
 * 폰 카메라는 센서 방향 그대로 보내고, 그 방향 정보는 WebRTC 를 타고 넘어오지
 * 않는다. 그래서 폰을 가로로 들어도 세로 영상이 도착한다. 받는 쪽에서 세워
 * 놓은 뒤 검출과 표시 모두 이 캔버스를 쓴다.
 */
/* 검출에 넘긴 바로 그 프레임을 떠 둔다. 영상은 초당 30장 흐르는데 검출은
 * 그보다 느려서, 살아 있는 영상 위에 결과를 그리면 박스가 한두 프레임 전
 * 머리 자리에 찍힌다. 사람이 움직이면 눈에 띄게 어긋난다.
 *
 * 버퍼가 둘인 이유. detCv 는 지금 추론에 들어가 있는 프레임이고, showCv 는
 * 화면에 떠 있는 결과와 짝이 맞는 프레임이다. 하나로 돌리면 다음 추론이
 * 시작되는 순간 그림이 새 프레임으로 바뀌는데 박스는 아직 이전 것이라,
 * 추론이 도는 내내 다시 어긋난다. 추론이 끝나고 판단까지 마친 뒤에 옮긴다. */
const detCv = document.createElement("canvas");
const detCtx = detCv.getContext("2d");
const showCv = document.createElement("canvas");
const showCtx = showCv.getContext("2d");
const srcCv = document.createElement("canvas");
const srcCtx = srcCv.getContext("2d");

/* 세로 영상이 오면 가로로 세운다.
 *
 * 폰 각도(screen.orientation.angle)만 믿으면 안 된다. 화면 회전 잠금이 켜져
 * 있으면 폰을 가로로 들어도 각도가 0 그대로다. 그래서 '영상이 세로 모양이면
 * 돌린다' 를 기본으로 하고, 각도는 방향(좌/우)을 고르는 데만 쓴다.
 * 사용자가 r 을 누르면 그 뒤로는 자동 판정이 끼어들지 않는다.
 */
function autoOrient(vw, vh, phoneAngle) {
  if (S.rotManual || !vw || !vh) return;
  const next = vh > vw ? (phoneAngle === 90 ? 270 : 90) : 0;
  if (next === S.rot) return;
  S.rot = next;
  syncRotBtn();
  if (next) {
    addLog(`세로 영상이라 ${next}° 돌렸습니다. 방향이 반대면 r 을 누르세요`);
  }
}

/* ── 프레임 소스 ──
 * 보통은 <video> 다. 기체 카메라는 MJPEG 라 <video> 로 못 받고 <img> 로 받는다.
 * 둘은 크기와 준비 상태를 묻는 속성 이름이 다르므로 여기서 한 겹 덮는다.
 * drawImage 는 양쪽을 그대로 받으므로 그리는 쪽은 바꿀 게 없다.
 */
function FS() { return PI.on ? PI.frame : $("video"); }
function fw(e) { return e ? (e.displayWidth || e.videoWidth || e.naturalWidth || e.width || 0) : 0; }
function fh(e) { return e ? (e.displayHeight || e.videoHeight || e.naturalHeight || e.height || 0) : 0; }
function fready(e) {
  if (!e) return false;
  // 기체 영상은 1.5 초 넘게 새 프레임이 없으면 '준비 안 됨' 으로 본다.
  // 멈춘 화면으로 검출을 계속 돌리면 임무 판단이 옛 장면에 묶인다.
  if (NET.on) return NET.state === "live" && e.readyState >= 2;
  return PI.on ? performance.now() - PI.lastAt < 1500 : e.readyState >= 2;
}

function uprightFrame(v) {
  const cut = NET.on ? netCrop(v) : null;             // 폰 화면에서 영상 자리만
  const vw = cut ? cut[2] : fw(v), vh = cut ? cut[3] : fh(v);
  const rot = ((S.rot % 360) + 360) % 360;
  const swap = rot === 90 || rot === 270;
  const w = swap ? vh : vw, h = swap ? vw : vh;
  if (srcCv.width !== w || srcCv.height !== h) { srcCv.width = w; srcCv.height = h; }
  srcCtx.save();
  srcCtx.translate(w / 2, h / 2);
  srcCtx.rotate((rot * Math.PI) / 180);
  if (cut) srcCtx.drawImage(v, cut[0], cut[1], vw, vh, -vw / 2, -vh / 2, vw, vh);
  else srcCtx.drawImage(v, -vw / 2, -vh / 2);
  srcCtx.restore();
  return srcCv;
}

/* ── 영상 + 히트맵 ── */
const heatCv = document.createElement("canvas");
function drawView(v, W, H, people, roi) {
  const cv = $("view"), ctx = cv.getContext("2d");
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
  ctx.drawImage(v, 0, 0, W, H);

  if (S.heat && people.length && (S.heatNew || !heatCv.width)) {
    S.heatNew = false;
    const ref = S.tiers[S.tiers.length - 1];
    const { heat, fw, fh } = V.densityRaster(people, S.sigma, W, H, 160, S.mPerPx, S.gp);
    if (heatCv.width !== fw || heatCv.height !== fh) { heatCv.width = fw; heatCv.height = fh; }
    const hx = heatCv.getContext("2d"), img = hx.createImageData(fw, fh);
    for (let i = 0; i < heat.length; i++) {
      const n = Math.min(heat[i] / ref, LUT_MAX);
      const k = Math.round((n / LUT_MAX) * 255) * 3;
      const a = Math.pow(Math.max(0, Math.min(1, (heat[i] - 0.02 * ref) / (0.45 * ref))), 0.85);
      img.data[i * 4] = LUT[k]; img.data[i * 4 + 1] = LUT[k + 1];
      img.data[i * 4 + 2] = LUT[k + 2]; img.data[i * 4 + 3] = Math.round(a * 0.78 * 255);
    }
    hx.putImageData(img, 0, 0);
    S.heatOk = true;
  }
  if (S.heat && people.length && S.heatOk) {
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(heatCv, 0, 0, W, H);
  }

  drawCalib(ctx, W);
  if (!roi) { $("camInfo").textContent = `${W}×${H}`; return; }
  if (roi.polygon?.length >= 3 && S.roi) {
    ctx.strokeStyle = T.ink3; ctx.lineWidth = Math.max(2, W / 640);
    ctx.beginPath();
    roi.polygon.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath(); ctx.stroke();
  }
  if (S.boxes) {
    // 어떤 영상 위에서도 보이도록 어두운 테두리를 깔고 그 위에 밝은 선을 얹는다.
    // 등급 색(회색-파랑-금색-주황-빨강)과 겹치지 않게 흰색을 쓴다.
    const lw = Math.max(2, W / 500);
    ctx.lineJoin = "round";
    ctx.strokeStyle = "rgba(0,0,0,.72)"; ctx.lineWidth = lw * 2.2;
    for (const p of people) ctx.strokeRect(p.bbox[0], p.bbox[1], p.bbox[2], p.bbox[3]);
    ctx.strokeStyle = "#FFFFFF"; ctx.lineWidth = lw;
    for (const p of people) ctx.strokeRect(p.bbox[0], p.bbox[1], p.bbox[2], p.bbox[3]);
    // 모서리를 강조색으로 찍어 사람 단위가 눈에 바로 들어오게 한다
    const tick = Math.max(7, W / 64);
    ctx.strokeStyle = T.accent; ctx.lineWidth = lw * 1.6;
    for (const [bx, by, bw, bh] of people.map((p) => p.bbox)) {
      for (const [cx, cy, sx, sy] of [[bx, by, 1, 1], [bx + bw, by, -1, 1],
                                      [bx, by + bh, 1, -1], [bx + bw, by + bh, -1, -1]]) {
        ctx.beginPath();
        ctx.moveTo(cx + sx * tick, cy); ctx.lineTo(cx, cy);
        ctx.lineTo(cx, cy + sy * tick); ctx.stroke();
      }
    }
    // 발목점 — 밀집도 계산이 쓰는 바로 그 지점
    for (const p of people) {
      ctx.beginPath(); ctx.arc(p.x, p.y, Math.max(3, W / 320), 0, 7);
      ctx.fillStyle = "#FFFFFF"; ctx.fill();
      ctx.strokeStyle = "rgba(0,0,0,.72)"; ctx.lineWidth = Math.max(1, W / 900); ctx.stroke();
    }
  }
  if (roi.peakPoint && roi.level >= 3) {
    const [tx, ty] = roi.peakPoint, r = W / 24;
    ctx.strokeStyle = T.accent; ctx.lineWidth = Math.max(2, W / 550);
    ctx.beginPath(); ctx.arc(tx, ty, r, 0, 7); ctx.stroke();
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      ctx.beginPath(); ctx.moveTo(tx + dx * r * 0.45, ty + dy * r * 0.45);
      ctx.lineTo(tx + dx * r * 1.7, ty + dy * r * 1.7); ctx.stroke();
    }
  }
  // 영상 내 표기
  const fs = Math.max(13, W / 46);
  ctx.font = `700 ${fs}px ${FONT}`;
  ctx.fillStyle = "rgba(0,0,0,.45)"; ctx.fillRect(10, 10, fs * 7.2, fs * 2.5);
  ctx.fillStyle = "#fff"; ctx.textBaseline = "top";
  ctx.fillText(`TOTAL ${roi.count}`, 18, 16);
  const L = V.levelInfo(roi.level);
  ctx.font = `600 ${fs * 0.78}px ${FONT}`;
  ctx.fillStyle = L.color; ctx.fillText(V.levelTag(roi.level), 18, 18 + fs * 1.25);
  const v0 = FS();
  const raw = fw(v0) ? `${fw(v0)}×${fh(v0)}` : "";
  const shown = `${W}×${H}`;
  $("camInfo").textContent =
    (raw && raw !== shown ? `${raw} → ${shown}` : shown)
    + ` · 화면 ${S.fps.toFixed(0)}fps`
    + (PI.on && PI.live?.wantVideo
      ? ` · 지연 ${(PI.live.pace.latency * 1000).toFixed(0)}ms · 재접속 ${PI.live.reconnects}`
      : NET.rx ? ` · 수신 ${NET.rx.fps.toFixed(0)}fps ${(NET.rx.kbps / 1000).toFixed(1)}Mbps${NET.rx.relay ? " 중계" : ""} · 재접속 ${NET.rx.reconnects}`
      : PI.on ? ` · 수신 ${PI.fps.toFixed(0)}fps · 재접속 ${PI.reconnects}` : "")
    + ` · 검출 ${(S.dps || 0).toFixed(1)}/s`
    + (S.remote ? " · 맥" : S.det ? ` · ${S.det.backend}` : "")
    + (S.ground.ok ? " · 지면보정" : S.auto.ok ? ` · 자동보정 ${S.auto.sol.d}° ${S.auto.sol.hh.toFixed(1)}m` : "");
}

/* ── 전술 지도 ── */
function drawTac(pic) {
  const cv = $("tacCv"), box = cv.parentElement.getBoundingClientRect();
  const w = Math.max(240, Math.floor(box.width)), h = Math.round(w * 0.88);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (cv.width !== w * dpr) { cv.width = w * dpr; cv.height = h * dpr; cv.style.height = h + "px"; }
  const g = cv.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = T.card; g.fillRect(0, 0, w, h);

  const D = S.mission;
  let need = 8;
  if (pic.people.length) {
    const rs = pic.people.map((p) => Math.hypot(p.right, p.forward)).sort((a, b) => a - b);
    need = Math.max(need, rs[Math.floor(0.85 * (rs.length - 1))] * 1.25);
    if (pic.hotspot) need = Math.max(need, Math.hypot(...pic.hotspot) * 1.35);
  }
  need = Math.max(need, Math.hypot(...D.pos) * 1.2);
  const step = [1, 2, 5, 10, 20].find((s) => need / s <= 5) || 20;
  const rmax = step * Math.ceil(need / step);
  $("tacRt").textContent = `RING ${step}m · HFOV ${S.hfov}°`;

  const ox = w / 2, oy = h - 30;
  const ppm = Math.min((oy - 16) / rmax, (w / 2) / (rmax * 0.9));
  const P = (r, f) => [ox + r * ppm, oy - f * ppm];

  const half = (S.hfov / 2) * Math.PI / 180, far = rmax * 1.2;
  g.fillStyle = T.sunk; g.beginPath(); g.moveTo(...P(0, 0));
  g.lineTo(...P(-far * Math.sin(half), far * Math.cos(half)));
  g.lineTo(...P(far * Math.sin(half), far * Math.cos(half)));
  g.closePath(); g.fill();

  g.strokeStyle = T.edge; g.lineWidth = 1;
  for (let r = step; r <= rmax + 1e-6; r += step) {
    g.beginPath(); g.arc(ox, oy, r * ppm, Math.PI, 2 * Math.PI); g.stroke();
    g.fillStyle = T.ink3; g.font = `11px ${FONT}`; g.textAlign = "right";
    const [lx, ly] = P(-r * Math.sin(half) - 0.1, r * Math.cos(half));
    g.fillText(`${r}m`, lx - 4, ly + 4);
  }
  g.textAlign = "left";

  for (const p of pic.people) {
    const lv = V.levelOf(p.density, S.tiers);
    const [x, y] = P(p.right, p.forward);
    g.fillStyle = V.levelInfo(lv).color;
    g.beginPath(); g.arc(x, y, 3.5, 0, 7); g.fill();
  }
  if (pic.hotspot) {
    const [hx2, hy2] = P(...pic.hotspot);
    const lv = V.levelOf(pic.hotspotDensity, S.tiers);
    g.strokeStyle = V.levelInfo(lv).color;
    for (const [rr, lw] of [[0.75, 2], [1.5, 1]]) {
      g.lineWidth = lw; g.beginPath(); g.arc(hx2, hy2, rr * ppm, 0, 7); g.stroke();
    }
    const ev = pic.evacuation;
    if (ev && lv >= 2) {
      const [ex, ey] = P(...ev.point);
      const d = Math.max(1, Math.hypot(ex - hx2, ey - hy2));
      const ux = (ex - hx2) / d, uy = (ey - hy2) / d;
      const a0 = 1.5 * ppm + 6, a1 = a0 + Math.max(40, 2.2 * ppm);
      g.strokeStyle = T.accent; g.lineWidth = 3.5; g.beginPath();
      g.moveTo(hx2 + ux * a0, hy2 + uy * a0); g.lineTo(hx2 + ux * a1, hy2 + uy * a1); g.stroke();
      const ang = Math.atan2(uy, ux);
      for (const s of [1, -1]) {
        const b = ang + Math.PI + s * 0.45;
        g.beginPath(); g.moveTo(hx2 + ux * a1, hy2 + uy * a1);
        g.lineTo(hx2 + ux * a1 + 13 * Math.cos(b), hy2 + uy * a1 + 13 * Math.sin(b)); g.stroke();
      }
      g.fillStyle = T.accent; g.font = `600 13px ${FONT}`;
      g.textAlign = ux >= -0.2 ? "left" : "right";
      g.fillText(`유도 ${ev.name}`, hx2 + ux * (a1 + 12), hy2 + uy * (a1 + 12) + 4);
      g.textAlign = "left";
    }
  }
  // 이륙 지점 · 기체
  const [h0x, h0y] = P(0, 0);
  g.strokeStyle = T.ink3; g.lineWidth = 1;
  g.beginPath(); g.arc(h0x, h0y, 8, 0, 7); g.stroke();
  g.fillStyle = T.ink3; g.font = `11px ${FONT}`; g.textAlign = "center";
  g.fillText("H", h0x, h0y + 3.5); g.fillText("CAM · 이륙점", h0x, h0y + 20);
  g.textAlign = "left";

  if (D.trail.length > 1) {
    g.strokeStyle = T.accent; g.globalAlpha = 0.35; g.lineWidth = 1.5; g.beginPath();
    D.trail.forEach(([r, f], i) => { const [x, y] = P(r, f); i ? g.lineTo(x, y) : g.moveTo(x, y); });
    g.stroke(); g.globalAlpha = 1;
  }
  if (D.flying) {
    const [dx, dy] = P(...D.pos);
    if (D.state === "NAVIGATING" && D.goal) {
      const [gx, gy] = P(...D.goal);
      g.strokeStyle = T.accent; g.setLineDash([7, 5]); g.lineWidth = 2;
      g.beginPath(); g.moveTo(dx, dy); g.lineTo(gx, gy); g.stroke(); g.setLineDash([]);
    }
    const a = (D.heading * Math.PI) / 180;
    g.strokeStyle = T.accent; g.lineWidth = 2;
    for (let k = 0; k < 4; k++) {
      const an = a + (45 + 90 * k) * Math.PI / 180;
      const ex = dx + 10 * Math.sin(an), ey = dy - 10 * Math.cos(an);
      g.beginPath(); g.moveTo(dx, dy); g.lineTo(ex, ey); g.stroke();
      g.lineWidth = 1; g.beginPath(); g.arc(ex, ey, 4.5, 0, 7); g.stroke(); g.lineWidth = 2;
    }
    g.beginPath(); g.moveTo(dx, dy);
    g.lineTo(dx + 15 * Math.sin(a), dy - 15 * Math.cos(a)); g.stroke();
    g.fillStyle = T.accent; g.font = `11px ${FONT}`;
    g.fillText(`${D.alt.toFixed(1)}m`, dx + 16, dy - 12);
  }
}

/* ── 추이 ── */
function drawTrend() {
  const cv = $("trendCv"), w = Math.floor(cv.getBoundingClientRect().width);
  const h = Math.floor(cv.getBoundingClientRect().height) || 72;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (cv.width !== w * dpr || cv.height !== h * dpr) {
    cv.width = w * dpr; cv.height = h * dpr;
  }
  const g = cv.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  $("trendRt").textContent = `${S.peaks.length}F`;
  const n = S.peaks.length; if (n < 2) return;
  const x1 = 34, x2 = w - 10, y1 = 8, y2 = h - 14;
  const top = S.tiers[S.tiers.length - 1] * 1.5;
  const X = (i) => x1 + (i / (n - 1)) * (x2 - x1);
  const Y = (v) => y2 - Math.min(v, top) / top * (y2 - y1);

  g.setLineDash([3, 4]); g.lineWidth = 1;
  S.tiers.forEach((t, i) => {
    g.strokeStyle = V.levelInfo(i + 1).color;
    g.beginPath(); g.moveTo(x1, Y(t)); g.lineTo(x2, Y(t)); g.stroke();
    g.fillStyle = V.levelInfo(i + 1).color; g.font = `11px ${FONT}`;
    g.textAlign = "right"; g.fillText(String(t), x1 - 5, Y(t) + 3.5);
  });
  g.setLineDash([]); g.textAlign = "left";
  g.strokeStyle = T.edge; g.beginPath(); g.moveTo(x1, y2); g.lineTo(x2, y2); g.stroke();
  for (let i = 0; i < n - 1; i++) {
    if (S.active[i]) { g.fillStyle = T.accent; g.fillRect(X(i), y2 + 3, Math.max(2, X(i + 1) - X(i)), 4); }
  }
  for (let i = 0; i < n - 1; i++) {
    g.strokeStyle = V.levelInfo(S.levels[i + 1]).color; g.lineWidth = 2;
    g.beginPath(); g.moveTo(X(i), Y(S.peaks[i])); g.lineTo(X(i + 1), Y(S.peaks[i + 1])); g.stroke();
  }
}

/* ── 패널 ── */
function writePanels(roi, pic) {
  $("rCount").textContent = roi.count;
  $("rArea").textContent = roi.areaM2 ? Math.round(roi.areaM2) : "—";
  $("rDens").textContent = roi.areaM2 ? roi.density.toFixed(2) : "—";
  $("rPeak").textContent = roi.peakDensity.toFixed(2);
  // 면적을 넣지 않았으면 머리 크기로 어림한 값이다. 비스듬히 본 화면에서는
  // 안쪽 깊이가 눌려 보여 실제보다 좁게 나오고, 그만큼 밀도가 높게 찍힌다.
  $("estFlag").hidden = !roi.areaEstimated;
  const L = V.levelInfo(roi.level);
  $("lvTxt").textContent = V.levelTag(roi.level); $("lvTxt").style.color = L.color;
  [...$("lvBar").children].forEach((el, i) => {
    el.style.background = i <= roi.level ? V.levelInfo(i).color : T.edge;
  });

  const D = S.mission;
  $("msnRt").textContent = `DONE ${D.completed}`;
  $("track").innerHTML = V.TRACK.map((k, i) => {
    const cur = V.TRACK.indexOf(D.state);
    const cls = k === D.state ? "on" : (i < cur && cur > 0 ? "done" : "");
    return `<div class="${cls}">${V.MISSION[k]}</div>`;
  }).join("");

  const rows = [["사유", D.reason, false, false]];
  if (D.state !== "IDLE" && D.goal) {
    rows.push(["지령",
      `FWD ${(D.goal[1] - D.pos[1]).toFixed(1).padStart(5)}m  RGT ${(D.goal[0] - D.pos[0]).toFixed(1).padStart(5)}m`,
      true, true]);
  } else rows.push(["지령", "—", true, false]);
  const ev = pic.evacuation;
  rows.push(ev && pic.hotspotDensity >= S.tiers[1]
    ? ["유도", `${ev.name} → ${ev.density.toFixed(1)} 명/㎡ 구역`, false, true]
    : ["유도", "—", true, false]);
  rows.push(["기체", `ALT ${D.alt.toFixed(1)}m  BAT ${Math.max(0, 100 - Math.floor(D.completed * 4))}%`, true, false]);
  rows.push(["구조물", D.payload, false, D.payload.startsWith("전개")]);
  $("msnRows").innerHTML = rows.map(([k, v, mono, hi]) =>
    `<div class="r"><b>${k}</b><span class="${mono ? "mono " : ""}${hi ? "hi" : ""}">${esc(v)}</span></div>`).join("");

}

/* ── 조작 ── */
setInterval(() => {
  const d = new Date();
  $("clock").textContent = [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, "0")).join(":");
}, 500);

function startPhoneLink() {
  stopSrc(); S.link?.stop?.();
  stage("pair");
  $("pairState").className = "";
  $("pairState").textContent = "코드 만드는 중";
  // 신호 서버가 조용하면 사용자가 영문을 알 수 있어야 한다
  clearTimeout(S.pairTimer);
  S.pairTimer = setTimeout(() => {
    if ($("code").textContent.includes("·")) {
      $("pairState").className = "err";
      $("pairState").textContent =
        "신호 서버에 닿지 못했습니다. 인터넷을 확인하고 다시 눌러 주세요.";
    }
  }, 12000);
  S.link = hostDisplay({
    onCode(code) {
      const url = cameraUrl(code);
      $("code").textContent = code;
      $("camUrl").textContent = url;
      $("qr").innerHTML = "";
      drawQr($("qr"), url);
      $("pairState").textContent = "폰을 기다리는 중";
      clearTimeout(S.pairTimer);
    },
    onStats(d) {
      if (!d || typeof d !== "object" || typeof d.rot !== "number") return;
      S.phoneRot = d.rot;
      autoOrient(d.w, d.h, d.rot);
    },
    onState(st, detail) {
      const el = $("pairState");
      el.className = st === "error" ? "err" : "";
      if (st === "waiting") el.textContent = "폰을 기다리는 중";
      else if (st === "live") el.textContent = "연결됨";
      else if (st === "error") el.textContent = detail;
    },
    async onStream(stream) {
      const v = $("video");
      v.removeAttribute("src"); v.srcObject = stream; v.loop = false;
      await v.play().catch(() => {});
      S.srcLabel = "폰 카메라"; S.live = true;
      $("camName").textContent = "폰 카메라";
      const check = () => autoOrient(v.videoWidth, v.videoHeight, S.phoneRot);
      v.addEventListener("loadedmetadata", check);
      v.addEventListener("resize", check);
      setTimeout(check, 900);
      addLog("폰 카메라가 붙었습니다", T.accent);
      begin();
    },
  });
}

$("view").addEventListener("click", calibClick);
$("btnGround").onclick = () => {
  if (S.calib) { S.calib = null; }
  else if (S.ground.ok) { S.ground = new V.GroundPlane(); S.mem.reset(); addLog("지면 보정 해제", T.ink3); }
  else S.calib = { pts: [] };
  $("btnGround").setAttribute("aria-pressed", String(!!S.calib || S.ground.ok));
  calibHint();
};

$("btnPhone").onclick = startPhoneLink;
$("btnScreen").hidden = !canDisplayShare();
$("btnScreen").onclick = startScreenShare;
$("btnStart").onclick = startCam;
function syncRotBtn() {
  $("btnRot").textContent = S.rot ? `회전 ${S.rot}°` : "회전";
  $("btnRot").setAttribute("aria-pressed", String(!!S.rot));
}
$("btnRot").onclick = () => {
  S.rot = (S.rot + 90) % 360;
  S.rotManual = true;            // 사용자가 정했으면 자동 판정은 물러난다
  syncRotBtn();
};

$("btnSource").onclick = () => {
  stopSrc(); S.link?.stop?.(); S.link = null;
  clearVideo();
  S.running = false; S.lastPeople = []; S.view = null; S.dps = 0;
  S.rot = 0; S.phoneRot = null; S.rotManual = false; syncRotBtn();
  showRunControls(false);
  $("tacEmpty").hidden = false; $("tacCv").hidden = true;
  $("msnEmpty").hidden = false;
  $("camName").textContent = "카메라"; $("camInfo").textContent = "";
  stage("start");
};
$("btnCopyUrl").onclick = async () => {
  const t = $("camUrl").textContent;
  try { await navigator.clipboard.writeText(t); $("btnCopyUrl").textContent = "복사됨"; }
  catch (_) { $("btnCopyUrl").textContent = "직접 복사"; }
  setTimeout(() => ($("btnCopyUrl").textContent = "복사"), 1600);
};
/* ── 기체 카메라 (MJPEG) ──
 * 이 프로젝트의 영상 소스는 기체 카메라 하나다.
 *
 * 영상 서버가 서빙한 페이지(scripts/serve_web.py)에서만 직접 받는다. GitHub
 * Pages 는 https 라 브라우저가 http 영상을 혼합 콘텐츠로 막는다. 그래서 Pages
 * 에서 이 버튼을 누르면 기체 주소로 넘어간다. 주소 이동은 막히지 않는다.
 *
 * <img src=mjpg> 를 쓰지 않는 이유
 *   브라우저가 받은 프레임을 전부 디코딩하고, 멈춰도 알려 주지 않는다.
 *   스트림을 직접 읽으면 밀릴 때 옛 프레임을 버리고 최신 한 장만 디코딩하며,
 *   끊기면 다시 붙고, 실제 수신 fps 를 잴 수 있다.
 */
/* 영상 서버 주소. 예전엔 actuator.local:8080 이 박혀 있었지만 영상 소스가
 * 지상 노트북으로 옮겨가면서 고정 호스트명이 의미를 잃었다. ?pi=호스트:포트 로
 * 주거나, 처음 한 번 물어보고 브라우저에 기억시킨다. */
const PI_HOST_KEY = "shepherdron.videoHost";

function piHost() {
  const q = new URLSearchParams(location.search).get("pi");
  if (q) { try { localStorage.setItem(PI_HOST_KEY, q); } catch (_) {} return q; }
  try { return localStorage.getItem(PI_HOST_KEY) || ""; } catch (_) { return ""; }
}
const PI = { on: false, gen: 0, ctl: null, frame: null, lastAt: 0, connAt: 0, stale: false,
             got: 0, dropped: 0, reconnects: 0, fps: 0, t0: 0, n0: 0 };

/* 기체가 서빙한 페이지인가. GitHub Pages 의 404 는 HTML 이라 여기서 걸러진다. */
const piServed = fetch("/api/state", { cache: "no-store" })
  .then((r) => r.ok && (r.headers.get("content-type") || "").includes("json"))
  .catch(() => false);

function piShow(bmp, gen) {
  if (gen !== PI.gen) { bmp.close(); return; }
  const old = PI.frame; PI.frame = bmp; old?.close?.();   // GPU 메모리를 바로 돌려준다
  const t = performance.now();
  PI.lastAt = t; PI.got++;
  if (!PI.t0) { PI.t0 = t; PI.n0 = PI.got; }
  else if (t - PI.t0 >= 1000) {
    PI.fps = ((PI.got - PI.n0) * 1000) / (t - PI.t0);
    PI.t0 = t; PI.n0 = PI.got;
  }
}

/* 폰 화면을 통째로 보내면 검은 띠와 조작 단추가 같이 온다. 영상 자리만 잘라서 푼다.
 * 여기서 자르면 맥은 중계만 하면 되고, 검출도 영상 화소만 본다. */
function piBitmap(jpeg) {
  const blob = new Blob([jpeg], { type: "image/jpeg" });
  const z = PI.crop && jpegSize(jpeg);
  if (!z || (PI.cropAspect && Math.abs(z[0] / z[1] / PI.cropAspect - 1) > 0.02)) return createImageBitmap(blob);
  const [x, y, w, h] = PI.crop;
  return createImageBitmap(blob, Math.round(x * z[0]), Math.round(y * z[1]),
                           Math.round(w * z[0]), Math.round(h * z[1]));
}

async function piStream(gen) {
  // 디코딩은 한 번에 하나. 그동안 온 프레임은 최신 한 장만 남긴다.
  let busy = false, next = null;
  const decode = async (jpeg) => {
    busy = true;
    while (jpeg) {
      try { piShow(await piBitmap(jpeg), gen); }
      catch (_) { PI.dropped++; }
      jpeg = next; next = null;
    }
    busy = false;
  };
  const offer = (jpeg) => {
    if (!busy) { decode(jpeg); return; }
    if (next) PI.dropped++;
    next = jpeg;
  };

  while (PI.on && gen === PI.gen) {
    const ctl = new AbortController();
    PI.ctl = ctl; PI.connAt = performance.now();  // lastAt(마지막 프레임)은 건드리지 않는다
    try {
      const res = await fetch(`/camera.mjpg?t=${Date.now()}`,
                              { cache: "no-store", signal: ctl.signal });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const rd = res.body.getReader();
      const sp = new MjpegSplitter();
      while (PI.on && gen === PI.gen) {
        const { done, value } = await rd.read();
        if (done) break;
        const { frame, skipped } = sp.push(value);
        if (frame) { PI.dropped += skipped; offer(frame); }
      }
    } catch (_) { /* 끊김 · 감시자가 끊음 — 아래에서 다시 붙는다 */ }
    if (!PI.on || gen !== PI.gen) return;
    PI.reconnects++;
    await sleep(700);
  }
}

/* 감시자 : 3 초간 새 프레임이 없으면 연결을 끊고 다시 붙는다.
 * 1.5 초부터는 화면에 끊겼다고 알린다. 멈춘 화면을 정상처럼 보이면 안 된다. */
setInterval(() => {
  if (!PI.on) return;
  const now = performance.now();
  const idle = now - PI.lastAt;                     // 마지막 프레임 이후
  if (PI.live?.wantVideo) PI.lastAt = PI.live.lastAt;
  if (now - Math.max(PI.lastAt, PI.connAt) > 3000 && PI.ctl) PI.ctl.abort();
  const stale = S.running && idle > 1500;
  if (stale && !PI.stale) {
    PI.stale = true;
    stage("msg", `<b>기체 영상이 끊겼습니다</b>` +
      `<span>다시 붙는 중입니다. 기체 전원과 Wi-Fi(같은 핫스팟)를 확인하세요.</span>`);
  } else if (!stale && PI.stale) {
    PI.stale = false;
    stage(null);
    addLog(`기체 영상 복구 · 재접속 ${PI.live?.reconnects ?? PI.reconnects}회`);
  }
}, 500);

function stopPi() {
  if (!PI.on && !PI.frame) return;
  PI.on = false; PI.gen++; PI.stale = false;
  if (PI.live) { PI.live.stop(); PI.live = null; PI.frame = null; }
  S.remote = false;
  PI.ctl?.abort(); PI.ctl = null;
  PI.frame?.close?.(); PI.frame = null;
}

async function startPiCam() {
  if (!(await piServed)) {                  // Pages 등에서는 영상 서버로 보낸다
    let h = piHost();
    if (!h) {
      h = prompt("영상 서버 주소를 입력하세요 (예: 192.168.0.10:8080)\n" +
                 "노트북에서 scripts/serve_web.py (--t10 또는 --camera) 를 띄운 주소입니다.", "");
      if (!h) return;
      h = h.trim();
      try { localStorage.setItem(PI_HOST_KEY, h); } catch (_) {}
    }
    location.href = `http://${h.replace(/^https?:\/\//, "").replace(/\/+$/, "")}/`;
    return;
  }
  stopSrc(); S.link?.stop?.(); S.link = null;
  if (await startLive()) return;
  Object.assign(PI, { on: true, gen: PI.gen + 1, frame: null, lastAt: performance.now(), connAt: 0,
                      got: 0, dropped: 0, reconnects: 0, fps: 0, t0: 0, n0: 0 });
  piStream(PI.gen);
  S.srcLabel = "기체 카메라"; S.live = true;
  $("camName").textContent = "기체 카메라";
  begin();
}
/* 새 전송(/live). 서버가 검출까지 하면 모델도 추론도 필요 없다.
 * WebCodecs 가 없거나 http 로 연 화면이면 영상은 MJPEG, 검출 결과만 /live 로 받는다. */
async function startLive() {
  const st = await fetch("/api/state", { cache: "no-store" }).then((r) => r.json()).catch(() => null);
  PI.crop = Array.isArray(st?.crop) ? st.crop : null;
  PI.cropAspect = st?.cropAspect || 0;
  if (st?.hfov) { S.hfov = st.hfov; S.auto.hfov = st.hfov; }
  if (!st?.live) return false;
  const video = canDecode();
  S.remote = !!st.detect; S.hfov = st.hfov || S.hfov; S.auto.hfov = S.hfov;
  Object.assign(PI, { on: true, gen: PI.gen + 1, frame: null, lastAt: performance.now(), connAt: performance.now(),
                      got: 0, dropped: 0, reconnects: 0, fps: 0, t0: 0, n0: 0 });
  if (video || S.remote) {
    PI.live = new LivePlayer({ video, onDets: (t, o) => {
      S.detQ.push({ t, o });
      if (S.detQ.length > 120) S.detQ.shift();
    } }).start();
  }
  if (!video) piStream(PI.gen);
  S.srcLabel = "기체 카메라"; S.live = true;
  $("camName").textContent = "기체 카메라";
  addLog(video ? "H.264 직접 재생" : "MJPEG 재생 · https 나 localhost 로 열면 더 부드럽습니다");
  begin();
  return true;
}
$("btnPi").onclick = startPiCam;

$("btnFile").onclick = () => $("file").click();
$("file").onchange = (e) => e.target.files[0] && openFile(e.target.files[0]);
$("btnDispatch").onclick = () => { S.mission.dispatch(); addLog("수동 출동", T.accent); };
const toggle = (id, key) => {
  $(id).onclick = () => { S[key] = !S[key]; $(id).setAttribute("aria-pressed", String(S[key])); };
};
toggle("btnHeat", "heat"); toggle("btnBox", "boxes"); toggle("btnSync", "sync");
$("everySel").onchange = (e) => { S.every = Math.max(1, +e.target.value || 1); };
$("areaIn").onchange = (e) => {
  const v = parseFloat(e.target.value);
  S.areaM2 = Number.isFinite(v) && v > 0 ? v : null;
  addLog(S.areaM2 ? `촬영 구역 ${S.areaM2} ㎡ 기준으로 밀도를 냅니다`
                  : "면적을 머리 크기로 추정합니다");
};
$("tileSel").onchange = (e) => {
  S.tiles = Math.max(1, +e.target.value || 1);
  addLog(S.tiles > 1 ? `화면을 ${S.tiles}×${S.tiles} 로 나눠 봅니다` : "화면 전체를 한 번에 봅니다");
};
const goFull = (el) => (document.fullscreenElement
  ? document.exitFullscreen() : el.requestFullscreen?.().catch(() => {}));
$("btnFull").onclick = () => goFull(document.documentElement);
// 카메라 영역만 키운다. 발표 중 영상만 크게 보여 줄 때 쓴다.
$("btnCamFull").onclick = () => goFull($("stage"));
$("camSel").onchange = () => { if (S.stream) startCam(); };

/* 녹화 — 이 브라우저에 파일로 남긴다. 서버로는 아무것도 보내지 않는다. */
const REC = new Recorder({
  view: $("view"),
  raw: () => { const o = $("video").srcObject; return o instanceof MediaStream ? o : null; },
  status: () => {
    const r = S.view?.roi, L = r ? V.levelInfo(r.level) : null;
    return { count: r?.count, peak: r?.peakDensity, mean: r?.density,
             level: r ? V.levelTag(r.level) : "", levelColor: L?.color,
             fps: NET.rx?.fps, mbps: NET.rx ? NET.rx.kbps / 1000 : NaN,
             net: NET.on ? NET.state : "local" };
  },
  onTick: (el) => { if ($("btnRec")) $("btnRec").textContent = `● ${clock(el)} 정지`; },
});
if ($("btnRec")) $("btnRec").onclick = () => {
  const b = $("btnRec");
  if (!Recorder.supported()) { addLog("이 브라우저는 녹화를 지원하지 않습니다", T.warn ?? T.accent); return; }
  if (REC.on) {
    REC.stop();
    b.classList.remove("rec"); b.setAttribute("aria-pressed", "false"); b.textContent = "녹화";
    addLog(`녹화를 마쳤습니다. 마지막 파일과 기록 CSV 를 내려받습니다`, T.accent);
  } else {
    REC.start();
    b.classList.add("rec"); b.setAttribute("aria-pressed", "true"); b.textContent = "● 00:00 정지";
    addLog(`녹화 시작 · ${REC.recs.length > 1 ? "분석 화면 + 원본 영상" : "분석 화면"} · 10분마다 나눠 저장`, T.accent);
  }
};
addEventListener("beforeunload", (e) => { if (REC.on) { e.preventDefault(); e.returnValue = ""; } });

addEventListener("keydown", (e) => {
  if (e.target.tagName === "SELECT") return;
  const k = e.key.toLowerCase();
  if (S.viewer && !"hbfc".includes(k)) return;
  if (k === "m") $("btnDispatch").click();
  else if (k === "h") $("btnHeat").click();
  else if (k === "b") $("btnBox").click();
  else if (k === "s" && !$("btnSync").hidden) $("btnSync").click();
  else if (k === "f") $("btnFull").click();
  else if (k === "r" && !$("btnRot").hidden) $("btnRot").click();
  else if (k === "c" && !$("btnCamFull").hidden) $("btnCamFull").click();
  else if (k === "g" && !$("btnGround").hidden) $("btnGround").click();
  else if (k === "t" && !$("tileSel").hidden) {           // 분할 단계를 돌려 가며 본다
    const s = $("tileSel");
    s.selectedIndex = (s.selectedIndex + 1) % s.options.length;
    s.dispatchEvent(new Event("change"));
  }
});
/* ── 폰 : ?cam=CODE 로 열리면 카메라 모드 ── */
async function runCameraMode(code) {
  $("app").hidden = true;
  $("camMode").hidden = false;
  $("camCode").textContent = code;
  const stat = $("camStat"), prev = $("camPrev");
  const set = (t, cls = "") => { stat.textContent = t; stat.className = "camStat " + cls; };
  let facing = "environment", stream = null, link = null, beat = 0, sharing = false;
  $("camShare").hidden = !canDisplayShare();

  async function open(asScreen = false) {
    try {
      set(asScreen ? "화면 공유 고르는 중" : "카메라 여는 중");
      const next = asScreen
        ? await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 24 } }, audio: false })
        : await navigator.mediaDevices.getUserMedia({
            video: {
              facingMode: { ideal: facing },
              width: { ideal: 1280 }, height: { ideal: 720 },
              frameRate: { ideal: 24 },
            },
            audio: false,
          });
      stream?.getTracks().forEach((t) => t.stop());
      stream = next;
      sharing = asScreen;
      $("camFlip").hidden = sharing;
      $("camShare").textContent = sharing ? "카메라로" : "화면 공유";
      if (sharing) {
        const vt = stream.getVideoTracks()[0];
        if (vt) {
          vt.contentHint = "detail";
          vt.addEventListener("ended", () => { if (sharing) open(false); });
        }
      }
      prev.srcObject = stream;
      await prev.play().catch(() => {});
      watchOrientation(prev, stream);
      link?.stop?.();
      set("화면을 찾는 중");
      link = joinAsCamera(code, stream, {
        onState(st, detail) {
          if (st === "live") set("보내는 중", "live");
          else if (st === "connecting") set("화면을 찾는 중");
          else if (st === "waiting") set("끊겼습니다. 다시 붙는 중");
          else if (st === "error") set(detail, "err");
        },
        onReport(r) {
          if (!r || typeof r !== "object") return;
          $("camBack").textContent =
            `인원 ${r.n}   최대 ${r.peak} 명/㎡   ${r.lv}   ${r.msn}`;
        },
      });
      try { await navigator.wakeLock?.request("screen"); } catch (_) {}
    } catch (e) {
      if (asScreen && (e?.name === "NotAllowedError" || e?.name === "AbortError")) return;
      set(`${asScreen ? "화면 공유" : "카메라"}를 열지 못했습니다 (${e.name}). 권한을 허용한 뒤 새로고침하세요.`, "err");
    }
  }
  /* 세로로 들고 있으면 PC 쪽에 세로 영상이 가서 양옆이 비어 보인다. */
  function watchOrientation(video, stream) {
    const check = () => {
      const w = video.videoWidth, h = video.videoHeight;
      if (!w || !h) return;
      // 센서 방향은 WebRTC 로 넘어가지 않는다. 각도를 직접 보내 화면 쪽에서 세운다.
      const ang = sharing ? 0 : ((screen.orientation?.angle ?? window.orientation ?? 0) | 0);
      $("rotHint").classList.toggle("on", !sharing && h > w && ang % 180 === 0);
      link?.send?.({ rot: ang, w, h });
    };
    video.addEventListener("loadedmetadata", check);
    video.addEventListener("resize", check);
    screen.orientation?.addEventListener?.("change", () => setTimeout(check, 350));
    addEventListener("orientationchange", () => setTimeout(check, 350));
    clearInterval(beat);
    beat = setInterval(check, 2000);  // 연결이 늦게 붙어도 전달되게
    check();
  }

  $("camFlip").onclick = () => { facing = facing === "environment" ? "user" : "environment"; open(false); };
  $("camShare").onclick = () => open(!sharing);
  $("camStop").onclick = () => {
    clearInterval(beat);
    link?.stop?.(); stream?.getTracks().forEach((t) => t.stop());
    set("중지했습니다. 새로고침하면 다시 붙습니다.");
  };
  open();
}

const camCode = readCode();
if (camCode) runCameraMode(camCode);
else listCams();

/* 링크를 열면 바로 기체 영상이 뜨게 한다.
 * 기체가 서빙한 페이지면 소스 고르는 화면 없이 시작한다. 폰·이 기기 카메라는
 * http 에서 어차피 열리지 않으므로 숨긴다. 영상 파일은 리허설용으로 남긴다. */
/* 소스는 드론 카메라 하나다. 다른 선택지는 보이지 않는다. */
if (!camCode) {
  for (const id of ["btnPhone", "btnScreen", "btnStart", "btnFile"]) { const b = $(id); if (b) b.hidden = true; }
  piServed.then((ok) => {
    if (ok) {
      if (!S.running) startPiCam();
    } else {
      startNet();                                  // 공개 페이지 : 드론 방송을 바로 받는다
    }
  });
}

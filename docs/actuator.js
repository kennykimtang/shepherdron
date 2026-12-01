/* 구동부 버튼 — 조종자 포트(serve_web.py --actuator)에서 연 화면에만 나온다.
 *
 * 움직이는 동안 0.4 초마다 생존 신호를 보낸다. 화면을 닫거나 가리거나 통신이
 * 끊기면 신호가 멎고, 파이가 1.5 초 안에 스스로 선다.
 */
const $ = (id) => document.getElementById(id);
const A = { token: "", moving: false, ok: false, busy: false };

async function post(cmd, keepalive = false) {
  const r = await fetch("/api/actuator", {
    method: "POST", keepalive, cache: "no-store",
    headers: { "Content-Type": "application/json", "X-Shepherdron": A.token },
    body: JSON.stringify({ cmd }),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const s = await r.json();
  show(s);
  return s;
}

function show(s) {
  A.ok = s.connected;
  $("actRt").textContent = s.connected ? "SSH 연결됨" : "SSH 연결 안 됨";
  const names = [];
  let moving = false;
  for (const ch of ["1", "2"]) {
    const c = s.channels?.[ch];
    const st = c?.state ?? "—";
    $(`actS${ch}`).textContent = st;
    if (st === "확장" || st === "수축") { moving = true; names.push(`${ch}번 ${st === "확장" ? "전개" : "수축"}`); }
    for (const b of document.querySelectorAll(`#act [data-ch="${ch}"]`)) b.disabled = !(s.connected && c?.enabled);
  }
  for (const b of document.querySelectorAll('#act [data-ch="all"]')) b.disabled = !s.connected;
  A.moving = moving;
  $("actStop").classList.toggle("on", moving);
  $("actNote").textContent = !s.connected ? (s.note || "연결하는 중")
    : moving ? `${names.join(" · ")} 중 · 최대 ${Math.ceil(s.left)}초 뒤 자동 정지` : "멈춰 있습니다";
}

function lost(text) { show({ connected: false, note: text, channels: {} }); }

async function go(cmd) {
  try {
    const s = await post(cmd);
    if (!s.sent) $("actNote").textContent = "명령이 전달되지 않았습니다";
  } catch (_) { lost("조종 서버에 닿지 않습니다"); }
}

const stop = () => { if (A.token) post("s", true).catch(() => lost("조종 서버에 닿지 않습니다")); };

async function refresh() {
  if (A.busy || document.hidden) return;
  A.busy = true;
  try {
    const r = await fetch("/api/actuator", { cache: "no-store" });
    if (!r.ok) throw new Error();
    const s = await r.json();
    A.token = s.token;
    show(s);
  } catch (_) { lost("조종 서버에 닿지 않습니다"); }
  A.busy = false;
}

function init() {
  $("act").hidden = false;
  for (const b of document.querySelectorAll("#act [data-cmd]")) b.onclick = () => go(b.dataset.cmd);
  $("actStop").onclick = stop;
  addEventListener("keydown", (e) => {
    if (e.key === "Escape") stop();
  });
  document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); else refresh(); });
  addEventListener("pagehide", stop);
  setInterval(refresh, 1000);
  setInterval(() => { if (A.moving && !document.hidden) post("k").catch(() => {}); }, 400);
  refresh();
}

fetch("/api/state", { cache: "no-store" }).then((r) => r.json())
  .then((s) => { if (s.operator === true) init(); }).catch(() => {});

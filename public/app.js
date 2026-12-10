/* 整備ノート アプリ版の土台。
   画面 (index.html) は claude.ai のデモと同じもので、データの保存・写真置き場・AI・使う人の区別を claude.use("db" など) で受け取る作りになっている。
   このファイルは、その4つの部品をこのアプリのサーバー (/api/...) で用意する。あわせて、最初に名前を入れる画面、ホーム画面アプリの登録、通知の登録を受け持つ。 */
(() => {
const LS = { get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} }, del: k => { try { localStorage.removeItem(k); } catch {} } };
const norm = s => String(s || "").normalize("NFKC").trim();
const sha = async t => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)))].map(b => b.toString(16).padStart(2, "0")).join("");
const wait = ms => new Promise(r => setTimeout(r, ms));
const el = (tag, props, ...kids) => { const e = document.createElement(tag); for (const [k, v] of Object.entries(props || {})) { if (v == null || v === false) continue; if (k.startsWith("on")) e.addEventListener(k.slice(2), v); else if (k === "value") e.value = v; else e.setAttribute(k, v === true ? "" : v); } for (const c of kids.flat(3)) { if (c == null || c === false) continue; e.append(c.nodeType ? c : document.createTextNode(String(c))); } return e; };

let acct = null; try { acct = JSON.parse(LS.get("seibi-acct") || "null"); } catch {}
if (!acct?.id || !acct?.name) acct = null;
let key = LS.get("seibi-key") || "";
const api = (path, opt = {}) => fetch("/api/" + path, { ...opt, headers: { ...(opt.headers || {}), "x-seibi-key": key } });
const post = (path, body) => api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const hello = fetch("/api/hello").then(r => r.ok ? r.json() : null).catch(() => null);

/* ---------- データ (db の代わり) ----------
   全件を手元に持ち、変更はサーバーから WebSocket で届く。届かなかったぶんは rev (通し番号) の差で取り直す。 */
const cid = Math.random().toString(36).slice(2), cols = new Map(), subs = new Map(), dirty = new Set();
let rev = 0, epoch = "", pulling = null, ws = null, flushT = 0, first = false, firstOk, firstNo;
const ready = new Promise((ok, no) => { firstOk = ok; firstNo = no; });
ready.catch(() => {});
const col = n => cols.get(n) || cols.set(n, new Map()).get(n);
const split = p => { const i = p.indexOf("/"); return [p.slice(0, i), p.slice(i + 1)]; };
const notify = n => { dirty.add(n); if (flushT) return; flushT = setTimeout(() => { flushT = 0; const d = [...dirty]; dirty.clear(); for (const k of d) for (const f of [...(subs.get(k) || [])]) { try { f(); } catch (e) { console.error(e); } } }, 0); };
const put = (path, data) => { const [n, id] = split(path); if (data === null || data === undefined) col(n).delete(id); else col(n).set(id, data); notify(n); };
function pull(full) {
  if (pulling) return pulling;
  pulling = (async () => {
    try {
      const r = await api("sync?since=" + (full ? 0 : rev) + "&epoch=" + encodeURIComponent(epoch));
      if (r.status === 401) throw Object.assign(new Error("pass"), { code: "pass" });
      if (!r.ok) throw new Error("sync " + r.status);
      const j = await r.json();
      if (j.full) for (const [n, m] of cols) { m.clear(); notify(n); }
      for (const d of j.docs) put(d.path, d.data);
      rev = j.rev; epoch = j.epoch;
      if (!first) { first = true; firstOk(); }
    } finally { pulling = null; }
  })();
  return pulling;
}
const later = full => { pull(full).catch(() => {}); };
function connect() {
  if (ws || !first) return;
  let s; try { s = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/api/ws?k=" + key); } catch { setTimeout(connect, 5000); return; }
  ws = s; let alive = Date.now(), beat = 0;
  s.onopen = () => { alive = Date.now(); beat = setInterval(() => { if (Date.now() - alive > 70000) { try { s.close(); } catch {} return; } try { s.send("ping"); } catch {} }, 25000); };
  s.onmessage = e => {
    alive = Date.now(); if (e.data === "pong") return;
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.t === "hello") { if (m.epoch !== epoch) later(true); else if (m.rev !== rev) later(); return; }
    if (m.t !== "ops") return;
    if (m.epoch !== epoch) { later(true); return; }
    if (m.rev <= rev) return;
    if (m.prev !== rev) { later(); return; }
    if (m.cid !== cid) for (const o of m.ops) put(o.path, o.data);
    rev = m.rev;
  };
  const end = () => { if (ws !== s) return; ws = null; clearInterval(beat); setTimeout(connect, document.hidden ? 20000 : 3000); };
  s.onclose = end; s.onerror = () => { try { s.close(); } catch {} };
}
/* つながりが切れているあいだの保険: 見えているときは15秒ごとに差分を取りに行く。画面に戻ったときもすぐ取り直す */
setInterval(() => { if (first && !document.hidden && (!ws || ws.readyState !== 1)) { later(); connect(); } }, 15000);
document.addEventListener("visibilitychange", () => { if (first && !document.hidden) { later(); connect(); } });
addEventListener("online", () => { if (first) { later(); connect(); } });

const send = async (op, path, data) => {
  await ready;
  const [n, id] = split(path), had = col(n).has(id), before = col(n).get(id);
  if (op === "update" && !had) throw Object.assign(new Error("not-found"), { code: "not-found" });
  put(path, op === "delete" ? null : op === "update" ? { ...before, ...data } : data);
  let r = null; try { r = await post("write", { cid, ops: [{ op, path, data }] }); } catch {}
  if (!r || !r.ok) { put(path, had ? before : null); later(); throw new Error("write " + (r ? r.status : "offline")); }
  const j = await r.json();
  if (j.epoch !== epoch) later(true); else if (j.rev > rev) { if (j.prev === rev) rev = j.rev; else later(); }
};
const snap = (n, q) => {
  let d = [...col(n)].map(([id, v]) => ({ id, data: () => JSON.parse(JSON.stringify(v)), v }));
  if (q.o) d = d.filter(x => x.v[q.o] !== undefined).sort((a, b) => { const x = a.v[q.o], y = b.v[q.o]; return x < y ? -1 : x > y ? 1 : 0; });
  return { docs: d, size: d.length, metadata: { fromCache: false } };
};
const query = (n, q = {}) => ({
  orderBy: f => query(n, { ...q, o: f }), limit: () => query(n, q), doc: id => doc(n + "/" + id),
  get: async () => { await ready; return snap(n, q); },
  onSnapshot: (cb, err) => { const run = () => cb(snap(n, q)); ready.then(() => { (subs.get(n) || subs.set(n, new Set()).get(n)).add(run); run(); }, err); return () => subs.get(n)?.delete(run); }
});
const doc = path => ({ set: d => send("set", path, d), update: d => send("update", path, d), delete: () => send("delete", path),
  get: async () => { await ready; const [n, id] = split(path), v = col(n).get(id); return { id, exists: v !== undefined, data: () => v === undefined ? undefined : JSON.parse(JSON.stringify(v)) }; } });
const db = { doc, collection: n => query(n) };

/* ---------- 写真置き場 (assets の代わり) ---------- */
const assets = {
  upload: async blob => { const r = await api("photo", { method: "POST", headers: { "content-type": blob.type || "image/jpeg" }, body: blob }); if (!r.ok) throw new Error("photo " + r.status); return r.json(); },
  delete: async id => { await api("photo/" + encodeURIComponent(id), { method: "DELETE" }); }
};

/* ---------- AI (sample の代わり)。サーバーが Gemini に取り次ぐ ---------- */
const b64 = blob => new Promise((ok, no) => { const fr = new FileReader(); fr.onload = () => ok(String(fr.result).split(",")[1] || ""); fr.onerror = () => no(fr.error); fr.readAsDataURL(blob); });
const parse = t => { try { return JSON.parse(t); } catch {} const a = t.indexOf("{"), b = t.lastIndexOf("}"); if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch {} } return {}; };
const sample = {
  limits: async () => ({ images: true }),
  json: async (prompt, opt = {}) => {
    const parts = [{ text: String(prompt) }];
    for (const im of opt.images || []) parts.push({ inlineData: { mimeType: im.type || "image/jpeg", data: await b64(im) } });
    /* generationConfig を先頭に置く (サーバーが、写真の入った本文を読み直さずに「考える深さ」を足せるように)。
       think: チャットの仕分け・答えなどは low (速く)。作業案内・まとめ・本を直すなど、じっくり考えてほしいものは画面が think:'more' を付ける。tag は時間の記録の見出しだけ */
    const body = '{"generationConfig":{"responseMimeType":"application/json"},"contents":' + JSON.stringify([{ role: "user", parts }]) + "}";
    const qs = "ai?tier=" + (opt.modelTier === "quick" ? "quick" : "default") + "&think=" + (opt.think === "more" ? "auto" : "low") + "&n=" + (opt.images || []).length + (/^[a-z]{1,12}$/.test(opt.tag || "") ? "&tag=" + opt.tag : "");
    let r;
    for (let i = 0; i < 3; i++) {
      r = await api(qs, { method: "POST", headers: { "content-type": "application/json" }, body });
      if (r.status !== 429 && r.status !== 503) break;
      if (i < 2) await wait(5000 * (i + 1));
    }
    if (r.status === 429) throw Object.assign(new Error("rate"), { code: "rate_limited" });
    if (!r.ok) throw Object.assign(new Error("ai " + r.status), { code: "ai_failed" });
    const j = await r.json();
    const out = parse((j.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || "").join(""));
    return out && typeof out === "object" && !Array.isArray(out) ? out : {};
  }
};

/* ---------- 最初の画面: 名前 (と合言葉) を入れる ----------
   名前は人の区別に使うだけ。同じ名前を別の端末で入れると、同じ人として扱う。 */
const acctId = name => "n:" + norm(name).toLowerCase();
let signed, signedOk; signed = new Promise(ok => { signedOk = ok; });
function gate(info, why) {
  const name = el("input", { type: "text", maxlength: 20, placeholder: "例: 田中", autocomplete: "nickname", value: acct?.name || "", style: "min-height:60px;font-size:20px;padding:8px 12px;border:2px solid var(--ink);border-radius:12px;background:var(--bg);width:100%;box-sizing:border-box" });
  const pass = el("input", { type: "text", maxlength: 60, autocomplete: "off", autocapitalize: "off", spellcheck: "false", placeholder: "部で決めた合言葉", style: "min-height:60px;font-size:20px;padding:8px 12px;border:2px solid var(--ink);border-radius:12px;background:var(--bg);width:100%;box-sizing:border-box" });
  const msg = el("div", { role: "alert", style: "color:var(--red);font-weight:700;min-height:1.5em" }, why || "");
  const go = el("button", { type: "submit", class: "pri", style: "min-height:76px;font-size:23px;font-weight:900;border-radius:16px" }, "この名前で始める");
  const lab = (t, i) => el("label", { style: "display:grid;gap:6px;font-size:15px;font-weight:700" }, t, i);
  const needPass = !!info?.pass && !key;   // 合言葉をもう覚えている端末 (名前を変えるだけのとき) には聞かない
  let same = "";
  const form = el("form", { style: "width:min(100%,440px);display:grid;gap:16px", onsubmit: async e => {
    e.preventDefault(); if (go.disabled) return;
    const nm = norm(name.value).slice(0, 20);
    if (!nm) { msg.textContent = "名前を入れてください。"; return; }
    if (needPass && !norm(pass.value)) { msg.textContent = "合言葉を入れてください。"; return; }
    go.disabled = true; msg.textContent = "確かめています…";
    try {
      if (needPass) key = await sha(norm(pass.value)); else if (!info?.pass) key = "";
      await pull(true);
      const id = encodeURIComponent(norm(nm).toLowerCase()), known = col("accts").get(id);
      if (known && same !== nm && acct?.name !== nm) { same = nm; msg.textContent = "「" + nm + "」さんはすでに登録されています。本人ならもう一度押してください。別の人なら、名前を変えてください (例: 田中2年)。"; go.textContent = "本人です。この名前で入る"; go.disabled = false; return; }
      if (!known) { first = true; firstOk(); await send("set", "accts/" + id, { name: nm, at: Date.now() }); }
      acct = { id: acctId(nm), name: nm };
      LS.set("seibi-acct", JSON.stringify(acct)); LS.set("seibi-key", key);
      LS.set("seibi-me", nm); LS.set("seibi-by", nm);
      if (!LS.get("seibi-howto")) LS.set("seibi-howto", "show");   // はじめて名前を決めた端末には、このあと「ホーム画面への入れ方」を出す
      if (!known) LS.set("seibi-tour", "show");                       // まだ登録のない名前 (はじめて使う人) には、その前に機能の説明のスライドを出す
      location.reload();
    } catch (err) {
      go.disabled = false;
      if (err?.code === "pass" && !needPass) { key = ""; LS.del("seibi-key"); box.remove(); gate({ ...(info || {}), pass: true }, "合言葉が変わりました。新しい合言葉を入れてください。"); return; }
      if (err?.code === "pass") key = "";
      msg.textContent = err?.code === "pass" ? "合言葉がちがいます。もう一度入れてください。" : "つながりませんでした。電波のよい場所で、もう一度押してください。";
    }
  } },
    el("h1", { style: "margin:0;font-size:30px;font-weight:900;display:block" }, "整備ノート"),
    el("p", { style: "margin:0;font-size:16px;line-height:1.7" }, "はじめに、あなたの名前を入れてください。だれが作業したか、だれが写真を送ったかの区別に使います。"),
    lab("あなたの名前", name), needPass ? lab("部の合言葉", pass) : null, msg, go,
    ios && standalone && !acct ? el("p", { style: "margin:0;font-size:14px;line-height:1.6;font-weight:700" }, "Safari で名前を決めた人は、同じ名前を入れて、もう一度押してください。同じ人として続けられます。") : null,
    el("p", { style: "margin:0;font-size:13px;color:var(--mute);line-height:1.6" }, "名前はこの端末に覚えます。別の端末でも、同じ名前を入れると同じ人として扱います。"));
  name.addEventListener("input", () => { if (same) { same = ""; go.textContent = "この名前で始める"; msg.textContent = ""; } });
  const box = el("div", { id: "seibi-gate", style: "position:fixed;inset:0;z-index:1000;background:var(--bg);color:var(--ink);display:grid;place-items:center;padding:24px;overflow:auto" }, form);
  const mount = () => { document.body.append(box); (acct?.name && needPass ? pass : name).focus(); };
  if (document.body) mount(); else addEventListener("DOMContentLoaded", mount);
}
(async () => {
  const info = await hello;
  if (acct && (key || info?.pass === false || !info)) {
    signedOk(info);
    for (let i = 0; !first; i++) {   // 最初の読み込み。つながるまで間を空けてくり返す
      try { await pull(true); } catch (e) { if (e?.code === "pass") { LS.del("seibi-key"); key = ""; gate(info || { pass: true }, "合言葉が変わりました。新しい合言葉を入れてください。"); return; } await wait(Math.min(15000, 2000 * (i + 1))); }
    }
    connect();
  } else gate(info || { pass: false }, info ? "" : "");
})();

/* ---------- 通知 (予定の1時間前・予定の時刻・だれかが作業を始めた・終え忘れの確認) ---------- */
const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const pushOK = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const unb64 = s => Uint8Array.from(atob(String(s).replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
let job = { id: "", plan: 0 }, endpoint = LS.get("seibi-push") || "";
/* 通知の種類ごとのオン・オフ (この端末だけ)。止めている種類を seibi-mute に覚え、サーバーにも伝える */
const KINDS = [["pre", "自分の予定の1時間前"], ["at", "自分の予定の時刻"], ["start", "だれかが作業を始めたとき"], ["ask", "終え忘れの確認 (予定時間を1時間過ぎたとき)"]];
const mute = () => (LS.get("seibi-mute") || "").split(",").filter(k => KINDS.some(x => x[0] === k));
async function setMute(k, off) {
  const m = mute().filter(x => x !== k); if (off) m.push(k);
  LS.set("seibi-mute", m.join(","));
  if (endpoint) { const r = await post("push/prefs", { endpoint, mute: m }); if (!r.ok) throw new Error("prefs " + r.status); }
}
async function pushOn() {
  if (!pushOK) return "none";
  if ((await Notification.requestPermission()) !== "granted") return "denied";
  const reg = await navigator.serviceWorker.ready, vk = (await (await api("push/key")).json()).key;
  let sub = await reg.pushManager.getSubscription();
  if (sub) { const cur = sub.options?.applicationServerKey; if (cur && btoa(String.fromCharCode(...new Uint8Array(cur))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") !== vk) { await sub.unsubscribe(); sub = null; } }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: unb64(vk) });
  const r = await post("push/sub", { sub: sub.toJSON(), who: acct?.name || "", uid: acct?.id || "", job: job.id, mute: mute() });
  if (!r.ok) throw new Error("sub " + r.status);
  endpoint = sub.endpoint; LS.set("seibi-push", endpoint);
  if (job.id) post("push/job", { endpoint, job: job.id, who: acct?.name || "", uid: acct?.id || "", plan: job.plan }).catch(() => {});
  return "on";
}
async function pushOff() {
  try { const reg = await navigator.serviceWorker.ready, sub = await reg.pushManager.getSubscription(); if (sub) { await post("push/sub", { off: sub.endpoint }); await sub.unsubscribe(); } } catch {}
  endpoint = ""; LS.del("seibi-push");
}
const pushState = () => !pushOK ? "none" : Notification.permission === "denied" ? "denied" : Notification.permission === "granted" && endpoint ? "on" : "off";
/* 起動のたびに登録をサーバーへ送り直す (サーバー側の登録が消えていても戻るように) */
signed.then(() => ready).then(async () => { if (pushState() === "on") { try { await pushOn(); } catch {} } });

/* ---------- ホーム画面への入れ方 ----------
   はじめて名前を決めた直後に1回出す (もうホーム画面から開いているときは出さない)。あとからは「このアプリ」から見られる。
   Android と PC の Chrome は、ブラウザが「入れられます」と知らせてきたら、ボタン1つで入れられる。 */
const android = /Android/i.test(navigator.userAgent);
const inapp = /\bLine\/|Instagram|FBAN|FBAV|FB_IAB|Twitter|MicroMessenger/i.test(navigator.userAgent);
let installEv = null;
addEventListener("beforeinstallprompt", e => { e.preventDefault(); installEv = e; document.dispatchEvent(new Event("seibi-install")); });
addEventListener("appinstalled", () => { installEv = null; document.dispatchEvent(new Event("seibi-install")); });
const HOWTO_CSS = `#seibi-howto{position:fixed;inset:0;z-index:1001;background:var(--bg);color:var(--ink);overflow:auto;padding:18px max(5vw,16px) 0;display:grid;justify-items:center;align-content:start}
#seibi-howto .hw-in{width:min(100%,460px);display:grid;gap:12px}
#seibi-howto h1{margin:0;font-size:23px;font-weight:900;line-height:1.35;display:block;white-space:normal;overflow:visible;text-overflow:clip;overflow-wrap:anywhere}
#seibi-howto p{margin:0;font-size:15px;line-height:1.65}
#seibi-howto .hw-tabs{display:grid;grid-template-columns:1fr 1fr;gap:8px}
#seibi-howto .hw-tabs button{min-height:56px;font-size:18px;font-weight:900;border-radius:14px;border:2px solid var(--line)}
#seibi-howto .hw-tabs button[aria-pressed=true]{background:var(--ink);color:var(--bg);border-color:var(--ink)}
#seibi-howto ol{list-style:none;margin:0;padding:0;display:grid;gap:8px}
#seibi-howto li{display:grid;grid-template-columns:38px minmax(0,1fr);gap:10px;align-items:start;border:2px solid var(--line);border-radius:14px;padding:10px 12px}
#seibi-howto li>i{font-style:normal;width:38px;height:38px;border-radius:50%;background:var(--ink);color:var(--bg);display:grid;place-items:center;font-weight:900;font-size:18px}
#seibi-howto li b{font-size:17px;line-height:1.5;display:block}
#seibi-howto li small{font-size:13px;color:var(--mute);line-height:1.6;display:block;margin-top:2px}
#seibi-howto .hw-ic{display:inline-grid;place-items:center;vertical-align:-7px;width:28px;height:28px;border:1.5px solid var(--ink);border-radius:7px;margin:0 3px}
#seibi-howto .hw-ic svg{width:18px;height:18px}
#seibi-howto .hw-warn{border:2px solid var(--red);border-radius:14px;padding:10px 12px;font-size:15px;line-height:1.6;font-weight:700;display:grid;gap:8px}
#seibi-howto .hw-note{font-size:13px;color:var(--mute);line-height:1.6}
#seibi-howto .hw-foot{position:sticky;bottom:0;background:var(--bg);padding:10px 0 max(14px,env(safe-area-inset-bottom));display:grid;gap:8px}`;
const IC = {
  share: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15V3M8 7l4-4 4 4M7 11H5v10h14V11h-2"/></svg>',
  dots: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>',
  vdots: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>',
  plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="4" y="4" width="16" height="16" rx="4"/><path d="M12 8v8M8 12h8"/></svg>'
};
const ic = k => { const s = el("span", { class: "hw-ic", "aria-hidden": "true" }); s.innerHTML = IC[k]; return s; };
function howto(first) {
  if (document.getElementById("seibi-howto")) return;
  if (!document.getElementById("seibi-howto-css")) document.head.append(el("style", { id: "seibi-howto-css" }, HOWTO_CSS));
  let tab = android ? "and" : "ios";
  const me = acct?.name || "";
  const li = (n, main, sub) => el("li", null, el("i", null, String(n)), el("div", null, el("b", null, main), sub ? el("small", null, sub) : null));
  const STEPS = {
    ios: () => [
      li(1, ["Safari でこのページを開いておきます。"], "LINE などのアプリの中で開いているときは、先にメニューから「Safari で開く」を選びます。"),
      li(2, ["画面の下の ", ic("dots"), " を押して、「共有」 ", ic("share"), " を押します。"], "はじめから共有のボタン (四角から上向きの矢印) が見えているときは、それを押します。"),
      li(3, ["一覧を下へ送って、「ホーム画面に追加」 ", ic("plus"), " を押します。"], "見当たらないときは、「その他」や「アクションを編集」の中にあります。"),
      li(4, ["「Webアプリとして開く」がオンのまま、右上の「追加」を押します。"], "この項目が出ない iPhone では、そのまま「追加」を押します。"),
      li(5, ["ホーム画面にできた「整備ノート」のアイコンから開きます。"], "はじめの1回だけ、もう一度名前を聞かれます。" + (me ? "いま決めた「" + me + "」を入れて、" : "同じ名前を入れて、") + "「本人です」のボタンを押してください。終え忘れの通知は、アイコンから開いたときだけ使えます (iOS 16.4 以降)。")
    ],
    and: () => [
      li(1, ["Chrome でこのページを開いておきます。"], "LINE などのアプリの中で開いているときは、先にメニューから「ブラウザで開く」や「Chrome で開く」を選びます。"),
      li(2, ["右上の ", ic("vdots"), " を押します。"], null),
      li(3, ["「ホーム画面に追加」を押して、「インストール」を押します。"], "「アプリをインストール」と出ることもあります。"),
      li(4, ["ホーム画面にできた「整備ノート」のアイコンから開きます。"], "名前はそのまま引き継がれます。アイコンを長押しすると「写真を撮る」も出ます。")
    ]
  };
  const tabs = el("div", { class: "hw-tabs", role: "group", "aria-label": "スマホの種類" }), top = el("div", { style: "display:grid;gap:8px" }), list = el("ol"), say = el("div", { class: "hw-note", role: "status" });
  const close = () => { if (LS.get("seibi-howto") !== "done") LS.set("seibi-howto", "done"); document.removeEventListener("seibi-install", paint); box.remove(); };
  const copy = async () => { try { await navigator.clipboard.writeText(location.origin + "/"); say.textContent = "アドレスをコピーしました。Safari や Chrome に貼って開いてください。"; } catch { say.textContent = "コピーできませんでした。アドレス: " + location.origin + "/"; } };
  function paint() {
    tabs.replaceChildren(...[["ios", "iPhone"], ["and", "Android"]].map(([k, t]) => el("button", { type: "button", "aria-pressed": String(tab === k), onclick: () => { tab = k; paint(); } }, t)));
    top.replaceChildren(...[
      standalone && el("p", { style: "font-weight:700" }, "この端末は、もうホーム画面のアイコンから開いています。下は、ほかの人に入れ方を見せるための案内です。"),
      inapp && !standalone && el("div", { class: "hw-warn" }, "いまは LINE などのアプリの中で開いています。このままでは入れられないので、Safari か Chrome で開き直してください。", el("button", { type: "button", style: "min-height:52px;font-size:16px", onclick: copy }, "アドレスをコピー")),
      installEv && el("button", { type: "button", class: "pri", style: "min-height:72px;font-size:21px;font-weight:900;border-radius:16px", onclick: async e => { const b = e.currentTarget, ev = installEv; b.disabled = true; try { await ev.prompt(); const r = await ev.userChoice; if (r?.outcome === "accepted") { installEv = null; say.textContent = "入れました。ホーム画面の「整備ノート」のアイコンから開いてください。"; } } catch {} b.disabled = false; paint(); } }, "このアプリをホーム画面に入れる"),
      installEv && el("p", { class: "hw-note" }, "上のボタンが使えないときは、下の手順で入れてください。")
    ].filter(Boolean));
    list.replaceChildren(...STEPS[tab]());
  }
  const box = el("div", { id: "seibi-howto", role: "dialog", "aria-label": "ホーム画面への入れ方" }, el("div", { class: "hw-in" },
    el("h1", null, first ? (me ? me + " さん、" : "") + "次はホーム画面に入れましょう" : "ホーム画面への入れ方"),
    el("p", null, "ホーム画面に入れると、アイコンからすぐ開けて、画面が広くなり、終え忘れの通知も受け取れます。入れなくても、このまま使えます。"),
    tabs, top, list, say,
    el("p", { class: "hw-note" }, "押す場所や名前は、スマホの版によって少しちがうことがあります。この案内は、「本棚」の「その他」を開いた中の「このアプリ」から、いつでも見られます。"),
    el("div", { class: "hw-foot" }, el("button", { type: "button", class: first ? "" : "pri", style: "min-height:64px;font-size:19px;font-weight:900;border-radius:16px", onclick: close }, first ? "閉じて、使い始める" : "閉じる"))));
  document.addEventListener("seibi-install", paint);
  paint(); document.body.append(box);
}
/* ---------- 機能の説明のスライド ----------
   ライカさん 2026-12-10 13:43「アプリを始めて開いたら名前の記入の次に今のデモ機の機能説明スライドを見せるようにして」。
   スライドは「要件定義書と説明スライドを作る」スレッドが作った縦長 (9:16、1080×1920) の画像で、public/tour/ に 01.jpg〜 と list.json (pages の file・title・alt) を置く。
   作り直したら、/mnt/project-files/slides/now-phone/ から public/tour/ へ写して公開し直す。
   はじめて名前を決めた人 (まだ登録のない名前) にだけ、名前の次に1回出す。そのあと「ホーム画面への入れ方」。あとからは「このアプリ」の「機能の説明を見る」から。
   次へ・前へは大きいボタン (手袋でも押せる高さ)。左右になぞっても進む・戻る */
const TOUR_CSS = `#seibi-tour{position:fixed;inset:0;z-index:1002;background:var(--bg);color:var(--ink);display:grid;grid-template-rows:auto minmax(0,1fr) auto;padding:max(8px,env(safe-area-inset-top)) max(3vw,10px) 0}
#seibi-tour .tr-top{display:grid;grid-template-columns:minmax(0,1fr) auto auto;align-items:center;gap:8px;padding:2px 0 8px}
#seibi-tour .tr-top b{font-size:16px;line-height:1.35;font-weight:900;overflow-wrap:anywhere}
#seibi-tour .tr-n{font-size:14px;font-weight:700;color:var(--mute);white-space:nowrap}
#seibi-tour .tr-skip{min-height:48px;font-size:15px;padding:0 14px;white-space:nowrap}
#seibi-tour .tr-main{position:relative;min-height:0}
#seibi-tour .tr-img{position:absolute;inset:0;margin:auto;max-width:100%;max-height:100%;border-radius:14px;box-shadow:0 2px 14px #0003;background:#fff;touch-action:pan-y pinch-zoom}
#seibi-tour .tr-say{position:absolute;inset:0;display:grid;place-items:center;font-size:15px;color:var(--mute);text-align:center;padding:0 16px}
#seibi-tour .tr-foot{display:grid;grid-template-columns:1fr 1.6fr;gap:10px;padding:10px 0 max(12px,env(safe-area-inset-bottom))}
#seibi-tour .tr-foot button{min-height:64px;font-size:19px;font-weight:900;border-radius:16px}
#seibi-tour .tr-note{grid-column:1/-1;font-size:12px;color:var(--mute);line-height:1.5;text-align:center}
#seibi-tour [hidden]{display:none!important}
@media (max-height:600px){#seibi-tour .tr-foot button{min-height:54px;font-size:17px}#seibi-tour .tr-note{display:none}}`;
function tour(first) {
  return new Promise(done => {
    if (document.getElementById("seibi-tour")) { done(); return; }
    if (!document.getElementById("seibi-tour-css")) document.head.append(el("style", { id: "seibi-tour-css" }, TOUR_CSS));
    let pages = [], i = 0, sx = 0, sy = 0;
    const img = el("img", { class: "tr-img", alt: "", decoding: "async", hidden: true }), say = el("div", { class: "tr-say", role: "status" }, "読み込んでいます…");
    const cnt = el("span", { class: "tr-n", "aria-live": "polite" });
    const prev = el("button", { type: "button", disabled: true, onclick: () => go(i - 1) }, "← 前へ");
    const next = el("button", { type: "button", class: "pri", disabled: true, onclick: () => (i < pages.length - 1 ? go(i + 1) : close()) }, "次へ →");
    const close = () => { if (first) LS.set("seibi-tour", "done"); removeEventListener("keydown", key); box.remove(); done(); };
    const key = e => { if (e.key === "ArrowRight") go(i + 1); else if (e.key === "ArrowLeft") go(i - 1); else if (e.key === "Escape") close(); };
    const pre = new Set(), load = k => { const p = pages[k]; if (!p || pre.has(k)) return; pre.add(k); const im = new Image(); im.decoding = "async"; im.src = "/tour/" + p.file; };
    function go(k) {
      if (!pages.length) return;
      i = Math.max(0, Math.min(pages.length - 1, k));
      const p = pages[i];
      img.hidden = false; say.hidden = true;
      img.src = "/tour/" + p.file; img.alt = String(p.alt || p.title || "").slice(0, 600);
      cnt.textContent = (i + 1) + " / " + pages.length;
      prev.disabled = i === 0; next.disabled = false;
      next.textContent = i < pages.length - 1 ? "次へ →" : first ? "使い始める" : "閉じる";
      load(i + 1); load(i + 2);
    }
    img.addEventListener("error", () => { say.hidden = false; say.textContent = "画像を読み込めませんでした。電波のよい場所で、もう一度開いてください。"; });
    img.addEventListener("touchstart", e => { if (e.touches.length !== 1) { sx = NaN; return; } sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
    img.addEventListener("touchend", e => { const t = e.changedTouches[0], dx = t.clientX - sx, dy = t.clientY - sy; if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) go(i + (dx < 0 ? 1 : -1)); }, { passive: true });
    const box = el("div", { id: "seibi-tour", role: "dialog", "aria-label": "整備ノートの機能の説明" },
      el("div", { class: "tr-top" }, el("b", null, first ? (acct?.name ? acct.name + " さん、" : "") + "まず使い方を見てください" : "機能の説明"), cnt,
        el("button", { type: "button", class: "ghost tr-skip", onclick: close }, first ? "とばす" : "閉じる")),
      el("div", { class: "tr-main" }, img, say),
      el("div", { class: "tr-foot" }, prev, next, first ? el("div", { class: "tr-note" }, "この説明は、「本棚」の「その他」の中の「このアプリ」から、いつでも見られます。") : null));
    document.body.append(box); addEventListener("keydown", key);
    fetch("/tour/list.json", { cache: "no-cache" }).then(r => (r.ok ? r.json() : null)).catch(() => null).then(j => {
      pages = (Array.isArray(j?.pages) ? j.pages : []).filter(p => /^[\w-]+\.(jpe?g|png|webp)$/i.test(String(p?.file || ""))).slice(0, 40);
      if (pages.length) go(0);
      else { say.textContent = "説明を読み込めませんでした。電波のよい場所で、「このアプリ」から開き直してください。"; next.disabled = false; next.textContent = first ? "使い始める" : "閉じる"; }
    });
  });
}
signed.then(async () => {
  if (LS.get("seibi-howto") === "show" && standalone) LS.set("seibi-howto", "done");
  if (wantShoot) return;   // すぐ撮る入口から開いたときは、じゃましない (次に開いたときに出す)
  if (!document.body) await new Promise(ok => addEventListener("DOMContentLoaded", ok));
  if (LS.get("seibi-tour") === "show") await tour(true);   // 名前の次に、機能の説明のスライド
  if (LS.get("seibi-howto") === "show") howto(true);         // そのあと、ホーム画面への入れ方
});

/* ---------- 新しい版が出たら知らせる ----------
   ホーム画面アプリは、閉じずに使い続けると古い画面のままになる。そこで、画面に入っている版のしるし (window.SEIBI_B) と
   サーバーの版のしるし (/api/hello の b) をくらべ、ちがっていたら上に「新しい版に更新する」を出す。
   しばらく離れていて戻ってきたときで、何も作業していなければ、たずねずに読み込み直す。 */
const BUILD = window.SEIBI_B || "";
const SS = { get: k => { try { return sessionStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { sessionStorage.setItem(k, v); } catch {} } };
let hiddenAt = 0, lastCheck = 0, updBar = null;
const busy = () => !!(window.SEIBI_APP?.busy?.() || document.querySelector("#sheet.on, #seibi-shoot, #seibi-gate") || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || ""));
const reloadNow = () => { SS.set("seibi-upd", String(Date.now())); location.reload(); };
function showUpdate() {
  if (updBar || !document.body) return;
  updBar = el("div", { id: "seibi-update", role: "status", style: "position:fixed;left:8px;right:8px;top:calc(8px + env(safe-area-inset-top));z-index:40;background:var(--bg);color:var(--ink);border:2px solid var(--ink);border-radius:16px;padding:10px;display:grid;grid-template-columns:2fr 1fr;gap:8px;box-shadow:0 6px 24px #0005" },
    el("button", { type: "button", class: "pri", style: "min-height:64px;font-size:18px", onclick: reloadNow }, "新しい版に更新する"),
    el("button", { type: "button", style: "min-height:64px", onclick: () => { updBar.remove(); updBar = null; } }, "あとで"));
  document.body.append(updBar);
}
/* 返すのは "new" (新しい版がある) / "same" (最新) / "" (確かめられなかった) */
async function checkUpdate(auto, force) {
  if (!BUILD) return "";
  if (!force && Date.now() - lastCheck < 20000) return "";
  lastCheck = Date.now();
  let j = null; try { const r = await fetch("/api/hello", { cache: "no-store" }); j = r.ok ? await r.json() : null; } catch {}
  if (!j?.b) return "";
  if (j.b === BUILD) return "same";
  const justDid = Date.now() - (Number(SS.get("seibi-upd")) || 0) < 60000;   // 読み込み直したばかりなら、くり返さない
  if (auto && !justDid && !busy()) reloadNow(); else showUpdate();
  return "new";
}
document.addEventListener("visibilitychange", () => { if (document.hidden) hiddenAt = Date.now(); else checkUpdate(hiddenAt > 0 && Date.now() - hiddenAt > 30000); });
setInterval(() => { if (!document.hidden) checkUpdate(false); }, 10 * 60000);
hello.then(info => { if (BUILD && info?.b && info.b !== BUILD) checkUpdate(true, true); });
function verRow(info) {
  const msg = el("span", { role: "status" });
  const b = el("button", { type: "button", class: "ghost", style: "min-height:44px;font-size:14px", onclick: async () => { b.disabled = true; msg.textContent = " 確かめています…"; const r = await checkUpdate(false, true); msg.textContent = r === "same" ? " いまの版が最新です。" : r === "new" ? " 新しい版があります。上の「新しい版に更新する」を押してください。" : " 確かめられませんでした。"; b.disabled = false; } }, "最新か確かめる");
  return el("div", { class: "time", style: "margin-top:10px" }, "アプリの版: " + (info?.v || "不明") + (BUILD ? " (" + BUILD + ")" : ""), " ", b, msg);
}

/* ---------- すぐ撮れる画面 (ホーム画面の入口・ウィジェットから開く) ----------
   アドレスが /shoot か ?do=shoot のとき、開いたらすぐカメラを映す。画面を押すたびに1枚撮って、ためていく (ホームの「写真を撮る」と同じ扱い)。
   カメラを映せないときは、押すと端末のカメラが開く大きなボタンに変える。
   iPhone のホーム画面アプリでは映像が横倒しになる不具合が報告されているので (iOS 26)、そこでは最初から端末のカメラを使う。 */
const wantShoot = location.pathname === "/shoot" || new URLSearchParams(location.search).get("do") === "shoot";
const shootUrl = location.origin + "/shoot";
let shootOpen = false;
function shoot() {
  const A = window.SEIBI_APP;
  if (shootOpen || !A?.take) return;
  shootOpen = true;
  let stream = null, track = null, shots = 0, busy = false, lit = false, live = false, starting = false;
  const video = el("video", { playsinline: true, autoplay: true, style: "position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#000;display:none" });
  video.muted = true;
  const flash = el("div", { style: "position:absolute;inset:0;background:#fff;opacity:0;pointer-events:none" });
  const hint = el("div", { style: "position:absolute;left:0;right:0;bottom:14px;text-align:center;font-weight:800;font-size:20px;text-shadow:0 1px 6px #000,0 0 2px #000;pointer-events:none;display:none" }, "画面を押すと撮れます");
  const big = el("div", { style: "position:absolute;inset:0;display:grid;place-items:center;text-align:center;padding:24px;font-weight:800;font-size:26px;line-height:1.6" }, "カメラを準備しています…");
  const stage = el("button", { type: "button", id: "seibi-shutter", "aria-label": "写真を撮る", style: "position:relative;border:0;border-radius:0;padding:0;margin:0;background:#000;color:#fff;min-height:0;overflow:hidden;touch-action:manipulation;font:inherit" }, video, big, flash, hint);
  const file = el("input", { type: "file", accept: "image/*", capture: "environment", hidden: true });
  const count = el("div", { role: "status", style: "font-weight:700;font-size:16px;line-height:1.4;min-width:0" });
  const native = el("button", { type: "button", style: "min-height:48px;font-size:14px;padding:4px 10px;display:none;background:#222;color:#fff;border-color:#555", onclick: () => file.click() }, "端末のカメラで撮る");
  const lamp = el("button", { type: "button", style: "min-height:76px;font-size:18px;display:none;background:#222;color:#fff;border-color:#555", onclick: async () => { try { lit = !lit; await track.applyConstraints({ advanced: [{ torch: lit }] }); lamp.textContent = lit ? "ライトを消す" : "ライト"; } catch { lit = false; } } }, "ライト");
  const shut = el("button", { type: "button", style: "min-height:76px;font-size:18px;background:#222;color:#fff;border-color:#555", onclick: () => close(false) }, "閉じる");
  const send = el("button", { type: "button", class: "pri", style: "min-height:76px;font-size:22px", onclick: () => close(true) });
  const foot = el("div", { style: "display:grid;grid-template-columns:1fr 2fr;gap:8px;padding:8px 8px calc(8px + env(safe-area-inset-bottom))" }, shut, send);
  const box = el("div", { id: "seibi-shoot", style: "position:fixed;inset:0;z-index:900;background:#000;color:#fff;display:grid;grid-template-rows:auto minmax(0,1fr) auto" },
    el("div", { style: "display:flex;align-items:center;justify-content:space-between;gap:8px;padding:calc(8px + env(safe-area-inset-top)) 10px 8px" }, count, native), stage, foot, file);
  const paint = () => {
    const n = A.heldN ? A.heldN() : shots, w = A.work ? A.work() : "";
    count.textContent = shots ? shots + "枚撮りました" : w ? "「" + w + "」の記録に入ります" : "撮った写真はたまります。あとでまとめて送れます";
    send.textContent = n ? n + "枚を送る" : "まだ0枚です"; send.disabled = !n;
  };
  const took = f => { A.take(f); shots++; paint(); try { navigator.vibrate?.(30); } catch {} };
  const off = () => { try { stream?.getTracks().forEach(t => t.stop()); } catch {} stream = null; track = null; live = false; lit = false; };
  const plain = why => {   // カメラを映せないとき: 押すと端末のカメラが開く
    off(); video.style.display = "none"; hint.style.display = "none"; native.style.display = "none"; lamp.style.display = "none";
    foot.style.gridTemplateColumns = "1fr 2fr"; if (lamp.parentNode) lamp.remove();
    big.style.display = "grid"; big.replaceChildren(el("div", null, el("div", { style: "font-size:64px;line-height:1" }, "📷"), el("div", null, "ここを押すと"), el("div", null, "カメラが開きます"), why && el("div", { style: "font-size:14px;font-weight:400;margin-top:12px;opacity:.8" }, why)));
  };
  const start = async () => {
    if (starting || live || !shootOpen) return;
    if (!navigator.mediaDevices?.getUserMedia || (ios && standalone)) return plain("");
    starting = true;
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
      if (!shootOpen || document.hidden) { s.getTracks().forEach(t => t.stop()); starting = false; return; }
      stream = s; track = s.getVideoTracks()[0] || null; video.srcObject = s;
      try { await video.play(); } catch {}
      live = true; video.style.display = "block"; big.style.display = "none"; hint.style.display = "block"; native.style.display = "";
      let caps = {}; try { caps = track?.getCapabilities?.() || {}; } catch {}
      if (caps.torch) { lamp.style.display = ""; lamp.textContent = "ライト"; if (!lamp.parentNode) foot.prepend(lamp); foot.style.gridTemplateColumns = "1fr 1fr 2fr"; }
      if (track) track.onended = () => { if (shootOpen && live) plain(""); };
    } catch (e) {
      plain(e?.name === "NotAllowedError" ? "この画面でのカメラが許可されていません。端末のカメラを使います。" : "");
    }
    starting = false;
  };
  const snap = async () => {
    if (busy || !video.videoWidth) return;
    busy = true;
    try {
      const c = document.createElement("canvas"); c.width = video.videoWidth; c.height = video.videoHeight;
      c.getContext("2d").drawImage(video, 0, 0);
      flash.style.transition = "none"; flash.style.opacity = ".8"; requestAnimationFrame(() => { flash.style.transition = "opacity .3s"; flash.style.opacity = "0"; });
      const blob = await new Promise(r => c.toBlob(r, "image/jpeg", 0.92));
      if (blob) took(new File([blob], "shot-" + Date.now() + ".jpg", { type: "image/jpeg", lastModified: Date.now() }));
    } catch {}
    busy = false;
  };
  stage.addEventListener("click", () => { if (live) snap(); else if (!starting) file.click(); });
  file.addEventListener("change", () => { const fs = [...file.files]; file.value = ""; for (const f of fs) took(f); });
  const vis = () => { if (!shootOpen) return; if (document.hidden) { if (live) { off(); video.style.display = "none"; hint.style.display = "none"; big.style.display = "grid"; big.textContent = "カメラを準備しています…"; } } else if (!live && !(ios && standalone)) start(); };
  document.addEventListener("visibilitychange", vis);
  const tick = setInterval(paint, 500);
  function close(andSend) {
    shootOpen = false; clearInterval(tick); document.removeEventListener("visibilitychange", vis); off(); box.remove();
    if (wantShoot && (location.pathname === "/shoot" || location.search)) { try { history.replaceState(null, "", "/" + location.hash); } catch {} }
    if (andSend && A.send) A.send(); else if (location.hash && location.hash !== "#") location.hash = "";
  }
  document.body.append(box); paint(); start();
}
if (wantShoot) signed.then(async () => { for (let i = 0; i < 150 && !(window.SEIBI_APP?.take && document.body); i++) await wait(100); shoot(); });
function shootRow() {
  const msg = el("div", { class: "time", role: "status" });
  const copy = async () => { try { await navigator.clipboard.writeText(shootUrl); msg.textContent = "アドレスをコピーしました。"; } catch { msg.textContent = "コピーできませんでした。下のアドレスを長押しして、コピーしてください。"; } };
  return el("div", { style: "display:grid;gap:8px" },
    el("div", null, el("b", null, "ホーム画面からすぐ撮る")),
    el("div", { class: "time" }, ios
      ? "iPhone: 「ショートカット」アプリで「URLを開く」を作り、下のアドレスを入れます。ホーム画面のウィジェットに置くと、押すだけで撮影の画面が開きます。Safari で開くので、最初の1回だけ名前を入れます。"
      : "Android: ホーム画面でこのアプリのアイコンを長押しすると「写真を撮る」が出ます。それを長押ししたまま動かすと、ホーム画面に置けます。出ないときは、アプリを入れ直してください。"),
    el("div", { class: "row" }, el("button", { type: "button", onclick: shoot }, "撮影の画面を開く"), el("button", { type: "button", onclick: copy }, "アドレスをコピー")),
    el("div", { class: "time", style: "user-select:all;-webkit-user-select:all;word-break:break-all" }, shootUrl), msg);
}

/* AIの自動仕分けが使えるかを、この画面から確かめる */
const AI_SAY = {
  "no-key": "AIのキーがまだ入っていません。写真は手で仕分けます。",
  key: "AIのキーが正しくないようです。キーをコピーし直して、入れ直してください。",
  denied: "キーは入っていますが、Google に断られました。Google AI Studio のキーの一覧に「Free tier unavailable」と出ていないか見てください。",
  rate: "キーは入っていますが、いまは回数の上限に当たっています。1分ほどしてからもう一度押してください。",
  net: "Google につながりませんでした。少ししてからもう一度押してください。",
  ai: "キーは入っていますが、AIから答えが返りませんでした。"
};
function aiRow(info) {
  const say = el("div", { class: "time" }, info?.ai ? "AIの自動仕分け: キーが入っています。" : "AIの自動仕分け: " + AI_SAY["no-key"]);
  const more = el("div", { class: "time", style: "font-size:12px;word-break:break-all" });
  const b = el("button", { type: "button", onclick: async () => {
    b.disabled = true; say.textContent = "AIの自動仕分け: 確かめています…"; more.textContent = "";
    let j = null;
    try { const r = await api("ai/check"); j = r.ok ? await r.json() : { ok: false, why: r.status === 404 ? "old" : "net" }; } catch { j = { ok: false, why: "net" }; }
    say.textContent = "AIの自動仕分け: " + (j.ok ? "使えます。" + (info?.ai ? "" : "アプリを開き直すと、自動仕分けが始まります。") : j.why === "old" ? "アプリが古いようです。開き直してからもう一度押してください。" : AI_SAY[j.why] || AI_SAY.ai);
    more.textContent = j.ok ? "使うAI: " + j.model : j.status ? "くわしく: " + j.status + (j.model ? " " + j.model : "") + (j.detail ? " " + j.detail : "") : "";
    b.disabled = false;
  } }, "AIを確かめる");
  return el("div", { style: "display:grid;gap:8px" }, say, el("div", { class: "row" }, b), more);
}
/* 名前を登録した人の一覧 (登録の早い順)。ほかの人が入ると、開いたままでも増える */
function peopleRow() {
  const all = [...col("accts").values()].filter(v => v?.name).sort((a, b) => (a.at || 0) - (b.at || 0)).map(v => v.name), mine = acct?.name || "";
  const others = all.filter(n => n !== mine);
  return el("div", { id: "seibi-people" }, el("b", null, "登録している人 (" + all.length + "人): "),
    all.map((n, i) => [i ? "、" : "", n, n === mine ? " (自分)" : ""]),
    others.length ? null : el("div", { class: "time" }, "ほかの人は、まだ登録していません。アプリのアドレスを開いて名前を入れると、ここに出ます。"));
}
function panel() {
  const box = el("div", { style: "display:grid;gap:10px;margin-top:8px" }), aiBox = el("div");
  const live = () => { if (!box.isConnected) { subs.get("accts")?.delete(live); return; } paint(); };
  (subs.get("accts") || subs.set("accts", new Set()).get("accts")).add(live);
  hello.then(info => aiBox.replaceChildren(aiRow(info), verRow(info)));
  const paint = () => {
    const st = pushState();
    const say = st === "on" ? "通知はオンです。下の4つを、この端末に届けます。いらないものは、押して止められます。"
      : st === "denied" ? "通知がこの端末の設定で止められています。端末の設定で、このアプリの通知を許可してください。"
      : st === "none" ? (ios && !standalone ? "iPhone は、共有から「ホーム画面に追加」して、ホーム画面のアイコンから開くと通知を使えます (iOS 16.4 以降)。" : "この端末やブラウザでは通知を使えません。開いているあいだの確認は、これまでどおり画面に出ます。")
      : "通知をオンにすると、アプリを閉じていても、自分の予定の1時間前と時刻、だれかが作業を始めたこと、終え忘れの確認が届きます。あとで、種類ごとに止められます。";
    const note = el("div", { class: "draft", role: "status" });
    const act = f => async e => { const b = e.currentTarget; b.disabled = true; try { await f(); } catch { note.textContent = "うまくいきませんでした。電波のよい場所でもう一度押してください。"; } b.disabled = false; if (!note.textContent) paint(); };
    box.replaceChildren(...[
      el("div", null, el("b", null, "この端末で使っている人: "), acct?.name || "", " ", el("button", { type: "button", class: "ghost", style: "min-height:44px;font-size:14px", onclick: () => { LS.del("seibi-acct"); location.reload(); } }, "名前を変える")),
      peopleRow(),
      el("div", { class: "row" }, el("button", { type: "button", onclick: () => tour(false) }, "機能の説明を見る (スライド)"), el("button", { type: "button", onclick: () => howto(false) }, "ホーム画面への入れ方を見る")),
      el("div", { class: "time" }, say),
      st === "off" && el("div", { class: "row wide" }, el("button", { type: "button", class: "pri", style: "min-height:68px;font-size:20px", onclick: act(async () => { const r = await pushOn(); if (r === "denied") note.textContent = "通知が許可されませんでした。"; }) }, "通知を受け取る")),
      st === "on" && el("div", { style: "display:grid;gap:6px" }, KINDS.map(([k, t]) => { const off = mute().includes(k); return el("button", { type: "button", "aria-pressed": String(!off), style: "min-height:52px;display:flex;justify-content:space-between;align-items:center;gap:10px;text-align:left;font-size:15px;font-weight:700;padding:6px 14px" + (off ? ";color:var(--mute)" : ";border-color:var(--ink)"), onclick: act(() => setMute(k, !off)) }, el("span", null, t), el("b", { style: "flex:none" }, off ? "オフ" : "オン")); })),
      st === "on" && el("div", { class: "row" },
        el("button", { type: "button", onclick: act(async () => { const r = await post("push/test", { endpoint }); const j = await r.json().catch(() => ({})); note.textContent = j.ok ? "テストの通知を送りました。数秒で届きます。" : "通知を送れませんでした。「通知を止める」を押してから、もう一度オンにしてください。"; }) }, "テストの通知を送る"),
        el("button", { type: "button", class: "ghost", onclick: act(pushOff) }, "通知を止める")),
      note].filter(Boolean));
  };
  paint();
  return el("div", null, el("h2", null, "このアプリ"), box, el("div", { style: "margin-top:14px;padding-top:12px;border-top:1px solid var(--line, #8884)" }, shootRow()), el("div", { style: "margin-top:14px;padding-top:12px;border-top:1px solid var(--line, #8884)" }, aiBox));
}
/* 作業を始めたときに、通知がまだなら下に小さく案内を出す (押したときだけ許可を聞く) */
function nudge() {
  if (pushState() !== "off" || document.getElementById("seibi-nudge") || Date.now() - (Number(LS.get("seibi-nudge")) || 0) < 7 * 864e5) return;
  const close = () => { LS.set("seibi-nudge", String(Date.now())); bar.remove(); };
  const bar = el("div", { id: "seibi-nudge", style: "position:fixed;left:8px;right:8px;bottom:8px;z-index:30;background:var(--bg);color:var(--ink);border:2px solid var(--ink);border-radius:16px;padding:10px;display:grid;gap:8px;box-shadow:0 6px 24px #0005" },
    el("div", { style: "font-weight:700;font-size:15px" }, "終え忘れの確認を、通知で受け取りますか? アプリを閉じていても届きます。"),
    el("div", { style: "display:grid;grid-template-columns:1.6fr 1fr;gap:8px" },
      el("button", { type: "button", class: "pri", style: "min-height:60px;font-size:18px", onclick: async () => { try { await pushOn(); } catch {} close(); } }, "受け取る"),
      el("button", { type: "button", style: "min-height:60px", onclick: close }, "あとで")));
  document.body.append(bar);
}

window.SEIBI_APP = {
  get name() { return acct?.name || ""; },
  panel,
  /* スマホのカレンダーに出す予定の一覧のアドレス (人ごと。名前のかわりに、推測できない文字列が入る) */
  async calLink() { const r = await post("cal/link", { uid: acct?.id || "" }), j = await r.json().catch(() => ({})); if (!j.token) throw new Error("link"); return location.origin + "/api/cal/" + j.token + ".ics"; },
  shoot,
  /* 画面が「この端末の人が入っている作業」と予定時間を知らせてくる。通知の送り先を決めるのに使う */
  job(id, plan) {
    id = id || ""; plan = Math.round(plan || 0);
    if (id === job.id && plan === job.plan) return;
    const fresh = id && id !== job.id; job = { id, plan };
    if (endpoint) post("push/job", { endpoint, job: id, who: acct?.name || "", uid: acct?.id || "", plan }).catch(() => {});
    if (fresh) nudge();
  }
};
window.claude = { use: async name => { const info = await signed; return name === "db" ? db : name === "assets" ? assets : name === "user" ? { id: async () => acct.id, name: async () => acct.name } : name === "sample" ? (info?.ai ? sample : null) : null; } };

if ("serviceWorker" in navigator) addEventListener("load", () => { navigator.serviceWorker.register("/sw.js").catch(() => {}); });
})();

/* 整備ノート: サーバー側 (Cloudflare Workers)。
   - 画面の部品 (public/) はそのまま配る。
   - /api/* と /_blob/* だけがここを通る。
   - データ (やりとり・車・作業・やること・監修) は Room という保存先 (Durable Object + SQLite) に1つにまとめて入れ、
     変更は WebSocket でつながっている全員の画面にすぐ配る。
   - 写真は月ごとの Room (ph:202612 など) に分けて入れる。
   - AI (Gemini) の鍵は Cloudflare の Secret (GEMINI_API_KEY) に置き、画面には渡さない。
   - 合言葉 (APP_PASS) を Secret に入れると、合言葉を知っている人だけが読み書きできる。入れなければだれでも使える。 */
import { DurableObject } from "cloudflare:workers";
import { vapidKeys, sendPush } from "./push.js";
import REF from "../seed/ref.json";
import CARS from "../seed/cars.json";
import BUILD from "./build.json";

const VERSION = "2026-12-10.30";
const GEM = "https://generativelanguage.googleapis.com/v1beta";
const PHOTO_ID = /^(\d{6})-[A-Za-z0-9_-]{22}$/;
const MAX_PHOTO = 1500000, MAX_DOC = 200000;

const json = (data, status = 200, headers = {}) =>
  new Response(typeof data === "string" ? data : JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
const sha = async text => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const room = (env, name) => env.ROOM.get(env.ROOM.idFromName(name));

/* 合言葉: 画面は合言葉そのものではなく SHA-256 を送る (x-seibi-key、WebSocket は ?k=) */
async function allowed(req, env, url) {
  if (!env.APP_PASS) return true;
  const got = req.headers.get("x-seibi-key") || url.searchParams.get("k") || "";
  return got.length === 64 && got === await sha(String(env.APP_PASS).normalize("NFKC").trim());
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url), p = url.pathname;
    try {
      if (p.startsWith("/_blob/")) {
        const id = decodeURIComponent(p.slice(7)), m = PHOTO_ID.exec(id);
        if (!m || req.method !== "GET") return new Response("not found", { status: 404 });
        return room(env, "ph:" + m[1]).fetch(new Request(url.origin + "/photo/get?id=" + id));
      }
      if (!p.startsWith("/api/")) return env.ASSETS.fetch(req);
      if (p === "/api/hello") return json({ pass: !!env.APP_PASS, ai: !!env.GEMINI_API_KEY, v: VERSION, b: BUILD.b });
      /* スマホのカレンダーに出す予定の一覧。カレンダーのアプリは合言葉を送れないので、人ごとの推測できないアドレスで守る */
      const cal = /^\/api\/cal\/([A-Za-z0-9_-]{20,40})\.ics$/.exec(p);
      if (cal && (req.method === "GET" || req.method === "HEAD")) return room(env, "main").fetch(new Request(url.origin + "/cal/feed?t=" + cal[1]));
      if (!(await allowed(req, env, url))) return json({ error: "pass" }, 401);
      if (p === "/api/photo" && req.method === "POST") {
        const d = new Date(), ym = d.getUTCFullYear() + String(d.getUTCMonth() + 1).padStart(2, "0");
        const id = ym + "-" + b64url(crypto.getRandomValues(new Uint8Array(16)));
        return room(env, "ph:" + ym).fetch(new Request(url.origin + "/photo/put?id=" + id, { method: "POST", headers: { "content-type": req.headers.get("content-type") || "image/jpeg" }, body: req.body }));
      }
      if (p.startsWith("/api/photo/") && req.method === "DELETE") {
        const id = decodeURIComponent(p.slice(11)), m = PHOTO_ID.exec(id);
        if (!m) return json({ error: "id" }, 400);
        return room(env, "ph:" + m[1]).fetch(new Request(url.origin + "/photo/del?id=" + id, { method: "POST" }));
      }
      /* データの引っ越し用 (tools/import-data.mjs): 前のサイトと同じ id のまま写真を入れる (記録の中の写真の id を書きかえずにすむ)。
         同じ id の写真がもうあれば、上書きせずに飛ばす ({ skipped: true })。 */
      if (p.startsWith("/api/photo/") && req.method === "PUT") {
        const id = decodeURIComponent(p.slice(11)), m = PHOTO_ID.exec(id);
        if (!m) return json({ error: "id" }, 400);
        return room(env, "ph:" + m[1]).fetch(new Request(url.origin + "/photo/put?keep=1&id=" + id, { method: "POST", headers: { "content-type": req.headers.get("content-type") || "image/jpeg" }, body: req.body }));
      }
      if (p === "/api/ai" && req.method === "POST") return ai(req, env, url, ctx);
      if (p === "/api/ai/check" && req.method === "GET") return aiCheck(env);
      if (p === "/api/seed/ref" && req.method === "GET") return seedRef(env, url);
      if (p === "/api/seed/cars" && req.method === "GET") return seedCars(env, url);
      if (["/api/sync", "/api/write", "/api/ws", "/api/export", "/api/ai/stats", "/api/push/key", "/api/push/sub", "/api/push/job", "/api/push/prefs", "/api/push/test", "/api/cal/link"].includes(p)) return room(env, "main").fetch(req);
      return json({ error: "not-found" }, 404);
    } catch (e) {
      return json({ error: "server", detail: String(e?.message || e).slice(0, 200) }, 500);
    }
  }
};

/* ---------- AI (Gemini) ----------
   画面が作った依頼文 (JSON) をそのまま Gemini に渡し、答えをそのまま返す。鍵はここで足す。
   使うモデルは、鍵で使えるモデルの一覧から新しい flash / flash-lite を選ぶ。GEMINI_MODEL を入れるとそれを先に試す。
   混んでいる (429) ・見つからない (404) ときは次のモデルを試す。 */
let MODELS = null, MODELS_AT = 0;
const ver = n => parseFloat((/gemini-(\d+(?:\.\d+)?)/.exec(n) || [])[1] || "0");
async function models(env) {
  if (MODELS && Date.now() - MODELS_AT < 6 * 3600e3) return MODELS;
  let names = [];
  try {
    const r = await fetch((env.GEMINI_BASE || GEM) + "/models?pageSize=1000", { headers: { "x-goog-api-key": env.GEMINI_API_KEY } });
    if (r.ok) names = ((await r.json()).models || []).filter(m => (m.supportedGenerationMethods || []).includes("generateContent")).map(m => String(m.name || "").replace(/^models\//, ""));
  } catch {}
  const pick = re => names.filter(n => re.test(n)).sort((a, b) => ver(b) - ver(a)).slice(0, 2);
  const flash = pick(/^gemini-\d+(\.\d+)?-flash$/), lite = pick(/^gemini-\d+(\.\d+)?-flash-lite$/);
  MODELS = { flash: flash.length ? flash : ["gemini-3.8-flash", "gemini-3.6-flash"], lite: lite.length ? lite : ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"] };
  if (names.length) MODELS_AT = Date.now();
  return MODELS;
}
/* 考える深さ (ライカさん 2026-12-10 12:16「少しチャットのAIの返答が遅いのは改善できない？」):
   Gemini 3 の Flash は、何も指定しないと thinkingLevel が medium (3 Flash は high) で、答えまでに時間がかかる。
   画面が think=low を付けた依頼 (チャットの仕分け・答え・書き込み・操作の提案など) は、Flash を low、Flash-Lite を minimal にする。
   think=auto (作業案内・作業のまとめ・本を直す・整理) は、モデルの決まりのまま。Gemini 2.5 Flash は thinkingBudget 0。
   依頼文は画面 (app.js) が {"generationConfig":{"responseMimeType":"application/json"},"contents":...} の順で作る。先頭の generationConfig だけを差しかえ、
   大きい本文 (写真) は読み直さない (無料の枠は CPU 時間が短いため)。形がちがう (古い画面) ときは、そのまま送る。
   Google に断られた (400) ときは、考える深さを付けずに同じモデルでもう一度送る。
   かかった時間は、内容を入れずに数字だけ保存し (Room の kv の aistats、新しい80件)、GET /api/ai/stats で見られる。 */
const GC_HEAD = '{"generationConfig":{"responseMimeType":"application/json"}';
const thinkFor = (name, lv) => {
  if (lv !== "low") return null;
  if (ver(name) >= 3) return { thinkingLevel: /flash-lite/.test(name) ? "minimal" : "low" };
  if (/^gemini-2\.5-flash$/.test(name)) return { thinkingBudget: 0 };
  return null;
};
async function ai(req, env, url, ctx) {
  if (!env.GEMINI_API_KEY) return json({ error: "no-ai" }, 503);
  const body = new Uint8Array(await req.arrayBuffer());
  if (body.byteLength > 6000000) return json({ error: "too-large" }, 413);
  const m = await models(env), quick = url.searchParams.get("tier") === "quick", lv = url.searchParams.get("think") === "low" ? "low" : "auto";
  const tag = (/^[a-z]{1,12}$/.exec(url.searchParams.get("tag") || "") || [""])[0], nimg = Math.min(20, Number(url.searchParams.get("n")) || 0);
  const head = new TextDecoder().decode(body.subarray(0, GC_HEAD.length)) === GC_HEAD;
  const pack = cfg => new Blob([GC_HEAD.slice(0, -1) + ',"thinkingConfig":' + JSON.stringify(cfg) + "}", body.subarray(GC_HEAD.length)]);
  const call = (name, b) => fetch((env.GEMINI_BASE || GEM) + "/models/" + name + ":generateContent", { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY }, body: b });
  const order = [...new Set([env.GEMINI_MODEL, ...(quick ? [m.lite[0], m.flash[0], m.lite[1]] : [m.flash[0], m.flash[1], m.lite[0]])].filter(Boolean))];
  const t0 = Date.now(), tries = [];
  const log = e => { const p = room(env, "main").fetch(new Request(url.origin + "/ai/log", { method: "POST", body: JSON.stringify({ t: t0, tag, tier: quick ? "quick" : "default", think: lv, ms: Date.now() - t0, tries, kb: Math.round(body.byteLength / 1024), n: nimg, ...e }) })).catch(() => {}); if (ctx?.waitUntil) ctx.waitUntil(p); };
  let last = 0, detail = "";
  for (const name of order) {
    const cfg = head ? thinkFor(name, lv) : null;
    let s = Date.now(), r = await call(name, cfg ? pack(cfg) : body), th = cfg ? (cfg.thinkingLevel || "b" + cfg.thinkingBudget) : "";
    if (r.status === 400 && cfg) { tries.push([name, 400, Date.now() - s, th]); s = Date.now(); th = ""; r = await call(name, body); }
    tries.push([name, r.status, Date.now() - s, th]);
    if (r.ok) {
      const text = await r.text(), num = k => Number((new RegExp('"' + k + '"\\s*:\\s*(\\d+)').exec(text) || [])[1] || 0);
      log({ ok: 1, model: name, in: num("promptTokenCount"), out: num("candidatesTokenCount"), th: num("thoughtsTokenCount") });
      return new Response(text, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-seibi-model": name, "x-seibi-ms": String(Date.now() - t0) } });
    }
    last = r.status; detail = (await r.text()).slice(0, 300);
    if (![429, 404, 403, 500, 503].includes(r.status)) break;
  }
  log({ ok: 0, st: last });
  return json({ error: last === 429 ? "rate" : "ai", status: last, detail }, last === 429 ? 429 : 502);
}

/* 鍵が効いているかを確かめる。モデルの一覧を取り、短い文を1つだけ送ってみる。
   回数を使いすぎないように、30秒は同じ答えを返す。答えに鍵は含めない (Google の説明文の長い数字も伏せる)。 */
let CHECK = null, CHECK_AT = 0;
const why = async r => { const t = await r.text(); let m = t; try { const e = JSON.parse(t).error; m = (e.status ? e.status + ": " : "") + (e.message || ""); } catch {} return m.replace(/\d{6,}/g, "…").replace(/\s+/g, " ").slice(0, 200); };
async function aiCheck(env) {
  if (!env.GEMINI_API_KEY) return json({ ok: false, why: "no-key" });
  if (CHECK && Date.now() - CHECK_AT < 30000) return json(CHECK);
  const done = o => { CHECK = o; CHECK_AT = Date.now(); return json(o); };
  const head = { "x-goog-api-key": env.GEMINI_API_KEY };
  let r;
  try { r = await fetch((env.GEMINI_BASE || GEM) + "/models?pageSize=1000", { headers: head }); } catch { return json({ ok: false, why: "net" }); }
  if (!r.ok) return done({ ok: false, why: [400, 401].includes(r.status) ? "key" : r.status === 403 ? "denied" : "ai", step: "list", status: r.status, detail: await why(r) });
  MODELS = null;
  const m = await models(env), order = [...new Set([env.GEMINI_MODEL, m.lite[0], m.flash[0], m.lite[1], m.flash[1]].filter(Boolean))];
  let last = 0, detail = "", model = "";
  for (const name of order) {
    model = name;
    try { r = await fetch((env.GEMINI_BASE || GEM) + "/models/" + name + ":generateContent", { method: "POST", headers: { ...head, "content-type": "application/json" }, body: JSON.stringify({ contents: [{ parts: [{ text: "「ok」とだけ返してください。" }] }] }) }); } catch { return json({ ok: false, why: "net" }); }
    if (r.ok) return done({ ok: true, model: name });
    last = r.status; detail = await why(r);
    if (![429, 404, 403, 500, 503].includes(last)) break;
  }
  return done({ ok: false, why: last === 429 ? "rate" : last === 403 ? "denied" : [400, 401].includes(last) ? "key" : "ai", step: "ask", status: last, model, detail });
}

/* ---------- 手順書の入れこみ ----------
   ネットで調べて作った手順書 (ZC32S の エンジンオイル交換 と ブレーキフルード交換、seed/ref.json) を保存先に入れる。/api/seed/ref を開くと動く。
   図は public/ref/ に置いたものを写真置き場へ写す (id は名前から決まるので、何度開いても同じ)。
   すでにある項目・消した項目には手を付けない (確認や書き直しを消さないように)。車 ZC32S もいっしょに登録する。 */
async function seedRef(env, url) {
  const ym = REF.ym, ops = [];
  let photos = 0;
  for (const d of REF.docs) {
    const data = { ...d.data };
    if (d.file) {
      const id = ym + "-" + b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("ref/" + d.file))).slice(0, 16));
      const a = await env.ASSETS.fetch(new Request(url.origin + "/ref/" + d.file + ".jpg"));
      if (!a.ok) return json({ ok: false, error: "asset", file: d.file, status: a.status }, 500);
      const buf = await a.arrayBuffer();
      const r = await room(env, "ph:" + ym).fetch(new Request(url.origin + "/photo/put?id=" + id, { method: "POST", headers: { "content-type": "image/jpeg" }, body: buf }));
      if (!r.ok) return json({ ok: false, error: "photo", file: d.file, status: r.status }, 500);
      data.img = id; data.bytes = buf.byteLength; photos++;
    }
    ops.push({ op: "add", path: d.path, data });
  }
  const r = await room(env, "main").fetch(new Request(url.origin + "/api/write", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cid: "seed", ops }) }));
  const j = await r.json().catch(() => ({}));
  return json({ ok: r.ok, photos, added: (j.rev || 0) - (j.prev || 0), of: ops.length });
}

/* ---------- 車の入れこみ ----------
   ZC32S の3台 (キススポ・銀スポ・あたた、seed/cars.json)。もとの「スイフトスポーツ」の登録を「銀スポ」に改名し (いまある手順書は、すべて銀スポの本になる)、
   キススポ と あたた を足す。/api/seed/cars を開くと動く。車は、まだないときだけ入れる (消した車は戻さない)。改名は、登録が残っているときだけ。 */
async function seedCars(env, url) {
  const ops = CARS.docs.map(d => ({ op: d.op === "update" ? "update" : "add", path: d.path, data: d.data }));
  const r = await room(env, "main").fetch(new Request(url.origin + "/api/write", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cid: "seed", ops }) }));
  const j = await r.json().catch(() => ({}));
  return json({ ok: r.ok, changed: (j.rev || 0) - (j.prev || 0), of: ops.length });
}

/* 通知の種類: pre = 予定の1時間前、at = 予定の時刻、start = だれかが作業を始めた、ask = 終え忘れの確認。端末ごとに止められる */
const KINDS = ["pre", "at", "start", "ask"];
const offList = m => (Array.isArray(m) ? m : []).filter(k => KINDS.includes(k)).join(",");
const muted = (s, k) => String(s.off || "").split(",").includes(k);

/* ---------- 保存先 ---------- */
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql = this.sql = ctx.storage.sql;
    /* docs: 1行が1件のデータ。path は「items/abc」の形。data が NULL の行は消した印 (ほかの端末に消したことを伝えるために残す) */
    sql.exec("CREATE TABLE IF NOT EXISTS docs(path TEXT PRIMARY KEY, data TEXT, rev INTEGER NOT NULL)");
    sql.exec("CREATE INDEX IF NOT EXISTS docs_rev ON docs(rev)");
    sql.exec("CREATE TABLE IF NOT EXISTS photos(id TEXT PRIMARY KEY, type TEXT NOT NULL, body BLOB NOT NULL, at INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT)");
    sql.exec("CREATE TABLE IF NOT EXISTS subs(endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, who TEXT, job TEXT, at INTEGER NOT NULL)");
    /* uid = その端末を使っている人 (予定の通知の送り先)。off = その端末で止めている通知の種類 (pre,at,start,ask をカンマ区切り) */
    for (const c of ["uid TEXT", "off TEXT"]) { try { sql.exec("ALTER TABLE subs ADD COLUMN " + c); } catch {} }
    this.rev = sql.exec("SELECT COALESCE(MAX(rev),0) AS r FROM docs").one().r;
    this.epoch = this.kv("epoch") || this.kv("epoch", b64url(crypto.getRandomValues(new Uint8Array(9))));
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }
  kv(k, v) {
    if (v === undefined) return this.sql.exec("SELECT v FROM kv WHERE k = ?", k).toArray()[0]?.v ?? null;
    this.sql.exec("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", k, v);
    return v;
  }
  async fetch(req) {
    const url = new URL(req.url), p = url.pathname;
    if (p === "/api/ws") {
      if (req.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      pair[1].send(JSON.stringify({ t: "hello", epoch: this.epoch, rev: this.rev }));
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (p === "/api/sync") return json(this.sync(Number(url.searchParams.get("since")) || 0, url.searchParams.get("epoch") || ""));
    /* AIの返答にかかった時間 (数字だけ。依頼の中身・名前は入れない)。新しい80件を残す */
    if (p === "/ai/log" && req.method === "POST") {
      let a = []; try { a = JSON.parse(this.kv("aistats") || "[]"); } catch {}
      try { a.push(await req.json()); } catch {}
      this.kv("aistats", JSON.stringify(a.slice(-80)));
      return json({ ok: true });
    }
    if (p === "/api/ai/stats" && req.method === "GET") { let a = []; try { a = JSON.parse(this.kv("aistats") || "[]"); } catch {} return json({ v: VERSION, list: a }); }
    if (p === "/api/export") return json(this.sync(0, ""));
    if (p === "/api/cal/link" && req.method === "POST") {
      const b = await req.json().catch(() => ({})), uid = String(b?.uid || "").slice(0, 80);
      return uid ? json({ token: this.calToken(uid) }) : json({ error: "uid" }, 400);
    }
    if (p === "/cal/feed") {
      const uid = this.kv("ct:" + (url.searchParams.get("t") || ""));
      if (!uid) return new Response("not found", { status: 404 });
      return new Response(this.ics(uid, url.origin), { headers: { "content-type": "text/calendar; charset=utf-8", "cache-control": "no-store", "content-disposition": 'inline; filename="seibi-note.ics"', "x-content-type-options": "nosniff" } });
    }
    if (p === "/api/write" && req.method === "POST") {
      const b = await req.json(), r = this.write(b), started = this.started; this.started = [];
      if ((b?.ops || []).some(o => /^(jobs|plans)\//.test(String(o?.path || "")))) await this.plan();
      /* 新しく始まった作業は、全員の端末に知らせる (返事は待たせない) */
      if (started.length) this.ctx.waitUntil(Promise.all(started.map(j => this.announce(j, url.origin))).catch(() => {}));
      return json(r);
    }
    if (p === "/photo/put") {
      const type = req.headers.get("content-type") || "";
      if (!/^image\/(jpeg|png|webp)$/.test(type)) return json({ error: "type" }, 415);
      const id = url.searchParams.get("id");
      if (url.searchParams.get("keep") === "1" && this.sql.exec("SELECT 1 AS x FROM photos WHERE id = ?", id).toArray().length) return json({ id, skipped: true });
      const buf = await req.arrayBuffer();
      if (!buf.byteLength || buf.byteLength > MAX_PHOTO) return json({ error: "size" }, 413);
      this.sql.exec("INSERT OR REPLACE INTO photos(id,type,body,at) VALUES(?,?,?,?)", id, type, buf, Date.now());
      return json({ id });
    }
    if (p === "/photo/get") {
      const r = this.sql.exec("SELECT type, body FROM photos WHERE id = ?", url.searchParams.get("id")).toArray()[0];
      if (!r) return new Response("not found", { status: 404 });
      return new Response(r.body, { headers: { "content-type": r.type, "cache-control": "private, max-age=31536000, immutable" } });
    }
    if (p === "/photo/del") { this.sql.exec("DELETE FROM photos WHERE id = ?", url.searchParams.get("id")); return json({ ok: true }); }
    if (p === "/api/push/key") return json({ key: (await vapidKeys(this)).pub });
    if (p === "/api/push/sub" && req.method === "POST") {
      const b = await req.json(), s = b.sub || {};
      if (b.off) { this.sql.exec("DELETE FROM subs WHERE endpoint = ?", String(b.off)); return json({ ok: true }); }
      const okUrl = /^https:\/\//.test(s.endpoint || "") || (this.env.DEV_HTTP_PUSH === "1" && /^http:\/\/127\.0\.0\.1:/.test(s.endpoint || ""));   // DEV_HTTP_PUSH は手元の確認用
      if (!okUrl || !s.keys?.p256dh || !s.keys?.auth) return json({ error: "sub" }, 400);
      this.sql.exec("INSERT INTO subs(endpoint,p256dh,auth,who,job,at,uid,off) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth, who=excluded.who, job=excluded.job, at=excluded.at, uid=excluded.uid, off=excluded.off",
        s.endpoint, s.keys.p256dh, s.keys.auth, String(b.who || "").slice(0, 40), String(b.job || "").slice(0, 60), Date.now(), String(b.uid || "").slice(0, 80), offList(b.mute));
      await this.plan();
      return json({ ok: true });
    }
    if (p === "/api/push/job" && req.method === "POST") {
      const b = await req.json();
      const job = String(b.job || "").slice(0, 60);
      this.sql.exec("UPDATE subs SET job = ?, who = ? WHERE endpoint = ?", job, String(b.who || "").slice(0, 40), String(b.endpoint || ""));
      if (b.uid) this.sql.exec("UPDATE subs SET uid = ? WHERE endpoint = ?", String(b.uid).slice(0, 80), String(b.endpoint || ""));
      if (job && Number(b.plan) > 0) this.kv("plan:" + job, String(Math.min(1440, Math.round(Number(b.plan)))));
      await this.plan();
      return json({ ok: true });
    }
    /* 通知の種類ごとのオン・オフ (その端末だけ) */
    if (p === "/api/push/prefs" && req.method === "POST") {
      const b = await req.json();
      this.sql.exec("UPDATE subs SET off = ? WHERE endpoint = ?", offList(b.mute), String(b.endpoint || ""));
      await this.plan();
      return json({ ok: true });
    }
    if (p === "/api/push/test" && req.method === "POST") {
      const b = await req.json(), s = this.sql.exec("SELECT * FROM subs WHERE endpoint = ?", String(b.endpoint || "")).toArray()[0];
      if (!s) return json({ error: "no-sub" }, 404);
      const r = await this.push(s, { title: "整備ノート", body: "通知のテストです。この通知が出れば、この端末に通知が届きます。", tag: "test", url: "/#top" }, url.origin);
      return json({ ok: r >= 200 && r < 300, status: r });
    }
    return json({ error: "not-found" }, 404);
  }

  /* since より後に変わったものだけ返す。初回や保存先が作り直されたとき (epoch がちがう) は全部返す */
  sync(since, epoch) {
    const full = !(since > 0) || epoch !== this.epoch || since > this.rev;
    const rows = full ? this.sql.exec("SELECT path, data FROM docs WHERE data IS NOT NULL").toArray() : this.sql.exec("SELECT path, data FROM docs WHERE rev > ?", since).toArray();
    return '{"epoch":' + JSON.stringify(this.epoch) + ',"rev":' + this.rev + ',"full":' + full + ',"docs":[' + rows.map(r => '{"path":' + JSON.stringify(r.path) + ',"data":' + (r.data ?? "null") + "}").join(",") + "]}";
  }
  /* 書き込み。update は今ある内容に上書きで足す (ほかの端末が別の項目を直していても消さない)。終わったら全員に配る */
  write(b) {
    const prev = this.rev, out = []; this.started ||= [];
    for (const o of (Array.isArray(b?.ops) ? b.ops : []).slice(0, 50)) {
      const path = String(o?.path || "");
      if (!/^[a-z][a-z0-9_]{0,30}\/[^\u0000-\u001f]{1,300}$/.test(path)) continue;
      const cur = this.sql.exec("SELECT data FROM docs WHERE path = ?", path).toArray()[0];
      let data = null;
      if (o.op === "delete") { if (!cur || cur.data === null) continue; }
      else if (o.op === "update") { if (!cur || cur.data === null) continue; data = { ...JSON.parse(cur.data), ...(o.data && typeof o.data === "object" ? o.data : {}) }; }
      else if (o.op === "set") data = o.data && typeof o.data === "object" ? o.data : {};
      else if (o.op === "add") { if (cur) continue; data = o.data && typeof o.data === "object" ? o.data : {}; }   // まだないときだけ入れる
      else continue;
      if (path.startsWith("jobs/") && (!cur || cur.data === null) && data && data.start && !data.end && Date.now() - data.start < 10 * 6e4) (this.started ||= []).push({ id: path.slice(5), ...data });
      const text = data === null ? null : JSON.stringify(data);
      if (text !== null && text.length > MAX_DOC) throw new Error("doc too large");
      this.rev++;
      this.sql.exec("INSERT INTO docs(path,data,rev) VALUES(?,?,?) ON CONFLICT(path) DO UPDATE SET data=excluded.data, rev=excluded.rev", path, text, this.rev);
      out.push({ path, data });
    }
    if (out.length) {
      const msg = JSON.stringify({ t: "ops", epoch: this.epoch, prev, rev: this.rev, cid: String(b?.cid || ""), ops: out });
      for (const ws of this.ctx.getWebSockets()) { try { ws.send(msg); } catch {} }
    }
    return { epoch: this.epoch, prev, rev: this.rev };
  }
  webSocketMessage() {}
  webSocketClose(ws, code) { try { ws.close(code === 1005 || code === 1006 ? 1000 : code, "bye"); } catch {} }
  webSocketError(ws) { try { ws.close(1011, "error"); } catch {} }

  /* ---------- 終え忘れの確認の通知 ----------
     画面と同じ決まり: 予定時間を1時間過ぎたら「作業は終わりましたか」。「いまも作業している」と答えたら、予定時間ぶん (短くても10分) 待ってもう一度。
     答えがないあいだは1時間ごとにもう一度送る。ただし、答えがないまま5回送ったら止める (夜通し鳴り続けないように)。
     予定時間は、画面が計算して知らせてくる値 (過去の同じ作業の平均、なければAIの予想)。なければ1時間として数える。
     通知は、その作業に入っている端末 (subs.job) にだけ送る。次に送る時刻に目覚まし (alarm) をかける。 */
  jobs() {
    let rows;
    try { rows = this.sql.exec("SELECT path, data FROM docs WHERE path LIKE 'jobs/%' AND data IS NOT NULL AND json_extract(data,'$.end') IS NULL AND json_extract(data,'$.pause') IS NULL").toArray(); }
    catch { rows = this.sql.exec("SELECT path, data FROM docs WHERE path LIKE 'jobs/%' AND data IS NOT NULL").toArray(); }
    return rows.map(r => { try { return { id: r.path.slice(5), ...JSON.parse(r.data) }; } catch { return null; } }).filter(j => j && !j.end && !j.pause && j.start);
  }
  sent(j) { let s = null; try { s = JSON.parse(this.kv("sent:" + j.id) || "null"); } catch {} return s && s.ask === (j.ask || 0) ? s : { t: 0, n: 0, ask: j.ask || 0 }; }
  due(j) {
    const plan = Math.max(0, Number(this.kv("plan:" + j.id)) || Number(j.guide?.min) || 0), wait = Math.max(10, plan || 60) * 6e4;
    const first = j.ask ? j.ask + wait : (j.res || j.start) + (plan || 60) * 6e4 + 36e5, s = this.sent(j);
    return s.n >= 5 ? Infinity : s.t >= first ? s.t + 36e5 : first;
  }
  /* 予定 (plans/<id>: by = 入れた人、at = 予定の時刻、time、work、carId) の通知。1時間前 (pre) と時刻 (at) に、入れた本人の端末へ送る。
     送ったかどうかは kv の ps:<id> に、そのときの at といっしょに覚える (時刻を直したら、もう一度送る) */
  /* スマホのカレンダー (iPhone のカレンダー、Outlook、Google カレンダー) に出す予定の一覧 (iCalendar)。ライカさん 2026-12-08 7:53。
     入れるもの: 順位表の済んでいない仕事の期日 (終日の予定) と、その人が入れた作業の予定 (1時間の予定。60日より前のものは入れない)。
     アドレスは /api/cal/<人ごとのランダムな文字列>.ics。kv の cu:<人の id> と ct:<文字列> で対応を覚える (名前はアドレスに入れない) */
  calToken(uid) {
    let t = this.kv("cu:" + uid);
    if (!t) { t = b64url(crypto.getRandomValues(new Uint8Array(18))); this.kv("cu:" + uid, t); this.kv("ct:" + t, uid); }
    return t;
  }
  ics(uid, origin) {
    const esc = s => String(s || "").replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\n").replace(/([,;])/g, "\\$1");
    const enc = new TextEncoder();
    const fold = l => { let out = "", n = 0; for (const ch of l) { const b = enc.encode(ch).length; if (n + b > 73) { out += "\r\n "; n = 1; } out += ch; n += b; } return out; };
    const z = ms => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const rows = like => this.sql.exec("SELECT path, data FROM docs WHERE path LIKE ? AND data IS NOT NULL", like).toArray()
      .map(r => { try { return { id: r.path.slice(r.path.indexOf("/") + 1), ...JSON.parse(r.data) }; } catch { return null; } }).filter(Boolean);
    const cars = new Map(rows("cars/%").map(c => [c.id, String(c.name || "")]));
    const nm = x => [cars.get(x.carId), x.work].filter(Boolean).join(" ・ ") || "作業";
    const now = Date.now(), stamp = z(now), L = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//seibi-note//calendar//JA", "CALSCALE:GREGORIAN", "METHOD:PUBLISH", "X-WR-CALNAME:整備ノート", "X-WR-TIMEZONE:Asia/Tokyo", "REFRESH-INTERVAL;VALUE=DURATION:PT1H", "X-PUBLISHED-TTL:PT1H"];
    const ev = (id, lines) => L.push("BEGIN:VEVENT", "UID:" + id + "@seibi-note", "DTSTAMP:" + stamp, ...lines, ...(origin ? ["URL:" + origin + "/#cal"] : []), "END:VEVENT");
    for (const t of rows("todos/%")) {
      if (t.done || !/^\d{4}-\d\d-\d\d$/.test(t.due || "")) continue;
      const d = new Date(t.due + "T00:00:00Z"); if (isNaN(d)) continue;
      const day = x => x.toISOString().slice(0, 10).replace(/-/g, "");
      ev("todo-" + t.id, ["DTSTART;VALUE=DATE:" + day(d), "DTEND;VALUE=DATE:" + day(new Date(d.getTime() + 864e5)), "SUMMARY:" + esc("期日: " + nm(t)), "DESCRIPTION:" + esc((t.note ? t.note + "\n" : "") + "整備ノートの順位表の仕事の期日です。"), "TRANSP:TRANSPARENT"]);
    }
    /* 走行会・大会の枠 (みんなに共有。終日の予定として、始まりの日から終わりの日まで) */
    for (const e of rows("events/%")) {
      if (!/^\d{4}-\d\d-\d\d$/.test(e.from || "")) continue;
      const to = /^\d{4}-\d\d-\d\d$/.test(e.to || "") && e.to >= e.from ? e.to : e.from, d0 = new Date(e.from + "T00:00:00Z"), d1 = new Date(to + "T00:00:00Z");
      if (isNaN(d0) || isNaN(d1) || d1.getTime() < now - 180 * 864e5) continue;
      const day = x => x.toISOString().slice(0, 10).replace(/-/g, "");
      ev("event-" + e.id, ["DTSTART;VALUE=DATE:" + day(d0), "DTEND;VALUE=DATE:" + day(new Date(d1.getTime() + 864e5)), "SUMMARY:" + esc((e.kind || "走行会") + (e.name ? ": " + e.name : "")), "DESCRIPTION:" + esc((e.note ? e.note + "\n" : "") + "整備ノートのカレンダーの走行会・大会の枠です (部員みんなに共有)。"), "TRANSP:TRANSPARENT"]);
    }
    for (const p of rows("plans/%")) {
      const at = Number(p.at) || 0; if (String(p.by || "") !== uid || !at || at < now - 60 * 864e5) continue;
      ev("plan-" + p.id, ["DTSTART:" + z(at), "DTEND:" + z(at + 36e5), "SUMMARY:" + esc("作業の予定: " + nm(p)), "DESCRIPTION:" + esc((p.note ? p.note + "\n" : "") + "整備ノートに入れた作業の予定です。")]);
    }
    L.push("END:VCALENDAR");
    return L.map(fold).join("\r\n") + "\r\n";
  }
  docOf(path) { const r = this.sql.exec("SELECT data FROM docs WHERE path = ?", path).toArray()[0]; try { return r?.data ? JSON.parse(r.data) : null; } catch { return null; } }
  plans() {
    return this.sql.exec("SELECT path, data FROM docs WHERE path LIKE 'plans/%' AND data IS NOT NULL").toArray()
      .map(r => { try { return { id: r.path.slice(6), ...JSON.parse(r.data) }; } catch { return null; } }).filter(p => p && p.by && Number(p.at) > 0);
  }
  psent(p) { let s = null; try { s = JSON.parse(this.kv("ps:" + p.id) || "null"); } catch {} return s || {}; }
  /* まだ送っていない通知の時刻 (pre は時刻の1時間前。5分前を過ぎたら送らない。at は時刻から15分のあいだ) */
  pdue(p, now) {
    const s = this.psent(p), out = [];
    if (s.pre !== p.at && now < p.at - 5 * 6e4) out.push([p.at - 36e5, "pre"]);
    if (s.at !== p.at && now < p.at + 15 * 6e4) out.push([p.at, "at"]);
    return out;
  }
  async plan() {
    const now = Date.now();
    const have = new Set(this.sql.exec("SELECT DISTINCT job FROM subs WHERE job <> ''").toArray().map(r => r.job));
    const times = this.jobs().filter(j => have.has(j.id)).map(j => this.due(j)).filter(t => t < Infinity);
    for (const p of this.plans()) for (const [t] of this.pdue(p, now)) times.push(t);
    if (!times.length) { await this.ctx.storage.deleteAlarm(); return; }
    await this.ctx.storage.setAlarm(Math.max(now + 5000, Math.min(...times)));
  }
  async alarm() {
    const now = Date.now(), origin = this.kv("origin") || "";
    for (const j of this.jobs()) {
      if (this.due(j) > now + 30000) continue;
      const subs = this.sql.exec("SELECT * FROM subs WHERE job = ?", j.id).toArray().filter(s => !muted(s, "ask"));
      if (!subs.length) continue;
      const s = this.sent(j);
      this.kv("sent:" + j.id, JSON.stringify({ t: now, n: s.n + 1, ask: j.ask || 0 }));
      const msg = { title: "作業は終わりましたか?", body: "「" + String(j.work || "作業").slice(0, 40) + "」が予定の時間を過ぎています。開いて、終了か続行かを選んでください。", tag: "ask-" + j.id, url: "/#top" };
      await Promise.all(subs.map(s => this.push(s, msg, origin)));
    }
    for (const p of this.plans()) {
      const dues = this.pdue(p, now).filter(([t]) => t <= now + 30000);
      if (!dues.length) continue;
      const s = this.psent(p), name = [this.docOf("cars/" + (p.carId || ""))?.name, p.work].filter(Boolean).join(" ・ ").slice(0, 50) || "作業", at = String(p.time || "").slice(0, 5);
      const kind = dues.some(d => d[1] === "at") ? "at" : "pre", left = Math.round((p.at - now) / 6e4);
      for (const [, k] of dues) s[k] = p.at;
      if (kind === "at") s.pre = p.at;
      this.kv("ps:" + p.id, JSON.stringify(s));
      const subs = this.sql.exec("SELECT * FROM subs WHERE uid = ?", String(p.by)).toArray().filter(x => !muted(x, kind));
      const msg = kind === "at" ? { title: "作業の予定の時刻です", body: (at ? at + " になりました。" : "") + "「" + name + "」の予定の時刻です。開いて「作業を始める」を押してください。", tag: "plan-" + p.id, url: "/#cal" }
        : { title: "もうすぐ作業の予定です", body: (at ? at + " から" : "") + "「" + name + "」の予定です (あと" + (left >= 55 ? "1時間" : Math.max(1, left) + "分") + ")。", tag: "plan-" + p.id, url: "/#cal" };
      await Promise.all(subs.map(x => this.push(x, msg, origin)));
    }
    await this.plan();
  }
  /* 作業が始まったことを、全員の端末に知らせる (始めた本人の端末と、この通知を止めている端末を除く) */
  async announce(j, origin) {
    const name = [this.docOf("cars/" + (j.carId || ""))?.name, j.work].filter(Boolean).join(" ・ ").slice(0, 50) || "作業";
    const id = String(j.by || "").startsWith("n:") ? String(j.by).slice(2) : "";
    const who = (id && (this.docOf("accts/" + encodeURIComponent(id))?.name || id)) || String(j.who || "").split(/[、,]/)[0].trim();
    const subs = this.sql.exec("SELECT * FROM subs").toArray().filter(s => !muted(s, "start") && !(j.by && s.uid === j.by) && !(who && s.who === who));
    const msg = { title: "作業が始まりました", body: (who ? who + " さんが" : "部員が") + "「" + name + "」を始めました。", tag: "start-" + j.id, url: "/#top" };
    await Promise.all(subs.map(s => this.push(s, msg, origin)));
  }
  async push(s, msg, origin) {
    if (origin) this.kv("origin", origin);
    let status = 0;
    try { status = await sendPush(await vapidKeys(this), s, msg, origin || this.kv("origin") || "https://example.invalid"); } catch { status = 0; }
    if (status === 404 || status === 410) this.sql.exec("DELETE FROM subs WHERE endpoint = ?", s.endpoint);   // 期限切れの登録は消す
    return status;
  }
}

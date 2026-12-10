// これまでのデータ (記録と写真) を、サイトから手元のフォルダに書き出す。新しいサイトへの引っ越しやバックアップに使う。
//
// 使い方:  node tools/export-data.mjs <サイトのアドレス> [書き出す先のフォルダ]
//   例:    node tools/export-data.mjs https://seibi-note.example.workers.dev data-20261210
//
// - 合言葉 (APP_PASS) を付けたサイトは、環境変数 SEIBI_PASS に合言葉を入れてから動かす。
// - 書き出すもの: data.json (全部の記録。1行に1件) と photos/ (記録が使っている写真。ファイル名は写真の id)。
// - 入らないもの: 通知の登録 (端末ごと)、スマホのカレンダーのアドレス、AI の返答時間の記録。
//   これらはサイトごとのものなので、新しいサイトで各自が登録し直す。
// - 途中で止まっても、もう一度動かせば、まだ取っていない写真だけを取りに行く。
// - Node.js 18 以上 (fetch が使えるもの) で動く。ほかの部品はいらない。
import { mkdirSync, writeFileSync, existsSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

const args = process.argv.slice(2);
if (!args[0] || /^-/.test(args[0])) {
  console.log("使い方: node tools/export-data.mjs <サイトのアドレス> [書き出す先のフォルダ]");
  process.exit(1);
}
const site = args[0].replace(/\/+$/, "");
const dir = args[1] || "data-" + new Date().toISOString().slice(0, 10).replace(/-/g, "");
const fail = msg => { console.error("止めました: " + msg); process.exit(1); };
const sleep = ms => new Promise(ok => setTimeout(ok, ms));
// 写真の id の形 (src/worker.js の PHOTO_ID と同じ): 年月6桁 + "-" + 22文字
const PHOTO = /(?<![A-Za-z0-9_-])(\d{6}-[A-Za-z0-9_-]{22})(?![A-Za-z0-9_-])/g;
const EXT = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const pass = process.env.SEIBI_PASS || "";
const head = pass ? { "x-seibi-key": createHash("sha256").update(pass.normalize("NFKC").trim()).digest("hex") } : {};

// 1. サイトを確かめる
let hello;
try { hello = await (await fetch(site + "/api/hello", { headers: head })).json(); } catch (e) { fail("サイトにつながりません (" + site + "): " + (e?.cause?.code || e?.message || e)); }
console.log("サイト:", site, " 版:", hello.v || "?", hello.pass ? " (合言葉付き)" : "");
if (hello.pass && !pass) fail("このサイトは合言葉付きです。環境変数 SEIBI_PASS に合言葉を入れてから、もう一度動かしてください。");

// 2. 記録を全部読む (/api/export)
const r = await fetch(site + "/api/export", { headers: head });
if (r.status === 401) fail("合言葉がちがいます (SEIBI_PASS)。");
if (!r.ok) fail("記録を読めませんでした (" + r.status + ")。");
const all = await r.json();
const docs = (all.docs || []).filter(d => d && d.path && d.data !== null && d.data !== undefined);
mkdirSync(join(dir, "photos"), { recursive: true });
writeFileSync(join(dir, "data.json"),
  '{"from":' + JSON.stringify(site) + ',"at":' + JSON.stringify(new Date().toISOString()) + ',"v":' + JSON.stringify(hello.v || "") +
  ',"count":' + docs.length + ',"docs":[\n' + docs.map(d => JSON.stringify({ path: d.path, data: d.data })).join(",\n") + "\n]}\n");
const kinds = {};
for (const d of docs) { const k = d.path.split("/")[0]; kinds[k] = (kinds[k] || 0) + 1; }
console.log("記録:", docs.length, "件", JSON.stringify(kinds));

// 3. 記録の中に出てくる写真の id を集めて、写真を取りに行く (/_blob/<id>)
const ids = new Set();
const walk = v => {
  if (typeof v === "string") { for (const m of v.matchAll(PHOTO)) ids.add(m[1]); }
  else if (Array.isArray(v)) v.forEach(walk);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { walk(k); walk(x); }
};
docs.forEach(d => walk(d.data));
const list = [...ids].sort();
const have = id => Object.values(EXT).some(e => { const f = join(dir, "photos", id + "." + e); return existsSync(f) && statSync(f).size > 0; });
let got = 0, had = 0, bytes = 0, done = 0;
const missing = [], failed = [];
async function one(id) {
  if (have(id)) { had++; return; }
  for (let t = 0; t < 3; t++) {
    try {
      const res = await fetch(site + "/_blob/" + encodeURIComponent(id), { headers: head });
      if (res.status === 404) { missing.push(id); return; }
      if (!res.ok) throw new Error("status " + res.status);
      const type = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length) throw new Error("empty");
      writeFileSync(join(dir, "photos", id + "." + (EXT[type] || "jpg")), buf);
      got++; bytes += buf.length; return;
    } catch (e) {
      if (t === 2) { failed.push(id + " (" + (e?.message || e) + ")"); return; }
      await sleep(1000 * (t + 1));
    }
  }
}
let next = 0;
await Promise.all(Array.from({ length: 4 }, async () => {
  while (next < list.length) {
    await one(list[next++]);
    if (++done % 25 === 0) console.log("  写真", done, "/", list.length);
  }
}));
const lines = [];
if (missing.length) lines.push("# 記録の中に id はあるが、サイトに写真が見つからなかったもの (消した写真など)", ...missing);
if (failed.length) lines.push("# 取れなかったもの (もう一度動かすと、取り直す)", ...failed);
writeFileSync(join(dir, "photos-missing.txt"), lines.join("\n") + (lines.length ? "\n" : ""));
writeFileSync(join(dir, "README.txt"), [
  "整備ノートのデータ (" + site + " から " + new Date().toISOString() + " に書き出し)",
  "",
  "data.json   全部の記録 (1行に1件。path が「種類/id」、data が中身)",
  "photos/     記録が使っている写真 (ファイル名は写真の id)",
  "",
  "新しいサイトに入れるには (ソースのフォルダで):",
  "  node tools/import-data.mjs <このフォルダ> <新しいサイトのアドレス>",
  "",
  "人の名前や部内のやりとりが入っています。公開の場所 (公開のリポジトリなど) には置かないでください。",
  ""
].join("\n"));
console.log("写真:", list.length, "枚の id のうち 新しく取った", got, "枚 (" + Math.round(bytes / 1024) + " KB)、前に取ってあった", had, "枚、見つからない", missing.length, "枚、失敗", failed.length, "枚");
console.log("書き出し先:", dir);
if (failed.length) { console.log("取れなかった写真があります。もう一度同じコマンドを動かしてください。"); process.exit(2); }

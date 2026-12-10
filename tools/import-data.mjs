// 書き出したデータ (tools/export-data.mjs のフォルダ) を、サイトに入れる。新しいサイトへの引っ越しに使う。
//
// 使い方:  node tools/import-data.mjs <データのフォルダ> <入れる先のサイトのアドレス> [--overwrite]
//   例:    node tools/import-data.mjs data-20261210 https://seibi-note.example.workers.dev
//
// - 写真は、前のサイトと同じ id のまま入れる (記録の中の写真の id を書きかえずにすむ)。同じ id の写真がもうあれば飛ばす。
// - 記録は、入れる先にまだない分だけ入れる。--overwrite を付けると、同じ記録があっても書き出した内容で上書きする
//   (前のサイトをしばらく使い続けたあとで、新しい書き出しを入れ直すとき)。入れる先で消した記録は、どちらでも戻さない。
// - 何度動かしても同じ結果になる。途中で止まったら、もう一度動かせばよい。
// - 入れる先が合言葉付きなら、環境変数 SEIBI_PASS に「入れる先の」合言葉を入れる。
// - 入れる先のサイトは 2026-12-10.30 以降の版 (写真をそのままの id で入れる PUT /api/photo/<id> があるもの)。
// - Node.js 18 以上で動く。ほかの部品はいらない。
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

const args = process.argv.slice(2), overwrite = args.includes("--overwrite"), pos = args.filter(a => !a.startsWith("--"));
if (pos.length < 2) {
  console.log("使い方: node tools/import-data.mjs <データのフォルダ> <入れる先のサイトのアドレス> [--overwrite]");
  process.exit(1);
}
const [dir, site0] = pos, site = site0.replace(/\/+$/, "");
const fail = msg => { console.error("止めました: " + msg); process.exit(1); };
const sleep = ms => new Promise(ok => setTimeout(ok, ms));
const PHOTO_ID = /^(\d{6})-[A-Za-z0-9_-]{22}$/;
const TYPE = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
const pass = process.env.SEIBI_PASS || "";
const head = pass ? { "x-seibi-key": createHash("sha256").update(pass.normalize("NFKC").trim()).digest("hex") } : {};

// 1. データを読む
if (!existsSync(join(dir, "data.json"))) fail(join(dir, "data.json") + " がありません。export-data.mjs で書き出したフォルダを指定してください。");
const data = JSON.parse(readFileSync(join(dir, "data.json"), "utf8"));
const docs = (data.docs || []).filter(d => d && d.path && d.data && typeof d.data === "object");
const files = existsSync(join(dir, "photos")) ? readdirSync(join(dir, "photos")).map(f => /^(.+)\.([a-z]+)$/i.exec(f)).filter(m => m && PHOTO_ID.test(m[1]) && TYPE[m[2].toLowerCase()]) : [];
console.log("データ:", data.from || "?", "から", data.at || "?", "に書き出したもの。記録", docs.length, "件、写真", files.length, "枚");
if (data.from && data.from.replace(/\/+$/, "") === site) fail("書き出したサイトと入れる先が同じです。入れる先には新しいサイトのアドレスを指定してください。");

// 2. 入れる先を確かめる
let hello;
try { hello = await (await fetch(site + "/api/hello", { headers: head })).json(); } catch (e) { fail("サイトにつながりません (" + site + "): " + (e?.cause?.code || e?.message || e)); }
console.log("入れる先:", site, " 版:", hello.v || "?", hello.pass ? " (合言葉付き)" : "");
if (hello.pass && !pass) fail("入れる先は合言葉付きです。環境変数 SEIBI_PASS に合言葉を入れてから、もう一度動かしてください。");

// 3. 写真を入れる (PUT /api/photo/<id>)
let put = 0, skipped = 0, done = 0;
const bad = [];
async function photo([file, id, ext]) {
  const body = readFileSync(join(dir, "photos", file));
  for (let t = 0; t < 3; t++) {
    try {
      const r = await fetch(site + "/api/photo/" + encodeURIComponent(id), { method: "PUT", headers: { ...head, "content-type": TYPE[ext.toLowerCase()] }, body });
      if (r.status === 401) fail("合言葉がちがいます (SEIBI_PASS)。");
      const j = await r.json().catch(() => ({}));
      if (r.status === 404 && j.error === "not-found") fail("入れる先のサイトが古い版です。2026-12-10.30 以降のソースで公開し直してから、もう一度動かしてください。");
      if (r.status === 413 || r.status === 415 || r.status === 400) { bad.push(file + " (" + (j.error || r.status) + ")"); return; }
      if (!r.ok) throw new Error("status " + r.status);
      if (j.skipped) skipped++; else put++;
      return;
    } catch (e) {
      if (t === 2) { bad.push(file + " (" + (e?.message || e) + ")"); return; }
      await sleep(1000 * (t + 1));
    }
  }
}
let next = 0;
await Promise.all(Array.from({ length: 4 }, async () => {
  while (next < files.length) {
    await photo(files[next++]);
    if (++done % 25 === 0) console.log("  写真", done, "/", files.length);
  }
}));
console.log("写真: 入れた", put, "枚、もうあった", skipped, "枚、入れられなかった", bad.length, "枚");
bad.forEach(b => console.log("  入れられなかった:", b));

// 4. 記録を入れる (POST /api/write。1回に40件まで。add はまだないときだけ、set は上書き)
const op = overwrite ? "set" : "add";
const write = async ops => {
  for (let t = 0; t < 3; t++) {
    try {
      const r = await fetch(site + "/api/write", { method: "POST", headers: { ...head, "content-type": "application/json" }, body: JSON.stringify({ cid: "import", ops }) });
      if (r.status === 401) fail("合言葉がちがいます (SEIBI_PASS)。");
      if (!r.ok) throw new Error("status " + r.status + " " + (await r.text()).slice(0, 120));
      const j = await r.json();
      return (j.rev || 0) - (j.prev || 0);
    } catch (e) {
      if (t === 2) throw e;
      await sleep(1000 * (t + 1));
    }
  }
};
let changed = 0;
const lost = [];
for (let i = 0; i < docs.length; i += 40) {
  const part = docs.slice(i, i + 40);
  try { changed += await write(part.map(d => ({ op, path: d.path, data: d.data }))); }
  catch {
    // まとめて入らなかったときは1件ずつ試して、入らない記録だけを知らせる
    for (const d of part) { try { changed += await write([{ op, path: d.path, data: d.data }]); } catch (e) { lost.push(d.path + " (" + String(e?.message || e).slice(0, 80) + ")"); } }
  }
  if ((i / 40) % 10 === 9) console.log("  記録", Math.min(i + 40, docs.length), "/", docs.length);
}
console.log("記録:", overwrite ? "上書きを含めて" : "新しく", changed, "件を入れた (もうあったものは", overwrite ? "上書き" : "そのまま", ")、入れられなかった", lost.length, "件");
lost.forEach(l => console.log("  入れられなかった:", l));

// 5. 確かめる: 入れる先の記録を読み直して、入れたはずの記録があるか。写真は数枚を読み直して大きさを比べる
const after = await (await fetch(site + "/api/export", { headers: head })).json();
const there = new Set((after.docs || []).filter(d => d.data !== null).map(d => d.path));
const absent = docs.filter(d => !there.has(d.path)).map(d => d.path);
let checked = 0, same = 0;
for (const [file, id] of files.filter((_, i) => i % Math.max(1, Math.floor(files.length / 5)) === 0).slice(0, 5)) {
  const r = await fetch(site + "/_blob/" + encodeURIComponent(id), { headers: head });
  checked++;
  if (r.ok && (await r.arrayBuffer()).byteLength === readFileSync(join(dir, "photos", file)).length) same++;
}
console.log("確認: 入れる先の記録", there.size, "件。書き出した記録のうち入れる先にないもの", absent.length, "件", absent.length ? "(入れる先で消した記録か、入れられなかった記録)" : "");
absent.slice(0, 20).forEach(p => console.log("  ない:", p));
console.log("確認: 写真", checked, "枚を読み直して、", same, "枚が同じ大きさ");
if (bad.length || lost.length || same < checked) process.exit(2);
console.log("終わりました。新しいサイトを開いて、本棚・カレンダー・順位表に前の記録が出ているかを確かめてください。");

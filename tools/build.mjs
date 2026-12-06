// page/index.html (claude.ai のデモと同じ画面) から、アプリ版の public/index.html を作る。
// 足すのは、ホーム画面アプリ用の数行と、土台の app.js の読み込みだけ。画面の作りはデモと共通にしておく。
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
const root = new URL("..", import.meta.url);
let html = readFileSync(new URL("page/index.html", root), "utf8");
const swap = (a, b) => { if (!html.includes(a)) throw new Error("page/index.html に見つかりません: " + a.slice(0, 60)); html = html.split(a).join(b); };
swap("<title>整備ノート デモ</title>", [
  "<title>整備ノート</title>",
  '<link rel="manifest" href="/manifest.webmanifest">',
  '<meta name="theme-color" content="#15181c">',
  '<meta name="mobile-web-app-capable" content="yes">',
  '<meta name="apple-mobile-web-app-capable" content="yes">',
  '<meta name="apple-mobile-web-app-title" content="整備ノート">',
  '<link rel="apple-touch-icon" href="/icon-192.png">',
  '<link rel="icon" href="/icon-192.png">',
  '<meta name="robots" content="noindex">',
  '<script src="/app.js"></script>'
].join("\n"));
swap("<small>デモ版</small>", "<small>試用版</small>");
swap("'デモ用: 幹部の画面に戻す'", "'幹部の画面に戻す'");
swap("デモは幹部の設定にしてあります。", "はじめは幹部の設定になっています。");
swap("この画面では保存ができません。ページを閉じると写真は消えます。claude.aiにログインして開いてください。", "保存先につながっていません。ページを開き直してください。");
// 版のしるし: 画面と土台の中身から決まる短い記号。サーバー (/api/hello の b) と画面 (window.SEIBI_B) の両方に入れ、ちがっていたら画面が「新しい版があります」と出す。
const mark = createHash("sha256").update(html).update(readFileSync(new URL("public/app.js", root))).update(readFileSync(new URL("public/sw.js", root))).digest("hex").slice(0, 10);
swap('<script src="/app.js"></script>', '<script>window.SEIBI_B="' + mark + '"</script>\n<script src="/app.js"></script>');
writeFileSync(new URL("src/build.json", root), JSON.stringify({ b: mark }) + "\n");
writeFileSync(new URL("public/index.html", root), html);
console.log("public/index.html", html.length, mark);
// 撮影の入口 (/shoot)。画面は同じで、ホーム画面に置いたときの名前・アイコン・開く場所だけがちがう。
const swap2 = (a, b) => { if (!html.includes(a)) throw new Error("見つかりません: " + a.slice(0, 60)); html = html.split(a).join(b); };
swap2("<title>整備ノート</title>", "<title>整備ノート 撮影</title>");
swap2('<link rel="manifest" href="/manifest.webmanifest">', '<link rel="manifest" href="/shoot.webmanifest">');
swap2('<meta name="apple-mobile-web-app-title" content="整備ノート">', '<meta name="apple-mobile-web-app-title" content="撮影">');
swap2('<link rel="apple-touch-icon" href="/icon-192.png">', '<link rel="apple-touch-icon" href="/icon-shoot-192.png">');
swap2('<link rel="icon" href="/icon-192.png">', '<link rel="icon" href="/icon-shoot-192.png">');
writeFileSync(new URL("public/shoot.html", root), html);
console.log("public/shoot.html", html.length);


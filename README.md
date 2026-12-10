# 整備ノート (試用版)

大学自動車部向けの整備記録アプリです。スマホのホーム画面に追加して使う Web アプリ (PWA) で、Cloudflare Workers の無料プランで動きます。AI は Google の Gemini (無料枠) を使います。

## できること (2026-12-10.30 の時点)

- ホームから写真を撮ってためておき、まとめて送る。AI が整備記録 / その他 に仕分け、写真に枠を書き込む (緑 = 操作したところ、黄色の点 = ボルト・ナットで何ミリか・規定トルク)。
- 作業を始める・終える (終え忘れの確認の通知)、進行中の作業に入る、一時中断と引き継ぎ。終えると AI が作業のまとめを作り、作業履歴に入る。
- 本棚: 正式本棚 (監修した正式手順書、車種ごと)・作業途中・作業履歴。手順書の下書き、画像集、車種ごとのボルト・ナットの表。
- AIチャット: 送るときに 質問 / 本棚提供 / その他 を選ぶ。質問には本棚の記録・カレンダー・順位表などから答える。頼みごとは、説明して許可をもらってから操作する。
- カレンダー (走行会・大会の枠、仕事の期日、個人の作業の予定、通知) と順位表 (幹部の仕事の依頼)。スマホのカレンダーにも出せる。
- 最初に名前を入れるだけで使える。人の名前は AI に送らない (「部員A」のような呼び方に置きかえる)。

## 中身

| 場所 | 役割 |
| --- | --- |
| `page/index.html` | 画面のもと (1ファイル)。claude.ai のデモと同じ内容。画面を直すときはここを直す。 |
| `tools/build.mjs` | `page/index.html` から `public/index.html` と `public/shoot.html` を作る (ホーム画面アプリ用の数行と版のしるしを足す)。 |
| `public/app.js` | アプリ版の土台。データの保存と同期・写真置き場・AI への取り次ぎ・名前の画面・入れ方の案内・機能の説明スライド・通知の登録。 |
| `public/sw.js` | ホーム画面アプリの裏方 (オフラインのときの表示、通知の受け取り)。 |
| `public/tour/` | はじめての人に見せる機能の説明スライド (縦長の画像と list.json)。 |
| `public/ref/`, `seed/` | 見本の手順書 (ZC32S のオイル交換・ブレーキフルード交換) と車 (ZC32S の3台) の入れこみ用。 |
| `src/worker.js` | サーバー側。データと写真の保存 (Durable Object + SQLite)、変更の配信 (WebSocket)、AI (Gemini) への取り次ぎ、通知、スマホのカレンダー。 |
| `src/push.js` | 通知を送る部品 (Web Push、外部ライブラリなし)。 |
| `tools/export-data.mjs`, `tools/import-data.mjs` | データ (記録と写真) の書き出しと取りこみ。新しいサイトへの引っ越しやバックアップに使う。 |
| `wrangler.jsonc` | Cloudflare の設定 (Worker の名前、保存先)。 |

## 公開のしかた

GitHub の `main` に入れると、Cloudflare (Workers Builds) が自動で公開します (Deploy command は `npx wrangler deploy`。`public/index.html` も Git に入れているので、Build command はいりません)。

Cloudflare 側で入れる値 (Worker の Settings → Variables and Secrets、種類は Secret):

| 名前 | 中身 |
| --- | --- |
| `GEMINI_API_KEY` | Google AI Studio で作った Gemini のキー。入れると、写真の自動仕分け・書き込み・作業案内・チャットの答えが動く。 |
| `APP_PASS` | (なくてよい) 部の合言葉。入れると、合言葉を知っている人だけが使える。入れなければ、アドレスを知っている人はだれでも使える。 |
| `GEMINI_MODEL` | (なくてよい) 使うモデルを決め打ちしたいときだけ。 |

## 別のアカウントで新しいサイトとして立ち上げる

1. Cloudflare のアカウントを作る (無料)。GitHub にこのソースのリポジトリを作る (非公開でよい)。
2. Cloudflare の Workers & Pages → Create application → GitHub からリポジトリを選び、Save and Deploy。Worker の名前は `wrangler.jsonc` の `name` (seibi-note) と同じにする。保存先 (Durable Object) は公開のときに自動で作られる。
3. Worker の Settings → Variables and Secrets に `GEMINI_API_KEY` (自分で作ったキー) を Secret で入れる。
4. サイトを開いて名前を入れ、「このアプリ」の「AIを確かめる」で AI が動くかを見る。
5. 前のサイトのデータを移すときは、下の「データの書き出しと取りこみ」。移さないときは、`/api/seed/ref` と `/api/seed/cars` を一度開くと、見本の手順書と車が入る。

## データの書き出しと取りこみ

```
node tools/export-data.mjs https://前のサイト data-20261210          # 記録 (data.json) と写真 (photos/) を書き出す
node tools/import-data.mjs data-20261210 https://新しいサイト         # 新しいサイトに入れる (写真は同じ id のまま)
```

- 合言葉付きのサイトは、環境変数 `SEIBI_PASS` に合言葉を入れてから動かします。何度動かしても同じ結果になります。
- 通知の登録とスマホのカレンダーのアドレスはサイトごとのものなので移りません。新しいサイトで各自が登録し直します。
- 書き出したフォルダには人の名前や部内のやりとりが入ります。公開の場所には置かないでください。

## 手元で動かす

```
npm install
npm run build     # page/index.html か public/app.js を直したあと
npm run dev       # http://localhost:8787
```

手元で合言葉や AI を試すときは、`.dev.vars` に `APP_PASS=...` などを書きます (このファイルは Git に入れません)。`GEMINI_BASE` を入れると、Gemini の代わりにそのアドレスへ AI の依頼を送ります (代役の AI で試すとき)。

## データの持ち方

- 記録は `items` (送った写真と文)、`cars` (車)、`jobs` (作業)、`todos` (順位表の仕事)、`revs` (監修)、`plans` (個人の作業の予定)、`events` (走行会・大会)、`works` (「何の作業?」のボタン)、`accts` (登録した名前) の9種類。1件が1つの JSON で、保存先 (Room "main") の `docs` という表に入ります。
- 写真は長辺 1600px の JPEG (1枚 70〜125KB) に縮めてから送り、月ごとの保存先 (Room "ph:202612" など) に入れます。
- 全部の記録は `/api/export` で JSON として取り出せます (写真は含まない。写真ごと取り出すには `tools/export-data.mjs`)。

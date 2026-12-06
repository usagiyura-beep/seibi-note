# 整備ノート (試用版)

大学自動車部向けの整備記録アプリです。スマホのホーム画面に追加して使う Web アプリ (PWA) で、Cloudflare Workers の無料プランで動きます。

## できること

- 写真を撮ってまとめて送る。整備記録 / 伝言 / その他 に仕分けて、整備記録は「本棚」に車種・作業ごとに並べる。
- 写真に枠を書き込む。緑の枠は操作した・触ったところ、黄色の枠は外した・付けたボルトやナット (何ミリか、付けたときは規定トルク)。
- 作業の開始・終了、進行中の作業に入る、一時中断と引き継ぎ、終え忘れの確認 (通知)。
- やることリスト (順位表)、仮の本棚と監修、作業案内。
- 最初に名前を入れるだけで使える (名前は人の区別に使うだけ)。

## 中身

| 場所 | 役割 |
| --- | --- |
| `page/index.html` | 画面のもと。claude.ai で作ったデモと同じ1ファイル。画面を直すときはここを直す。 |
| `tools/build.mjs` | `page/index.html` から `public/index.html` を作る (ホーム画面アプリ用の数行を足すだけ)。 |
| `public/app.js` | アプリ版の土台。データの保存・写真置き場・AI・名前の画面・通知の登録。 |
| `public/sw.js` | ホーム画面アプリの裏方 (オフラインのときの表示、通知の受け取り)。 |
| `src/worker.js` | サーバー側。データと写真の保存 (Durable Object + SQLite)、変更の配信 (WebSocket)、AI への取り次ぎ。 |
| `src/push.js` | 通知を送る部品 (Web Push)。 |
| `wrangler.jsonc` | Cloudflare の設定。 |

## 公開のしかた

GitHub の `main` に入れると、Cloudflare (Workers Builds) が自動で公開します。

Cloudflare 側で入れる秘密の値 (Worker の Settings → Variables and Secrets、種類は Secret):

| 名前 | 中身 |
| --- | --- |
| `APP_PASS` | 部の合言葉。入れると、合言葉を知っている人だけが使える。入れなければだれでも使える。 |
| `GEMINI_API_KEY` | Google AI Studio で作った Gemini のキー。入れると、写真の自動仕分けや作業案内が動く。 |
| `GEMINI_MODEL` | (なくてよい) 使うモデルを決め打ちしたいときだけ。 |

## 手元で動かす

```
npm install
npm run build     # page/index.html を直したあと
npm run dev       # http://localhost:8787
```

手元で合言葉や AI を試すときは、`.dev.vars` に `APP_PASS=...` などを書きます (このファイルは Git に入れません)。

## データの持ち方

- データは `items` (写真と伝言)、`cars`、`jobs`、`todos`、`revs` (監修)、`accts` (名前) の6種類。1件が1つの JSON で、`docs` という表に入ります。
- 写真は長辺 1600px の JPEG (1枚 70〜125KB) に縮めてから送り、月ごとの保存先に入れます。
- バックアップは `/api/export` (合言葉が要る) で全データを JSON で取り出せます。写真は含みません。

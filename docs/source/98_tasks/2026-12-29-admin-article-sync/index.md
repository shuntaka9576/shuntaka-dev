# /admin の管理画面（記事の反映の状態、OGP、materials）

- 起票日: 2026-12-29
- 関連: [次期構成](../2026-12-22-next-architecture/index.md)、[GitHub webhook の非同期化](../2026-07-13-webhook-async-self-invoke/index.md)、[画像を消した直後に記事ページが古い HTML を返す件](../../97_survey/2026-12-29-article-page-stale-html/index.md)、[記事の画像の同期](../2026-12-29-article-images-s3/index.md)
- ステータス: 実装済み、人の作業待ち（`feat/admin` ブランチ。下の「実装」と「人がやること」）

## 起票理由

記事リポジトリに push してから記事が出るまでに、今どこまで進んだかをサイトから見られない。見られるのは GitHub App の Recent Deliveries（受付の成否だけ）と CloudWatch Logs で、記事ごとの取り込みの結果と、キャッシュが入れ替わったかは分からない。2026-12-29 には、画像を消した直後に記事ページが古い HTML を返し、壊れた画像が出た（[調査](../../97_survey/2026-12-29-article-page-stale-html/index.md)）。

これを `shuntaka.dev/admin` の管理画面で見られるようにする。下書きの slug とタイトル、失敗の理由は公開できないので、ログインを前提にする。同じ画面で、公開前の記事の OGP と、記事リポジトリの `materials/`（記事の資料。ブログには同期しない）も見られるようにする。

## 方針

- 更新は記事リポジトリへの push（webhook）だけ。画面からは取り込みも編集もしない。見るための画面にとどめ、機能を増やさない
- `/admin` の画面、その画面が読む API、`/materials/*` は、ログインしていなければ返さない。それ以外のパスは今のまま
- 旧 admin（`admin.<fqdn>`、Cognito）は次期構成の Phase D で消した。新しい admin は同じオリジンの `/admin` に置き、Better Auth のセッションで守る
- タブは `articles`（記事の一覧と反映の状態、プレビュー、OGP）、`materials`、`analytics`（2027-01-01 に追加）、`account`（アカウント画面）

## Phase

上から順に進める。この文書は公開されるので、認証の設定の中身（許可する利用者、期限や上限の値、開発サイトで通す経路、Cookie の確かめ方など）は書かず、やることの順番と確かめることだけを書く。

### Phase 1: 反映の状態を記録する

認証に依存しないので、最初に入れる。画面ができる前から状態がたまる。

- `article_sync_states`（下の「記録」）の DDL を足し、dev と prd で `migrate` の後に `grant` を流し直す
- 受付と取り込みで状態を書く。リポジトリから消えた記事も、取り込みのときに判定して残す
- 確かめる: dev で記事を push して、行が `importing` から `imported` に進む。frontmatter を壊した記事で `failed` と理由が入る。記事のファイルを消すと `removed` になる

### Phase 2: Better Auth を入れる

次期構成の Phase G と H にあたる。

1. 実行基盤を決める。apps/auth と blog-api の API を、Web Function に置くか通常の Lambda にするか（次期構成の「サーバー側の実行基盤」）。決める前に費用とコールドスタートを測る。通常の Lambda にするなら、blog-api の API を先に移し、記事の API とサイトマップが変わらないことを確かめる
2. 次期構成の「要検証」の Better Auth と DSQL の項目を、dev で確かめる
3. `tools/dsql-cli/dsl/` に `auth` スキーマの DDL を手で書く（Better Auth の CLI が出す DDL は外部キーを含む）。apps/auth 用の DB ロールを作って `auth` だけに GRANT し、dev、prd の順に流す
4. `apps/auth`（Hono + Better Auth）を作り、1 で決めた基盤に CDK で置く。秘密の値は SSM に置き、リポジトリに入れない
5. shuntaka.dev の CloudFront に `/api/auth/*` の behavior を、`/api/*` より先に評価されるよう足す。開発サイトの関数を変えるなら、TestFunction で確かめてから出す
6. apps/auth に、ログイン中のブラウザへ CloudFront の署名付き Cookie を発行する口を足す（`/api/admin/*` と `/materials/*` を守る）。ログアウトで消す
7. ログインとアカウント画面（`/admin` の `account`）を作る。ログインの手段とセッションの扱いは次期構成の「認証（Better Auth）」に沿う
8. `/admin` の下はすべて `noindex` にし、robots.txt で拒否し、計測タグを読み込まない。未ログインで開いたらログインの画面へ送る

- 確かめる: 公開ページと記事の API の応答、キャッシュ、サイトマップが今と変わらない。次期構成の「セキュリティ方針」の項目を dev で 1 つずつ確かめる。prd でログインからログアウトまでが通る

### Phase 3: articles の画面

- blog-api に admin の API を 2 つ作る。記事の一覧（本文なし）と、1 本の詳細（本文と OGP）。どちらも Cookie が無ければ返さない。CloudFront に `/api/admin/*` の behavior を `/api/*` より先に足す
- `/admin` の `articles` に、一覧と状態、押したときに読むプレビュー（記事 / OGP）、反映の確かめを作る
- 確かめる: 未ログインのときとログアウトした後に、API が拒否する。下書きが公開の API には出ず、admin の API にだけ出る。dev で push して、取り込み中 → 反映中 → 反映済みと進む。OGP の画像が記事ページの `og:image` と同じになる

### Phase 4: materials

- materials 用の S3 バケットと、CloudFront の `/materials/*` の behavior を CDK で足す（key group は Phase 2 で作ったもの）
- Event Function に、記事リポジトリの `materials/` を S3 に揃える同期を足す（下の「materials」。LFS は記事リポジトリに入れ済み）
- `/admin` の `materials` に、フォルダの木と、押したファイルの中身を出す
- 確かめる: ログインしていないと `/materials/*` を読めない。公開の `/images/*` からも読めない。リポジトリから消したファイルが消える。LFS の PDF がポインタではなく実体で S3 に入り、画面で開ける。2 回目からの push で、変わっていない LFS のファイルを取りに行かない

prd に出すたびに、公開ページを次期構成の「配信後の確認」で確かめ、`/admin` の下が検索に出ないことを確かめる。

## モック

HTML 1 枚。タブで `articles` と `materials` を切り替える。`articles` は左に記事の一覧と反映の状態、右に選んだ記事のプレビュー（記事 / OGP）を出す。いちばん上の記事が反映されていく動き（取り込み中 → 反映中 → 反映済み）はページの上で再現している。`materials` は左にフォルダの木、右に押したファイルの中身を出す。データはどちらも架空。

```{html-page} mock.html
:title: shuntaka.dev/admin のモック（記事の一覧と反映の状態、OGP、materials）
```

## 画面

### articles

- 左に記事の一覧（下書きも含む）。記事ごとに状態を 1 つ出す。絞り込みは「すべて / 反映中 / 失敗 / 削除 / 下書き」
- 並びは更新日時（新しい順）が既定で、作成日時（新しい順）と slug にも変えられる。取り込み前の新しい記事は日時が無いので、受け付けた時刻で並べる
- 一覧の上に、進行中のもの（「push 3f9c2e1 を取り込み中（2 本）」など）を出す
- 記事を押したら、その記事の本文を読んで右に出す。一覧を読むときに全件の本文は取らない
- 右の見出し行に、記事 / OGP の切り替え、状態、記事ページと GitHub へのリンクを置く。失敗したときは理由を、リポジトリから消えた記事はそのことを、プレビューの上に出す
- プレビューは DB にある版を、記事ページと同じ HTML（`content_html`）と CSS で描く。下書きも見られる。取り込みに失敗した記事は、サイトに出ている前の版を出し、そうと書く。取り込み前の新しい記事は、取り込みが終わるまで出さない
- 反映中の記事があれば 3 秒、無ければ 15 秒ごとに一覧を読み直す。タブが裏にある間は止める

| 状態       | 条件                                                                                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 取り込み中 | push を受け付け、取り込みが終わっていない。受け付けてから 15 分（Lambda のタイムアウト）を過ぎたら、読むときに失敗（止まった）として出す。掃除はしない |
| 反映中     | 取り込みで新規か更新になった公開中の記事で、記事ページがまだ前の版を返す                                                                               |
| 失敗       | 最後の取り込みで、取得・frontmatter の解析・DB への書き込みのどれかに失敗した。サイトは前の版のまま                                                    |
| 削除       | 最後の取り込みで、リポジトリに記事のファイルが無かった。取り込みは記事を消さないので、DB とサイトには残っている                                        |
| 下書き     | 公開しない記事（ほかの状態のほうを先に出す）                                                                                                           |
| 反映済み   | 上のどれでもない。この機能を入れてから変えていない記事もここ                                                                                           |

### OGP

- 記事 / OGP の切り替えで OGP にすると、X のカードを PC と mobile の幅で並べて出す。下に `twitter:card`、`og:image` の出どころ、`og:title`、`og:description` を出す
- 下書きでも見られるので、公開の前に確かめられる

### materials

- 左に `materials/` のフォルダの木。いちばん上の階層は新しい順（フォルダ名が日付で始まる）、その下はフォルダが先で名前順
- ファイルを押したら、その中身を読んで右に出す。md は HTML にしたもの、html はそのまま、画像は画像、PDF はブラウザの PDF ビューア、テキストは文字で出す。それ以外はダウンロードのリンクだけ出す
- 見出し行にパス（`/materials/...`）と、GitHub へのリンクを出す。いちばん上のフォルダ名が記事の slug なら、その記事へのリンクも出す
- 検索と編集は作らない

### analytics

- shuntaka.dev（tech の記事だけ）、Zenn、DevelopersIO に書いた記事と Speaker Deck のスライドの本数を、選んだ年と過去の各年で並べて比べる。上に年ごとの本数の棒グラフ（サイトで積み上げる。棒を押すとその年を選ぶ）、下にカテゴリごとの本数の表を出す
- カテゴリは、ブログでは `tech/` の直下のタグ（`tech/aws/lambda` は `aws`）。Zenn と DevelopersIO のタグは、ブログの名前に揃える（読み替えは `apps/web/src/lib/admin/analytics.ts`）。Speaker Deck にはタグが無いので、スライドの題名に出てくる語から決める（同じファイルの `TITLE_CATEGORIES`）。1 本の記事に複数のカテゴリがあれば、それぞれに数える
- 前年より増えたカテゴリ、減ったカテゴリ、その年に初めて書いたカテゴリも出す。進行中の年を選んだときは、どの年も同じ月日までで数える
- 年は公開日の日本時間で決める。はじめは記事がある最新の年を出す
- ブログは公開の `GET /users/{name}/articles?perPage=all`（公開中の記事。最大 500 件）を読み、集計はブラウザでする。admin の API は足さない
- Zenn、DevelopersIO、Speaker Deck はブラウザから読めないので、公開日とタグ（Speaker Deck は題名）を `apps/web/src/lib/admin/externalArticles.json` に取り込んでおく。`.github/workflows/sync-external-articles.yaml` が週 1 回（月曜の朝）取り込み、記事の増減があれば PR を作る。マージしてデプロイすると画面に出る。すぐに反映したいときと、タグの付け替えを拾うとき（`--all`）は、`apps/web` で `bun run sync-external-articles` を流してコミットする

## 反映までの段階

| 段階       | どこで                                                                                                   | 起きること                                                               |
| ---------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| 受付       | Web Function の `/webhooks/github`                                                                       | 署名とブランチを確かめ、Event Function に Event invoke して 200 を返す   |
| 取り込み   | Event Function の `/events`                                                                              | 画像を S3 に揃え、全記事を取得して upsert する                           |
| サイト反映 | Next の `use cache`（`cacheLife('blog')`、30 秒）と CloudFront（`s-maxage=30` + stale-while-revalidate） | 変えた直後の 1〜2 回は古い版が返る。古い版を返した取得が取り直しを起こす |

## 設計メモ

### 記録（DSQL）

記事ごとに、最後の push の取り込みの状態を 1 行持つ。履歴は持たない。取り込みに失敗した新しい記事は `articles` に行が無いので、`articles` の列にはせず別の表にする。DDL の案は次のとおり。

```sql
-- 記事ごとの、最後の push の取り込みの状態。受付で importing を入れ、Event Function が imported / failed / removed に進める
CREATE TABLE IF NOT EXISTS app.article_sync_states (
  user_id UUID NOT NULL,
  slug VARCHAR(255) NOT NULL,
  state VARCHAR(20) NOT NULL CHECK (state IN ('importing', 'imported', 'failed', 'removed')),
  result VARCHAR(20) CHECK (result IN ('created', 'updated', 'tags_updated', 'unchanged')),
  commit_sha VARCHAR(40) NOT NULL,
  received_at TIMESTAMPTZ NOT NULL,
  imported_at TIMESTAMPTZ,
  error TEXT,
  PRIMARY KEY (user_id, slug)
);
```

- 受付（Web Function）: push の payload の `commits[].added` / `modified` から記事のファイル（`<ARTICLES_DIR>/*.md`）を拾い、`importing` にする。payload に載るので GitHub API は呼ばない
- 取り込み（Event Function）: 記事ごとの結果を書く。今の `UpsertResult` の `Created` / `Updated` / `TagsUpdated` は `imported`、取得・解析・書き込みの失敗は `failed`。この push で `importing` にしたのに `NoChange` だった記事は `imported`（`unchanged`）にする。取り込みごと止まったら、この push の記事をまとめて `failed` にし、理由を入れる
- 削除の判定: 取り込みは毎回 `<ARTICLES_DIR>/*.md` を全部並べるので、`articles` にあってその一覧に無い slug を `removed` にする。`commits[].removed` には頼らない（push の commit が多いと payload から漏れるため）。ファイルが戻れば、次の取り込みで `imported` に戻る
- payload のファイルの一覧から漏れた記事も、取り込みの結果で行ができる。受付の印は早く出すためのもの
- 前の push の取り込みが後から終わっても、後の push の行を上書きしないよう、`received_at` を比べてから書く
- 記録に失敗しても取り込みは止めない（警告のログだけ）
- タイトル、公開か下書きか、今の `updated_at` は、読むときに `articles` と slug で突き合わせる
- DB ロール（`blog_api`、`auth_app`）の作成、GRANT、実行ロールとの対応付けは、main スタックの custom resource（`DsqlAccessConstruct`）がデプロイのたびに揃える（5-4。最初は `dsql-cli grant` を手で流す設計だった）。`ON ALL TABLES` は流した時点の表にしか付かないが、custom resource は dsl の表の一覧を入力に持つので、表を足すと次のデプロイで流し直す。表を足したら、デプロイの前に dev と prd で `dsql-cli migrate` を流す（流していなければデプロイが失敗して戻る）

### API（blog-api）

- `GET /admin/articles`。下書きを含む全記事と、記事ごとの状態（上の表の行）を返す。本文と OGP は返さない。`articles` に無い slug（取り込み中の新しい記事、失敗した新しい記事）も返す。並べ替えは画面で行う（記事は数百件なので全部返す。実装で `sort` の引数はやめた）
- `GET /admin/articles/{slug}`。記事を押したときに読む。下書きも含めて `content_html` と OGP（画像の URL とカードの大きさ）を返す。公開の `GET /users/{name}/articles/{slug}` は公開中の記事しか返さない
- 画面は読んだ詳細を記事ごとに覚えておき、一覧の `updated_at` が変わった記事だけ、開いているときに読み直す
- どちらも Cookie が無ければ返さない。`/materials/*` と同じ CloudFront の署名付き Cookie を使い、CloudFront の `/api/admin/*` の behavior と blog-api の両方で確かめる。応答はキャッシュしない。Cookie なので開発サイトの Basic 認証（`Authorization`）ともぶつからない

### 画面（apps/web）

- `/admin` はクライアントで描く（次期構成の「ログイン状態は SSR で扱わない」）。殻はキャッシュしてよい
- 認証のページと同じく、`noindex` にし、robots.txt で拒否し、計測タグ（GTM、Clarity）を読み込まない
- 未ログインなら、ログインの画面へ送る

### 反映中と反映済みの見分け方

- `imported` で `created` か `updated` の公開中の記事だけを確かめる。画面が `/<user>/articles/<slug>` を取りに行き、JSON-LD の `dateModified` が API の返す今の `updated_at` と一致したら反映済みにする（記事ページは `updatedAt` を `dateModified` に入れている）
- 一致しなければ 5 秒後にもう一度取る。古い版を返した取得が裏の取り直しを起こすので、数回で入れ替わる
- タグだけの変更は `updated_at` も記事ページも変わらないので確かめない（一覧とタグの絞り込みにだけ出る）
- 公開をやめた記事は、404 になれば反映済み
- 見ているのは、このブラウザが繋がる CloudFront のエッジと、そのとき当たった Web の実行環境だけ
- 取り込みから 1 日を過ぎた記事は確かめずに反映済みにする（CloudFront が古い版を返し続けるのは、最長で約 1 日）
- 本文を全部読まずに済むよう、`dateModified` を見つけたら読み込みを止める

### OGP のプレビュー

- 画像とカードの大きさは、記事ページと同じ決まりで選ぶ。`thumbnail` があればそれ、`small_ogp: true` なら小さいカード（`summary`）とサイト共通の正方形の画像、どちらでもなければ大きいカード（`summary_large_image`）と記事名入りの自動生成。今は `apps/web` の記事ページ（`generateMetadata`）が決めているので、同じ関数を使ってずれないようにする
- 記事名入りの画像は、公開の API と同じく blog-api が Cloudinary の署名付き URL を作って返す。新しいタイトルの画像は署名の付いた URL でないと作られない（2026-12-29 に確かめた）ので、下書きの画像も blog-api が作る
- X のカードの枠はまねで、文字の切り方などの細部は X と違う。画像は本番と同じ
- shuntaka コマンド（手元のプレビュー）では作らない。署名の鍵を手元に置くことになり、手元で似せて描いても本番の画像と同じにならないため

### materials（`/materials/*`）

記事リポジトリの `materials/` の中のファイルを、種類（HTML、PDF、画像、SVG、md、テキストなど）を問わず一覧で見て、押したら開けるようにする。ファイルはリポジトリと同じパスで `/materials/<パス>` から配信する（記事の画像の `/images/<パス>` と同じ形。例: `/materials/<slug>/ja.pdf`）。HTML の中の相対パス（図など）もそのまま解決できる。

- 置き場所: materials 用の S3 バケットを新しく作る。記事の画像のバケットとは分け、`/materials/*` からしか読めないようにする
- 同期: 記事リポジトリに push があったら、Event Function が記事の取り込みの後に揃える（記事の反映を待たせない）
  - 木の blob の SHA と前回の一覧を比べ、変わったファイルだけ取る。リポジトリから消えたファイルは消す
  - blob が LFS のポインタなら、LFS の batch API（1 回で 100 件まで）で実体の URL をもらって取り、ポインタの sha256 と大きさに合うか確かめてから S3 に上げる。LFS のファイルも中身が変わればポインタの SHA が変わるので、見つけ方は同じ
  - 実体はメモリに載せてから上げる。いちばん大きいファイルが 19 MB ほどなので、1 ファイル 100 MB までにして同時に 4 つまで取る（Event Function のメモリは 1 GB）
  - ドットで始まる名前（`.gitattributes` など）とシンボリックリンクは置かない
  - md は、記事と同じ markdown crate で HTML にしたものも `<パス>.html`（`notes.md` なら `notes.md.html`）に置く。ほかの md への相対リンクは HTML のほうへ書き換える。外のページは取りに行かない
  - 最後に、一覧（`/materials/.index.json`。パス、大きさ、同期した push の commit、置けなかったファイルと理由）を書き、変わったパスだけ invalidation する（記事の画像と同じ）。大きさは、LFS なら実体の大きさにする。一覧は push ごとに書き換えるので CloudFront に長く持たせない
  - 画面は一覧を 1 回読んで木を作り、ファイルの中身は押したときに読む。blog-api の API と DB は使わない
- 配信: shuntaka.dev の CloudFront に `/materials/*` の behavior を足し、CloudFront の署名付き Cookie が無ければ返さない。Cookie はログイン中のブラウザに apps/auth が発行する。期限などの中身はここに書かない
  - 署名の確かめはキャッシュの手前で毎回行われるので、CloudFront のキャッシュは長くしてよい
  - 開発サイトでは、ほかのパスと同じく Basic 認証の関数も付ける
- 応答ヘッダー: `/materials/*` は `/images/*` と同じく `Content-Security-Policy: sandbox` と `X-Content-Type-Options: nosniff` を付ける。PDF は sandbox だとブラウザが開かないので、`/materials/*.pdf` を別の behavior にして `nosniff` だけにする
- 表示: ファイルの中身は sandbox の iframe に出し、管理画面のページに差し込まない（資料の HTML を管理画面のセッションで動かさない）。PDF は sandbox なしの iframe でブラウザの PDF ビューアに出す（Chrome は sandbox の iframe の PDF をブロックする。2026-12-29 に headless Chrome で確かめた）。iOS の Safari は iframe の PDF の表示が弱いので、「新しいタブで開く」も出す。CloudFront は Range の要求に応えるので、大きい PDF も開きながら読める
- LFS の範囲: `.gitattributes` は `materials/` の下だけに効かせる。記事の画像まで LFS にすると、今の画像の同期がポインタを公開の S3 に上げてしまう。記事リポジトリは `materials/` の下だけに効かせてある

#### データ量と費用（2026-12-29）

| もの                        | 量                                                                                 |
| --------------------------- | ---------------------------------------------------------------------------------- |
| 記事の本文                  | 1.3 MB                                                                             |
| 記事の画像（`/images/*`）   | 0.45 MB                                                                            |
| materials（`/materials/*`） | 約 310 MB。うち LFS（PDF、PNG など）が約 270 MB、git のまま（SVG、HTML）が約 40 MB |

- S3 の保存: 0.3 GB で月 1 円ほど
- CloudFront: S3 からの転送はかからず、外への転送は月 1 TB、要求は月 1,000 万件まで無料枠に入る（アカウント全体で 1 つなので、公開サイトの分も含む）。読むのは自分だけで、論文 1 本を図ごと開いて数 MB なので、無料枠より桁が小さい
- GitHub の LFS: 個人のアカウントで保存 10 GB、転送 10 GB/月まで無料。同期は変わったファイルを 1 回取るだけにする。毎回全部取り直すと 0.27 GB × push の回数になり、月 40 回ほどで枠を超える。画面は S3 から読むので、開いても LFS の転送は増えない。手元の clone と pull も同じ枠を使う（記事リポジトリの Actions は LFS を取らない）。LFS の予算は $0 にし、枠を超えたら請求ではなく LFS が止まるようにする

#### Lambda@Edge を使わない理由

- すべての要求（キャッシュに当たったものも）で関数が動き、遅延が乗る。図の多いページは要求が多い
- us-east-1 に別のスタックが要り、環境変数が使えず、ログが各リージョンに散る
- 開発サイトの Basic 認証の CloudFront Function と、同じ viewer request に同時に付けられない
- 署名付き Cookie なら CloudFront 自身が確かめるので、エッジに自前のコードも秘密の値も置かない。失効が期限まで待つことになる点は、使うのが自分だけなので受け入れる

## 要検証

- [x] materials の sandbox の iframe の中から、図などの相対パスを読めるか（中の要求にも署名付き Cookie が要る）。2026-12-29 に headless Chrome で確かめた。sandbox の文書の中の要求に付く Cookie には条件があり、それに合わせて発行する。`fetch()` には Cookie が付かない
- [x] GitHub App のインストールトークンで、LFS の batch API から実体を取れるか。2026-12-29 に dev で取れた（PNG と PDF が実体で S3 に入った）
- [ ] dev で、apps/auth がクライアントの IP を `CloudFront-Viewer-Address` から読めている（Better Auth の rate limit の警告が出ず、`account` のセッションに自分の IP が出る）。`/api/auth/*` の origin request policy（AllViewerExceptHostHeader）が、このヘッダーを渡す前提
- [ ] iPhone の Safari で、materials の HTML と md の中の図が出る（sandbox の文書の中の要求に Cookie が付く）。Chrome は 0-2 で確かめた。出なければ「新しいタブで開く」でも同じなので、Cookie の発行の条件を見直す
- [x] dev で、記事リポジトリの LFS の PDF がポインタではなく実体で S3 に入り、`/admin/materials` で開ける。2 回目の push で、変わっていない LFS のファイルを取りに行かない（Event Function のログの `unchanged`）。2026-12-29 に確かめた（S3 と 2 回目のログは Claude、画面は利用者）

## 実装（`feat/admin` ブランチ）

Phase 1〜4 を 1 つのブランチで実装する。終わった項目ごとにコミットして push し、そのコミットをこの表に書く（コミットは自分のハッシュを持てないので、次のコミットで書き足す）。人の作業（SSM への秘密の値の登録、dev の DB への `migrate`、OAuth App の作成、デプロイ）は最後にまとめて、下の「人がやること」に書く。

| #   | 項目                                                                      | 状態                             | 終わった日時     | コミット                           |
| --- | ------------------------------------------------------------------------- | -------------------------------- | ---------------- | ---------------------------------- |
| 0-1 | ブランチを作り、計画の文書とモックをコミットする                          | 済                               | 2026-12-29 12:56 | `4d6fe40`                          |
| 0-2 | このチェックリストを足し、sandbox の iframe の Cookie を確かめる          | 済                               | 2026-12-29 13:05 | `8e4ed95`                          |
| 1-1 | `article_sync_states` の DDL                                              | 済                               | 2026-12-29 13:25 | `adabdcc`                          |
| 1-2 | 記録のリポジトリ（kernel / adapter）と、DB を使う結合テスト               | 済                               | 2026-12-29 13:25 | `adabdcc`                          |
| 1-3 | 受付（Web Function）で `importing` を書く                                 | 済                               | 2026-12-29 13:25 | `5303154`                          |
| 1-4 | 取り込み（Event Function）で `imported` / `failed` / `removed` を書く     | 済                               | 2026-12-29 13:25 | `5303154`                          |
| 2-1 | `auth` スキーマの DDL と、apps/auth 用の DB ロール（`dsql-cli grant`）    | 済                               | 2026-12-29 13:34 | `051d97f`                          |
| 2-2 | apps/auth（Hono + Better Auth）。ログイン、ログアウト、署名付き Cookie    | 済                               | 2026-12-29 13:35 | `ae70ea3`                          |
| 2-3 | apps/auth を CDK で置く（Web Function、`/api/auth/*`、SSM）               | 済                               | 2026-12-29 13:38 | `ea6c634`                          |
| 2-4 | apps/web の `/admin` の殻、ログイン、`account`。検索と計測タグから外す    | 済                               | 2026-12-29 14:36 | `b6a7a37`                          |
| 3-1 | blog-api の admin API（一覧と詳細）。Cookie が無ければ返さない            | 済                               | 2026-12-29 14:55 | `5025610`                          |
| 3-2 | CloudFront の `/api/admin/*` の behavior                                  | 済                               | 2026-12-29 13:38 | `ea6c634`（2-3 と一緒に入れた）    |
| 3-3 | `/admin` の `articles`（一覧と状態、プレビュー、OGP、反映の確かめ）       | 済                               | 2026-12-29 15:06 | `8cfc4f2`                          |
| 4-1 | materials のバケットと、CloudFront の `/materials/*` の behavior          | 済                               | 2026-12-29 15:11 | `cadaa27`                          |
| 4-2 | Event Function の materials の同期（LFS、md の HTML、一覧、invalidation） | 済                               | 2026-12-29 15:21 | `ae44ae2`                          |
| 4-3 | `/admin` の `materials`（フォルダの木と中身）                             | 済                               | 2026-12-29 15:38 | `0d9fe0d`                          |
| 5-1 | 全体の確認（テスト、lint、型、`cdk synth`、ビルド、ブラウザ）             | 済（`cdk synth` は人の作業の後） | 2026-12-29 15:56 | `dd43fa8`                          |
| 5-2 | 人がやることをまとめる                                                    | 済                               | 2026-12-29 15:43 | `dab40a4`                          |
| 5-3 | クロスレビュー（agy と Claude のサブエージェント）の指摘を直す            | 済                               | 2026-12-29 16:56 | `21fd0a9` `9dca753` `d714901` と次 |
| 5-4 | DSQL の DB ロールと GRANT、IAM ロールとの対応付けを CDK に移す            | 済（dev にデプロイ済み）         | 2026-12-29 18:45 | `b616b9c`                          |
| 5-5 | 「人がやること」に prd の手順を足す                                       | 済                               | 2026-12-29 19:40 | `86c37b3`                          |
| 5-6 | prd の準備（migrate、対応付けの確認、`cdk diff`、PR #983）                | 済（マージは利用者の判断）       | 2026-12-29 20:00 | 次のコミットで書く                 |

### 人がやること

#### dev

dev で materials まで動かした手順（2026-12-29 に 1〜8 を済ませた。記録として残す）。上から順に行う。秘密の値と許可する利用者は SSM にだけ置き、ここにもリポジトリにも書かない。コマンドの `DSQL_CLUSTER_ENDPOINT` は[環境構築](../../01_開発ドキュメント/01_development.md)の「DB セットアップ」と同じもの。DB の GRANT は手で流さない（5-4。デプロイで custom resource が流す）。

1. dev の AWS にログインし、`STAGE_NAME=dev` と `PREFIX=d` を置く
2. （2026-12-29 済）dev 用の GitHub の OAuth App を作る（GitHub Settings → Developer settings → OAuth Apps）。Homepage URL は `https://<dev の fqdn>`、Authorization callback URL は `https://<dev の fqdn>/api/auth/callback/github`。Client secret を作る
3. （2026-12-29 済）SSM に 6 つの値を置く。名前は `iac/aws/lib/config.ts` の `ssm.admin`。秘密の値は作ってそのまま置き、画面にもファイルにも残さない

   ```bash
   P=/${STAGE_NAME}/shuntaka/admin
   aws ssm put-parameter --name $P/better-auth-secret --type SecureString --value "$(openssl rand -base64 32)"
   aws ssm put-parameter --name $P/github-client-id --type String --value <Client ID>
   read -rs SECRET && aws ssm put-parameter --name $P/github-client-secret --type SecureString --value "$SECRET"; unset SECRET
   # ログインを許す利用者。形は apps/auth の ALLOWED_GITHUB_IDS（src/config.ts）
   aws ssm put-parameter --name $P/allowed-github-ids --type String --value <許可する利用者>
   # 署名付き Cookie の鍵の組。ファイルに書かずに作る
   KEY=$(openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048)
   aws ssm put-parameter --name $P/cdn-cookie-private-key --type SecureString --value "$KEY"
   aws ssm put-parameter --name $P/cdn-cookie-public-key --type String --value "$(printf '%s\n' "$KEY" | openssl pkey -pubout)"
   unset KEY
   ```

4. （2026-12-29 済）dev の DSQL に表とスキーマを足す（`09_article_sync_states.sql` と、`10_auth_schema.sql` から `17_auth_indexes.sql`）。デプロイの前に流す。custom resource は dsl の表がそろっていないとデプロイを止める

   ```bash
   cd tools/dsql-cli
   bun run migrate --endpoint $DSQL_CLUSTER_ENDPOINT
   ```

5. （2026-12-29 済。GitHub Actions の Deploy を `feat/admin` で手動実行）dev にデプロイする。このデプロイで、custom resource が `blog_api` の GRANT を流し直し（足した表に付ける）、`auth_app` を作って `auth` の表を与え、apps/auth の実行ロールに対応付ける。admin で繋ぐ権限（`dsql:DbConnectAdmin`）を持つ Lambda が増えるので、出す前に `cdk diff` で IAM の変更を見る。手元からこのブランチを出すなら `bunx dotenv -- cdk deploy -c stageName=dev d-st-main --require-approval never`（`iac/aws` で）。PR を main にマージしても dev に出るが、そのときは prd のリリース PR にも入るので、先に下の prd の 1 を済ませる。GitHub Actions のデプロイロールは今の権限で足りる（CloudFront、Lambda、IAM、S3、SSM）
   デプロイの後、SSM の値を読む custom resource の Lambda のロググループを消す（dev は 2026-12-29 時点で未。Claude からの削除は auto mode の確認で止まり、利用者の判断待ち）。このブランチより前の版は、復号した値（GitHub App の鍵、webhook の秘密、Cloudinary の秘密）をそこに書いていた（5-3）。値は画面に出さずに消す。消すまでの間に、ほかの人が読めた心配があれば、それらの秘密を作り直す

   ```bash
   for g in $(aws logs describe-log-groups --log-group-name-prefix /aws/lambda/${PREFIX}-st-main-AWS679f53fac \
     --query 'logGroups[].logGroupName' --output text); do aws logs delete-log-group --log-group-name "$g"; done
   ```

6. （2026-12-29 済）custom resource の結果を見る。CloudFormation で `DsqlAccessBlogApiAccess…` と `DsqlAccessAuthAppAccess…` が成功していること。流した SQL は、その Lambda のロググループ（`${PREFIX}-st-main-DsqlAccessLogs…`）に出る（認証トークンは出さない）。手で GRANT は流さない

7. （2026-12-29 済）`https://<dev の fqdn>/admin` を開き、GitHub でログインする。`account` でパスキーを足し、ログアウトしてパスキーでログインし直す
8. （2026-12-29 済）dev の webhook が届く記事リポジトリに `materials/` を足す。LFS は `materials/` の下だけに効かせる（本番の記事リポジトリの `.gitattributes` と同じ）。push すると Event Function が materials を置くので、`/admin/materials` で開く。2 回目の push で、変わっていない LFS のファイルを取りに行かないこと（Event Function のログの `unchanged`）を確かめる
9. 「要検証」の残りと、Phase 1〜4 の「確かめる」を dev で確かめる

#### prd

本番に出す手順。どれも本番の操作なので、利用者が行う。秘密の値と許可する利用者は prd の SSM にだけ置き、ここにもリポジトリにも書かない。DB の GRANT は手で流さない（デプロイで custom resource が流す）。

dev と違うところ。

| 項目                             | dev                                                         | prd                                                                                                                                                                                  |
| -------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| サイト                           | `shuntaka.me`。全体が Basic 認証の後ろ                      | `shuntaka.dev`。Basic 認証は無い。`/admin` と `/api/auth/*` は誰でも開け、ログインは許可リストで絞る。`/admin` と `/materials/` は robots.txt の disallow と `X-Robots-Tag: noindex` |
| スタック、`STAGE_NAME`、`PREFIX` | `d-st-main`、`dev`、`d`                                     | `p-st-main`、`prd`、`p`                                                                                                                                                              |
| 出し方                           | `feat/admin` を GitHub Actions の Deploy で手動実行した     | main にマージし、tagpr のリリース PR をマージすると `deploy-prd`（stack all）が動く。GitHub の prd の環境に承認の待ちは無い                                                          |
| 記事リポジトリと materials       | articles-v2 の `materials/`。サンプルの 4 ファイル          | article リポジトリの `shuntaka-dev/materials/`（`.gitattributes` は資料のフォルダごと）。数百のファイルと、数百 MB の LFS がある                                                     |
| DB                               | 移行したデータ。articles-v2 に無い記事が `removed` になった | 本番のデータ。`blog_api` の対応付けは、CDK に移す前の dsql-cli の `grant`（DSQL への移行、`87e119d`）で付けたもの。準備の 3 で読み、`p-st-main` の 2 つの実行ロールだけだった        |
| `admin.enabled`                  | true                                                        | false。下のリリース 2 で true にする                                                                                                                                                 |

順番。admin を有効にするまでを 2 回のリリースに分ける。1 回目で blog-api と DB の権限の変更を、2 回目で admin を出す。失敗したときに、どちらの変更が原因かを分けるため。

準備（リリース 1 の前）

1. （2026-12-29 PR #983 を作った。マージは利用者の判断）`feat/admin` の PR を main にマージする。main への push で dev にも出る（dev は同じ版）。tagpr のリリース PR に入るので、そのリリース PR はまだマージしない
2. （2026-12-29 済）prd の AWS にログインし、`STAGE_NAME=prd` と `PREFIX=p` を置く。prd の DSQL に表とスキーマを足す（dev の 4 と同じ `migrate`。`09_article_sync_states.sql` と `10_auth_schema.sql` から `17_auth_indexes.sql`）。今の prd のコードはこれらの表を使わないので、影響しない。流していないと、リリースのデプロイは custom resource で失敗して元に戻る
3. （2026-12-29 済。2 つの実行ロールだけだった）prd の `blog_api` の対応付けを、読むだけで確かめる。`p-st-main` の 2 つの実行ロール（`BlogAPIWebApiLambdaServiceRole…` と `BlogAPIWebFunctionExecutionRole…`）以外があれば、リリース 1 のデプロイで外れる（custom resource は、スタックの実行ロールだけにする）

   ```bash
   HOST=$(aws ssm get-parameter --name /prd/shuntaka/dsql/cluster-endpoint --query Parameter.Value --output text)
   PGPASSWORD=$(aws dsql generate-db-connect-admin-auth-token --hostname "$HOST" --region ap-northeast-1) PGSSLMODE=require \
     psql -h "$HOST" -U admin -d postgres -c "SELECT pg_role_name, arn FROM sys.iam_pg_role_mappings ORDER BY 1, 2"
   ```

リリース 1（admin は無効のまま）

4. tagpr のリリース PR をマージする。`deploy-prd` で次が入る
   - blog-api の新しい版（取り込みの状態を `article_sync_states` に書く。admin の API は Cookie の鍵が無いので 503 を返す）
   - custom resource（`DsqlAccess`）。prd のクラスタに admin で繋ぐ権限（`dsql:DbConnectAdmin`）を持つ Lambda が増える。`blog_api` の GRANT を流し直し、`article_sync_states` に権限が付く。`auth_app` はまだ作らない
   - SSM の値を読む custom resource が、応答をログに書かなくなる
   - `/admin` は 404 のまま（`NEXT_PUBLIC_ADMIN_ENABLED` は入らない）
5. 確かめる。CloudFormation で `DsqlAccessBlogApiAccess…` が成功している。流した SQL はロググループ `p-st-main-DsqlAccessLogs…` に出る。公開サイトが今までどおり開ける。article リポジトリに push したあと、記事の取り込みが成功し、`article_sync_states` に行が入る
6. SSM の値を読む custom resource のロググループを消す（dev の 5 の後と同じコマンドを `PREFIX=p` で）。今までの版が、復号した値（GitHub App の鍵、webhook の秘密、Cloudinary の秘密）をそこに書いていた。値は画面に出さずに消す。消すまでの間に、ほかの人が読めた心配があれば、それらの秘密を作り直す

有効化の準備

7. prd 用の GitHub の OAuth App を作る。Homepage URL は `https://shuntaka.dev`、Authorization callback URL は `https://shuntaka.dev/api/auth/callback/github`。Client secret を作る。dev の OAuth App は使い回さない
8. prd の SSM に 6 つの値を置く（dev の 3 と同じコマンドを `STAGE_NAME=prd` で）。Better Auth の鍵と、署名付き Cookie の鍵の組は、dev と別に作る。許可する利用者は prd で決める。置く前に 9 を出すと、main のデプロイが失敗する

リリース 2（admin を有効にする）

9. `iac/aws/lib/config.ts` の prd の `admin.enabled` を `true` にする PR を出し、main にマージして、tagpr のリリース PR をマージする。`deploy-prd` で次が入る
   - apps/auth（Web Function）、CloudFront の key group と `/api/auth/*`、`/api/admin/*`、`/materials/*` の behavior、materials のバケット
   - custom resource が `auth_app` を作り、`auth` の表を与え、apps/auth の実行ロールに対応付ける
   - apps/web は `/admin` を出すようにビルドし直す
10. 確かめる。CloudFormation で `DsqlAccessAuthAppAccess…` が成功している。`https://shuntaka.dev/admin` で GitHub でログインする。`account` でパスキーを足し（パスキーは GitHub でログインしたあとに足す。ログイン画面のパスキーのボタンは、まだ 1 つも無いと使えない）、ログアウトしてパスキーでログインし直す。ログインせずに開くと、`/materials/…` と `/api/admin/…` は 403 になる。`/admin` の応答に `X-Robots-Tag: noindex` が付き、robots.txt が `/admin` と `/materials/` を disallow している
11. materials を初めて同期する。materials の同期は article リポジトリへの push のたびに走るので、何か 1 つ push する（materials を変えなくてよい）。Event Function のログ（`/aws/lambda/p-st-blog-api`）の `Materials sync complete` が `failed=0` になり、`/admin/materials` で資料が開ける。もう 1 度 push して、`unchanged` が全件になる（LFS を取り直さない）
12. articles の画面で、記事の状態が出る。DB にあって article リポジトリに無い記事は「削除」と出る（取り込みは記事を消さない）

prd で、まだ確かめていないこと。

- 初めての同期の大きさ。dev は 4 ファイルだったが、prd は数百のファイルと数百 MB の LFS を 1 回の Event Function（15 分、1024 MB）で取ってくる。1 ファイルの上限（100 MB）は超えない。同時に取るのは 4 ファイルまで。時間が足りないと、manifest を書く前に終わるので、次の push で最初からやり直しになる。GitHub の LFS の帯域も、最初の同期で使う
- prd では `/api/auth/*` が Basic 認証の後ろに無い。Better Auth の rate limit と、クライアントの IP（`CloudFront-Viewer-Address`）の読み取りは、dev でも確かめていない（要検証）
- iPhone の Safari での、materials の HTML と md の中の図（要検証）
- 実際の DSQL での `AWS IAM REVOKE`。dev では外す対応付けが無く、流れていない。prd も準備の 3 で外れるものが無かったので、リリース 1 では流れない
- custom resource の削除とロールバック。実際の環境ではまだ起きていない（削除では何もしない設計）
- prd の DB にあって article リポジトリに無い記事の数（12 で「削除」と出る数）

## 作業ログ

### 2026-12-29

- 起票。最初は公開ページで作る案を考えたが、下書きや失敗の理由を出せないので、ログインを前提にした
- `/admin` のモック（`mock.html`）を作った。push ごとの一覧を作ってから、記事の一覧に状態を載せる形に変えた（見たいのは記事が反映中かどうか）。記事を押すと状態とプレビューを出し、並びは更新日時を既定に、作成日時と slug も選べるようにした
- 次期構成の計画に、`/admin` をこの文書で進めることを書いた
- OGP のプレビューを足した。手元の shuntaka コマンドで作る案は、署名の鍵を手元に置くことと、似せて描いても本番と同じにならないことからやめ、管理画面に置いた
- 右の「受付 / 取り込み / サイト反映」の段階の表示はやめた。状態は一覧とプレビューの見出し行の 1 つで足りる。commit メッセージも出さないので、記録の表から `commit_message` と `pushed_at` を外した
- 記事の本文は押したときに読む形にした（一覧で全件の本文を取らない）
- `materials` のタブを足した。フォルダの木と、押したファイルの中身だけを出す。S3 に揃えて CloudFront で返す形にし、転送の費用はほぼかからないことを確かめた
- materials の大きいファイルは Git LFS に置く前提にした。同期でポインタから実体を取り、PDF は sandbox なしの iframe で出す。LFS の転送は同期の 1 回だけで、画面を開いても増えない
- Phase を次期構成から切り直し、この文書の Phase 1〜4 にした。反映の状態の記録は認証に依存しないので Phase 1 にした。この文書は公開されるので、認証の設定の中身は書かない
- 未決だった点を決めた。保護 API の方式は「特定のパスは Cookie が無ければ返さない」だけにした。リポジトリから消えた記事は取り込みで判定して「削除」として出す。15 分を過ぎた取り込み中は読むときに失敗として出し、掃除はしない。「もう一度取り込む」は作らない（更新は webhook だけにする）
- materials の配信を決めた。`/materials/*` を CloudFront の署名付き Cookie で守り、Lambda@Edge は使わない。中のファイルは種類を問わず同じ仕組みで配信する。データ量を測り、LFS の転送枠を守るため、同期は変わったファイルだけ取ることにした
- 実装を始めた（`feat/admin` ブランチ）。上の「実装」にチェックリストを置き、終わるごとにコミットと push をする
- sandbox の iframe の中の要求に Cookie が付くかを、手元の小さなサーバーと headless Chrome で確かめた。iframe の `sandbox` 属性でも、応答ヘッダーの `Content-Security-Policy: sandbox` でも、中の `<img>` に付く Cookie は同じで、条件を満たすものだけが付いた。中の script の `fetch()` には何も付かなかった。`frame-ancestors 'self'` を足しても、同じオリジンのページの sandbox の iframe には出せた
- 1-1、1-2: `09_article_sync_states.sql` と、記録のリポジトリ（`ArticleSyncStatesRepository`）を足した。書き込みはどれも、表の行の `received_at` が新しければ何もしない（`ON CONFLICT DO UPDATE ... WHERE`）。1 文ずつ DSQL の競合（40001）でやり直す。結合テストは手元の PostgreSQL 14（scratchpad に `initdb` したもの）に `dsql-cli migrate` を流して通した。dev の DSQL ではまだ流していない（AWS の認証が要るので人の作業に回す）
- 最初、SELECT の SQL を `format!` で組んだら sqlx 0.9 の `SqlSafeStr`（静的な文字列しか受け付けない）で通らなかった。利用者で絞る版と全件の版を定数で 2 つ持つ形にした
- ER 図（`05_db/er.html`）と、データベースの文書の表の一覧に `article_sync_states` を足した
- 1-3、1-4: 受付で payload の `commits[]` の記事（足した・変えた・消したもの）を `importing` にし、Event Function への封筒に受付の時刻（`received_at`）を足した。取り込みは記事ごとの結果を集めてから、書く行を `plan_sync_states` で決める（変わる行だけを書く。全記事を毎回書くと記事の数だけ書き込みが増えるため）。リポジトリに無く `articles` にある記事は `removed`、どちらにも無い記事の行は消す。取り込みごと止まったら、この push の `importing` をまとめて `failed` にする。判定は単体テストで確かめた。実際の push で確かめるのは dev に出してから
- Phase 2 の 1（実行基盤）: apps/auth は Web Function に置く。web と blog-api が Web Function で、同じ包み方と CloudFront の OAC をそのまま使えるため。費用とコールドスタートは dev に出してから測る（ログインの要求はキャッシュできないので、遅ければ見直す）
- 2-1: `10_auth.sql` に `auth` スキーマと Better Auth の表を手で書いた。列は better-auth 1.7.32 の `getAuthTables`（passkey と、rate limit を DB に置く設定）を出力して揃えた。外部キーは付けず、名前は Better Auth の既定（camelCase）のまま。手元の PostgreSQL に `migrate` と、apps/auth 用のロール（`auth_app`）への `grant --schema auth` を流して通した。`dsql-cli grant` は `--role` と `--schema` を最初から受け付けるので、手を入れなかった
- 2-2: apps/auth（Hono 5 + better-auth 1.7.32 + `@better-auth/passkey`）を作った。ログインの要求とは別に、`POST /api/auth/cdn-cookies` で署名付き Cookie を発行し、ログアウトの応答で消す。署名は SHA-256（CloudFront が 2026-04 に対応した）にした。`bun build` で 1 つの `index.mjs`（3.6 MB）にまとめ、Node で起動して応答を確かめた
- 単体テストと、手元の PostgreSQL を使う結合テスト（セッションの確かめ、Cookie の発行、ログアウト、GitHub のログインの始まり、サイトの外への callbackURL の拒否）を書いた
- 結合テストで、サイトの外への callbackURL が通ってしまった。Better Auth は `NODE_ENV=test` のとき、Origin と callbackURL の検査を既定で飛ばす（`isTest()`）。本番では検査されるが、環境で振る舞いが変わらないよう、設定で検査を明示的に有効にした
- 結合テストで、利用者を Better Auth の内部の関数で作ろうとしたら、許可リストの検査（`validateUserInfo`）に止められた。テストでは表に直接入れる形にした
- Better Auth の `useSecureCookies` は Cookie の名前に `__Secure-` を足すので、`__Host-` にするために使わず、接頭辞と属性で付けた
- 2-3: CDK に `AdminAuthConstruct`（apps/auth の Web Function と、署名付き Cookie の公開鍵と key group）を足し、CloudFront に `/api/auth/*` と `/api/admin/*` の behavior を `/api/*` より前に足した。dev ではどちらも Basic 認証の関数の後ろに置く。秘密の値は SSM SecureString をデプロイのときに読み（blog-api と同じ形。読み取りの関数を `lib/ssm-secure.ts` に切り出した）、公開鍵は SSM の String から CloudFormation のパラメータで読む
- ステージの設定に `admin.enabled` を足し、dev だけ `true` にした。SSM に値が無いまま有効にすると main のデプロイが失敗するので、prd は dev で確かめてから有効にする。無効なステージには何も足さないことをテストで確かめた
- push が 2 回、pre-push の lint（cspell）で失敗していた。`git push | tail` にしていたので終了コードが隠れ、気づくのが遅れた。`upserts` と、文書の表のコミットのハッシュ（`adabdcc` のように英字だけになるもの）が辞書に無かった。`upserts` を辞書に足し、cspell の設定にバッククォートで囲んだ 16 進のハッシュを読み飛ばす規則を足した。以後の push は終了コードを見る
- 3 回目の push も失敗した。pre-push の lint は作業ツリーを見るので、まだコミットしていない書きかけのファイル（テストの `new Function`）の警告で止まった。以後は、作業ツリーが lint を通る状態で push する
- 2-4: `/admin`（articles、materials、account のタブ）と `/admin/login` を足した。画面はブラウザでデータを読むだけの静的な殻で、ログインを確かめてから中身を出し、apps/auth に署名付き Cookie を発行させる。期限の少し前と、タブに戻ってきたときに取り直す。ログインはパスキーと GitHub、account の画面ではパスキーの登録と削除、セッションの一覧と終了ができる。Better Auth のクライアントはブラウザでだけ作る（サーバーで描くときはオリジンが決まらない）
- 計測タグ: ルートの layout は全ページで共通なので、GTM の読み込みの script の先頭と Clarity の初期化で、ブラウザの実際の URL が `/admin` ならやめるようにした。サイトのページから `/admin` へのリンクは置かず、`/admin` からサイトへは全体を読み直す `<a>` で移る。route group で root layout を分ける案は、`not-found` を `global-not-found` に移す必要があり、変更が大きいのでやめた
- 検索: robots.txt で `/admin` と `/materials/` を断り、`/admin` の HTML に `X-Robots-Tag: noindex, nofollow` と robots の meta を付けた
- next dev は `/api/auth/*` を apps/auth（既定 `localhost:43006`、`AUTH_PORT` か `AUTH_URL`）に、`/api/*` は従来どおり blog-api に渡す
- 手元で確かめた（headless Chrome。apps/auth は手元の PostgreSQL、鍵はメモリで作った）: Cookie なしの `/admin` はログイン画面へ移る。セッションがあれば account を出し、署名付き Cookie が `/api/admin` と `/materials` の 2 つのパスに 4 つずつ付く。ログアウトですべて消える。GTM と Clarity の ID を入れても `/admin` では読まず、`/about` では読む
- next dev が「instant navigation を確かめられない」と出した。中身はログインを確かめてから出すので、(console) の各ページに `instant = false` を付けた（layout に付けても消えなかった）
- 4 回目の push は、zsh の `noclobber` で `> push.log` が失敗し、push 自体が走らずに古いログを読んでいた。上書きは `>|` で行う
- 3-1: blog-api に `GET /admin/articles` と `GET /admin/articles/{slug}` を足した。どちらも、署名付き Cookie を CloudFront と同じ公開鍵で確かめ直してから返す（公開鍵が無ければ 503、Cookie が無いか合わなければ 403）。署名は SHA256 と SHA1 のどちらも受け、policy の Resource が `/api/admin/*` で終わること、期限、知らない条件が無いことを見る。RSA は jsonwebtoken が既に使っている `rsa` の crate を使い、新しい crate は足していない。応答は `private, no-store` と noindex
- 一覧は、記事（本文なし）と `article_sync_states` を slug と利用者で突き合わせ、記事の無い状態だけの行も返す。並べ替えは画面で行うことにし、`sort` の引数はやめた
- 3-2: CloudFront の `/api/admin/*` の behavior は 2-3 で入れてあった（key group、GET と HEAD だけ、`/api/*` より前）
- 手元で通しで確かめた: apps/auth が SHA256 で署名した Cookie を、blog-api が公開鍵で確かめて 200 を返す。下書きと取り込み中の行も一覧に出る。`CloudFront-Signature` を消すと 403。Cookie なしの curl も 403。DB の結合テスト（手元の PostgreSQL）に、slug での取得と一覧を足した
- 手元の apps/auth は、next dev の rewrites を通るとクライアントの IP が分からず、Better Auth が「rate limit を 1 つの箱で数える」と警告した。CloudFront を通る dev では `X-Forwarded-For` が付くはずなので、dev で警告が消えることを確かめる（要検証に足す）
- 5 回目の push は「リモートのブランチが動いた」で弾かれた。その前に `&` で裏に回した push が、止まったように見えて実は終わっていた。push は必ずバックグラウンドのタスクとして 1 本だけ流す
- 3-3: `/admin` の articles を作った。一覧（絞り込み、並べ替え、進行中の取り込みのまとめ）と、押した記事だけの本文のプレビュー、OGP のプレビュー（X のカードを PC と mobile の幅で）、記事ページへの反映の確かめ。状態の決まり、並べ替え、絞り込み、読み直しの間隔は `apps/web/src/lib/admin/articles.ts` にまとめて単体テストを書いた
- OGP の画像とカードの大きさの決まりを `apps/web/src/lib/ogp.ts` に切り出し、記事ページの `generateMetadata` もそれを使うようにした（ずれないように）
- 反映の確かめ: 記事ページを取り、JSON-LD の `dateModified` を見つけたところで読むのをやめ、API の `updated_at` と時刻で比べる。確かめた版は覚えておき、同じ版をもう一度は取りに行かない（最初は 15 秒ごとに取り続けていたので直した）
- `/api/admin/*` が 403 なら、署名付き Cookie を取り直して 1 回だけやり直す
- 記事のプレビューは記事ページの `.article-content` をそのまま使う。目次の幅を引いた幅になっていたので、`/admin` の中だけ枠いっぱいに広げた
- 手元で確かめた（headless Chrome）: 一覧に下書き、失敗、止まった取り込み（15 分を過ぎた行）が出る。押した記事の本文だけを読み（一覧を読んだ時点では本文の API を呼ばない）、失敗の理由と「前の版」の注記が出る。OGP は small_ogp の記事で小さいカードとサイト共通の画像になる。「失敗」の絞り込みで失敗と止まった行だけが残る。`updated_at` を変えると、次の一覧の読み直しで記事ページを 1 回だけ確かめる
- やらなかったこと: 見出し行の GitHub へのリンク（画面が記事リポジトリの名前を知らない。必要になったら blog-api が返す）、公開をやめた記事の 404 での確かめ（下書きとして出る）
- 4-1: materials のバケットと `/materials/*` の behavior を CDK で足した（admin を有効にしたステージだけ）。バケットは記事の画像と分け、Event Function にだけ `materials/` と `sync/` の読み書きを許した。`/materials/*.pdf` を `/materials/*` より先に置き、PDF だけ CSP の sandbox を外した。どちらも署名付き Cookie が要り、`X-Robots-Tag: noindex` と `nosniff` を付ける
- 最初は CloudFront でキャッシュしない形で書いたが、計画どおりキャッシュして変わったパスだけ invalidation する形に戻した。画像の同期の invalidation をそのまま使え、ブラウザの再検証にも CloudFront が 304 で答えられる。ブラウザには `private, no-cache` を返す
- cdk-nag が、バケットの接頭辞まで絞った `materials/*` と `sync/*` を IAM5（ワイルドカード）として止めた。記事の画像と同じ理由で抑止を足した
- 4-1 の push は pre-push の cspell で落ちた。push を流している間に書いていた 4-2 のテストの文字列（`\n` の直後の `oid`）を、作業ツリーごと調べたため。push の間は作業ツリーに書きかけを置かないか、置くなら lint を通る形にしておく
- 4-2: Event Function に materials の同期を足した（`apps/blog-api/api/src/materials_sync.rs`、LFS は `infrastructure/src/github/lfs.rs`）。記事の取り込みと同期の記録の後に走り、失敗しても記事の取り込みは失敗にしない。MATERIALS_BUCKET が無いステージ（prd）では何もしない。invalidation は画像と同じ distribution に送る
- 計画では LFS の実体を S3 にストリームで上げるつもりだったが、いちばん大きいファイルが 19 MB ほどなので、メモリに載せてから上げる形にした（上の「materials」に書いた）。そのかわり、取った実体がポインタの sha256 と大きさに合うかを確かめる
- LFS の実体の URL には署名が入るので、ログとエラー、一覧の「置けなかった理由」に出さない（reqwest のエラーから URL を外し、URL を持つ型の Debug も伏せた）。batch API の Basic 認証の token は github.com にだけ送り、実体の URL には batch API が返したヘッダーだけを付ける
- 一覧の commit は、ファイルごとの最後の commit ではなく同期した push の commit にした。ファイルごとに調べると push ごとに API をファイルの数だけ呼ぶことになる
- テスト: LFS のポインタの読み取り、batch API の応答の読み分け、sha256 の確かめ、2 回目の push で変わっていない LFS のファイルを取りに行かないこと、消えた md の HTML も消えること、置けなかったファイルが一覧に出て次の push で置かれること
- 4-3: `/admin/materials` を作った。`/materials/.index.json` を 1 回読んで木を作り（いちばん上は新しい順、その下はフォルダが先で名前順）、押したファイルだけを読む。md は HTML にしたもの、HTML はそのまま、テキストは sandbox の iframe に出し、PDF は sandbox なしの iframe、画像は `img`、動画と音声はそのタグ、ほかはダウンロードのリンクにした。どれも「新しいタブで開く」を出し、開いたファイルは URL の `#` に残す。置けなかったファイルは一覧の上に理由ごと出す
- 手元で確かめる方法: S3 のバケットと同じ並びのフォルダを、CloudFront と同じ応答ヘッダーを付けて返す静的なサーバーで出し、`MATERIALS_URL` に渡して next dev を起動する（`next.config.ts` の rewrites。`MATERIALS_URL` が無ければ `/materials/*` は出ない）
- 手元で確かめた（headless Chrome、架空のファイル）: 木の開閉、md の HTML（リンクの書き換え、図、コードの色付け、表）、HTML、PDF（Chrome の PDF ビューア）、画像、CSV、ダウンロードのリンク、`#` から開く、消えたファイルの `#` を無視する、置けなかったファイルの一覧。資料の HTML のスクリプトは、origin が `null` になり、`document.cookie`、`/api/admin/*`、親のページのどれにも触れなかった
- md の HTML の見出しの前の `#`（記事と同じアンカー）がむき出しだったので、記事と同じ見た目の書式を md の HTML に足した
- スマホの幅のスクリーンショットで、iframe の中が拡大されて途中で切れたように写った。headless Chrome で端末の倍率（deviceScaleFactor 2）を上書きすると、別のプロセスで描かれる sandbox の iframe にその倍率が伝わらないためで、倍率 1 で撮り直すと正しく出ていた。画面の不具合ではない
- 一覧は読み直さない（push の後に見たいときは読み込み直す）。多機能にしない方針に合わせた
- 5-2: 上の「人がやること」に、dev で materials まで動かす順番と prd の順番を書いた。秘密の値はコマンドの中で作ってそのまま SSM に置く形にし、値と許可する利用者は書いていない。GitHub Actions のデプロイロールは、今の権限（CloudFront、Lambda、IAM、S3、SSM）で新しいリソースを作れることを確かめた
- 開発の文書（`01_development.md`）に、`/admin` を手元で動かす手順と `auth_app` の `grant` を足し、ルートの CLAUDE.md の構成に apps/auth を足した
- 手順を書いていて、手元のポートがぶつかっているのに気づいた。apps/auth の既定（43004）は docs（Sphinx）の既定と同じで、apps/auth が読む `PORT` は手元の `.env.local` で blog-api のポート（43003）に使っている。apps/auth は `AUTH_PORT`（既定 43006）で待ち受けるようにし、`.config/wt.toml`（worktree ごとの採番）、`bun run port`、ポートの表に足した
- ルートの `bun run dev`（turbo）は apps/auth の `dev` も起動する。`apps/auth/.env.local` が無い環境では設定が足りずに落ち、turbo がほかの dev サーバーまで止めてしまうので、設定が無ければ起動せずに正常に終わるようにした
- 4-3 の push も pre-push の cspell で落ちた（5-2 で書いていた openssl のオプション名）。LFS の段（`git lfs pre-push`）が走っているのを見て lint が終わったと思い込み、作業ツリーに書き始めていた。lefthook は lint と LFS の段を並べて走らせる。push の間は、`turbo run lint` が終わるまで作業ツリーに書かない。openssl の語は cspell の辞書に足した
- 5-1: 全ワークスペースのテスト（`bun run test`）で、dsql-cli のテストが落ちた。`dsl/` の各ファイルは索引のファイルを除いて 1 ファイル 1 文という決まりがあり、2-1 の `10_auth.sql` が 12 文を持っていた。2-1 では手元の PostgreSQL への `migrate` だけを確かめ、dsql-cli のテストを流していなかった（pre-push の lint には入っていない）。`app` スキーマと同じ形に、`10_auth_schema.sql` から `16_auth_rate_limit.sql`（1 表 1 ファイル）と `17_auth_indexes.sql` に分けた。分ける前と後で文が同じことと、空の DB に `migrate` が通ることを確かめた
- データベースの文書（`03_database.md`）に、`auth` スキーマの表の一覧と `auth_app` ロールが無かったので足した（2-1 で書き漏らしていた）。ER 図は `app` スキーマだけのまま
- 5-1 の結果: `bun run lint`（vp lint、cspell、型、clippy）と `bun run test`（CDK 27、blog-api、web 88、apps/auth、dsql-cli 21、markdown-wasm、shuntaka-cli）が通った。web は `/admin` を有効にしたビルドと無効のビルド（prd と同じ）の両方が通り、無効のビルドでは `/admin` の下が `noindex` 付きの 404 になった。apps/auth のバンドル（3.6 MB）も作れた。画面は 2-4、3-3、4-3 で headless Chrome で確かめた
- dev の `cdk synth` は流していない。web のビルドが dev の API（Basic 認証の後ろ）を読み、その合言葉を AWS から取るので、AWS にログインしてから行う（「人がやること」の 5 のデプロイで synth も走る）。synth が中で作る成果物（web、apps/auth、blog-api）は上で個別に確かめ、テンプレートは CDK のテスト（cdk-nag を含む）で確かめている
- admin の API も、`/materials/*` と同じ署名付き Cookie で守ることにした。CloudFront の `/api/admin/*` の behavior で確かめ、blog-api でも確かめ直す。blog-api に Better Auth の秘密の値と `auth` スキーマの読み取りを渡さずに済み、「特定のパスは Cookie が無ければ返さない」の 1 つの仕組みで揃う。Cookie は apps/auth が、Better Auth のセッションを確かめてから発行する
- 5-3: 利用者から「astra と agy でクロスレビューしておいて」と頼まれた。astra はこの手元に入っておらず（PATH にも mise にも無い）、代わりに Claude のサブエージェント（会話の文脈を持たない新しいエージェント）にレビューさせた。agy（Google Antigravity CLI、Gemini）は `-p` で読み取りだけを頼んだ。1 回目は前置きの 1 行で終わり、2 回目は Gemini の 5 時間の枠を使い切っていて 429 で落ちた。枠が戻ってから、使い捨ての worktree で `--sandbox` を付けて流し直し、結果が出た
- 2 つのレビューの指摘（あわせて約 20 件）を、どれもコードを読んで確かめてから直した。直したもの
  - SSM の SecureString を読む custom resource が、復号した値を Lambda のログに書いていた（AwsCustomResource は既定で API の応答をログに書く）。このブランチで足した apps/auth の秘密だけでなく、main からある GitHub App の鍵、webhook の秘密、Cloudinary の秘密も同じだった。応答のログを止め、残っているログを消す手順を「人がやること」に足した
  - LFS で中身が同じファイル（同じ oid）が 2 つあると、両方が失敗し続けた。HTTP の接続と読み取りに期限を付け、リダイレクトは https の中だけにした
  - 続けて push されると materials の同期が重なり、古い木の一覧で上げたファイルが新しいものを上書きしうる。S3 の条件付きの書き込みで、リポジトリごとのロックを取ってから一覧を読むようにした（持ち主が消せずに死んだときは、Event Function の時間切れの 15 分が過ぎたら取って代わる）
  - CloudFront の invalidation が通らないと、そのファイルは次に変わるまで古い版が出続けた（1 年キャッシュする）。通らなかったパスをマニフェストに残し、次の同期でもう一度 invalidation する。画像の同期（main からある）にも同じ形が残っている
  - md の HTML（`<path>.html`）と同じパスのファイルがリポジトリにあると、上書きし合った。HTML を優先し、ファイルのほうは「置けなかったもの」に理由と一緒に出す
  - 後の push の取り込みが、前の push の取り込み中の記事を `unchanged` で上書きし、前の取り込みの `updated` が捨てられた。前の push の importing が 15 分以内なら書かない
  - 受付で importing を書くのに 3 秒の期限を付けた（GitHub の配信は 10 秒で切れる）。Event Function を起動できなかったときは、importing にした記事を failed にする。Event Function への封筒の `received_at` は署名の外にあるので、今より先の時刻は今にする
  - apps/auth のクライアントの IP を、`X-Forwarded-For` の最後ではなく `CloudFront-Viewer-Address` から読む（Lambda の URL を通ると、最後がエッジの IP になりうる）
  - 許可リストは利用者を作るときにしか確かめられず、リストから外してもパスキーや残ったセッションで入れた。署名付き Cookie を出すたびに、紐付いた GitHub のアカウントがリストにあるか確かめる。署名付き Cookie はログインのセッションより長く生きさせない。ログアウトの Cookie の削除は、ログアウトできたときだけにする
  - `/materials/*.pdf` にも `frame-ancestors 'self'` と `X-Frame-Options` を付けた。CloudFront のパスの型は大文字と小文字を分けるので、`.PDF` の behavior も足した
  - blog-api の署名付き Cookie の確かめは SHA256 だけを受け付ける（apps/auth は SHA256 でしか署名しない）。1 行に `\n` で書いた公開鍵の PEM も読む
  - 画面: Cookie の取り直しは 30 秒より短くしない（端末の時計が進んでいると連打した）。一覧の最初の読み直しを、読んだばかりの一覧で決める。OGP のプレビューが URL として読めない thumbnail で落ちていた
- 直さなかったもの: 記事のプレビューの HTML をサイトと同じオリジンで出すこと（公開の記事ページと同じで、書くのは本人だけ）、blog-api の署名付き Cookie の確かめでホストを固定しないこと（鍵はステージごとに分ける）、GTM の noscript が `/admin` にも出ること（JavaScript を切ったときだけ）、受付の利用者の確かめが画像の同期より先になったこと（どの利用者のリポジトリでもない push の画像は置かない）。公開の文書に書かないほうがよい指摘が 1 件あり、ここには書かずに利用者に伝えた
- 確かめたこと: blog-api（clippy、テスト。ロック、invalidation のやり直し、パスの衝突、同じ oid のテストを足した）、apps/auth（単体と、手元の PostgreSQL に流した DB の結合テスト 20 件。リストから外した利用者が 403、断られたログアウトで Cookie が消えない）、CDK（28 件。スナップショットの差分はログを止める設定だけ）、web（型、テスト 89 件、lint）
- 利用者が手元の `bun run dev`（43000）で `/admin` を開いたら 404 だった。`/admin` は `NEXT_PUBLIC_ADMIN_ENABLED=1` のときだけ出す作りで、`apps/web/.env.local` が無かった。ログインまで通すには apps/auth の `.env.local`（手元用の OAuth App を含む）も要る。apps/auth が居ないとき、ログイン画面はボタンを押すまで何も言わなかったので、「ログインのサーバーに繋がりません」と出すようにした。開発の文書の手順にも `.env.local` を書いた
- 5-3 の修正を、手元で動かして確かめた。別の worktree の next dev（43100、`/admin` を有効）、blog-api（43103、手元の PostgreSQL）、apps/auth（43104。テスト用の利用者とセッションを表に直接作る）、偽の materials の配信（43107）を立て、headless Chrome で開いた。取り込み中の記事があると一覧を最初から 3 秒おきに読み直す（直す前は最初の 1 回が 15 秒後）。署名付き Cookie の `Max-Age` が、Cookie の期限とセッションの残りの短いほうになる。OGP のタブが URL として読めない thumbnail でも落ちない。ログアウトで 8 つの署名付き Cookie が消える。許可リストから外した利用者は Cookie を出してもらえず、admin の API を 1 度も呼ばない。apps/auth を止めると、ログイン画面に「ログインのサーバーに繋がりません」と出る
- 許可リストから外した利用者に出る文言が「Cookie を発行できませんでした」だけで理由が分からなかったので、「このアカウントは、記事と materials を読むことを許されていません」にした
- 利用者が dev の「人がやること」の 2（OAuth App）、3（SSM の 6 つ）、4 の `migrate`（17 ファイル）を済ませた。残りは 4 の `blog_api` の `grant`、5 のデプロイ、6 の `auth_app` の `grant`、7 以降
- 5-4: 利用者の方針で、DSQL の権限を手の `dsql-cli grant` から CDK に移した。手で GRANT はしない（一時的にも）。main スタックに `DsqlAccessConstruct` を置き、DB ロールごとに custom resource（`Custom::DsqlRoleAccess`）を作る。`blog_api` は blog-api の 2 つの実行ロール、`auth_app` は apps/auth の実行ロール（admin を有効にしたステージだけ）に対応付ける。custom resource の Lambda だけがクラスタに admin で繋ぐ（`dsql:DbConnectAdmin`）。関数の実行ロールは今までどおり `dsql:DbConnect` だけ
- custom resource がすること。スキーマと、dsl の `CREATE TABLE` から読んだ表がそろっているかを確かめ、無ければ何も変えずに失敗する（デプロイは元に戻る）。ロールが無ければ `CREATE ROLE ... WITH LOGIN`。`GRANT USAGE ON SCHEMA` と、表の SELECT / INSERT / UPDATE / DELETE（`ON ALL TABLES`）。IAM ロールとの対応付けは、スタックの実行ロールだけにする。先に付けてから、ほかの対応付けを外す。同じ ARN でロール ID が変わったら（同じ名前で作り直したら）外して付け直す
- 削除（Delete）では何もしない。作成の失敗やロールバックでも Delete が来るので、そこで対応付けを外すと、前から動いている関数が DB に繋げなくなる（prd の `blog_api` で起きうる）。消えたロールへの対応付けは、次の作成・更新で外れる
- 入力は CloudFormation から来るが、Lambda はアカウントの中から直接も呼べる。ロールとスキーマの組は `blog_api`/`app` と `auth_app`/`auth` だけ。IAM ロールは、名前がスタック名で始まるもの（このスタックが作ったもの）だけ。繋ぐクラスタは Lambda の環境変数のものだけ。応答は AWS の https の宛先にだけ返す
- `ALTER DEFAULT PRIVILEGES` は使わない。DSQL のリリースノートでは 2026-04-24 から使えるが、手元では DSQL で確かめられない。custom resource の入力に dsl の表の一覧を入れたので、表を足すと次のデプロイで `ON ALL TABLES` が流れ直す
- DDL（`migrate`）は CDK に入れず、デプロイの前に人が流すままにした。DDL はロールバックで戻らない、`CREATE INDEX ASYNC` の完了を待つと長くなりうる、失敗すると main スタック全体が戻る、のため。流し忘れは custom resource が止める。新しいステージの最初のデプロイだけはクラスタがまだ無いので、`-c dsqlAccess=skip` で custom resource を外し、`migrate` の後に付けずにデプロイし直す
- `dsql-cli grant`（`src/grant.ts`）を消し、文書（環境構築、データベース、運用、CLAUDE.md、dsl のコメント）と「人がやること」の 4〜6 と prd の 1、4 を直した。apps/auth の `AuthFunctionRoleArn` の出力（手で GRANT するためのもの）も消した
- 確かめたこと。custom resource の単体テスト（偽の DB で、作成、2 回目は何も変えない、付けてから外す、作り直したロールの付け直し、`migrate` の前は何も変えない、Delete は DB に触らない、40001 のやり直し、入力の拒否）。手元の PostgreSQL 16 で、実際の SQL を流して、`blog_api` は `app` だけ、`auth_app` は `auth` だけに読み書きの権限が付くこと（`AWS IAM GRANT` と `sys.iam_pg_role_mappings` は PostgreSQL に無いので、そこだけ記録で代えた）。CDK のテスト（cdk-nag を含む）。スナップショットの差分は足した 5 つのリソースだけ。dev の synth を AWS に触れずに流した（アカウント ID と、秘密でない設定は仮の値）。custom resource の Lambda は esbuild でまとまり、Node で読み込めた。synth は apps/web のビルドが Secrets Manager の値を読むところで止まったので、asset を作らずに synth し直してエラーが無いことと、今の HEAD との差分（足した 6 つのリソースと、消した出力と、asset のハッシュ）を確かめた
- 失敗したこと。Lambda の `Code.fromAsset` に `extraHash` は渡せなかった（`FileSystem.fingerprint` で作ったハッシュを CUSTOM で渡した）。dev の synth の出力先を消してから作ろうとして、`rm -rf` が止められた（新しいディレクトリに出し直した）
- まだ確かめていないこと。実際の DSQL での `AWS IAM REVOKE` と、実行ロールの名前がスタック名で始まること。違っていれば custom resource が繋ぐ前に失敗し、デプロイは元に戻る
- 5-4 を dev に出した。先に読むだけで確かめた。dev の `blog_api` に対応付いていたのは blog-api の 2 つの実行ロールだけで（外れるものは無い）、実行ロールの名前は `d-st-main-` で始まり、`app` と `auth` の表は 6 つずつあり、`blog_api` には `article_sync_states` の権限がまだ無かった。`feat/admin` を push し、GitHub Actions の Deploy を `feat/admin`、dev、all で手動実行した（dev の環境に承認とブランチの制限は無く、デプロイロールの権限で足りた）。成功
- custom resource の結果。`auth_app` は `CREATE ROLE`、`auth` の USAGE と 6 表の読み書き、apps/auth の実行ロールへの `AWS IAM GRANT`。`blog_api` は USAGE と `ON ALL TABLES` だけで、対応付けは変わらなかった。DB を読み直して、`blog_api` は `app` の 6 表、`auth_app` は `auth` の 6 表だけに書けて、互いのスキーマの USAGE は無いことを確かめた
- 残り。GitHub でのログイン、パスキー、dev の記事リポジトリへの materials の push と表示（人がやることの 7、8）。SSM の値を読む custom resource のロググループ（dev は 1 つ）の削除は、利用者の承認を待つ
- dev の記事リポジトリ（articles-v2）に、作ったサンプルの `materials/20261229-sample/`（Markdown、HTML、LFS の PNG と PDF。`.gitattributes` は本番の記事リポジトリと同じ）を push した。Event Function は `Materials sync complete: uploaded=4, failed=0` で、CloudFront の `/materials/20261229-sample/*` を消した。バケットの PNG と PDF はポインタではなく本体で（先頭のバイトと大きさを確かめた）、Markdown から `README.md.html` ができ、`.index.json` は push のコミットを指し、ロックは残っていない。README だけを変えた 2 回目の push は `uploaded=1, unchanged=3` で、LFS のファイルを取り直さなかった
- 同じ push で、`article_sync_states` に `blog_api` が書けた（5-4 の GRANT が効いている）。dev の DB にある 137 件の記事のうち、articles-v2 に無い 132 件が `removed` になった。取り込みは記事を消さない設計で、137 件はすべて残っている
- 残り。ブラウザで `/admin` にログインし（dev の Basic 認証と GitHub のアカウントが要る）、パスキーと、`/admin/materials` での表示（HTML のスクリプト、PDF、画像）を確かめる。SSM の値を読む custom resource のロググループの削除は承認待ち
- 利用者が dev でブラウザから確かめた。GitHub でログインでき（apps/auth が `auth_app` で DSQL に繋がった）、パスキーを足し、`/admin/materials` でサンプルを開けた。パスキーは GitHub でログインしたあと `account` で足すもので、ログイン画面のパスキーのボタンは、まだ 1 つも無いと使えない（利用者が最初そこで迷った）
- dev で materials が動くところまで（このブランチのゴール）を終えた。残りは、SSM の値を読む custom resource の dev のロググループの削除（auto mode の確認で止まり、利用者の判断待ち）と、prd の手順
- 5-5: 「人がやること」に prd の手順を足した（dev の手順は記録として残した）。今の設定（`config.ts` の prd、tagpr の `deploy-prd`、GitHub の prd の環境に承認が無いこと）と、dev の結果から書いた。admin を出すまでを 2 回のリリースに分けた。1 回目は blog-api と DSQL の権限、2 回目は admin。prd の materials は数百のファイルと数百 MB の LFS があり、初めての同期が 15 分に収まるかは確かめていない。「要検証」のうち、LFS の batch API と dev の LFS の PDF を確かめ済みにした。AWS と DB には触れていない
- 5-6: 利用者の「本番進めて」で、prd の準備を進めた。
  - prd の DSQL を読んだ（SELECT だけ）。`blog_api` の対応付けは `p-st-main` の 2 つの実行ロールだけで、リリース 1 で外れるものは無い。`auth_app`、`article_sync_states`、`auth` スキーマは無かった
  - prd に `migrate` を流した。17 ファイルとも成功（dsl はすべて `IF NOT EXISTS` で、既存の表は変わらない）。読み返すと `app` に 6 表、`auth` に 6 表、`auth` のインデックスが 14、記事は 144 件のまま
  - prd の `cdk diff` を取った。apps/web のビルドに秘密の値が要るので、アプリを直接動かし（`CDK_CONTEXT_JSON` で `aws:cdk:bundling-stacks` を空にし、`CDK_DEFAULT_ACCOUNT` を渡す）、`cdk diff --method=template --exclusively --ignore-errors` で比べた。最初は既定の方式で流してしまい、global-dns のテンプレートを bootstrap のバケットに 1 つ上げたところで落ちた（スタックは変わらない）。`--ignore-errors` は、手元に CI の環境変数が無いときの placeholder の注記を越えるため
  - 差分。足すのは DsqlAccess（ロググループ、実行ロール、Lambda、`blog_api` の custom resource）で、IAM は `dsql:DbConnectAdmin`（prd のクラスタ）とロググループへの書き込み。SSM を読む 3 つの custom resource に `logApiResponseData:false` が付く。blog-api の Event Function と Web Function、apps/web はコードが変わる。admin のリソースは無い。58 のリソースはバンドルを省いたためのメタデータの差だけ。SSM の参照先と Lambda の環境変数（GitHub App、Cloudinary）の差は、手元に CI の値が無いための placeholder で、本当の差ではない
  - `feat/admin` から main への PR #983 を作った。マージと、tagpr のリリース PR のマージ（prd へのデプロイ）は、利用者の判断を待つ

  ### 申し送り: AwsCustomResource provider のログ保持

  未実施: 共有 provider の CloudWatch Logs グループを CDK の L2 LogGroup で明示し、保持期間は 2 週間または 1 か月程度を検討する。

  MainStack では cross-region SSM lookup が先に singleton を生成するため、ssm-secure.ts の lookupSecureString だけに設定しても有効にならない可能性がある。最初の生成順と共有方法を確認し、AwsCustomResourceProps.logGroup の適用を検討する。

  配備済み dev の CloudFormation には `/aws/lambda/<provider>` の LogGroup、731 日保持、Retain がある。新旧グループの移行・削除順、Retain と Lambda のログ宛先変更を synth・diff・テストで確認してから作業する。手動削除後の自動再作成では保持期間は保証されない。旧 dev グループの手動削除は未実施。

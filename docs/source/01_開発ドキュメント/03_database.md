# データベース

Aurora DSQL（PostgreSQL 16 互換）を stage ごとに 1 クラスタ置き、`postgres` データベースの `app` スキーマにブログの表を置く。クラスタは `iac/aws/lib/api/main-stack.ts` の `CfnCluster` で、削除保護を掛け、スタックから外れても残す（`RETAIN`）。エンドポイントは SSM の `/<stage>/shuntaka/dsql/cluster-endpoint` にある。

スキーマの正本は `tools/dsql-cli/dsl/` の DDL で、`dsql-cli migrate` が番号順に流す（使い方は[開発ドキュメント](01_development.md)の「dsql-cli」）。2026-12-26 に TiDB から移した（[TiDB → DSQL 移行](../98_tasks/2026-12-26-tidb-to-dsql-migration/index.md)）。

## 接続と権限

- 認証は IAM。パスワードの代わりに、15 分で切れる認証トークンを使う。blog-api は `aurora-dsql-sqlx-connector` がトークンを作り、12 分ごとに作り直す。Lambda が凍結している間はこのタイマーが進まないので、リクエストの入口でも、10 分を過ぎたトークンを作り直す（`ConnectionPool::refresh_token_if_stale`）。トークンが要るのは接続を張るときだけで、張ってある接続は期限を過ぎても使える
- blog-api の 2 つの関数（Web Function と Event Function）は、DB ロール `blog_api` で繋ぐ。`blog_api` には `app` の USAGE と、表の SELECT / INSERT / UPDATE / DELETE だけを与える（DDL と TRUNCATE はできない）
- DB ロール（`blog_api`、`auth_app`）の作成、スキーマと表の GRANT、IAM ロールとの対応付け（`AWS IAM GRANT`）は、main スタックの custom resource（`iac/aws/lib/api/dsql-access-construct.ts`）がデプロイのたびに揃える。手で GRANT はしない。関数の実行ロールには、クラスタへの `dsql:DbConnect` だけを許す。admin で繋ぐ `dsql:DbConnectAdmin` は、この custom resource の Lambda だけが持つ
- custom resource は、ロールに対応付ける IAM ロールを、そのスタックの実行ロールだけにする（ほかの対応付けは外す）。実行ロールを作り直すと ARN とロール ID が変わるので、次のデプロイで付け直される。スタックから外したとき（admin を無効にしたときなど）は何もしない。作成の失敗やロールバックでも同じ要求が来るため、そこで外すと動いている関数が繋げなくなる
- 表を足したら、デプロイの前に `dsql-cli migrate` を流す。custom resource は `dsl/` の `CREATE TABLE` から、あるはずの表を読む。1 つでも無ければ何も変えずに失敗し、デプロイは元に戻る。表が増えると custom resource の入力が変わるので、`ON ALL TABLES` の GRANT も流し直される
- `/admin` のログイン（apps/auth）は DB ロール `auth_app` で繋ぐ。`auth_app` には `auth` スキーマだけを与え、`blog_api` には `auth` を与えない（セッションの token を blog-api から読めないようにする）。admin を有効にしたステージだけ
- 開発機からは `admin` で繋ぐ（`dsql:DbConnectAdmin`。DDL と移行もこれで行う。GRANT は流さない）
- 接続時に `search_path` を `app` にするので、SQL にスキーマ名は書かない

## DSQL の制約

| 制約                                                        | 扱い                                                                                                |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 外部キー、トリガー、`CREATE FUNCTION`（plpgsql）が無い      | 整合と `updated_at` はアプリで守る                                                                  |
| インデックスは `CREATE INDEX ASYNC`                         | 返る job を `migrate` が `CALL sys.wait_for_job` で待ち、`sys.jobs` で完了を確かめる                |
| 1 トランザクションに DDL は 1 文、DDL と DML は混ぜられない | DDL は 1 文ずつ流す                                                                                 |
| 1 トランザクションで 3,000 行・10 MiB まで、5 分まで        | 移行の投入は 500 行か 2 MiB で区切る                                                                |
| 分離レベルは Repeatable Read 固定の楽観的同時実行制御       | 競合は SQLSTATE `40001`（`OC000` / `OC001`）。記事の取り込み（`upsert_article`）は 3 回までやり直す |
| `statement_timeout` を設定できない                          | 重いクエリ（絞り込み付きのタグの件数）はアプリ側の `tokio::time::timeout`（8 秒）で打ち切る         |
| text は 1 MiB、行は 2 MiB まで                              | 2026-12-25 時点で最大の記事は 1 行約 400 KB                                                         |

## ER 図

表と参照は HTML の ER 図（`05_db/er.html`）にまとめている。表か列にカーソルを重ねると関連が強調され、クリックで固定できる。Ctrl / ⌘ + ホイールかピンチで拡大縮小する。

```{html-page} 05_db/er.html
:title: Aurora DSQL（app スキーマ）の ER 図
:height: 760px
```

- 外部キー制約は張らない。線はアプリで守っている論理的な参照
- 表を変えたら、DDL と一緒に ER 図も直す。ER 図は AI に DDL から書き直させる
- 2026-12-25 に tbls の生成をやめた。決定論的に描ける利点はあったが、図が読みにくかった
- ER 図は `app` スキーマだけ。`auth` スキーマは下の「`auth` スキーマ」の表の一覧を見る

## 表の一覧

| 表                    | 中身                                                        |
| --------------------- | ----------------------------------------------------------- |
| `users`               | 著者                                                        |
| `articles`            | 記事。本文の Markdown と、取り込み時に作る HTML             |
| `tags`                | タグ。`parent_tag_id` で 3 階層まで                         |
| `articles_tags`       | 記事と末端のタグの関連                                      |
| `tag_article_counts`  | タグの絞り込みに出す記事数                                  |
| `article_sync_states` | 記事ごとの、最後の push の取り込みの状態（`/admin` が読む） |

`articles.small_ogp` は記事ごとの X のカード設定。既存の行の `NULL` は `false` と同じ大きいカードとして扱う。API 更新前に `dsql-cli migrate` で `08_articles_small_ogp.sql` を適用する。既存記事の再取り込みは不要。

`article_sync_states` は `09_article_sync_states.sql` で足した。表を足したので、`migrate` の後に `grant` を流し直す（`blog_api` の GRANT は流した時点の表にしか付かない）。設計は [/admin の管理画面](../98_tasks/2026-12-29-admin-article-sync/index.md)。

TiDB にあった意味検索（`article_embedding_chunks`）、moments、管理画面（`admin_sessions`）、labs、web-todo の表は、機能ごと消したので移していない。移行前のダンプは `s3://p-st-lab-assets/backup/tidb/20261225/` に残している。TiDB のスキーマと ER 図は[バックナンバー](backnumber/2026-12-tidb/03_database.md)にある。

### `auth` スキーマ

apps/auth（Better Auth）の表。DDL は `10_auth_schema.sql` から `17_auth_indexes.sql`（Better Auth の CLI が出す DDL は外部キーを含むので手で書いた）。表と列の名前は Better Auth の既定（camelCase）のまま。

| 表             | 中身                                                           |
| -------------- | -------------------------------------------------------------- |
| `user`         | ログインできる利用者                                           |
| `session`      | ログインのセッション                                           |
| `account`      | 利用者とログインの手段（GitHub）の紐付け                       |
| `verification` | OAuth の state など、短い間だけ使う値                          |
| `passkey`      | 登録したパスキー                                               |
| `rateLimit`    | Better Auth の rate limit（Lambda の実行環境をまたいで数える） |

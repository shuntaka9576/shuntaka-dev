# 運用

本番の blog-api（Lambda）と Aurora DSQL で、不具合を切り分けて直すための手順。DB への接続は [開発ドキュメント](01_development.md) の「psql接続（DSQL）」、TiDB・tidb-proxy・自宅クラスタのころの運用は [バックナンバー](backnumber/2026-12-tidb/04_operations.md) を参照。

## 症状別インデックス

| 症状                                     | 見る節                                 |
| ---------------------------------------- | -------------------------------------- |
| API / ブログがエラーになる・遅い         | 切り分け                               |
| 記事を push したのに反映されない         | 記事の同期                             |
| リクエストが cold start だったか調べたい | クエリリファレンス                     |
| DB の中身を直接見たい                    | 開発ドキュメントの「psql接続（DSQL）」 |
| DB を戻したい                            | バックアップとリストア                 |
| 全体の傾向を見たい                       | ダッシュボード                         |
| 1 リクエストの中身を追いたい             | トレース                               |
| ダッシュボードやトレースにデータが出ない | テレメトリが出ないとき                 |

## 見る場所

`<p|d>` は prd / dev。Lambda はすべて VPC の外にあり、DSQL には IAM 認証で繋ぐ。

| 対象                                                   | 名前                                                         | ログ                                     |
| ------------------------------------------------------ | ------------------------------------------------------------ | ---------------------------------------- |
| 公開サイト（Next.js）                                  | Lambda Web Function `<p\|d>-st-web`                          | `/aws/lambda-web/<p\|d>-st-web`          |
| blog-api の Web Function（公開 API、Webhook の受け口） | Lambda Web Function `<p\|d>-st-blog-api-web`                 | `/aws/lambda-web/<p\|d>-st-blog-api-web` |
| blog-api の Event Function（Webhook の同期処理）       | Lambda `<p\|d>-st-blog-api`                                  | `/aws/lambda/<p\|d>-st-blog-api`         |
| DB                                                     | Aurora DSQL（SSM `/<stage>/shuntaka/dsql/cluster-endpoint`） | -                                        |

## 切り分け

| #   | 手順                         | 使うもの                                                                                                                             |
| --- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | DB まで届くかを見る          | `curl https://shuntaka.dev/api/health/db` が 200 か。prd は EventBridge の `p-st-db-healthcheck-probe` が 30 分ごとに同じ URL を叩く |
| 2   | エラーと遅さの時間帯を絞る   | ダッシュボード（5xx、レイテンシ、DB のレイテンシ、Event Function の Errors）                                                         |
| 3   | その時間帯のリクエストを見る | Logs Insights で `app.request`（下のクエリ）                                                                                         |
| 4   | エラーの中身を見る           | 同じログストリームの WARN / ERROR の行                                                                                               |

5xx を返したリクエスト。

```text
filter type = "app.request" and status >= 500
| fields @timestamp, method, path, status, durationMs, requestId, @logStream
| sort @timestamp desc
```

WARN / ERROR の行。アプリのログは JSON で、`level` と `fields.message` を持つ。

```text
filter level in ["WARN", "ERROR"]
| fields @timestamp, level, fields.message, target, @logStream
| sort @timestamp desc
```

15 分ごとのリクエスト数と p95。

```text
filter type = "app.request"
| stats count(*) as requests, pct(durationMs, 95) as p95Ms by bin(15m)
```

DB で起きやすいこと。

| 現象                               | 原因                                                            | 対処                                                                                                |
| ---------------------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Lambda が DSQL に繋げない（認証）  | DB ロール（`blog_api`、`auth_app`）と実行ロールの対応付けが無い | main スタックをデプロイし直す。custom resource が対応付けを揃える（[データベース](03_database.md)） |
| 書き込みが SQLSTATE `40001` で失敗 | DSQL の楽観的な同時実行制御の競合                               | blog-api は 3 回までやり直す。続くなら同じ記事を同時に書く同期（Webhook の重複配信など）を疑う      |
| 長く止まっていた直後に接続が落ちる | IAM の認証トークン（15 分）の期限切れ                           | blog-api はリクエストの入口で 10 分を過ぎたトークンを作り直す。落ちるならこの処理を疑う             |

## ダッシュボード

CloudWatch Dashboards の `d-st-observability`（dev）/ `p-st-observability`（prd）。定義は `iac/aws/lib/api/observability-construct.ts`。

上の 2 段は blog-api の OTel メトリクス（PromQL）、下の 3 段は Lambda の標準メトリクスと `app.request` のログで組んでいる。期間は 15 分（cold start のログは 1 時間）。

| ウィジェット                          | データ                                                                                 | 見方                                                                                 |
| ------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Lambda request latency                | `app.request.duration`（OTel）                                                         | blog-api のハンドラ全体の p50 / p95 / p99。`/health/db` のプローブも含む             |
| DB client latency                     | `db.query.duration`（OTel）                                                            | 実クエリのレイテンシ。SELECT 1 は含まない                                            |
| DB baseline latency (SELECT 1)        | `db.healthcheck.duration`（OTel）                                                      | 経路のコスト（接続、TLS、往復）。実クエリとの差が SQL の実行と結果の転送             |
| DB connection latency                 | `db.connection.duration`（OTel）                                                       | 新しい接続の確立（IAM トークンの作成を含む）                                         |
| Lambda cold starts / DB errors        | `lambda.cold_start.count` / `db.query.error.count`（OTel）                             | 15 分ごとの増分                                                                      |
| blog-api / web (Next.js): requests    | `AWS/Lambda/Web` の `ExecutedRequests`、`HTTPResponseStatusClass4XX` / `5XX`           | Web Function のリクエスト数とエラー                                                  |
| blog-api / web (Next.js): latency     | `app.request` の `durationMs`（Logs Insights）                                         | Web Function はレイテンシのメトリクスを出さないので、ログから p50 / p95 / p99 を出す |
| blog-api / web (Next.js): concurrency | `EnvironmentConcurrentRequests` の最大                                                 | 同時に処理していたリクエスト数                                                       |
| blog-api event function               | `AWS/Lambda` の `Invocations`、`Errors`、`Throttles`、`AsyncEventsDropped`、`Duration` | 記事の同期（Webhook の実処理）                                                       |
| web (Next.js) cold starts             | `app.request` の `coldStart`（Logs Insights）                                          | Next.js の cold start。blog-api の分は OTel の `lambda.cold_start.count`             |

## トレース

blog-api は span を X-Ray の OTLP エンドポイントへ送る。CloudWatch Transaction Search で CloudWatch Logs の `aws/spans` に入り、CloudWatch のコンソールの Transaction Search で検索する（索引してトレースの要約にするのは 1%）。サービス名は `blog-api-dev` / `blog-api-prd`。

| span               | 内容                                       | 主な属性                                                                      |
| ------------------ | ------------------------------------------ | ----------------------------------------------------------------------------- |
| `lambda.handler`   | 1 リクエスト                               | `app.route`、`http.request.method`、`http.response.status_code`、`cold_start` |
| `db.query`         | 1 回の SQL（SELECT 1 は `db.healthcheck`） | `db.query_type`、`db.statement_hash`、`db.rows_returned`                      |
| `db.connect`       | 起動時の DB 接続                           | `net.peer.name`                                                               |
| `external.request` | GitHub など外部 API の呼び出し             | `peer.service`、`external.operation`、`url.template`                          |

`app.route` は axum の MatchedPath（`/users/{name}/articles`、`/webhooks/github` など）。

## テレメトリが出ないとき

blog-api は Collector を挟まず、CloudWatch の OTLP エンドポイントへ SigV4 で署名して直接送る（実装は `apps/blog-api/shared/src/telemetry`）。送り先は環境変数 `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` / `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` で、無ければ送らない。

| #   | 確認                     | 方法                                                                                |
| --- | ------------------------ | ----------------------------------------------------------------------------------- |
| 1   | 送信が拒否されていないか | blog-api のログの `OTLP export rejected`（WARN）。拒否の理由が `body` に入っている  |
| 2   | Transaction Search       | `aws xray get-trace-segment-destination` が `CloudWatchLogs` か（下のハマりどころ） |
| 3   | 権限                     | 実行ロールに `xray:PutTraceSegments` と `cloudwatch:PutMetricData` があるか         |

応答のあとに flush して送るので、Event Function は応答の直後に凍結されると次の呼び出しまで送れない。

## 記事の同期

記事リポジトリへの push は、CloudFront を通って Web Function の `POST /api/webhooks/github` に届く。Web Function は署名を確かめて Event Function を非同期で呼び、すぐ 200 を返す。Event Function は記事のディレクトリの Markdown を全部取り直し、DSQL に upsert する。

記事のディレクトリは、環境変数 `ARTICLES_DIR` で決まる。値は `iac/aws/lib/config.ts` の `articles.dir` で stage ごとに決めていて、prd は article リポジトリの `shuntaka-dev/articles`、dev は articles-v2 の `articles` を読む。読むのはディレクトリ直下の `.md` だけで、サブディレクトリは読まない。main と master 以外のブランチへの push も読まない。

| #   | 確認                        | 方法                                                                                                     |
| --- | --------------------------- | -------------------------------------------------------------------------------------------------------- |
| 1   | GitHub が配信したか         | GitHub App の設定の Advanced → Recent Deliveries で、配信の有無と応答コード                              |
| 2   | Web Function が受けたか     | `/aws/lambda-web/<p\|d>-st-blog-api-web` で `path = "/webhooks/github"` の `app.request`                 |
| 3   | Event Function が処理したか | `/aws/lambda/<p\|d>-st-blog-api` の `Processing async push event`、`Found N markdown files` とエラーの行 |

記事リポジトリに push し直すと、全記事を取り直して入れ直す。

### 記事の画像

Event Function は記事を入れる前に、記事リポジトリの画像を S3 に揃える（`apps/blog-api/api/src/image_sync.rs`）。画像のディレクトリは環境変数 `IMAGES_DIR`（`iac/aws/lib/config.ts` の `articles.imagesDir`）で、prd は `shuntaka-dev/images`、dev は `images`。サブディレクトリも読む。

- `<IMAGES_DIR>/<path>` を S3 の `images/<path>` に置き、公開サイトの CloudFront の `/images/*` から `https://<fqdn>/images/<path>` で配信する。記事では `![説明](/images/<slug>/foo.png)` と書く
- 置くのは png、jpg / jpeg、gif、webp、avif、svg で、10 MiB まで。ほかの拡張子は置かない
- 置く前に EXIF（位置情報など）を消す。JPEG の XMP は位置情報を含むものだけ、PNG はテキストのチャンク、WebP は XMP も消す。画素は再エンコードしない。読めない画像は置かない
- 前回までに置いた画像の git の blob SHA を `sync/<owner>/<repo>/images.json` に残し、SHA が変わった画像だけを置き直す。git から消えた画像は S3 からも消す
- 差し替えと削除をしたパスは、スラッグごとに `/images/<slug>/*` で CloudFront のキャッシュを消す。distribution ID は SSM の `/<stage>/shuntaka/site/distribution-id` から読む
- 画像の `Cache-Control` は `public, max-age=3600, s-maxage=31536000`（ブラウザ 1 時間、CloudFront 1 年）
- バケットはバージョニングを有効にしていて、消した画像や置き直す前の画像は 30 日残る
- 記事の `publish` は見ない。下書きの記事の画像も、push した時点で公開 URL から取れる
- 画像を消すと S3 からはすぐ消えるが、記事ページの HTML は Next と CloudFront のキャッシュで最初の 1〜2 回は古い版が返り、その間は消した画像が壊れて見える（[調査メモ](../97_survey/2026-12-29-article-page-stale-html/index.md)）

| 確認         | 方法                                                                                                                                                     |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 同期の結果   | `/aws/lambda/<p\|d>-st-blog-api` の `Image sync complete`（置いた・消したパス）、`Image sync error`（画像ごとの失敗）、`Image sync failed`（全体の失敗） |
| S3 にあるか  | `aws s3 ls s3://<バケット>/images/<slug>/`。バケット名は main stack の `ArticleImagesBucket`                                                             |
| 配信されるか | `curl -I https://<fqdn>/images/<slug>/<file>`（dev は Basic 認証が要る）                                                                                 |

画像の同期に失敗しても記事の同期は続く。失敗した画像は次の push でやり直す。S3 の画像が壊れたときは `sync/<owner>/<repo>/images.json` を消してから記事リポジトリに push し直すと、全部の画像を置き直す。誤って消した画像は、バケットの古いバージョンから戻せる（30 日以内）。

## バックアップとリストア

prd の DSQL は AWS Backup で毎日 3:00（JST）に取り、35 日残す（vault とプランは `p-st-dsql`。`iac/aws/lib/api/main-stack.ts`）。dev は prd の写しなので取らない。

| 壊れたもの                      | 戻し方                                                                                                                                        |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 記事とタグ                      | 記事リポジトリに push し直す。Webhook で全記事を入れ直す                                                                                      |
| `users` の行                    | Webhook では戻らない（著者と `github_installation_id`）。[開発ドキュメント](01_development.md) の初回構築の手順で入れ直すか、下の復元から写す |
| 全部（push で戻らないときなど） | 下の「復元の手順」。復旧ポイントから新しいクラスタに復元し、表の中身を本体のクラスタへ写す                                                    |

### 復元の手順

復旧ポイントから新しいクラスタを作り、表の中身を本体のクラスタへ写す。blog-api の接続先は CDK が作った本体のクラスタのまま変えない。2026-12-26 に dev で試した（バックアップ 5 分、復元 2 分。写したあとの表の件数と MD5 は写す前と一致した）。

1. 復元に使う IAM ロールを用意する。`backup.amazonaws.com` が引き受けられ、`AWSBackupServiceRolePolicyForRestores` が付いたロール。バックアッププランのロールはバックアップの権限しか持たない。AWS Backup のコンソールから復元するなら、既定のロール（`AWSBackupDefaultServiceRole`）を選べばよい

2. 復旧ポイントから新しいクラスタに復元する。削除保護は外しておく（写したら消すため）

```bash
aws backup list-recovery-points-by-backup-vault --backup-vault-name p-st-dsql \
  --query 'RecoveryPoints[].[CreationDate,RecoveryPointArn]' --output text
aws backup start-restore-job \
  --recovery-point-arn <復旧ポイントの ARN> \
  --iam-role-arn <1 のロールの ARN> \
  --resource-type DSQL \
  --metadata '{"regionalConfig":"[{\"region\":\"ap-northeast-1\",\"isDeletionProtectionEnabled\":false}]"}'
# COMPLETED になったら CreatedResourceArn の末尾が新しいクラスタの ID
aws backup describe-restore-job --restore-job-id <ジョブ ID> \
  --query '[Status,CreatedResourceArn]' --output text
```

3. 復元したクラスタに admin で繋ぎ、中身を確かめる。DB ロール `blog_api` と IAM ロールとの対応付けも戻っている

```bash
RESTORED=<新しいクラスタの ID>.dsql.ap-northeast-1.on.aws
export PGSSLMODE=require PGOPTIONS='-c search_path=app'
PGPASSWORD=$(aws dsql generate-db-connect-admin-auth-token --hostname "$RESTORED" --region ap-northeast-1) \
  psql -h "$RESTORED" -U admin -d postgres \
  -c 'SELECT (SELECT count(*) FROM articles) AS articles, (SELECT count(*) FROM tags) AS tags, (SELECT count(*) FROM users) AS users'
```

4. 5 つの表を CSV に書き出す（zsh の `echo` は `\c` を解釈するので `printf` で書く）

```bash
TABLES="users tags articles articles_tags tag_article_counts"
for t in ${=TABLES}; do printf '%s\n' "\\copy app.$t TO '$t.csv' WITH (FORMAT csv)"; done >| export.sql
PGPASSWORD=$(aws dsql generate-db-connect-admin-auth-token --hostname "$RESTORED" --region ap-northeast-1) \
  psql -h "$RESTORED" -U admin -d postgres -v ON_ERROR_STOP=1 -f export.sql
```

5. 本体のクラスタで、表ごとに消して入れ直す。1 つの表を 1 つのトランザクションで入れ替えるので、途中で失敗してもその表は元のまま残る。DSQL は 1 つのトランザクションで変えられるのが 3,000 行と 10 MiB まで（[クォータ](https://docs.aws.amazon.com/aurora-dsql/latest/userguide/CHAP_quotas.html)）。今は行がいちばん多い `articles_tags` で消す行と入れる行が合わせて 400 ほど、大きさがいちばん大きい `articles` の CSV で 3 MB ほどなので収まる。超えるようになったら行を分けて入れる

```bash
HOST=$(aws ssm get-parameter --name /prd/shuntaka/dsql/cluster-endpoint --query Parameter.Value --output text)
for t in ${=TABLES}; do
  printf '%s\n' 'BEGIN;' "DELETE FROM app.$t;" "\\copy app.$t FROM '$t.csv' WITH (FORMAT csv)" 'COMMIT;' >| "import-$t.sql"
  PGPASSWORD=$(aws dsql generate-db-connect-admin-auth-token --hostname "$HOST" --region ap-northeast-1) \
    psql -h "$HOST" -U admin -d postgres -v ON_ERROR_STOP=1 -f "import-$t.sql"
done
```

6. サイトと API（`/api/health/db`、記事の一覧と詳細）を確かめ、復元したクラスタを消す。手元の CSV も消す

```bash
aws dsql delete-cluster --identifier <新しいクラスタの ID>
```

移行前（2026-12-25）の TiDB のダンプは `s3://p-st-lab-assets/backup/tidb/20261225/` にあり、`dsql-cli` で空の表に入れられる。手順は [TiDB → DSQL 移行](../98_tasks/2026-12-26-tidb-to-dsql-migration/index.md) の 1、3〜6 と同じ（表を作り直したら `grant` も流し直す）。

## クエリリファレンス

### cold start の調べ方（CloudWatch Logs Insights）

リクエストが実行環境の起動を待ったか（cold start）は、アプリがリクエストごとに 1 行出す `app.request` の `coldStart` で分かる。ロググループは Next.js が `/aws/lambda-web/<p|d>-st-web`、blog-api が `/aws/lambda-web/<p|d>-st-blog-api-web`。実装は `apps/blog-api/api/src/request_start.rs` と `apps/web/web-function/index.mjs`。

判定のしくみは次のとおり。

- 起動を待っていたリクエストは、アプリが listen した直後（数 ms）にまとめて渡される。そこでアプリは listen した時刻を持っておき、そこから 1 秒未満に受けたリクエストを cold start（`coldStart: 1`）とする
- 起動を待っていないリクエストは、ほとんどが起動から数分たってから来る。2026-10 の本番（437 環境）では、listen から最初のリクエストまでの時間がほぼ 20 ms 未満か 1 秒以上に分かれた（20 ms〜1 秒は 2 環境）。幅を 0.1 秒にしても 10 秒にしても数はほぼ変わらない
- 「実行環境で最初のリクエスト」では数えない。Lambda は需要より先に実行環境を立ち上げる（Web Functions の headroom、Event Functions の事前の初期化）ため、最初のリクエストでも待っていないことがある。また、起動中に並列で届いた 2 件目以降は待っていても数えられない
- OTel の `cold_start`（`lambda.handler` span の属性、`lambda.cold_start.count`）も同じ判定を使う
- Event Function（Docker + LWA）でも同じ方法で数える。LWA の readiness チェックは TCP にしている（HTTP の既定だと `GET /` が起動直後に届き、cold start として数えられるため）

| `app.request` のフィールド | 内容                                                                                           |
| -------------------------- | ---------------------------------------------------------------------------------------------- |
| `coldStart`                | 1 は起動を待った、0 は待っていない                                                             |
| `sinceReadyMs`             | listen してからこのリクエストを受けるまで。しきい値を変えて数え直すときに使う                  |
| `seq` / `inFlight`         | 実行環境で何番目のリクエストか / 受けた時点で処理中だった数（自分を含む）                      |
| `durationMs`               | 処理時間。blog-api は応答ヘッダーを返すまで、Next.js は body を送り終えるまで                  |
| `requestId`                | `lambda-web-request-id`。レスポンスヘッダーと `platform.requestComplete`（DEBUG のみ）と同じ値 |
| `cfId`                     | `x-amz-cf-id`。CloudFront の標準ログの `x-edge-request-id` と同じ値                            |

実行環境ごとに 1 行 `app.ready` も出る。`initMs` はプロセスの起動から listen まで。プラットフォームから見た起動の時間は、同じログストリームの `platform.initReport` の `record.metrics.totalDurationMs`。何 ms 待ったかは測れないので、この起動の時間を上限として読む。ログストリームは実行環境ごとに分かれるので、実行環境の単位では `@logStream` でまとめる（ストリーム名の ID は `instanceId` とは別の値）。

日ごとの cold start の数。

```text
filter type = "app.request"
| stats count(*) as requests, sum(coldStart) as coldStarts by @log, bin(1d) as day
| sort day
```

cold start したリクエスト。

```text
filter type = "app.request" and coldStart = 1
| fields @timestamp, @log, method, path, status, sinceReadyMs, durationMs, seq, inFlight, requestId
| sort @timestamp desc
```

実行環境ごとの内訳。`requests` が 0、または `coldStarts` が 0 の実行環境は、リクエストを待たせずに立ち上がったもの（headroom）。

```text
filter type in ["app.ready", "app.request", "platform.initReport"]
| stats min(@timestamp) as firstSeen, max(record.metrics.totalDurationMs) as platformInitMs,
    max(initMs) as appInitMs, count(seq) as requests, sum(coldStart) as coldStarts,
    max(inFlight) as maxInFlight by @log, @logStream
| sort firstSeen desc
```

判定には次の限界がある。

- 先に立ち上がっていた実行環境に、起動完了から 1 秒以内に偶然届いたリクエストも cold start と数える
- 何 ms 待ったかは分からない（起動の時間を上限として読む）
- CloudFront のキャッシュから返したリクエストはアプリに届かないので数えない

## ハマりどころ

| 現象                                                                                                         | 原因                                                                                          | 対処                                                                                               |
| ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| X-Ray に 400 で拒否される（`The OTLP API is supported with CloudWatch Logs as a Trace Segment Destination`） | Transaction Search が無効                                                                     | `st-transaction-search` スタックをデプロイする（[開発ドキュメント](01_development.md) の初回構築） |
| `/api/health/db` だけで実行環境が残り続ける                                                                  | 実行環境は最後のリクエストから 5〜7 分ほどで消えるので、それより短い間隔で叩くと常に 1 台残る | プローブの間隔は 30 分にしている（`iac/aws/lib/config.ts` の `healthcheckProbeIntervalMinutes`）   |

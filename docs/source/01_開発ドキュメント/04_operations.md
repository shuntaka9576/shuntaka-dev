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
| 2   | エラーと遅さの時間帯を絞る   | ダッシュボード（5xx、レイテンシ、Event Function の Errors）                                                                          |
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

| 現象                               | 原因                                                              | 対処                                                                                           |
| ---------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Lambda が DSQL に繋げない（認証）  | 実行ロールを作り直して、DB ロール `blog_api` との対応付けが外れた | `dsql-cli grant` を流し直す（[データベース](03_database.md)）                                  |
| 書き込みが SQLSTATE `40001` で失敗 | DSQL の楽観的な同時実行制御の競合                                 | blog-api は 3 回までやり直す。続くなら同じ記事を同時に書く同期（Webhook の重複配信など）を疑う |
| 長く止まっていた直後に接続が落ちる | IAM の認証トークン（15 分）の期限切れ                             | blog-api はリクエストの入口で 10 分を過ぎたトークンを作り直す。落ちるならこの処理を疑う        |

## ダッシュボード

CloudWatch Dashboards の `d-st-observability`（dev）/ `p-st-observability`（prd）。定義は `iac/aws/lib/api/observability-construct.ts`。

Lambda の標準メトリクスと、アプリがリクエストごとに 1 行出す `app.request` のログで組んでいる。Web Function のメトリクスは `AWS/Lambda/Web` にあり、レイテンシは出ないので、`app.request` の `durationMs` を Logs Insights で集計する。期間は 15 分（cold start は 1 時間）。

| 行                         | ウィジェット                     | 中身                                                                                                            |
| -------------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| blog-api                   | requests                         | `AWS/Lambda/Web` の `ExecutedRequests`、`HTTPResponseStatusClass4XX` / `5XX`（`EndpointName=prod`）             |
| （同上）                   | latency                          | `/aws/lambda-web/<p\|d>-st-blog-api-web` の `app.request` の `durationMs` の p50 / p95 / p99                    |
| （同上）                   | concurrency                      | `EnvironmentConcurrentRequests` の最大                                                                          |
| web (Next.js)              | requests / latency / concurrency | blog-api と同じ（`<p\|d>-st-web`）                                                                              |
| blog-api の Event Function | invocations                      | `AWS/Lambda` の `Invocations`、`Errors`、`Throttles`、`AsyncEventsDropped`                                      |
| （同上）                   | duration                         | `Duration` の p50 / p95 / 最大。記事の同期 1 回の時間                                                           |
| -                          | cold starts                      | 2 つの Web Function の `app.request` の `coldStart` の合計（判定はクエリリファレンスの「cold start の調べ方」） |

blog-api は OTel を送っていない。2026-12-26 に送り先だった tidb-proxy の ADOT Collector を消したので、SDK ごと外した（X-Ray のトレースも無い）。それまでのダッシュボードの読み方は[バックナンバー](backnumber/2026-12-tidb/04_operations.md)を参照。

## 記事の同期

記事リポジトリへの push は、CloudFront を通って Web Function の `POST /api/webhooks/github` に届く。Web Function は署名を確かめて Event Function を非同期で呼び、すぐ 200 を返す。Event Function は記事のディレクトリの Markdown を全部取り直し、DSQL に upsert する。

| #   | 確認                        | 方法                                                                                                     |
| --- | --------------------------- | -------------------------------------------------------------------------------------------------------- |
| 1   | GitHub が配信したか         | GitHub App の設定の Advanced → Recent Deliveries で、配信の有無と応答コード                              |
| 2   | Web Function が受けたか     | `/aws/lambda-web/<p\|d>-st-blog-api-web` で `path = "/webhooks/github"` の `app.request`                 |
| 3   | Event Function が処理したか | `/aws/lambda/<p\|d>-st-blog-api` の `Processing async push event`、`Found N markdown files` とエラーの行 |

記事リポジトリに push し直すと、全記事を取り直して入れ直す。

## バックアップとリストア

DSQL のバックアップはまだ組んでいない（[次期構成](../98_tasks/2026-12-22-next-architecture/index.md)の Phase F の残り）。記事の正本は記事リポジトリなので、表が壊れても push し直せば Webhook で全記事を入れ直せる。Webhook で戻らないのは `users` の行（著者と `github_installation_id`）だけで、[開発ドキュメント](01_development.md) の初回構築の手順で入れ直す。

移行前（2026-12-25）の TiDB のダンプは `s3://p-st-lab-assets/backup/tidb/20261225/` にあり、`dsql-cli` で空の表に入れられる。手順は [TiDB → DSQL 移行](../98_tasks/2026-12-26-tidb-to-dsql-migration/index.md) の 1、3〜6 と同じ（表を作り直したら `grant` も流し直す）。

## クエリリファレンス

### cold start の調べ方（CloudWatch Logs Insights）

リクエストが実行環境の起動を待ったか（cold start）は、アプリがリクエストごとに 1 行出す `app.request` の `coldStart` で分かる。ロググループは Next.js が `/aws/lambda-web/<p|d>-st-web`、blog-api が `/aws/lambda-web/<p|d>-st-blog-api-web`。実装は `apps/blog-api/api/src/request_start.rs` と `apps/web/web-function/index.mjs`。

判定のしくみは次のとおり。

- 起動を待っていたリクエストは、アプリが listen した直後（数 ms）にまとめて渡される。そこでアプリは listen した時刻を持っておき、そこから 1 秒未満に受けたリクエストを cold start（`coldStart: 1`）とする
- 起動を待っていないリクエストは、ほとんどが起動から数分たってから来る。2026-10 の本番（437 環境）では、listen から最初のリクエストまでの時間がほぼ 20 ms 未満か 1 秒以上に分かれた（20 ms〜1 秒は 2 環境）。幅を 0.1 秒にしても 10 秒にしても数はほぼ変わらない
- 「実行環境で最初のリクエスト」では数えない。Lambda は需要より先に実行環境を立ち上げる（Web Functions の headroom、Event Functions の事前の初期化）ため、最初のリクエストでも待っていないことがある。また、起動中に並列で届いた 2 件目以降は待っていても数えられない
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

| 現象                                        | 原因                                                                                          | 対処                                                                                             |
| ------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Web Function のレイテンシのメトリクスが無い | `AWS/Lambda/Web` は Duration を出さない                                                       | `app.request` の `durationMs` を Logs Insights で集計する（ダッシュボードもそうしている）        |
| `/api/health/db` だけで実行環境が残り続ける | 実行環境は最後のリクエストから 5〜7 分ほどで消えるので、それより短い間隔で叩くと常に 1 台残る | プローブの間隔は 30 分にしている（`iac/aws/lib/config.ts` の `healthcheckProbeIntervalMinutes`） |

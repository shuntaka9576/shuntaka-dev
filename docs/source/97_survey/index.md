# 97 調査メモ

技術調査の記録。**1 調査 = 1 ディレクトリ**（`YYYY-MM-DD-<topic>/`）。

調査を追加したら下の表に 1 行足す。サイドバーはディレクトリ名（日付）から自動で新しい順に並ぶ。

| 調査日     | タイトル                                                                                                                           |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 0000-00-00 | [タイトル](0000-00-00-topic/index.md)                                                                                              |
| 2027-01-01 | [公開記事の表示と保存後のプレビューを速くするには](2027-01-01-article-rendering/index.md)                                          |
| 2026-12-29 | [画像を消した直後に記事ページが古い HTML を返し、壊れた画像が出る](2026-12-29-article-page-stale-html/index.md)                    |
| 2026-12-28 | [shuntaka-preview.nvim が重い原因と、Rust 製 CLI への置き換え](2026-12-28-shuntaka-preview-cli/index.md)                           |
| 2026-12-25 | [self-hosted runner と GitHub ホストの arm64 ランナーのビルド時間](2026-12-25-github-hosted-arm-runner/index.md)                   |
| 2026-12-25 | [MCP サーバーを Next.js の /mcp に統合する案](2026-12-25-next-mcp-integration/index.md)                                            |
| 2026-08-09 | [Next.js 16.3 更新でクライアント JS が 104 KiB 減った理由](2026-08-09-next-16-3-bundle-size-reduction/index.md)                    |
| 2026-07-28 | [MiniPC クラスタの消費電力実測と電気料金への影響](2026-07-28-minipc-power-measurement/index.md)                                    |
| 2026-07-23 | [`SELECT * FROM articles` が 0.4〜1.1s かかる原因（転送律速）](2026-07-23-tidb-articles-select-star-transfer-latency/index.md)     |
| 2026-07-19 | [TiDB ベクトル検索の最小教材 — コサイン類似度 / exact / TiFlash / HNSW / 再帰 CTE](2026-07-19-tidb-vector-search-101/index.md)     |
| 2026-07-16 | [タグ AND × ベクトル検索クエリの分解 — TiFlash ANN と再帰 CTE](2026-07-16-tidb-vector-tag-hybrid-search-breakdown/index.md)        |
| 2026-07-16 | [blog-api で使われているクエリの playground](2026-07-16-blog-api-queryplayground/index.md)                                         |
| 2026-07-04 | [CloudWatch OTel Metrics と Classic メトリクスの機能差分](2026-07-04-cloudwatch-otel-vs-classic-metrics/index.md)                  |
| 2026-07-02 | [記事一覧の viewport prefetch 一斉発火による体感遅延](2026-07-02-next-viewport-prefetch-burst/index.md)                            |
| 2026-07-01 | [5M 行スケールで `articles` 一覧クエリの OFFSET 依存プラン分岐を再現](2026-07-01-tidb-articles-offset-plan-verify-5m/index.md)     |
| 2026-07-01 | [TiDB LOAD DATA LOCAL INFILE で 8.3GB のファイルが `Lost connection` で落ちる](2026-07-01-tidb-load-data-large-file/index.md)      |
| 2026-07-01 | [`articles` 一覧クエリの実行プラン分岐（OFFSET 依存で TableFullScan に化ける）](2026-07-01-tidb-articles-list-plan-split/index.md) |
| 2026-06-30 | [`articles` 詳細クエリの実行プラン（slug 指定）](2026-06-30-tidb-article-detail-explain-plan/index.md)                             |
| 2026-06-30 | [`articles` 一覧クエリの実行プラン（IndexLookUp 経路）](2026-06-30-tidb-articles-explain-plan/index.md)                            |
| 2026-06-29 | [Tailscale + Lambda の ephemeral ノード蓄積](2026-06-29-tailscale-lambda-ephemeral-pileup/index.md)                                |
| 2026-06-28 | [TiDB 移行後の本番 `articles` 実行計画とリージョン分布](2026-06-28-tidb/index.md)                                                  |
| 2026-05-27 | [renovate-apm-update ワークフローの CI 無限ループ調査](2026-05-27-renovate-apm-update-ci-loop/index.md)                            |
| 2026-05-23 | [aurora-dsql-sqlx-connector の sqlx 0.9 対応トラッキング](2026-05-23-aurora-dsql-sqlx-0.9-support/index.md)                        |
| 2026-05-21 | [apps/web モダンWeb準拠の改善 TODO](2026-05-21-apps-web-modern-web-improvements/index.md)                                          |
| 2026-05-11 | [vercel-labs/skills と APM の比較](2026-05-11-vercel-labs-skills-vs-apm/index.md)                                                  |
| 2026-05-09 | [AWS Agent Toolkit skill 調査](2026-05-09-aws-agent-toolkit-skills-survey/index.md)                                                |

```{toctree}
:hidden:
:glob:
:reversed:

*/index
```

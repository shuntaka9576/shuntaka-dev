# TiDB 構成（2026-06-25 〜 2026-12-26）

blog-api の DB を自作 MiniPC クラスタの TiDB に置いていたころの開発ドキュメント。VPC 内の Lambda から、tidb-proxy（ECS Fargate）の tsnet で Tailnet 上の TiDB に繋いでいた。2026-12-26 に Aurora DSQL へ移して Lambda を VPC から出し（[TiDB → DSQL 移行](../../../98_tasks/2026-12-26-tidb-to-dsql-migration/index.md)）、tidb-proxy、ログ分析、自宅クラスタを廃止した（[次期構成](../../../98_tasks/2026-12-22-next-architecture/index.md)の Phase F）。

内容は Phase E のマージ直前（2026-12-25、コミット `47f3b98`）のまま。移行前のデータは `s3://p-st-lab-assets/backup/tidb/20261225/` にある。

| ドキュメント                   | 中身                                                     |
| ------------------------------ | -------------------------------------------------------- |
| [環境構築](01_development.md)  | 構成図、tidb-proxy とログ分析のデプロイ、TiDB 用のツール |
| [クラスタ構築](02_cluster.md)  | 自作 MiniPC クラスタ (k8s + TiDB + Tailscale) の構築手順 |
| [データベース](03_database.md) | TiDB のスキーマと ER 図                                  |
| [運用](04_operations.md)       | OTel のダッシュボード、ノード再起動、Athena のクエリ     |

```{toctree}
:hidden:
:glob:

0*
```

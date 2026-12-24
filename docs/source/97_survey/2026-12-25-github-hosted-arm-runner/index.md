# self-hosted runner と GitHub ホストの arm64 ランナーのビルド時間

- 調査日: 2026-12-25
- 関連: [次期構成](../../98_tasks/2026-12-22-next-architecture/index.md)（Phase B: self-hosted runner をやめる）
- ステータス: 測定中

Mac mini の self-hosted runner をやめて、デプロイを GitHub ホストの `ubuntu-24.04-arm` に移す前に、ビルド時間の差を測る。リポジトリは公開なので、GitHub ホストのランナーは無料で使える。

## Mac mini の実績（2026-12-25 のデプロイ）

GitHub の Actions の記録から、手順ごとの所要時間を集めた。どれも Mac mini の self-hosted runner で動いた。

| 実行                                                                                            | stage | 全体       | checkout | CDK Deploy (main) | CDK Deploy (admin) | CDK Deploy (mcp) |
| ----------------------------------------------------------------------------------------------- | ----- | ---------- | -------- | ----------------- | ------------------ | ---------------- |
| [Deploy #1044](https://github.com/shuntaka9576/shuntaka-dev/actions/runs/51676823616)           | dev   | 6 分 39 秒 | 69 秒    | 211 秒            | 77 秒              | 4 秒             |
| [Deploy #1045](https://github.com/shuntaka9576/shuntaka-dev/actions/runs/51682902838)           | dev   | 5 分 18 秒 | 69 秒    | 132 秒            | 77 秒              | 3 秒             |
| [Deploy #1046](https://github.com/shuntaka9576/shuntaka-dev/actions/runs/51683878200)           | dev   | 5 分 21 秒 | 69 秒    | 131 秒            | 79 秒              | 4 秒             |
| [tagpr #275 の prd 配信](https://github.com/shuntaka9576/shuntaka-dev/actions/runs/51682902926) | prd   | 7 分 41 秒 | 68 秒    | 221 秒            | 77 秒              | 61 秒            |

- checkout が毎回 68〜69 秒かかっている。原因は未調査
- `CDK Deploy (main)` は synth（`cargo zigbuild`、Event Function の Docker ビルド、`next build`）と CloudFormation の更新を含む。ビルドだけの時間は下のベンチで分けて測る
- #1045 と prd の配信は同じコミット（`675ebd3`）で、Mac mini 1 台に直列で並んだ。prd は dev の終了を待って 08 時 07 分に始まった

## 測り方

同じコミットで、ビルドだけを両方のランナーで実行する。AWS への配信はしない。

| 対象                        | コマンド                                                                                      |
| --------------------------- | --------------------------------------------------------------------------------------------- |
| blog-api の Web Function 用 | `cargo zigbuild --release --target aarch64-unknown-linux-musl --bin server`                   |
| Event Function のイメージ   | リポジトリ直下の `Dockerfile` を `docker build`（arm64）                                      |
| apps/web                    | `bun install` のあと `next build`。記事は本番の公開 API（`https://shuntaka.dev/api`）から読む |

## 結果

測定中。

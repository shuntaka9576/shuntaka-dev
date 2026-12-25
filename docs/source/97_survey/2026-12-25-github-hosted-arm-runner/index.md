# self-hosted runner と GitHub ホストの arm64 ランナーのビルド時間

- 調査日: 2026-12-25
- 関連: [次期構成](../../98_tasks/2026-12-22-next-architecture/index.md)（Phase B: self-hosted runner をやめる）
- ステータス: 完了（GitHub ホストに移せる。Phase B で Event Function のイメージとキャッシュを直す）

Mac mini の self-hosted runner をやめて、デプロイを GitHub ホストの `ubuntu-24.04-arm` に移す前に、ビルド時間の差を測る。リポジトリは公開なので、GitHub ホストのランナーは無料で使える。

## 結論

- 今のビルドのまま移すと、GitHub ホストで 43 分かかる。律速は Event Function の Docker ビルド（36 分 44 秒）
- Event Function のイメージを zigbuild のバイナリのコピーにし、cargo と Next.js のキャッシュを持つと、GitHub ホストで 1 分 57 秒になる。Mac mini の今の条件（3 分 31 秒）より速い
- キャッシュが外れたとき（`Cargo.lock` が変わったときなど）は、zigbuild に約 5 分半かかる。CPU が 4 vCPU で、Mac mini の約 3 分の 1 の速さのため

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

### 1 回目: 今のビルドをそのまま（[run 51689974971](https://github.com/shuntaka9576/shuntaka-dev/actions/runs/51689974971)）

| 手順                                        | Mac mini                          | ubuntu-24.04-arm |
| ------------------------------------------- | --------------------------------- | ---------------- |
| checkout                                    | 69 秒                             | 3 秒             |
| `cargo zigbuild`（どちらも約 370 クレート） | 112 秒                            | 331 秒           |
| Event Function の Docker ビルド             | 1 秒で失敗（Docker に繋がらない） | 36 分 44 秒      |
| `next build`                                | 走らず                            | 20 秒            |
| ジョブ全体                                  | 3 分 29 秒（途中で失敗）          | 43 分 23 秒      |

- Mac mini も `target/` が残っておらず、zigbuild は依存からのビルドだった。なので zigbuild の差（約 3 倍）はほぼ CPU の差。公開リポジトリの `ubuntu-24.04-arm` は 4 vCPU
- Mac mini の Docker は `/var/run/docker.sock` に繋がらずに失敗した。ふだんのデプロイが通っているのは、CDK が同じ中身のイメージを ECR に見つけて Docker のビルドを飛ばしているからだと考えられる（未確認）。中身として見るのは `.dockerignore` で通している Cargo.toml、Cargo.lock、apps/blog-api だけ

### 律速: Event Function の Docker ビルド

36 分 44 秒の内訳は、依存のビルド（`cargo chef cook`）が 1044 秒、本体のビルド（`cargo build`）が 1134 秒。どちらも同じ 370 クレートをコンパイルしていた。

- `Dockerfile` の `ENV CARGO_BUILD_JOBS=1` で、コンパイルが 1 本ずつになる。2026-09-28 の #791 で入った。Mac mini の Rancher Desktop の VM で rustc がメモリ不足で落ちた件（[2026-07-13 の記録](../../98_tasks/2026-07-13-webhook-async-self-invoke/index.md)）への対策と思われる
- 本体のビルドの段は `/app/target` にキャッシュをマウントしている。このマウントが、`cargo chef cook` で依存を入れた `target/` を隠すため、依存をもう一度全部コンパイルする。Mac mini ではマウントの中身がマシンに残るので、2 回目以降は目立たなかった
- GitHub ホストは毎回まっさらなので、上の 2 つを毎回すべて払う
- Web Function 用の zigbuild と合わせて、同じ `server` を 3 回コンパイルしていることになる

### 2 回目: Docker でコンパイルしない、キャッシュは空（[run 51695676396 の 1 回目](https://github.com/shuntaka9576/shuntaka-dev/actions/runs/51695676396/attempts/1)）

ベンチの workflow を次のように変えた。

- Event Function のイメージは、zigbuild で作った musl のバイナリをコピーするだけにする。土台のイメージと Lambda Web Adapter は今の `Dockerfile` と同じ
- GitHub ホストでは、cargo（`~/.cargo` のレジストリと `target/`）と `apps/web/.next/cache` を `actions/cache` で持つ。キーは `Cargo.lock` と `rust-toolchain.toml`、`bun.lock` のハッシュ。Mac mini は今のデプロイと同じ条件にするため、キャッシュを足さない
- Mac mini は Docker に繋がらないので、Docker の手順が失敗しても `next build` まで測る

| 手順                            | Mac mini     | ubuntu-24.04-arm                   |
| ------------------------------- | ------------ | ---------------------------------- |
| checkout                        | 69 秒        | 3 秒                               |
| `cargo zigbuild`                | 111 秒       | 339 秒                             |
| Event Function の Docker ビルド | 失敗（同上） | 5 秒（イメージ 72.9 MB）           |
| `next build`                    | 8 秒         | 21 秒                              |
| キャッシュの保存                | なし         | 7 秒（cargo 480 MiB、Next 83 MiB） |
| ジョブ全体                      | 3 分 33 秒   | 6 分 56 秒                         |

- `next build` の静的生成は、Mac mini が 9 並列、GitHub ホストが 3 並列で動いた。CPU の数の差がそのまま出ている

### 3 回目: 2 回目をキャッシュありで再実行（[run 51695676396 の 2 回目](https://github.com/shuntaka9576/shuntaka-dev/actions/runs/51695676396/attempts/2)）

| 手順                            | Mac mini     | ubuntu-24.04-arm |
| ------------------------------- | ------------ | ---------------- |
| checkout                        | 69 秒        | 3 秒             |
| キャッシュの復元                | なし         | 9 秒             |
| `cargo zigbuild`                | 110 秒       | 52 秒            |
| Event Function の Docker ビルド | 失敗（同上） | 7 秒             |
| `next build`                    | 8 秒         | 5 秒             |
| ジョブ全体                      | 3 分 31 秒   | 1 分 57 秒       |

- GitHub ホストの zigbuild は、ワークスペースの 8 クレートだけを作り直した。依存は `target/` のキャッシュから使えた
- `next build` は同じコミットなので、コンパイルがほぼキャッシュで済んだ（338 ミリ秒）。ふだんのデプロイではソースが変わるので、5 秒と 21 秒の間になる
- Mac mini は checkout に毎回 69 秒かかり、`target/` も残らないので、毎回依存からビルドしている

## Phase B でやること

- Event Function のイメージは、Web Function と同じ zigbuild のバイナリをコピーするだけにする。CDK では、Web Function の bundling で作ったバイナリをイメージの素材にも渡す。これで `Dockerfile` の Rust のビルド（`cargo chef`、`CARGO_BUILD_JOBS=1`）が要らなくなる
- デプロイの workflow で、cargo（`~/.cargo` のレジストリと `target/`）と `apps/web/.next/cache` を `actions/cache` で持つ。キーが外れたときに前のキャッシュから始められるよう、`restore-keys` を付ける
- dev に配信し、Event Function（Webhook の実処理）が今と同じに動くかを確かめる

ベンチに使った workflow は `bench/runner-build-time` ブランチに置いた。結果を記録したので、ブランチは消した。

## 移行後の実績（[#923](https://github.com/shuntaka9576/shuntaka-dev/pull/923)）

上の 3 つを #923 で入れ、デプロイを `ubuntu-24.04-arm` に移した。Event Function のイメージは `AssetStaging` と `synthesizer.addDockerImageAsset` で作り、タグを Rust のソースと Dockerfile のハッシュにした。dev と prd の配信が同時に走るので、共用スタック（`st-tidb-proxy`、`st-tidb-proxy-logs`）はまとめて配信するとき dev からだけ出す。

| 配信（dev / all）                                                                              | キャッシュ | 全体        | main スタック | synth（zigbuild）    | Event Function のイメージ                     |
| ---------------------------------------------------------------------------------------------- | ---------- | ----------- | ------------- | -------------------- | --------------------------------------------- |
| [PR のブランチから手動](https://github.com/shuntaka9576/shuntaka-dev/actions/runs/51701506990) | 空         | 12 分 31 秒 | 8 分 17 秒    | 354 秒（5 分 23 秒） | `docker build` 8 秒、ECR へ push              |
| [main へのマージ](https://github.com/shuntaka9576/shuntaka-dev/actions/runs/51702387506)       | 空         | 9 分 22 秒  | 6 分 8 秒     | 353 秒（5 分 24 秒） | 同じタグが ECR にあり、ビルドも push もしない |

- 2 回ともキャッシュは空だった（ブランチで保存したキャッシュは main から読めない）。main の配信で cargo と Next.js のキャッシュを main に保存したので、次の配信から zigbuild はワークスペースのクレートだけになる
- dev の Event Function は新しいイメージ（Active、Successful）に替わった。dev の記事リポジトリ `articles-v2` のテスト記事 `a2` の目印を 10 時 48 分 21 秒に書き換えて push すると、7 秒後に Event Function が起動し、14.5 秒で `processed=3, succeeded=3, failed=0` になった。警告とエラーはなかった。glibc のイメージだった前回（約 13 秒）とほぼ同じ
- 変換後の HTML（コードの色付け、カード）は DB で直接は見ていない。この Mac から dev の TiDB のホスト名を引けなかった

### リリース 2026.1225.0（[#921](https://github.com/shuntaka9576/shuntaka-dev/pull/921)）

リリース PR のマージで、dev（main への push）と prd（tagpr）の配信が同時に走った。どちらもキャッシュが効いた。

| 配信                                                                         | 全体       | main スタック | 共用スタック         |
| ---------------------------------------------------------------------------- | ---------- | ------------- | -------------------- |
| [dev](https://github.com/shuntaka9576/shuntaka-dev/actions/runs/51706081092) | 4 分 25 秒 | 1 分 22 秒    | 配信した（変更なし） |
| [prd](https://github.com/shuntaka9576/shuntaka-dev/actions/runs/51706081012) | 6 分 43 秒 | 3 分 8 秒     | 飛ばした             |

- dev は Mac mini のころ（5 分 18 秒〜6 分 39 秒）より速く、prd（7 分 41 秒）も縮んだ。prd は dev の終わりを待たずに始まった
- prd の Event Function は dev と同じタグのイメージ（Active、Successful）に替わった。本番のトップ、記事、サイトマップは 200、`/api/health` は 204
- リリース PR のチェックは今回も承認待ち（`action_required`）で止まり、再実行で走らせた。CI は 1 回、`vp lint` が labs-web の生成ファイル（`svelte-kit sync` が書く `node_modules/$app/tsconfig.json`）より先に走って落ち、再実行で通った。[#924](https://github.com/shuntaka9576/shuntaka-dev/pull/924) で `vp lint` を sync の後に走らせる
- 2026-12-25 に、Mac mini の runner の登録を GitHub から外した。Mac mini のサービスは、手元に戻ったときに止める

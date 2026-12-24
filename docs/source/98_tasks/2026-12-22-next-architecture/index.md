# 次期構成: Mini PC・管理系・moments・検索・MCP の撤去、DSQL への移行、Better Auth による認証の庭

- 起票日: 2026-12-22
- 関連:
  - [DSQL → TiDB 移行](../2026-06-26-dsql-to-tidb-migration/index.md)（今回はこの逆向き）
  - [blog-api: Lambda + tsnet を VPC + Fargate Proxy 構成に移行](../2026-06-29-blog-api-tidb-proxy/index.md)（撤去する tidb-proxy）
  - [logs 管理画面のアーキテクチャ決定](../2026-07-12-logs-admin-architecture/index.md) / [labs 機能](../2026-07-28-labs-feature/index.md) / [web-todo](../2026-08-18-web-todo/index.md)（撤去する管理系）
  - [TiDB Vector 検索実装](../2026-07-15-tidb-vector-search-implementation/index.md) / [ベクトル検索ページネーションの再設計](../2026-07-18-vector-search-pagination-redesign/index.md)（閉じる検索）
  - [ブログの MCP サーバー](../2026-10-30-blog-mcp-server/index.md)（閉じる MCP）
  - [Lambda Web Functions + CloudFront OAC への移行検討](../2026-10-15-lambda-web-functions-survey/index.md)（今の配信構成。次期構成では apps/web だけに残す）
  - [本当にあなたのアプリケーションに DPoP 認証方式は必要ですか？](https://zenn.dev/yumemi_inc/articles/do-you-really-need-dpop)（Web と iOS の認証方式の下敷き。2026-12-25 に読み直して反映）
  - [リフレッシュトークンを HttpOnly Cookie に入れる](https://zenn.dev/yumemi_inc/articles/refresh-token-in-httponly-cookie)（2026-12-22 版の Web の方式の下敷き。12-25 にセッション Cookie へ変えた）
  - [Search Console で記事の正規 URL がずれた原因と開発サイトの検索対策](../2026-12-20-search-console/index.md)（開発サイトの Basic 認証と検索対策。次期構成の前提にする）
  - [self-hosted runner と GitHub ホストの arm64 ランナーのビルド時間](../../97_survey/2026-12-25-github-hosted-arm-runner/index.md)（ランナー移行のベンチ）
  - [MCP サーバーを Next.js の /mcp に統合する案](../../97_survey/2026-12-25-next-mcp-integration/index.md)（MCP を閉じるので見送り）
- ステータス: 構成検討中（構成図の確定待ち）

## 起票理由

2026-12-22 に次の方針を決めた。この文書で次期構成を 1 枚にまとめ、構成図を確定させる。

- 自宅の Mini PC クラスタ（GMKtec ×3）をやめる
- DB を TiDB から Aurora DSQL に移す
- moments を削除する
- 管理系の仕組み（admin.<fqdn>、web-todo、labs）をすべて削除する
- iOS アプリを作る。認証は Better Auth で作り、Web とネイティブそれぞれに合った方式を試す庭にする。可能な限りセキュリティに注意した構成にする

2026-12-25 に、開発サイト（`shuntaka.me`）の Basic 認証と検索対策（#918、#919）を次期構成の前提に加えた（[開発サイトの保護と検索対策](#開発サイトの保護と検索対策)）。

同じ日に、Mac mini の self-hosted runner もやめることにした。ランナーが 1 台しかなく、リリース PR のマージで dev と prd のデプロイが直列に並んで本番の配信が待たされたため。デプロイは GitHub ホストの arm64 Linux ランナーに移す。

さらに同じ日に、移行を軽くすることにした。

- 意味検索（RAG）と MCP を閉じて、ソースコードからも消す。増えた負債を先に片付ける
- Better Auth は初めて使うので、移行の範囲をそこに絞る
- self-hosted runner の廃止を最初にやる。移す前に、GitHub ホストのランナーとのビルド時間の差をベンチで測る（[ベンチ](../../97_survey/2026-12-25-github-hosted-arm-runner/index.md)）
- Web Function には無料枠がない。コールドスタートが厳しい Next.js は Web Function に残し、サーバー側（blog-api と apps/auth）を通常の Lambda（Lambda Web Adapter）にして費用を抑える案を考えた。ただし CloudFront の OAC で Function URL に POST すると、本文の SHA-256 をクライアントが送る必要がある（[AWS のドキュメント](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-lambda.html)）。Webhook とブラウザの POST が通らないので、サーバー側の実行基盤は未決にした

## 決定事項

| 論点         | 決定                                                                                                                                                                                                              |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 進め方       | 負債を先に消してから移行する。Better Auth は初めて使うので、範囲をそこに絞る                                                                                                                                      |
| 自前ランナー | 最初にやる。デプロイを GitHub ホストの `ubuntu-24.04-arm` に移し、Mac mini の self-hosted runner を外す（公開リポジトリなので無料。Lambda と同じ arm64 Linux でビルドできる）。移す前にビルド時間をベンチで比べる |
| 自宅クラスタ | 廃止。TiDB / PLaMo Embedding / Grafana など k8s 上のものはすべて止める                                                                                                                                            |
| DB           | Aurora DSQL。stage ごとに 1 クラスタ                                                                                                                                                                              |
| 検索         | 閉じる。意味検索（PLaMo の埋め込みと TiDB のベクトル検索）の画面・API・埋め込みの同期をコードから消す。タグの絞り込みは残す                                                                                       |
| MCP          | 閉じる。`/mcp`（認証なし）と `/auth/mcp`（Cognito の OAuth）の両方、mcp-server、MCP のスタックを消す                                                                                                              |
| moments      | 削除                                                                                                                                                                                                              |
| 管理系       | admin-web / admin-api、web-todo、labs をすべて削除。MCP も閉じるので Cognito も消す                                                                                                                               |
| 実行基盤     | apps/web（Next.js）は Web Function のまま。blog-api と apps/auth を通常の Lambda にするかは未決（[未決事項](#未決事項)）。Web Function には無料枠がないが、OAC で守る Function URL は POST に制約がある           |
| 認証         | Better Auth を新設。Web は Better Auth のセッション Cookie だけで、ブラウザにトークンを置かない。iOS は OAuth 2.1 + PKCE（RFC 8252）の Bearer                                                                     |
| モバイル     | Swift（iOS のみ）                                                                                                                                                                                                 |

## 次期構成図

![次期構成図](next-architecture.drawio.png)

図は draw.io の PNG（図のデータを埋め込み済み）なので、draw.io でそのまま開いて編集できる。

- apps/web の SSR は、今と同じく `https://shuntaka.dev/api` 経由で blog-api の公開 API を呼ぶ
- DSQL は blog-api の 2 関数（API 関数と Event Function）と apps/auth から使う
- blog-api から apps/auth への JWKS は、iOS アプリの Bearer を検証するためのもの。Web はセッション Cookie なので使わない
- Cloudinary は今と同じく OGP 画像の配信だけに使う（blog-api は署名付き URL を作るだけで、API は呼ばない）
- DSQL は Aurora、SSM は Systems Manager のアイコンで代用している（draw.io に専用のアイコンがない）

今の構成（[architecture.drawio.png](../../01_開発ドキュメント/assets/architecture.drawio.png)）との違い。

- VPC が無くなる。DSQL は IAM 認証の公開エンドポイントで繋がるため、tidb-proxy（squid / tsnet / otel-collector / FireLens）と egress network connector が要らない。Lambda はインターネットへ直接出る
- 図では blog-api の API と apps/auth を Web Function で描いている。通常の Lambda にするかは未決
- `admin.<fqdn>`・`images.<fqdn>`・`mcp.<fqdn>` の CloudFront、API Gateway、Cognito、DynamoDB、MCP 用の Secrets Manager、mcp-server が無くなる（開発サイトの認証用の Secrets Manager は dev に残る）
- 意味検索（PLaMo の埋め込み、ベクトル検索）が無くなる。Webhook の同期は記事の取り込みだけになる
- 図は本番（`shuntaka.dev`）を描いている。開発（`shuntaka.me`）だけにある Basic 認証は[開発環境の差分](dev-site-routing)の図を参照
- `shuntaka.dev` の CloudFront に `/api/auth/*` と `/.well-known/*` の behavior が増える。`/api/*` より先に評価されるよう並べる。`/api/auth/*` は Cookie をオリジンに渡し、キャッシュしない
- 右側の k8s クラスタ（TiDB / PLaMo / Grafana）と Tailnet が無くなる
- デプロイは Mac mini の self-hosted runner ではなく、GitHub ホストの `ubuntu-24.04-arm` で行う（図の右上）

確定したら、この図で `01_開発ドキュメント/assets/architecture.drawio.png` を置き換える。

## 撤去対象

| 区分                | 対象                                                                                                                                                                                                                                                           | 主な場所                                                                                                                                                                  |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 自宅クラスタ        | GMKtec ×3 とスイッチ、k8s、TiDB（blog_dev / blog_prd）、PLaMo Embedding、Grafana / Prometheus / NgMonitoring                                                                                                                                                   | `cluster/`、`docs/source/01_開発ドキュメント/02_cluster.md`                                                                                                               |
| Tailscale           | tidb-proxy の `tag:proxy` デバイスと ACL、OAuth クライアント（`/shared/shuntaka/tailscale/*`）                                                                                                                                                                 | Tailscale の管理画面、SSM                                                                                                                                                 |
| egress ゲートウェイ | `st-tidb-proxy`（VPC、ECS Fargate、ECR、Cloud Map、squid、otel-collector、FireLens）、egress network connector、blog-api の VPC 設定と SG                                                                                                                      | `iac/aws/lib/proxy/`、`iac/aws/ecspresso/`、`apps/tidb-proxy/`、`.github/workflows/deploy-tidb-proxy.yaml`                                                                |
| ログ分析            | `st-tidb-proxy-logs`（S3 Tables、Firehose、Athena）                                                                                                                                                                                                            | `iac/aws/lib/analytics/`                                                                                                                                                  |
| 管理画面            | `AdminStack` 一式（Cognito、admin-api Lambda、HTTP API、EventBridge の todo 生成、SPA バケット、CloudFront、Route 53 の admin / images）                                                                                                                       | `iac/aws/lib/admin/`、`apps/admin-api/`、`apps/admin-web/`                                                                                                                |
| web-todo            | `todo_*` の 7 テーブル                                                                                                                                                                                                                                         | `apps/admin-api/src/todo/`                                                                                                                                                |
| labs                | labs-web、lab 画像バケット、blog-api の lab 同期（`LAB_REPO_FULL_NAME`）、`labs` / `lab_chapters`、GitHub App の lab-contents へのインストール                                                                                                                 | `apps/labs-web/`、`apps/blog-api` の labs 関連                                                                                                                            |
| moments             | `/users/{name}/moments`、apps/web の `/moments` とナビのタブ、`moments` テーブル、images バケット                                                                                                                                                              | `apps/blog-api` の users_moments、`apps/web/src/app/moments/`、`apps/web/src/components/Moment*.tsx`                                                                      |
| self-hosted runner  | Mac mini の runner の登録、`reusable-deploy.yaml` の `runs-on: [self-hosted, macOS, ARM64]` と zizmor の無視指定、`brew install zig` など runner に残す前提の手順                                                                                              | `.github/workflows/reusable-deploy.yaml`、GitHub の Settings → Actions → Runners                                                                                          |
| 検索                | 検索の画面（入力、結果、類似度の表示）、`/users/{name}/articles/search`、PLaMo の埋め込みクライアント、Webhook 時の再埋め込み、`article_embedding_chunks`、tidb-embedder、embedding-bench                                                                      | `apps/web/src/components/Search*.tsx`・`SimilarityMeter.tsx`・`src/lib/searchQuery.ts`、`apps/blog-api` の embedding 関連、`tools/tidb-embedder`、`tools/embedding-bench` |
| MCP                 | mcp-server（`/mcp` と `/auth/mcp`）、`*-st-mcp`（CloudFront、`mcp.<fqdn>`、DynamoDB の grant、Secrets Manager の鍵）、Cognito の MCP 用クライアントと managed login、デプロイの mcp の段、開発の `mcp` の資格情報（`/dev/shuntaka/site-auth/mcp`）と関数の許可 | `apps/mcp-server/`、`iac/aws/lib/mcp/`、`.github/workflows/reusable-deploy.yaml`、`iac/aws/lib/api/dev-site-auth*.ts`                                                     |
| TiDB 用ツール       | tidb-seeder、`dsql-cli/dsl-tidb`（移行が終わってから）                                                                                                                                                                                                         | `tools/`                                                                                                                                                                  |
| その他の TiDB 前提  | `admin_sessions`、`article_embedding_chunks`、tbls の接続先、ローカル開発の Tailnet 直結                                                                                                                                                                       | `docs/.tbls.yaml`、`apps/blog-api/Makefile.toml`                                                                                                                          |

prd の images バケット・lab 画像バケット・Cognito ユーザープールは `RETAIN` / 削除保護付きなので、スタックを消しても残る。中身を退避してから手で消す。

MCP も閉じるので、Cognito を残す理由（`/auth/mcp` のログイン）は無くなった。MCP のスタックが管理画面のスタック（Cognito）に依存しているので、MCP を先に消し、管理画面と一緒に Cognito を消す（[実装フェーズ](#実装フェーズ)）。

## 残すもの

| 対象                                                  | 変わる点                                                                                                                               |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `shuntaka.dev` の CloudFront + apps/web               | `/api/auth/*` と `/.well-known/*` の behavior を足す。検索の画面を消す。apps/web は Web Function のまま                                |
| blog-api（API 関数 + Event Function）                 | sqlx を MySQL から Postgres（DSQL）へ。VPC を外す。検索の API と埋め込みを消す。API を通常の Lambda に替えるかは未決                   |
| Cloudinary（OGP 画像）、GitHub App                    | lab-contents へのインストールを外す                                                                                                    |
| Route 53、ワイルドカード証明書                        | admin / images / mcp のレコードを消す                                                                                                  |
| CloudWatch のダッシュボードと `/health/db` の監視     | tidb-proxy のパネルを消す。`/health/db` は DSQL を叩く                                                                                 |
| OIDC のデプロイロール、tagpr のリリース               | デプロイ対象のスタックから tidb-proxy / logs / admin / mcp を外す。ランナーを GitHub ホストに替える                                    |
| 開発サイトの Basic 認証（`d-st-site-auth`、dev のみ） | `viewer` と `web` を残し、`mcp` の資格情報を消す。関数から moments と MCP の許可を外し、iOS の経路の例外を足す                         |
| 検索対策（canonical、robots.txt、サイトマップ）       | 変わらない。新しいページにも同じ方針を当てる                                                                                           |
| 計測（GTM、GA4、Clarity）                             | 残す。認証のページでは読み込まない（[セキュリティ方針](#セキュリティ方針)）。Clarity がアプリと GTM の両方から読み込まれているのを直す |

## DB（Aurora DSQL）

| 論点         | 決定                                                                                                                                                                               |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| クラスタ     | stage ごとに 1 つ。dev / prd を database 名で分けない。`main-stack.ts` に残っている旧 DSQL の `CfnCluster` を使い回し、prd は削除保護を有効にする                                  |
| スキーマ     | `app`（users / tags / articles / articles_tags / tag_article_counts）と `auth`（Better Auth）。blog の `users`（著者）と Better Auth の `user`（ログインする人）は別物として分ける |
| 接続         | IAM トークン。Rust は DSQL の SQLx 用コネクタ、Node は `@aws/aurora-dsql-node-postgres-connector`                                                                                  |
| DB の権限    | DSQL のカスタムロールを IAM ロールに紐付け、blog-api は `app`、apps/auth は `auth` だけに GRANT する                                                                               |
| 外部キー     | 使わない（今の方針どおりアプリ側で整合を取る）。Better Auth の CLI が出す DDL は外部キーを含むので、DDL は手で書く                                                                 |
| インデックス | `CREATE INDEX ASYNC` で作る                                                                                                                                                        |
| 競合         | 楽観的同時実行制御。`40001` は再試行する。1 トランザクションで更新できる行数に上限があるので、移行の投入は小分けにする                                                             |
| `updated_at` | トリガーが無いのでアプリで入れる                                                                                                                                                   |

移行するのは `users` / `tags` / `articles` / `articles_tags`（`tag_article_counts` は投入後に集計し直す）。2026-06 の移行の逆で、TiDB から TSV を出して DSQL に入れる。moments・labs・todo・`admin_sessions` は移さない。`article_embedding_chunks` は検索を閉じるので移さない。

最終ダンプは S3 に置いてから自宅クラスタを止める（手順は [本番 TiDB の論理ダンプ手順](../2026-07-05-tidb-prd-dump/index.md)）。

移行の前後で、記事数、サイトマップの URL の集合（2026-12-25 時点で 97 件）、各記事の canonical を比べる。記事 API が 404 を返すと、記事ページは 200 + `noindex` のソフト 404 になる（[記録](../2026-12-20-search-console/index.md)）。HTTP の状態だけでは欠けた記事に気づけない。

## 検索（閉じる）

2026-12-25 に意味検索を閉じることにした。PLaMo の埋め込みは自宅クラスタと一緒に消え、DSQL は pgvector を含む拡張に対応していない（[Aurora DSQL でサポートされていない PostgreSQL 機能](https://docs.aws.amazon.com/ja_jp/aurora-dsql/latest/userguide/working-with-postgresql-compatibility-unsupported-features.html)）。2026-12-22 の版では Ruri v3 と S3 Vectors に載せ替える案だったが、移行を軽くするため載せ替えない。

- 画面の検索（入力、結果、類似度の表示）、blog-api の `/users/{name}/articles/search`、埋め込みのクライアント、Webhook 時の再埋め込みを消す
- タグでの絞り込みは検索ではないので残す
- 再開するときは、この文書の 2026-12-22 版の案（`cl-nagoya/ruri-v3-130m` を Lambda のコンテナで動かし、ベクトルは S3 Vectors に置く）から検討し直す

## 認証（Better Auth）

### 全体像

Better Auth を `apps/auth`（Hono + Better Auth、Node.js 24）として動かし、`https://shuntaka.dev/api/auth` に置く。実行基盤（Web Function か通常の Lambda か）は未決。apps/web と同じオリジンなので `__Host-` の Cookie が使える。ログインの要求はキャッシュできないので、通常の Lambda にする場合もコールドスタートは許す。

Better Auth は初めて使うので、範囲を Web のログインとアカウント画面、iOS の OAuth に絞る。

クライアントごとに方式を分ける。2026-12-25 に [DPoP の記事](https://zenn.dev/yumemi_inc/articles/do-you-really-need-dpop)を読み直して、Web の方式を変えた（下の「Web（セッション Cookie）」）。

| クライアント    | 方式                                                                     | ブラウザ・端末に置くもの                                                                               | API の呼び方                                                      |
| --------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| Web（apps/web） | Better Auth のセッション。同じオリジンなので OAuth を使わない            | `__Host-` のセッション Cookie（HttpOnly、Secure、SameSite=Lax）だけ。トークンは置かない                | `/api/auth/*` に Cookie が自動で付く                              |
| iOS（Swift）    | OAuth 2.1 認可コード + PKCE S256（RFC 8252）。ASWebAuthenticationSession | refresh token は Keychain（`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`）、access token はメモリ | `Authorization: Bearer`（JWT 10 分）。blog-api が JWKS で検証する |

ログインの手段はすべてのクライアントで共通にする。

| 手段         | 扱い                                                                              |
| ------------ | --------------------------------------------------------------------------------- |
| パスキー     | 主にこれを使う。rpID は `shuntaka.dev`、userVerification は required              |
| GitHub       | 初回の登録と、パスキーを失くしたときの回復用                                      |
| パスワード   | 持たない。メール送信の基盤も持たないので、マジックリンクやメールの OTP も使わない |
| サインアップ | 許可リスト（当面は自分だけ）。開放するときは rate limit とボット対策を見直す      |

セッション Cookie は、GitHub ログインの戻り（別サイトからのトップレベル遷移）と iOS の authorize で送られる必要があるため SameSite=Lax にする。

### Web（セッション Cookie）

Web は Better Auth と同じオリジンにあり、IdP も OAuth も挟まない。記事によると、この場合は HttpOnly のセッション Cookie で足りる。トークンをブラウザに置かなければ、XSS でトークンを持ち出されることもない。当面守る機能はアカウント画面（プロフィール、セッション、パスキー）だけで、Better Auth 自身の API で足りる。

経緯: 2026-12-22 の版では、[リフレッシュトークンの記事](https://zenn.dev/yumemi_inc/articles/refresh-token-in-httponly-cookie)の方式にしていた。refresh token を HttpOnly Cookie に、access token を JS のメモリに置き、blog-api には Bearer で送る形で、Web から blog-api の保護 API を呼ぶ前提だった。当面その API は無いので、トークンをやめてセッション Cookie にした。Bearer を使わないので、開発サイトの Basic 認証と `Authorization` がぶつかる問題も Web では起きない。

```mermaid
sequenceDiagram
  autonumber
  participant B as ブラウザ（apps/web）
  participant A as apps/auth（/api/auth）
  participant D as DSQL（auth スキーマ）
  B->>A: POST パスキーでサインイン（WebAuthn）
  A->>A: Origin が shuntaka.dev か確かめる
  A->>D: 新しいセッションを作る（ログインのたびに ID を変える）
  A-->>B: Set-Cookie __Host- のセッション（HttpOnly, Secure, SameSite=Lax）
  B->>A: アカウント画面からセッションの取得、パスキーやセッションの管理（変更は POST）
  A->>D: セッションを引き、絶対期限を確かめる
  A-->>B: 200
  B->>A: POST ログアウト
  A->>D: セッションを消す
  A-->>B: Cookie を消す
```

- apps/web のページはこれまでどおりキャッシュし、ログイン状態は SSR で扱わない。ログイン後の UI はクライアントで描く
- 状態を変える要求は POST だけにし、GET に副作用を持たせない。Origin を Better Auth の `trustedOrigins` で確かめる
- セッションには、延長しても越えない絶対期限を持たせる（Better Auth の `expiresIn` と `updateAge` は延長する仕組みなので要検証）
- 将来 Web から blog-api の保護 API を呼ぶときも、ブラウザにトークンを渡さない。方式は未決事項に置く

### iOS（OAuth 2.1 + PKCE）

アプリは公開クライアント（`token_endpoint_auth_method: none`）として Better Auth の oauth-provider に登録する。ログイン画面は WebView に埋め込まず、ASWebAuthenticationSession で Safari の画面を使う（RFC 8252）。

```mermaid
sequenceDiagram
  autonumber
  participant App as iOS アプリ
  participant S as ASWebAuthenticationSession
  participant A as apps/auth（/api/auth）
  participant R as リソースサーバー（blog-api）
  App->>App: code_verifier と state を作る
  App->>S: authorize の URL を開く（code_challenge S256、resource、scope に offline_access）
  S->>A: GET /api/auth/oauth2/authorize
  A-->>S: ログイン画面（パスキー / GitHub）
  S->>A: ログイン
  A-->>S: 302 redirect_uri（code と state）
  S-->>App: コールバックで code を受け取る（経路は下記）
  App->>A: POST /api/auth/oauth2/token（code と code_verifier）
  A-->>App: access token と refresh token
  App->>App: refresh token を Keychain、access token はメモリ
  App->>R: Authorization: Bearer access token
  App->>A: 期限切れで refresh_token grant（ローテーション）
```

- コールバックの経路は下の「開発者アカウントとコールバックの経路」に書く。最終的には Associated Domains で関連付けた HTTPS（Universal Link）にする
- Keychain は端末だけに置き、iCloud キーチェーンに同期しない
- Bearer で足りる。[DPoP の記事](https://zenn.dev/yumemi_inc/articles/do-you-really-need-dpop)も、ネイティブアプリは Web の XSS がほぼ無いので、多くは Bearer で十分としている。Secure Enclave の鍵に縛る DPoP は庭で後から試す
- refresh token のローテーション、再利用の検知、絶対期限は Better Auth の oauth-provider で確かめる（要検証）

#### 開発者アカウントとコールバックの経路

ログインからアプリに戻るコールバックには 2 つの経路がある。どちらを使えるかは Apple Developer Program（年 99 ドル）に入っているかで決まる。

経緯は次のとおり。

- 2026-12-22 の時点では、Universal Link の HTTPS コールバック（経路 2）だけで設計した。カスタム URL スキームは、ほかのアプリも同じスキームを名乗れるため（RFC 8252 の 8.6）
- 2026-12-25 に、個人のアプリで Apple Developer Program が要るかを確かめた。HTTPS コールバックの host は「アプリに関連付けたドメイン」でなければならない（[`https(host:path:)`](<https://developer.apple.com/documentation/authenticationservices/aswebauthenticationsession/callback/https(host:path:)>)）。その関連付けに使う Associated Domains は、無料のアカウントでは使えない。経路 2 は有料が前提だった
- 無料のアカウントで使える iOS の機能は App Groups、Background Modes、Data Protection、HealthKit、HomeKit、Inter-App Audio、Keychain Sharing、Maps、Wireless Accessory Configuration の 9 つだけ（[Supported capabilities (iOS)](https://developer.apple.com/help/account/reference/supported-capabilities-ios)）。Associated Domains、App Attest、Push Notifications、Sign in with Apple は含まれない。Keychain に保存するだけなら機能の追加は要らない

| 項目                       | 経路 1: 無料のアカウント + カスタム URL スキーム                                                                                                                                    | 経路 2: Apple Developer Program + Universal Link                                       |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 費用                       | 無料                                                                                                                                                                                | 年 99 ドル                                                                             |
| redirect_uri               | `dev.shuntaka.app:/oauth/callback`（RFC 8252 の 7.1。自分のドメインを逆にしたスキーム）                                                                                             | `https://shuntaka.dev/ios/callback`                                                    |
| ASWebAuthenticationSession | `callback: .customScheme("dev.shuntaka.app")`                                                                                                                                       | `callback: .https(host: "shuntaka.dev", path: "/ios/callback")`。iOS 17.4 以上         |
| アプリの設定               | 要らない。スキームを Info.plist に登録しなくても、セッションがコールバックを受け取る                                                                                                | Associated Domains に `applinks:shuntaka.dev` と `webcredentials:shuntaka.dev`         |
| サーバーの設定             | Better Auth の iOS クライアントにこの redirect_uri を登録する                                                                                                                       | 同じく登録する。加えて `/.well-known/apple-app-site-association` を apps/auth から返す |
| 横取り                     | コールバックはセッションが直接受け取り、OS 経由でほかのアプリに渡らない。ただし、ほかのアプリが同じ client_id とスキームで自分のセッションを開けば、クライアントになりすませる      | 関連付けたドメインを OS が確かめるので、ほかのアプリはこのコールバックを使えない       |
| 横取りへの対策             | PKCE S256 + state。authorize で同意画面を省かない（RFC 8252 の 8.6）。ログインはパスキーなので、なりすましたアプリでも本人の操作が要る                                              | PKCE S256 + state                                                                      |
| ログイン画面のパスキー     | 使える見込み。ログイン画面は Web なので、rpID `shuntaka.dev` の WebAuthn になる（要検証）                                                                                           | 使える                                                                                 |
| ネイティブのパスキー       | 使えない                                                                                                                                                                            | 使える（`webcredentials`）                                                             |
| App Attest                 | 使えない                                                                                                                                                                            | 使える                                                                                 |
| 実機に入れたアプリの期限   | 7 日。毎週 Xcode から入れ直す                                                                                                                                                       | 開発用のプロビジョニングプロファイルで 1 年                                            |
| 上限                       | 端末は 3 台、1 台に入れられるアプリは 3 つ、App ID は 10 個。端末と App ID の登録は 7 日で切れる（[Compare memberships](https://developer.apple.com/support/compare-memberships/)） | 個人で使う範囲では気にしなくてよい                                                     |
| 配布                       | できない。TestFlight も使えない                                                                                                                                                     | TestFlight、App Store                                                                  |

経路 2 の apple-app-site-association は次の形にする。Team ID は加入後に決まり、bundle ID の `dev.shuntaka.app` は仮。

```json
{
  "applinks": {
    "details": [
      {
        "appIDs": ["<Team ID>.dev.shuntaka.app"],
        "components": [{ "/": "/ios/callback" }]
      }
    ]
  },
  "webcredentials": {
    "apps": ["<Team ID>.dev.shuntaka.app"]
  }
}
```

- `Content-Type: application/json` で、リダイレクトせずに返す。Apple は自分の CDN を経由して取りに来る
- CloudFront では `/.well-known/apple-app-site-association` を apps/auth に向ける

経路 1 から経路 2 に移るときは次の順にする。

1. Apple Developer Program に入り、アプリに Associated Domains を付ける
2. apple-app-site-association を出す
3. Better Auth の iOS クライアントに HTTPS の redirect_uri を足す（redirect_uri は完全一致で比べる）
4. アプリのコールバックを `.https(host:path:)` に替える
5. アプリが移ったら、カスタムスキームの redirect_uri を消す。残すとなりすましの経路が残る

加入する時期は未決事項に置く。

### セキュリティ方針

| 脅威・論点                       | 対策                                                                                                                                                                                      |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| フィッシング                     | パスキーを主にする。パスワードを持たない                                                                                                                                                  |
| XSS                              | Web はブラウザにトークンを置かない（HttpOnly のセッション Cookie だけ）。XSS が動いている間の操作はどの方式でも防げないので、CSP と出力のエスケープで防ぐ                                 |
| CSRF                             | 状態を変える要求は POST だけ。Origin を検証する（Better Auth の `trustedOrigins`）。SameSite=Lax                                                                                          |
| サブドメインからの Cookie 上書き | `__Host-` 接頭辞。Domain 属性は付けない                                                                                                                                                   |
| セッション固定                   | ログインのたびに新しいセッションを作る                                                                                                                                                    |
| セッションの盗用                 | 絶対期限を持たせる。アカウント画面でセッションを一覧して失効できる。DBSC は庭で試す                                                                                                       |
| iOS の refresh token の盗用      | ローテーション + 再利用検知（ファミリーごと失効）+ 絶対期限。Keychain（ThisDeviceOnly）                                                                                                   |
| ネイティブのリダイレクト横取り   | PKCE S256 + state。経路 1（カスタムスキーム）では同意画面を省かない。経路 2 で Universal Link の HTTPS コールバックにする                                                                 |
| トークンの使い回し               | `aud` を blog-api に限る（RFC 8707 の resource）                                                                                                                                          |
| トークンの形式                   | JWT（`typ: at+jwt`、RFC 9068）。blog-api は iss / aud / exp / typ を JWKS で検証する                                                                                                      |
| 計測タグへの漏洩                 | 認証のページ（ログイン、アカウント、`/ios/callback`）では GTM・GA4・Clarity を読み込まない。GA4 は `page_view` で URL をクエリごと送り（2026-12-25 に確認）、Clarity は画面を記録するため |
| ログからの漏洩                   | Cookie と Authorization をアプリのログに出さない。CloudFront の標準ログで Cookie を記録しない                                                                                             |
| DB の権限                        | DSQL のロールを IAM ロールに紐付け、スキーマ単位で GRANT する                                                                                                                             |
| 総当たり                         | Better Auth の rate limit（DSQL に保存）                                                                                                                                                  |
| 秘密情報                         | `BETTER_AUTH_SECRET` と GitHub OAuth のシークレットは SSM SecureString。VPC が無いので Lambda から直接読める                                                                              |

### 庭で後から試すこと

- DPoP（RFC 9449）で iOS の refresh token を Secure Enclave の鍵に縛る。Better Auth が対応していなければ自前で実装する
- App Attest で正規のアプリからの要求かを確かめる（Apple Developer Program が要る）
- iOS ネイティブのパスキー（ASAuthorizationController + `webcredentials:shuntaka.dev`。Apple Developer Program が要る）
- Web の DBSC（Device Bound Session Credentials）で、セッション Cookie を端末の鍵に縛る
- Web でトークンを扱う方式（2026-12-22 版の、refresh token を HttpOnly Cookie に置く方式）や BFF との比較。blog-api の保護 API を Web から呼ぶ必要が出たら

## 開発サイトの保護と検索対策

2026-12-25 に、開発サイト `shuntaka.me` を Basic 認証で保護し、本番の canonical・robots.txt・サイトマップを直した（[経緯](../2026-12-20-search-console/index.md)、#918、#919、#922）。Google が本番の記事の代わりに開発側の同じ記事を正規 URL に選んでいたため。次期構成はこれをそのまま前提にする。

### 引き継ぐもの

| 対象                                                                                             | 次期構成での扱い                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `d-st-site-auth`（Secrets Manager のパスワード、照合用ハッシュの取り込み、KVS）                  | dev だけに残す。本番には作らない。MCP を閉じるので `mcp` のパスワードを消し、`viewer` と `web` の 2 つにする                                                                                                                                         |
| 開発の CloudFront の viewer-request 関数（Web 用と API 用）                                      | 残す。moments と MCP の許可を外し、iOS の経路の例外を足す                                                                                                                                                                                            |
| 資格情報の使い分け（`viewer` は閲覧者、`web` は Web のビルドと SSR）                             | 残す                                                                                                                                                                                                                                                 |
| canonical（各ページが自身の URL）、robots.txt の `Allow: /_next/static/`、サイトマップの全件取得 | 残す。ログイン・アカウント・`/ios/callback` など新しいページは `noindex` にし、サイトマップに載せない。`/api/` は robots.txt で拒否済み                                                                                                              |
| 配信後の確認                                                                                     | 残す。本番は未認証で 200、canonical、robots.txt、サイトマップの件数、JS・CSS の取得、GA4 の `page_view`。開発は未認証で 401。ページを変えた Phase では Search Console の公開 URL テストも見る（手順は[記録](../2026-12-20-search-console/index.md)） |

### ぶつかる点

開発の関数は `Authorization: Basic` を確かめ、オリジンへ送る前に `Authorization` を消す。Web はセッション Cookie にしたので、Bearer とぶつかるのは iOS だけになった。Basic を持たないクライアント（iOS アプリ、Apple の CDN）は残る。

| 次期構成で増えるもの                             | ぶつかる点                                                                                                                                                                             | 案                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Better Auth（`/api/auth/*`）のブラウザからの利用 | 画面の遷移と同一オリジンの fetch には、ブラウザが覚えた Basic が付くので通る見込み。セッション Cookie は関数が消さない                                                                 | 例外を足さない（要検証）                                                                                                                                                                                                                                                                                                     |
| iOS アプリ                                       | ログイン画面は ASWebAuthenticationSession で Basic を入力できる。アプリから直接呼ぶ token エンドポイントとリソース API には Basic が無い。開発用のパスワードをアプリに埋め込みたくない | token エンドポイント（`POST /api/auth/oauth2/token`）を例外にする。code + PKCE か refresh token で認証される。リソース API は Bearer の形（JWT の 3 つの部分）だけを関数で確かめて通し、`Authorization` を消さずに転送する。署名・`aud`・期限の検証は blog-api が必ず行う。経路 2 の apple-app-site-association も例外にする |
| moments と MCP の削除                            | 関数が `web` の資格情報に `/api/users/shuntaka/moments` の GET を、`mcp` の資格情報に記事 API を許している                                                                             | 消す Phase で、関数とテストから外す                                                                                                                                                                                                                                                                                          |

例外にするのは、記事の本文を返さず、下流で別の方法で認証される経路だけにする（Webhook は HMAC、token は PKCE か refresh token、iOS のリソース API は JWT）。ページと公開記事の API は、未認証なら今までどおり 401 を返す。クローラーから開発の本文を隠すという目的は変わらない。

### 2026-12-25 の 503 から引き継ぐこと

#918 の配信で、開発サイトがすべて 503 になった。CloudFront Functions（JS 2.0）が `catch {`（引数を省いた catch）を構文エラーとして扱ったため。Node の VM を使うテストでは通っていた。直すには再デプロイが要るが、Web のビルド（`generateStaticParams`）が稼働中の開発 API から記事を取るので、壊れたサイトに依存してデプロイも失敗した。関数だけを AWS で直接直して復旧した（[記録](../2026-12-20-search-console/index.md)）。

- 関数を変える Phase（moments の削除、Better Auth と MCP と iOS の例外）では、公開前に `TestFunction` で確かめる。未認証の 401、例外の経路が通ること、計算量を見る。Node のテストだけで判断しない
- デプロイの成否は CDK の終了状態だけで決めない。実際のサイト・API・公開 MCP の応答で確かめる
- Web のビルドが開発 API に依存する循環は、次期構成でも残る。関数を壊したときの戻し方を先に決める（未決事項）

### 2026-12-25 の本番配信から引き継ぐこと

- tagpr が作るリリース PR のチェックが、毎回承認待ち（`action_required`）になる。人が再実行するまでマージできず、#898 も再実行で通した。ランナーを移す Phase B で原因と直し方を調べる
- self-hosted runner が 1 台なので、dev と prd のデプロイが直列に並んだ。concurrency は stage ごと（`deploy-dev`、`deploy-prd`）なので、GitHub ホストに移せば並んで走る
- 記事 API が 404 を返すと、記事ページは 200 + `noindex` のソフト 404 になる（`/page/N` の範囲外も同じ）。DSQL への移行で記事が欠けても HTTP の状態では気づけないので、記事数とサイトマップで確かめる
- Search Console は 2026-12-28 以降に、再クロール後の確認がある（[記録](../2026-12-20-search-console/index.md)の「次の確認」）。記事の URL を変える変更はしない
- 計測タグは、認証のページで読み込まない（[セキュリティ方針](#セキュリティ方針)）

## 未決事項

| 論点                                    | 案                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 認証で守る機能                          | 当面はアカウント画面（プロフィール、セッション一覧と失効、パスキーの管理）だけ。iOS と Web で共有する機能（あとで読むなど）を足すかは別途決める                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Web から blog-api の保護 API を呼ぶ方式 | 要るようになったら決める。案は (1) apps/auth が BFF として中継する、(2) blog-api がセッションを apps/auth に照会する。どちらもブラウザにトークンを渡さない                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| iOS アプリの範囲                        | 公開 API での記事の閲覧 + ログイン + アカウント画面から始める                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Apple Developer Program の加入時期      | 経路 1（無料 + カスタムスキーム）で Phase I を始め、Better Auth との接続を確かめる。Universal Link・ネイティブのパスキー・App Attest を試す段階で加入して経路 2 に移る                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| サーバー側の実行基盤                    | blog-api と apps/auth をどこで動かすか。Web Function には無料枠がない。(1) Web Function のまま。今と同じく POST も通る。(2) 通常の Lambda + Function URL + OAC。POST・PUT は本文の SHA-256 をクライアントが `x-amz-content-sha256` で送る必要があり、Lambda は署名なしの本文を受け付けない（[AWS のドキュメント](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-lambda.html)）。GitHub の Webhook とブラウザの POST が通らない。Lambda@Edge でハッシュを付ける回避策は、費用と us-east-1 への配置が増える。(3) 通常の Lambda + Function URL（認証なし）。OAC を使わず、CloudFront が付ける秘密のヘッダーをアプリで確かめる。URL は公開になり、直接叩かれても Lambda は起動するので、同時実行数の上限で費用を抑える。2026-12-25 時点では (1) に傾いている |
| 開発の関数を壊したときの戻し方          | Web のビルドが開発 API を読むので、関数が壊れるとデプロイで直せない。案は 2 つ。(1) 今回のように関数だけを AWS で先に直す手順を文書に残す。(2) dev のビルドでは記事の事前生成が API の失敗で止まらないようにする                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 開発の関数に足す例外の範囲              | 上の「ぶつかる点」の案で進める。例外の経路は記事の本文を返さず、下流で認証されるものに限る                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 計装                                    | otel-collector が無くなる。まずは Lambda 標準のログ・メトリクスに寄せ、トレースが要るなら CloudWatch の OTLP エンドポイントへ直接送る                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| CSP                                     | Next.js の nonce はページの動的レンダリングが要り、キャッシュと両立しない。CloudFront のレスポンスヘッダーポリシーとハッシュで組めるか調べる。GTM・GA4・Clarity の読み込み（GTM はインラインのスクリプトを入れる）も許す必要がある                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 保護ルートの置き場所                    | iOS 用に blog-api に `/api/me/*` を足す想定。Authorization が blog-api に届かなければ、Bearer を別のヘッダーに移すか、繋ぎ方を変える                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| リリース PR のチェックの承認待ち        | 原因は未確認。Phase B で調べる                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

## 要検証

- iOS が送る viewer の `Authorization: Bearer` が blog-api まで残るか（[移行検討の未検証事項](../2026-10-15-lambda-web-functions-survey/index.md#未検証事項)と同じ論点）。Function URL の OAC には viewer の Authorization を上書きしない設定（`no-override`）があり、キャッシュポリシーに Authorization を入れる必要がある
- 費用。今のリクエスト数で、Web Function と通常の Lambda の月額を見積もる（サーバー側の実行基盤を決める材料）
- 通常の Lambda にする場合のコールドスタート。Rust の API（musl の静的バイナリ + Lambda Web Adapter）と Better Auth（Node.js）の初回の応答時間
- Better Auth のセッションに、延長しても越えない絶対期限を持たせられるか（`expiresIn` と `updateAge` は延長する仕組み）
- Better Auth がログインのたびに新しいセッションを作るか（セッション固定）
- Better Auth が出す Cookie をすべて `__Host-` にそろえられるか
- Better Auth の oauth-provider に、iOS を公開クライアントとして登録できるか。refresh token が使用済みの再提示でファミリーごと失効するか、絶対期限を持てるか。ドキュメントにあるのは再送の猶予（replay window、既定 0 秒）だけなので、足りなければプラグインで補う
- 経路 1 で、ASWebAuthenticationSession のログイン画面からパスキー（rpID `shuntaka.dev`）でログインできるか
- 経路 2 で、`.https(host:path:)` のコールバックに要る Associated Domains のサービスが `applinks` と `webcredentials` のどちらか。Apple のドキュメントは「アプリに関連付けたドメイン」としか書いていない
- 経路 2 で、`/ios/callback` への 302 をセッションが読み込まずに受け取るか。読み込むなら code がクエリで CloudFront のログに残るので、そのパスはログでクエリを落とす
- 開発サイトで、同一オリジンの fetch（`/api/auth/*`）にブラウザが覚えた Basic を付けるか（Chrome と Safari）
- 開発サイトで、ASWebAuthenticationSession のログイン画面に Basic の入力が出るか
- 開発の関数で iOS の Bearer を残して転送したとき、OAC の署名と両立してオリジンに届くか
- `ubuntu-24.04-arm` でのビルド時間と、キャッシュ（cargo、Docker のレイヤー、node_modules）の持ち方（[ベンチ](../../97_survey/2026-12-25-github-hosted-arm-runner/index.md)で測る）
- Mac mini に残っている前提を外せるか。`brew install zig` と cargo-zigbuild の再利用をやめ、arm64 Linux 上で `aarch64-unknown-linux-musl` を直接ビルドする（musl-tools か zig を毎回入れる）。Docker のビルドもそのまま動くか

## 実装フェーズ

上から順に進める。B は独立していて最初にやる。C と D で負債を消してから、E 以降の移行と Better Auth に進む。開発の関数を変える Phase では、TestFunction で確かめてから公開する。

- [ ] Phase A: 構成図と方針の確定（この文書）
- [ ] Phase B: self-hosted runner をやめる。先に Mac mini と `ubuntu-24.04-arm` のビルド時間をベンチで比べ（[ベンチ](../../97_survey/2026-12-25-github-hosted-arm-runner/index.md)）、デプロイを移してから runner の登録を外す。リリース PR のチェックの承認待ちもここで調べる
- [ ] Phase C: 検索と MCP を閉じる。検索の画面と API、埋め込み、mcp-server、MCP のスタック、開発の `mcp` の資格情報と関数の許可を消す
- [ ] Phase D: moments・labs・web-todo・admin 画面を Cognito ごと消す。開発の関数とテストから moments の許可を外す
- [ ] Phase E: DSQL のスキーマ（`app`）とデータ移行、blog-api の Postgres 化と VPC の取り外し。移行の前後で記事数・サイトマップ・canonical を比べる
- [ ] Phase F: tidb-proxy とログ分析のスタックを消す。自宅クラスタは最終ダンプを S3 に置いてから止める
- [ ] Phase G: サーバー側の実行基盤を決める。通常の Lambda にするなら、blog-api の API を Web Function から替える
- [ ] Phase H: apps/auth（Better Auth、`auth` スキーマ、パスキー / GitHub）を Phase G で決めた実行基盤で作り、Web のセッション Cookie とアカウント画面を作る。ログイン・アカウント画面は `noindex` で、計測タグを読み込まない
- [ ] Phase I: iOS アプリ（ASWebAuthenticationSession + PKCE、Keychain）。開発の関数に token エンドポイントとリソース API の Bearer の例外を足す。経路 1 で始め、Apple Developer Program に入ったら Associated Domains を付けて経路 2 に移る。経路 2 では開発の関数に apple-app-site-association の例外を足す
- [ ] Phase J: ドキュメントの更新（`CLAUDE.md`、`01_development.md`、`02_cluster.md` の扱い、構成図の drawio、tbls）。prd の残ったバケットとユーザープールを退避してから消す

## 作業ログ

### 2026-12-22

- 方針を決め、次期構成を整理した
- 検索は Ruri v3 を使う。DSQL は pgvector を含む拡張に対応していない（[Aurora DSQL でサポートされていない PostgreSQL 機能](https://docs.aws.amazon.com/ja_jp/aurora-dsql/latest/userguide/working-with-postgresql-compatibility-unsupported-features.html)）ので、ベクトルは S3 Vectors に置く
- モバイルは Swift（iOS のみ）。Better Auth のクライアント SDK は使えないので、標準の OAuth 2.1 + PKCE で繋ぐ

### 2026-12-25

- 個人のアプリで Apple Developer Program が要るかを確かめた。設計どおりの Universal Link の HTTPS コールバック、ネイティブのパスキー、App Attest は、どれも無料のアカウントでは使えない機能（Associated Domains、App Attest）に依存していた
- 確かめた資料は [Supported capabilities (iOS)](https://developer.apple.com/help/account/reference/supported-capabilities-ios)、[`ASWebAuthenticationSession.Callback.https(host:path:)`](<https://developer.apple.com/documentation/authenticationservices/aswebauthenticationsession/callback/https(host:path:)>)、[Compare memberships](https://developer.apple.com/support/compare-memberships/)、[Apple Developer Program](https://developer.apple.com/programs/)（年 99 ドル）。対応表はテキストでは取れなかったので、ブラウザで表を読んだ
- コールバックを 2 つの経路（無料 + カスタムスキーム、有料 + Universal Link）に分けて書き、移り方と加入時期の案を足した
- 開発サイトの Basic 認証と検索対策（#918、#919）を次期構成の前提に加えた。開発の関数が `Authorization` を Basic に使うので、Better Auth の Bearer、iOS、MCP、apple-app-site-association とぶつかる点を洗い出し、例外の案を書いた。同日の 503 の教訓（関数は TestFunction で確かめる、ビルドが開発 API に依存する循環）も引き継いだ
- self-hosted runner をやめることにした。#898 のマージで dev（#1045）と prd のデプロイが Mac mini 1 台に直列で並び、本番の配信が待たされた。リポジトリは公開なので GitHub ホストの arm64 Linux ランナーを無料で使える。構成図の Mac mini を GitHub Actions（`ubuntu-24.04-arm`）に替えた
- 移行を軽くすることにした。意味検索と MCP を閉じてコードからも消し、初めて使う Better Auth に範囲を絞る。self-hosted runner の廃止を最初の Phase にし、移す前にビルド時間のベンチを取る
- MCP を閉じるので、Cognito も管理画面と一緒に消せるようになった。tidb-proxy とログ分析のスタックは、最終ダンプを S3 に置いてから自宅クラスタを止める順のまま
- [DPoP の記事](https://zenn.dev/yumemi_inc/articles/do-you-really-need-dpop)（2026-12-22 公開）を読み直し、Web をセッション Cookie だけにした。Bearer は iOS だけに残り、開発サイトの Basic 認証とぶつかるのも iOS の経路だけになった
- Web Function に無料枠がないので、blog-api と apps/auth を通常の Lambda（Lambda Web Adapter）にする案を考えた。CloudFront の OAC で守る Function URL は、POST・PUT の本文の SHA-256 をクライアントに求める（[AWS のドキュメント](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-lambda.html)で確認）。GitHub の Webhook とブラウザの POST が通らないので、サーバー側の実行基盤は未決にした。apps/web は Web Function のまま
- SEO 対応の本番配信（#898、`2026.1224.0`）と Search Console・GA の確認（#922）から、リリース PR の承認待ち、ソフト 404、計測タグの扱いを引き継いだ
- 構成図から MCP と検索（Ruri、S3 Vectors）を外した

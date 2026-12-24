# 次期構成: Mini PC・管理系・moments の撤去、DSQL への移行、Better Auth による認証の庭

- 起票日: 2026-12-22
- 関連:
  - [DSQL → TiDB 移行](../2026-06-26-dsql-to-tidb-migration/index.md)（今回はこの逆向き）
  - [blog-api: Lambda + tsnet を VPC + Fargate Proxy 構成に移行](../2026-06-29-blog-api-tidb-proxy/index.md)（撤去する tidb-proxy）
  - [logs 管理画面のアーキテクチャ決定](../2026-07-12-logs-admin-architecture/index.md) / [labs 機能](../2026-07-28-labs-feature/index.md) / [web-todo](../2026-08-18-web-todo/index.md)（撤去する管理系）
  - [TiDB Vector 検索実装](../2026-07-15-tidb-vector-search-implementation/index.md) / [ベクトル検索ページネーションの再設計](../2026-07-18-vector-search-pagination-redesign/index.md)（載せ替える検索）
  - [ブログの MCP サーバー](../2026-10-30-blog-mcp-server/index.md)（Cognito を Better Auth に替える）
  - [Lambda Web Functions + CloudFront OAC への移行検討](../2026-10-15-lambda-web-functions-survey/index.md)（今の配信構成）
  - [リフレッシュトークンを HttpOnly Cookie に入れる](https://zenn.dev/yumemi_inc/articles/refresh-token-in-httponly-cookie)（Web の認証方式の下敷き）
- ステータス: 構成検討中（構成図の確定待ち）

## 起票理由

2026-12-22 に次の方針を決めた。この文書で次期構成を 1 枚にまとめ、構成図を確定させる。

- 自宅の Mini PC クラスタ（GMKtec ×3）をやめる
- DB を TiDB から Aurora DSQL に移す
- moments を削除する
- 管理系の仕組み（admin.<fqdn>、web-todo、labs）をすべて削除する
- iOS アプリを作る。認証は Better Auth で作り、Web とネイティブそれぞれに合った方式を試す庭にする。可能な限りセキュリティに注意した構成にする

## 決定事項

| 論点           | 決定                                                                                                                |
| -------------- | ------------------------------------------------------------------------------------------------------------------- |
| 自宅クラスタ   | 廃止。TiDB / PLaMo Embedding / Grafana など k8s 上のものはすべて止める                                              |
| DB             | Aurora DSQL。stage ごとに 1 クラスタ                                                                                |
| moments        | 削除                                                                                                                |
| 管理系         | admin-web / admin-api / Cognito（admin 用）、web-todo、labs をすべて削除                                            |
| 検索           | 埋め込みを Ruri v3 に替え、ベクトルは S3 Vectors に置く（DSQL は pgvector 非対応、PLaMo は Mini PC と一緒に消える） |
| 認証           | Better Auth を新設。Web は記事の方式（refresh token を HttpOnly Cookie）、iOS は OAuth 2.1 + PKCE（RFC 8252）       |
| モバイル       | Swift（iOS のみ）                                                                                                   |
| MCP の認証あり | Better Auth を認可サーバーにして統合。Cognito と mcp-server の自前の認可サーバーを消す                              |
| 自前ランナー   | Mac mini の self-hosted runner は残す（aarch64 の musl ビルド用。Mini PC クラスタとは別物）                         |

## 次期構成図

![次期構成図](next-architecture.drawio.png)

図は draw.io の PNG（図のデータを埋め込み済み）なので、draw.io でそのまま開いて編集できる。

- apps/web の SSR と mcp-server は、今と同じく `https://shuntaka.dev/api` 経由で blog-api の公開 API を呼ぶ
- DSQL・S3 Vectors・Ruri は blog-api の 2 関数（Web Function と Event Function）の両方から使う
- Cloudinary は今と同じく OGP 画像の配信だけに使う（blog-api は署名付き URL を作るだけで、API は呼ばない）
- DSQL は Aurora、S3 Vectors は S3、SSM は Systems Manager のアイコンで代用している（draw.io に専用のアイコンがない）

今の構成（[architecture.drawio.png](../../01_開発ドキュメント/assets/architecture.drawio.png)）との違い。

- VPC が無くなる。DSQL は IAM 認証の公開エンドポイントで繋がるため、tidb-proxy（squid / tsnet / otel-collector / FireLens）と egress network connector が要らない。Lambda はインターネットへ直接出る
- `admin.<fqdn>` と `images.<fqdn>` の CloudFront、API Gateway、Cognito、DynamoDB、Secrets Manager が無くなる
- `shuntaka.dev` の CloudFront に `/api/auth/*` と `/.well-known/*` の behavior が増える。`/api/*` より先に評価されるよう並べる
- 右側の k8s クラスタ（TiDB / PLaMo / Grafana）と Tailnet が無くなる

確定したら、この図で `01_開発ドキュメント/assets/architecture.drawio.png` を置き換える。

## 撤去対象

| 区分                   | 対象                                                                                                                                           | 主な場所                                                                                                   |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 自宅クラスタ           | GMKtec ×3 とスイッチ、k8s、TiDB（blog_dev / blog_prd）、PLaMo Embedding、Grafana / Prometheus / NgMonitoring                                   | `cluster/`、`docs/source/01_開発ドキュメント/02_cluster.md`                                                |
| Tailscale              | tidb-proxy の `tag:proxy` デバイスと ACL、OAuth クライアント（`/shared/shuntaka/tailscale/*`）                                                 | Tailscale の管理画面、SSM                                                                                  |
| egress ゲートウェイ    | `st-tidb-proxy`（VPC、ECS Fargate、ECR、Cloud Map、squid、otel-collector、FireLens）、egress network connector、blog-api の VPC 設定と SG      | `iac/aws/lib/proxy/`、`iac/aws/ecspresso/`、`apps/tidb-proxy/`、`.github/workflows/deploy-tidb-proxy.yaml` |
| ログ分析               | `st-tidb-proxy-logs`（S3 Tables、Firehose、Athena）                                                                                            | `iac/aws/lib/analytics/`                                                                                   |
| 管理画面               | `AdminStack` 一式（Cognito、admin-api Lambda、HTTP API、EventBridge の todo 生成、SPA バケット、CloudFront、Route 53 の admin / images）       | `iac/aws/lib/admin/`、`apps/admin-api/`、`apps/admin-web/`                                                 |
| web-todo               | `todo_*` の 7 テーブル                                                                                                                         | `apps/admin-api/src/todo/`                                                                                 |
| labs                   | labs-web、lab 画像バケット、blog-api の lab 同期（`LAB_REPO_FULL_NAME`）、`labs` / `lab_chapters`、GitHub App の lab-contents へのインストール | `apps/labs-web/`、`apps/blog-api` の labs 関連                                                             |
| moments                | `/users/{name}/moments`、apps/web の `/moments` とナビのタブ、`moments` テーブル、images バケット                                              | `apps/blog-api` の users_moments、`apps/web/src/app/moments/`、`apps/web/src/components/Moment*.tsx`       |
| MCP の自前認可サーバー | DynamoDB（grant）、Secrets Manager（署名・暗号化の鍵）、Cognito の MCP 用クライアントと managed login のドメイン                               | `apps/mcp-server/src/oauth/`、`iac/aws/lib/mcp/`                                                           |
| TiDB 用ツール          | tidb-seeder、tidb-embedder、`dsql-cli/dsl-tidb`（移行が終わってから）                                                                          | `tools/`                                                                                                   |
| その他の TiDB 前提     | `admin_sessions`、`article_embedding_chunks`、tbls の接続先、ローカル開発の Tailnet 直結                                                       | `docs/.tbls.yaml`、`apps/blog-api/Makefile.toml`                                                           |

prd の images バケット・lab 画像バケット・Cognito ユーザープールは `RETAIN` / 削除保護付きなので、スタックを消しても残る。中身を退避してから手で消す。

Cognito は `/auth/mcp` のログインにも使っているため、MCP を Better Auth に移すまで消さない（[実装フェーズ](#実装フェーズ) の順序を参照）。

## 残すもの

| 対象                                              | 変わる点                                                                       |
| ------------------------------------------------- | ------------------------------------------------------------------------------ |
| `shuntaka.dev` の CloudFront + apps/web           | `/api/auth/*` と `/.well-known/*` の behavior を足す                           |
| blog-api（Web Function + Event Function）         | sqlx を MySQL から Postgres（DSQL）へ。VPC を外す。検索を Ruri + S3 Vectors に |
| mcp-server の `/mcp`（認証なし）                  | 変わらない                                                                     |
| mcp-server の `/auth/mcp`                         | リソースサーバーだけになる。認可サーバーは Better Auth                         |
| Cloudinary（OGP 画像）、GitHub App                | lab-contents へのインストールを外す                                            |
| Route 53、ワイルドカード証明書                    | admin / images のレコードを消す                                                |
| CloudWatch のダッシュボードと `/health/db` の監視 | tidb-proxy のパネルを消す。`/health/db` は DSQL を叩く                         |
| OIDC のデプロイロール、tagpr のリリース           | デプロイ対象のスタックから tidb-proxy / logs / admin を外す                    |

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

移行するのは `users` / `tags` / `articles` / `articles_tags`（`tag_article_counts` は投入後に集計し直す）。2026-06 の移行の逆で、TiDB から TSV を出して DSQL に入れる。moments・labs・todo・`admin_sessions` は移さない。`article_embedding_chunks` は移さず、Ruri で作り直す。

最終ダンプは S3 に置いてから自宅クラスタを止める（手順は [本番 TiDB の論理ダンプ手順](../2026-07-05-tidb-prd-dump/index.md)）。

## 検索（Ruri v3 + S3 Vectors）

| 論点       | 決定                                                                                                                                                                 |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| モデル     | `cl-nagoya/ruri-v3-130m`（512 次元）を第一候補にする。310m（768 次元）より JMTEB の平均は 0.7 低いが、Retrieval は同じ 81.89。小さい方がコールドスタートと費用に効く |
| 接頭辞     | クエリは `検索クエリ: `、文書は `検索文書: ` を付ける（Ruri v3 の使い方）                                                                                            |
| 実行場所   | Lambda のコンテナイメージ（arm64、ONNX Runtime、CPU）。cl-nagoya は ONNX を公開していないので自前で変換する                                                          |
| 呼び出し元 | blog-api（検索時のクエリ）と Event Function（webhook 同期時のチャンク）。どちらも同期 Invoke                                                                         |
| ベクトル   | S3 Vectors。インデックスは stage ごと、cosine。メタデータに `article_id` / `chunk_index` / `tag_ids` を持たせ、タグ絞り込みはメタデータのフィルタで行う              |
| 検索の流れ | QueryVectors（topK + フィルタ）→ `article_id` ごとに最小距離で集約 → DSQL から記事を取る                                                                             |
| 精度の確認 | `tools/embedding-bench` で PLaMo と比べる                                                                                                                            |

## 認証（Better Auth）

### 全体像

Better Auth を `apps/auth`（Hono + Better Auth、Node.js 24）として Web Function で動かし、`https://shuntaka.dev/api/auth` に置く。apps/web と同じオリジンなので `__Host-` の Cookie が使える（記事の前提である「認証エンドポイントを SPA と同じ site に置く」を満たす）。

認可サーバーは 1 つで、クライアントの種類ごとに方式を分ける。リソースサーバー（blog-api の保護ルートと mcp-server の `/auth/mcp`）は、どのクライアントから来ても同じ JWT のアクセストークンを JWKS で検証する。

| クライアント     | 方式                                                                     | refresh token の置き場所                                                   | access token              |
| ---------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------- | ------------------------- |
| Web（apps/web）  | 記事の方式。同一オリジンの `/api/auth/refresh` で回す                    | `__Host-refresh_token` Cookie（HttpOnly, Secure, SameSite=Strict, Path=/） | JWT 10 分。JS の変数だけ  |
| iOS（Swift）     | OAuth 2.1 認可コード + PKCE S256（RFC 8252）。ASWebAuthenticationSession | Keychain（`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`）             | JWT 10 分。メモリだけ     |
| MCP クライアント | OAuth 2.1（MCP の認可仕様）。Better Auth の MCP プラグイン               | クライアントに任せる                                                       | JWT。`aud` は `/auth/mcp` |

ログインの手段はすべてのクライアントで共通にする。

| 手段         | 扱い                                                                              |
| ------------ | --------------------------------------------------------------------------------- |
| パスキー     | 主にこれを使う。rpID は `shuntaka.dev`、userVerification は required              |
| GitHub       | 初回の登録と、パスキーを失くしたときの回復用                                      |
| パスワード   | 持たない。メール送信の基盤も持たないので、マジックリンクやメールの OTP も使わない |
| サインアップ | 許可リスト（当面は自分だけ）。開放するときは rate limit とボット対策を見直す      |

Better Auth 自体のログインセッション Cookie も `__Host-` 付き・HttpOnly・Secure にする。こちらは GitHub ログインの戻り（別サイトからのトップレベル遷移）と OAuth の authorize で送られる必要があるため SameSite=Lax にする。使うのは `/api/auth/*` だけで、リソースサーバーは受け付けない。

### Web（記事の方式）

apps/web のページはこれまでどおりキャッシュし、ログイン状態は SSR で扱わない。ログイン後の UI はクライアントで描く。これで refresh token の Cookie を SameSite=Strict にでき、記事が注意している「SSR で GET からローテーションする」経路も生まれない。

Better Auth に refresh token のファミリーを扱う独自プラグインを足して、記事の設計をそのまま実装する。

```mermaid
sequenceDiagram
  autonumber
  participant B as ブラウザ（apps/web）
  participant A as apps/auth（/api/auth）
  participant D as DSQL（auth スキーマ）
  participant R as リソースサーバー（blog-api）
  B->>A: POST パスキーでサインイン（WebAuthn）
  A->>D: セッションと refresh token ファミリーを作る
  A-->>B: Set-Cookie __Host-session（Lax）と __Host-refresh_token（Strict）
  B->>A: POST /api/auth/refresh（navigator.locks で直列化）
  A->>A: Origin が shuntaka.dev か確かめる
  A->>D: UPDATE ... SET used_at = now WHERE id = ? AND used_at IS NULL
  alt 更新 1 件
    A-->>B: access token（JSON）と新しい __Host-refresh_token
  else 0 件で猶予 5 秒以内
    A-->>B: 同じく発行する（複数タブ・再送の誤検知を避ける）
  else 0 件で猶予切れ
    A->>D: ファミリーごと失効
    A-->>B: 401
  end
  B->>R: Authorization: Bearer access token
  R->>R: JWKS で iss / aud / exp / typ を検証
  R-->>B: 200
```

- ファミリーには絶対期限（14 日）を持たせる。Max-Age はローテーションのたびに残りの期限で付け直す
- ログアウトは POST で受け、使用済みのトークンが来たらファミリーごと失効させる
- DSQL では同時の UPDATE の片方が `40001` で落ちる。再試行すると `used_at` が埋まっているので猶予の判定に回る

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

### MCP

mcp-server はリソースサーバーだけになる。`/.well-known/oauth-protected-resource`（RFC 9728）で認可サーバー `https://shuntaka.dev/api/auth` を示し、`/auth/mcp` では `aud` が `/auth/mcp` の JWT だけを受け付ける。クライアント登録（DCR / Client ID Metadata Documents）と同意画面は Better Auth の MCP プラグインに任せる。

### セキュリティ方針

| 脅威・論点                       | 対策                                                                                                                      |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| フィッシング                     | パスキーを主にする。パスワードを持たない                                                                                  |
| XSS でのトークン窃取             | refresh token は HttpOnly。access token は JS の変数だけで 10 分。CSP を入れる                                            |
| CSRF                             | refresh・ログアウトは POST だけ。Origin を検証する（Better Auth の `trustedOrigins`）。SameSite                           |
| サブドメインからの Cookie 上書き | `__Host-` 接頭辞。Domain 属性は付けない                                                                                   |
| refresh token の盗用             | ローテーション + 再利用検知（ファミリーごと失効）+ 猶予 5 秒 + ファミリーの絶対期限                                       |
| 確認と更新の競合                 | `UPDATE ... WHERE used_at IS NULL` の更新件数で判定する                                                                   |
| ネイティブのリダイレクト横取り   | PKCE S256 + state。経路 1（カスタムスキーム）では同意画面を省かない。経路 2 で Universal Link の HTTPS コールバックにする |
| 端末内の保存                     | Keychain（ThisDeviceOnly）                                                                                                |
| トークンの使い回し               | `aud` をリソースごとに分ける（RFC 8707 の resource）。blog-api 用のトークンは MCP で使えない                              |
| トークンの形式                   | JWT（`typ: at+jwt`、RFC 9068）。リソースサーバーは iss / aud / exp / typ を JWKS で検証する                               |
| ログからの漏洩                   | Cookie と Authorization をアプリのログに出さない。CloudFront の標準ログで Cookie を記録しない                             |
| DB の権限                        | DSQL のロールを IAM ロールに紐付け、スキーマ単位で GRANT する                                                             |
| 総当たり                         | Better Auth の rate limit（DSQL に保存）                                                                                  |
| 秘密情報                         | `BETTER_AUTH_SECRET` と GitHub OAuth のシークレットは SSM SecureString。VPC が無いので Lambda から直接読める              |

### 庭で後から試すこと

- DPoP（RFC 9449）で iOS の refresh token を Secure Enclave の鍵に縛る。Better Auth が対応していなければ自前で実装する
- App Attest で正規のアプリからの要求かを確かめる（Apple Developer Program が要る）
- iOS ネイティブのパスキー（ASAuthorizationController + `webcredentials:shuntaka.dev`。Apple Developer Program が要る）
- Web の DBSC（Device Bound Session Credentials）
- BFF（トークンをすべてサーバーに置く）方式との比較

## 未決事項

| 論点                               | 案                                                                                                                                                                     |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 認証で守る機能                     | 当面はアカウント画面（プロフィール、セッション一覧と失効、パスキーの管理）だけ。iOS と Web で共有する機能（あとで読むなど）を足すかは別途決める                        |
| iOS アプリの範囲                   | 公開 API での記事の閲覧 + ログイン + アカウント画面から始める                                                                                                          |
| Apple Developer Program の加入時期 | 経路 1（無料 + カスタムスキーム）で Phase H を始め、Better Auth との接続を確かめる。Universal Link・ネイティブのパスキー・App Attest を試す段階で加入して経路 2 に移る |
| 計装                               | otel-collector が無くなる。まずは Lambda 標準のログ・メトリクスに寄せ、トレースが要るなら CloudWatch の OTLP エンドポイントへ直接送る                                  |
| CSP                                | Next.js の nonce はページの動的レンダリングが要り、キャッシュと両立しない。CloudFront のレスポンスヘッダーポリシーとハッシュで組めるか調べる                           |
| 保護ルートの置き場所               | blog-api に `/api/me/*` を足す想定。下の OAC の検証で Authorization が届かなければ、別の endpoint に分ける                                                             |

## 要検証

- CloudFront OAC（Web Function の IamAuth endpoint）で viewer の `Authorization: Bearer` が残るか（[移行検討の未検証事項](../2026-10-15-lambda-web-functions-survey/index.md#未検証事項)）。残らなければ、Bearer を受ける endpoint は mcp と同じく ApplicationManaged にする
- Better Auth の oauth-provider の refresh token が、使用済みの再提示でファミリーごと失効するか。ドキュメントにあるのは再送の猶予（replay window、既定 0 秒）だけなので、足りなければプラグインで補う
- Better Auth の MCP プラグインと oauthProvider の併用。MCP プラグインは oauthProvider の上に作られていて、同時に登録しないよう書かれている。iOS のクライアントを同じ認可サーバーに登録できるか
- Muse の Custom Connector が Better Auth の MCP プラグインで登録できるか（今は DCR で登録している。Better Auth は MCP では DCR を暗黙には有効にしない）
- Better Auth が出す Cookie をすべて `__Host-` にそろえられるか
- S3 Vectors のメタデータのフィルタで、タグの AND / OR 絞り込みとページングが [2026-07-18 の再設計](../2026-07-18-vector-search-pagination-redesign/index.md) と同じ結果になるか
- Ruri のコールドスタート（モデルの読み込み）が検索の初回にどれだけ乗るか
- `/.well-known/oauth-authorization-server/api/auth`（パス付き issuer のメタデータ）を CloudFront から apps/auth に届けられるか
- 経路 1 で、ASWebAuthenticationSession のログイン画面からパスキー（rpID `shuntaka.dev`）でログインできるか
- 経路 2 で、`.https(host:path:)` のコールバックに要る Associated Domains のサービスが `applinks` と `webcredentials` のどちらか。Apple のドキュメントは「アプリに関連付けたドメイン」としか書いていない
- 経路 2 で、`/ios/callback` への 302 をセッションが読み込まずに受け取るか。読み込むなら code がクエリで CloudFront のログに残るので、そのパスはログでクエリを落とす

## 実装フェーズ

後のフェーズが前のフェーズに依存する。Cognito は MCP を移すまで残す。

- [ ] Phase A: 構成図と方針の確定（この文書）
- [ ] Phase B: DSQL のスキーマ（`app`）とデータ移行、blog-api の Postgres 化と VPC の取り外し
- [ ] Phase C: 検索の載せ替え（Ruri の Lambda、S3 Vectors、全記事の再埋め込み）
- [ ] Phase D: moments・labs・web-todo・admin 画面の削除（Cognito はまだ残す）
- [ ] Phase E: tidb-proxy とログ分析のスタックを消す。自宅クラスタは最終ダンプを S3 に置いてから止める
- [ ] Phase F: apps/auth（Better Auth、`auth` スキーマ、パスキー / GitHub）と Web の refresh token
- [ ] Phase G: MCP の認可サーバーを Better Auth に移し、Cognito・DynamoDB・Secrets Manager を消す
- [ ] Phase H: iOS アプリ（ASWebAuthenticationSession + PKCE、Keychain）。経路 1 で始め、Apple Developer Program に入ったら Associated Domains を付けて経路 2 に移る
- [ ] Phase I: ドキュメントの更新（`CLAUDE.md`、`01_development.md`、`02_cluster.md` の扱い、構成図の drawio、tbls）。prd の残ったバケットとユーザープールを退避してから消す

## 作業ログ

### 2026-12-22

- 方針を決め、次期構成を整理した
- 検索は Ruri v3 を使う。DSQL は pgvector を含む拡張に対応していない（[Aurora DSQL でサポートされていない PostgreSQL 機能](https://docs.aws.amazon.com/ja_jp/aurora-dsql/latest/userguide/working-with-postgresql-compatibility-unsupported-features.html)）ので、ベクトルは S3 Vectors に置く
- モバイルは Swift（iOS のみ）。Better Auth のクライアント SDK は使えないので、標準の OAuth 2.1 + PKCE で繋ぐ

### 2026-12-25

- 個人のアプリで Apple Developer Program が要るかを確かめた。設計どおりの Universal Link の HTTPS コールバック、ネイティブのパスキー、App Attest は、どれも無料のアカウントでは使えない機能（Associated Domains、App Attest）に依存していた
- 確かめた資料は [Supported capabilities (iOS)](https://developer.apple.com/help/account/reference/supported-capabilities-ios)、[`ASWebAuthenticationSession.Callback.https(host:path:)`](<https://developer.apple.com/documentation/authenticationservices/aswebauthenticationsession/callback/https(host:path:)>)、[Compare memberships](https://developer.apple.com/support/compare-memberships/)、[Apple Developer Program](https://developer.apple.com/programs/)（年 99 ドル）。対応表はテキストでは取れなかったので、ブラウザで表を読んだ
- コールバックを 2 つの経路（無料 + カスタムスキーム、有料 + Universal Link）に分けて書き、移り方と加入時期の案を足した

# 環境構築

## 構成

![アーキテクチャ図](assets/architecture.drawio.png)

(dev-site-routing)=

### 開発環境の差分（shuntaka.me）

開発サイトでは CloudFront がキャッシュを参照する前に Basic 認証とアクセス先を確認する。本番の `shuntaka.dev` にはこの認証を適用しない。

![開発環境の CloudFront 認証と Web・API・GitHub Webhook の経路](assets/architecture-dev.drawio.png)

- 閲覧者は `viewer` でログインする。未認証のクローラーも同じ 401 を受け取る。CloudFront は Basic の `Authorization` をオリジンへ転送しない。
- Web サーバーの `web` は、公開記事 API の GET にだけ使える。
- 記事の画像（`/images/*`）も同じ認証の後ろで S3 から返し、ブラウザには保存させない（`Cache-Control: private, no-store`）。
- GitHub の例外は `Authorization` ヘッダーとクエリがない `POST /api/webhooks/github` に限る。CloudFront が署名ヘッダーの形式を確認し、blog-api がリクエスト本文の HMAC を検証する。

認証情報の生成と登録は [開発サイトの初回構築](dev-site-auth) を参照。

## 初回構築

### 公開サイト (CloudFront + Lambda Web Functions)

apps/web と blog-api は main stack の CloudFront（apex）から配信する。`/api/*` は blog-api、それ以外は apps/web の Lambda Web Function に振り分け、ブラウザからは同一オリジンで API を呼ぶ（CORS なし）。構成は `iac/aws/lib/api/site-construct.ts` と [Lambda Web Functions + CloudFront OAC への移行](../98_tasks/2026-10-15-lambda-web-functions-survey/index.md) を参照。

next build と blog-api の musl ビルド（cargo zigbuild）は main stack の synth 時に走る。CDK CLI は `--exclusively` を付けない `cdk deploy` / `cdk diff` で全スタックを bundling するため、main 以外を単体でデプロイするときは `--exclusively` を付ける（ローカルで cargo-zigbuild と zig が必要になるのは main を扱うときだけになる）。Event Function のイメージ（`apps/blog-api/event-function/Dockerfile`）は、このバイナリをコピーするだけで、Docker の中ではコンパイルしない。タグは Rust のソースと Dockerfile のハッシュで、変わらなければ作り直さない。ビルドに焼き込む値は GitHub Environments（dev / prd）の Environment variable で渡し、サイトと API の URL は CDK が fqdn から組み立てる。

| 変数名                              | 用途                         | prd                           | dev    |
| ----------------------------------- | ---------------------------- | ----------------------------- | ------ |
| `NEXT_PUBLIC_GOOGLE_TAG_MANAGER_ID` | GTM                          | `GTM-XXXXXXX`                 | （空） |
| `NEXT_PUBLIC_CLARITY_PROJECT_ID`    | Microsoft Clarity            | `xxxxxxxxxx`                  | （空） |
| `WEB_BUILD_API_URL`                 | next build 時の API の向き先 | （空 = `https://<fqdn>/api`） | （空） |

```bash
gh variable set NEXT_PUBLIC_GOOGLE_TAG_MANAGER_ID --env prd --body 'GTM-XXXXXXX'
gh variable set NEXT_PUBLIC_CLARITY_PROJECT_ID --env prd --body 'xxxxxxxxxx'
```

### リリース

リリースは [tagpr](https://github.com/Songmu/tagpr) のリリース PR マージで行う。main へのマージごとに tagpr（`.github/workflows/tagpr.yaml`）がリリース PR を自動作成・追従し、マージすると CalVer タグ（例: `2026.0711.0`、形式は `.tagpr` で定義）と GitHub Release が作られ、同一ワークフローの後続ジョブが prd CDK（公開サイトを含む）をデプロイする。main push では dev CDK（shuntaka.me）へ自動デプロイする。どちらも GitHub ホストの `ubuntu-26.04-arm` で走り、cargo と Next.js のキャッシュを `actions/cache` で持つ。

tagpr は GitHub App（下の「GitHub App (Utils)」）のトークンで、リリース PR の作成・更新、タグ、Release を扱う。`GITHUB_TOKEN` で push すると、リリース PR のチェック（CI、zizmor、verify-lockfile）が承認待ち（`action_required`）で止まり、必須のチェックが通らずマージできないため（2026-12-25 に切り替えた）。

GitHub 設定の「Allow GitHub Actions to create and approve pull requests」は、tagpr が `GITHUB_TOKEN` で PR を作っていたころに有効にしたもので、今の tagpr には要らない（`.github/infra.yaml` の `actions.can_approve_pull_requests: true` に対応。`gh infra apply` は ruleset の required status checks を消すため、この設定だけを gh api で変更する）。

```bash
gh api --method PUT repos/shuntaka9576/shuntaka-dev/actions/permissions/workflow \
  -f default_workflow_permissions=read \
  -F can_approve_pull_request_reviews=true
```

導入時はベースラインの CalVer タグを手動で打つ。バージョンタグが1つも無いと tagpr は全履歴からリリース PR 本文を生成し、GitHub の 65536 文字上限を超えて 422 で失敗する。

```bash
git tag <YYYY.0M0D.0 形式の当日タグ> origin/main
git push origin <当日タグ>
```

### GitHub App (Webhook)

記事リポジトリへのpushで自動的に記事を更新するためのGitHub App設定。

1. GitHub Settings → Developer settings → GitHub Apps → New GitHub App
2. 設定値:
   - **GitHub App name**: `shuntaka-blog-api`（任意）
   - **Webhook URL**: `https://<fqdn>/api/webhooks/github`（例: `https://shuntaka.dev/api/webhooks/github`）
   - **Webhook secret**: 任意の文字列を生成して設定（後でSSMに登録）
   - **Permissions**:
     - Repository permissions → Contents: Read-only
   - **Subscribe to events**: Push
3. 作成後、App IDを控える
4. Private keyを生成してダウンロード
5. Webhook secretを控える（SSM登録用）

### AWS

SSM Parameter Storeの登録

GitHub App秘密鍵を登録

```bash
export STAGE_NAME=""
aws ssm put-parameter \
  --name "/${STAGE_NAME}/shuntaka/github-app/private-key" \
  --type "SecureString" \
  --value "$(cat path/to/private-key.pem)"
```

GitHub Webhook Secretを登録（署名検証用）

```bash
export STAGE_NAME=""
export WEBHOOK_SECRET=$(openssl rand -hex 32)

aws ssm put-parameter \
  --name "/${STAGE_NAME}/shuntaka/github-webhook/secret" \
  --type "SecureString" \
  --value "${WEBHOOK_SECRET}"

# GitHub App設定画面で同じ値を設定
echo "GitHub Appに設定するSecret: ${WEBHOOK_SECRET}"
```

Cloudinaryの設定（OGP画像生成用）

1. [Cloudinary](https://cloudinary.com/)でアカウント作成
2. Dashboard から Cloud name, API Key, API Secret を取得
3. SSM Parameter Storeに登録

```bash
export STAGE_NAME=""
aws ssm put-parameter \
  --name "/${STAGE_NAME}/shuntaka/cloudinary/api-secret" \
  --type "SecureString" \
  --value "your-api-secret"
```

OIDCプロバイダーの作成。アカウントに1つのみ作成（初回のみ）。

```bash
export STAGE_NAME=""
# stageNameはこのスタックでは使用しないが、getConfig()の実行に必要
bunx dotenv -- cdk deploy \
  -c stageName=${STAGE_NAME} \
  st-oidc-provider \
  --require-approval never
```

CloudWatch Transaction Search の有効化。アカウントに1つのみ作成（初回のみ）。blog-api が X-Ray の OTLP エンドポイントへトレースを送るのに要る（無効だと 400 で拒否される）

```bash
export STAGE_NAME=""
# stageNameはこのスタックでは使用しないが、getConfig()の実行に必要
bunx dotenv -- cdk deploy \
  -c stageName=${STAGE_NAME} \
  st-transaction-search \
  --require-approval never
```

GitHub Actions用のデプロイロールの作成。deploy role は CI のデプロイ対象に含まれないため、`deploy-role-stack.ts` に権限を追加したときもこの手順で dev / prd の両方へ手動反映する（CI は CDK bootstrap ロールを assume せず、このロールの権限で直接 CloudFormation を実行する）

```bash
export STAGE_NAME=""
bunx dotenv -- cdk deploy \
  -c stageName=${STAGE_NAME} \
  ${STAGE_NAME:0:1}-st-deploy-role \
  --require-approval never
```

ホストゾーンの作成

```bash
export STAGE_NAME=""
export CDK_DEFAULT_ACCOUNT=$(aws sts get-caller-identity --query "Account" --output text)
bunx dotenv -- cdk deploy \
  -c stageName=${STAGE_NAME} \
  ${STAGE_NAME:0:1}-st-global-dns \
  --require-approval never
```

Route53にNSレコードを登録

AWSのRoute53からホストゾーンのNSレコードを確認し、ムームードメインのコンソール画面のNSレコードを変更

証明書の作成。証明書を使うのは CloudFront だけで、us-east-1 に `<fqdn>` + `*.<fqdn>` のワイルドカード 1 枚を置く（apex・images で共用）。DNS 検証レコードは Route53 に自動で作られる。main stack の依存先でもあるため、main のデプロイでも先に適用される。

```bash
export STAGE_NAME=""
bunx dotenv -- cdk deploy \
  -c stageName=${STAGE_NAME} \
  ${STAGE_NAME:0:1}-st-virginia-cert \
  --require-approval never
```

GitHub ActionsにEnvironmentを登録

`gh`コマンドで環境変数を設定（実際のシークレットはSSM Parameter Storeに格納）。apps/web のビルドに焼き込む値は [公開サイト](#公開サイト-cloudfront--lambda-web-functions) を参照。

```bash
# 設定値（環境に応じて変更）
export STAGE_NAME=""
export AWS_ACCOUNT_ID=$(aws sts get-caller-identity --query "Account" --output text)
export GH_APP_ID=123456
export CLOUDINARY_CLOUD_NAME=your-cloud-name
export CLOUDINARY_API_KEY=123456789012345

# GitHub Environmentの作成（初回のみ）
gh api --method PUT repos/shuntaka9576/shuntaka-dev/environments/${STAGE_NAME}

# GitHub Actions 用（CDKデプロイで使用）
gh secret set AWS_ACCOUNT_ID --env ${STAGE_NAME} --body "${AWS_ACCOUNT_ID}"

# Lambda 環境変数用（CDK経由でLambdaに設定）
gh secret set GH_APP_ID --env ${STAGE_NAME} --body "${GH_APP_ID}"
gh variable set GH_APP_SECRET_PEM_KEY_NAME --env ${STAGE_NAME} --body "/${STAGE_NAME}/shuntaka/github-app/private-key"
gh variable set GH_WEBHOOK_SECRET_KEY_NAME --env ${STAGE_NAME} --body "/${STAGE_NAME}/shuntaka/github-webhook/secret"
gh secret set CLOUDINARY_CLOUD_NAME --env ${STAGE_NAME} --body "${CLOUDINARY_CLOUD_NAME}"
gh secret set CLOUDINARY_API_KEY --env ${STAGE_NAME} --body "${CLOUDINARY_API_KEY}"
gh variable set CLOUDINARY_API_SECRET_KEY_NAME --env ${STAGE_NAME} --body "/${STAGE_NAME}/shuntaka/cloudinary/api-secret"
```

(dev-site-auth)=

#### 開発サイトの Basic 認証（dev のみ）

GitHub Actions の Deploy で `dev` の `main`、`all` を選ぶと、先に CDK の `d-st-site-auth` スタックが適用される。開発サイトの認証情報を手作業で登録する必要はない。本番にはこのスタックを作らない。

![開発環境の認証情報を CDK で初期化する流れ](assets/architecture-dev-init.drawio.png)

初回に Secrets Manager が2用途のパスワードを生成する。専用 Lambda が照合用ハッシュを非公開の S3 に書き、CloudFront がストア `d-st-site-auth` の作成時に `basic-v1` として取り込む。ファイルの有効期限は1日。青い点線は SSM 経由で参照するストアの ARN を示す。[通常のアクセス時](dev-site-routing)は CloudFront がストア内のハッシュと照合する。

手元で初回構築する場合だけ、`iac/aws` で次を実行してからメインスタックをデプロイする。Web のビルドが CDK の synth 時点で開発用のパスワードを読むため、初回は別の CDK 呼び出しで先に作成する。

```bash
bunx dotenv -- cdk deploy d-st-site-auth --exclusively -c stageName=dev
```

- **閲覧用の ID とパスワード**は東京リージョンの Secrets Manager で `/dev/shuntaka/site-auth/viewer` を開いて確認する。`web` はサーバー専用。
- 通常の再デプロイではパスワードを再生成しない。[初期データの取り込み](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/kvs-with-functions-create.html)はストア作成時だけなので、パスワード単独の変更は認証エラーになる。更新時はストアのハッシュと利用側の切り替えも必要。

#### メインスタックのデプロイ

```bash
export STAGE_NAME=""
bunx dotenv -- cdk deploy \
  -c stageName=${STAGE_NAME} \
  ${STAGE_NAME:0:1}-st-main \
  --require-approval never
```

apex の A / AAAA レコードは main stack が CloudFront への alias として作る。GitHub App の Webhook URL は `https://<fqdn>/api/webhooks/github` に向ける。

DB セットアップ（Aurora DSQL）。クラスタは main stack が作る。スキーマ（`app`）を作り、blog-api の 2 つの関数の実行ロールを DB ロール `blog_api` に対応付ける。スキーマとロールの詳細は [データベース](03_database.md)、TiDB のダンプからの移行は [TiDB → DSQL 移行](../98_tasks/2026-12-26-tidb-to-dsql-migration/index.md) を参照。

```bash
export STAGE_NAME=""
export PREFIX=${STAGE_NAME:0:1}
export DSQL_CLUSTER_ENDPOINT=$(aws ssm get-parameter \
  --name "/${STAGE_NAME}/shuntaka/dsql/cluster-endpoint" \
  --query "Parameter.Value" --output text)

role_arn() {
  local name=$(aws cloudformation describe-stack-resources --stack-name "${PREFIX}-st-main" \
    --query "StackResources[?ResourceType=='AWS::IAM::Role' && starts_with(LogicalResourceId, '$1')].PhysicalResourceId" \
    --output text)
  aws iam get-role --role-name "$name" --query Role.Arn --output text
}

cd tools/dsql-cli
bun run migrate --endpoint $DSQL_CLUSTER_ENDPOINT
bun run grant --endpoint $DSQL_CLUSTER_ENDPOINT \
  --iam-role-arn "$(role_arn BlogAPIWebApiLambdaServiceRole)" \
  --iam-role-arn "$(role_arn BlogAPIWebFunctionExecutionRole)"
```

実行ロールを作り直したとき（スタックの作り直しなど）は、`grant` を流し直す。対応付けは IAM ロールの中の ID に結び付くため、同じ名前で作り直しても古い対応付けは効かない。

users テーブルに installation_id を登録する。GitHub App をリポジトリにインストールしたあと、[psql接続（DSQL）](#psql接続dsql) で繋いで実行する。

```sql
-- installation_idの確認方法:
-- GitHub App設定画面 → Install App → インストール済みリポジトリをクリック
-- URLの末尾の数字がinstallation_id (例: /installations/12345678)

UPDATE app.users
SET github_installation_id = 12345678
WHERE name = 'shuntaka';
```

### GitHub App (Utils)

Renovate のワークフロー（`renovate-apm-update.yaml` / `renovate-cargo-update.yaml`）が lockfile 同期コミットを push したときと、tagpr（`tagpr.yaml`）がリリース PR を作成・更新したときに、後続のチェック（CI / zizmor）がそのまま走るよう、`GITHUB_TOKEN` ではなく App トークンで push するための GitHub App。

1. GitHub Settings → Developer settings → GitHub Apps → New GitHub App
2. 設定値:
   - GitHub App name: `shuntaka-dev-utils`（任意）
   - Webhook: Active のチェックを外す
   - Repository permissions → Contents: Read and write
   - Repository permissions → Pull requests: Read and write（tagpr のリリース PR のため）
3. 作成後、App ID を控える
4. Private key を生成してダウンロード
5. `shuntaka9576/shuntaka-dev` にインストール

リポジトリの Variables / Secrets に登録。

```bash
gh variable set SHUNTAKA_DEV_UTILS_APP_ID --body "<App ID>"
gh secret set SHUNTAKA_DEV_UTILS_PRIVATE_KEY < path/to/private-key.pem
```

### ライブラリ更新

依存関係の自動アップデートPRを作成するためのRenovateを利用。以下の設定で導入が可能。

1. https://github.com/apps/renovate にアクセス
2. 「Install」をクリック
3. 対象リポジトリ（shuntaka9576/shuntaka-dev）を選択してインストール
4. リポジトリルートの `renovate.json` が自動で読み込まれる

### GitHub Actions

zizmorをGitHub Code Scanningに連携し、GitHub Actionsのセキュリティリスクに対する静的解析を行っている。[こちら](https://dev.classmethod.jp/articles/shuntaka-zizmor-sarif-code-scanning/)の手順で導入。[gh-infra](https://github.com/shuntaka9576/shuntaka-dev/blob/main/.github/infra.yaml)側にも設定あり。

## 開発

### 開発サーバーの起動

```bash
# 依存関係のインストール
bun install

# AWS資格情報の取得が必要（SSO のプロファイルはログインしてから指定する）
# blog-api は既定で dev の Aurora DSQL に admin で接続する
# (apps/blog-api/Makefile.toml が SSM からエンドポイントを読む)
export AWS_PROFILE=<プロファイル名>

# dev server起動（Next.js + Rust API + Sphinx）
bun run dev
```

別の DB に向けたい場合は、DSQL のエンドポイントを外から渡すか、`DSQL_CLUSTER_ENDPOINT` を空にして PostgreSQL の `DATABASE_URL` を渡す。TiDB 時代の `mysql://` の `DATABASE_URL` は受け付けない。

```bash
DSQL_CLUSTER_ENDPOINT= DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres bun run dev
```

### 管理画面（/admin）を手元で動かす

`/admin` は `NEXT_PUBLIC_ADMIN_ENABLED=1` のときだけ出す（無ければ prd と同じく 404）。`apps/web/.env.local` に書くか起動のコマンドに付け、next dev を起動し直す（`NEXT_PUBLIC_` は起動のときに読む）。ログイン（apps/auth）は `apps/auth/.env.local` を読んで `AUTH_PORT`（既定 43006）で動き、next dev が `/api/auth/*` をそこへ渡す。`.env.local` が無ければ apps/auth は起動しない。設計と dev へ出す手順は [/admin の管理画面](../98_tasks/2026-12-29-admin-article-sync/index.md)。

```bash
# apps/auth/.env.local（コミットしない）に SITE_URL、BETTER_AUTH_SECRET、GITHUB_CLIENT_ID、GITHUB_CLIENT_SECRET、
# ALLOWED_GITHUB_IDS、DATABASE_URL（auth スキーマを migrate した PostgreSQL）、CDN_COOKIE_KEY_PAIR_ID、CDN_COOKIE_PRIVATE_KEY を置く。
# GitHub でログインするなら、callback を http://localhost:43000/api/auth/callback/github にした OAuth App を別に作る
(cd apps/auth && bun run dev)
# apps/auth が居なければ、ログイン画面に「ログインのサーバーに繋がりません」と出る

# blog-api は /api/admin/* の署名付き Cookie を公開鍵で確かめる（無ければ admin の API は 503）。
# /materials/* は、S3 のバケットと同じ並びのフォルダを返すサーバーを置いたときだけ MATERIALS_URL で渡す
NEXT_PUBLIC_ADMIN_ENABLED=1 ADMIN_COOKIE_PUBLIC_KEY=<公開鍵の PEM> \
  MATERIALS_URL=http://127.0.0.1:43007/materials bun run dev
```

### Agents SKillsの設定

[microsoft/apm](https://github.com/microsoft/apm) で管理。AIコーディングエージェントはClaude Codeを利用するものとする。

初回セットアップ（macOS）

```bash
brew install apm
apm install -t claude
```

取り込み（依存追加・clone 直後・lockfile 更新後）

```bash
apm install -t claude
```

追加

```bash
apm install <owner>/<repo>/skills/<path>/<name> -t claude
```

更新（upstream の最新を取り込み、lockfile を更新）

```bash
apm install --update -t claude
```

削除

```bash
apm uninstall <package> -t claude
```

完全リセット（apm.yml のパス書き換えが反映されないときに使う。apm は `apm_modules/` をローカル展開先として保持し、ここに旧構造のスナップショットが残っていると新パスを書いても `(cached)` 表示でそのまま再利用されるため、apm_modules と lockfile を消してから入れ直す）

```bash
rm -rf apm_modules apm.lock.yaml
apm install -t claude
```

新しい `apm.lock.yaml` の `virtual_path` が apm.yml と同じパスになっていることを確認する。

```bash
grep virtual_path apm.lock.yaml
```

Renovate APM Update PR のマージ前は zizmor を手動トリガーする。`renovate-apm-update.yaml` の lockfile 同期コミットが `[skip ci]` 付きで push されるため、最新コミットの zizmor が走らずブランチ保護でブロックされる（背景は [Renovate APM Update CI ループの調査](../97_survey/2026-05-27-renovate-apm-update-ci-loop/index.md)）。

```bash
gh workflow run zizmor.yaml --ref <PRブランチ名>
```

### GitHub設定変更作業

[babarot/gh-infra](https://github.com/babarot/gh-infra)でリポジトリ設定（visibility, labels, features, merge_strategy, security, rulesets, actions）を [`.github/infra.yaml`](https://github.com/shuntaka9576/shuntaka-dev/blob/main/.github/infra.yaml) で宣言的に管理。CI連携はせず手動運用。

差分確認

```bash
gh infra plan .github/infra.yaml
```

適用

```bash
gh infra apply .github/infra.yaml --auto-approve
```

GitHub の現状をマニフェストに再取り込み

```bash
gh infra import shuntaka9576/shuntaka-dev > .github/infra.yaml
```

### シークレット漏洩対策

Claude Code 経由のシークレット漏洩を `.claude/settings.json` の env scrub と UserPromptSubmit hook、`lefthook.yaml` の pre-commit (secretlint + gitleaks)、PreToolUse Bash hook (`block-noverify.ts`) による `--no-verify` バイパス拒否の4層で防ぐ。設計の詳細は CLAUDE.md の Security セクション参照。

gitleaks のバイナリインストール（初回のみ）。

```bash
brew install gitleaks
```

### bare clone環境でworktree開発をする場合(任意)

本リポジトリはbare clone + git worktree構成で管理している。worktreeの管理には[Worktrunk](https://worktrunk.dev)を使用する。

```
shuntaka-dev/          # bare clone
├── .bare/             # git bare repository
├── .envrc             # 全 app 共通の環境変数（秘匿情報含む、gitignore 対象）
├── main/              # メインworktree（mainブランチ）
├── feature-foo/       # 作業worktree（wt switchで自動作成）
└── fix-bar/           # 作業worktree
```

bare clone 直下の `.envrc` に全 app（blog-api / iac / web）で使う env を集約し、worktree 側の `.envrc` は `source_up` で継承する。app ごとの用途はコメントで明記する。ポート依存の値だけ worktree の `.env.local`（wt.toml が生成）で上書きされる。

bare clone 直下で以下を実行して初期化する。プレースホルダは実値に差し替える。

```bash
cat > .envrc <<'EOF'
# blog-api (Lambda) + iac/aws (CDK)
export GH_APP_ID=123456
export GH_APP_SECRET_PEM_KEY_NAME=/dev/shuntaka/github-app/private-key
export GH_WEBHOOK_SECRET_KEY_NAME=/dev/shuntaka/github-webhook/secret
export CLOUDINARY_CLOUD_NAME=your-cloud-name
export CLOUDINARY_API_KEY=123456789012345
export CLOUDINARY_API_SECRET_KEY_NAME=/dev/shuntaka/cloudinary/api-secret

# apps/web (main worktree のフォールバック。worktree では .env.local が上書き)
# API_URL はサーバー側 fetch と next dev の /api rewrites の向き先 (ブラウザは同一オリジンの /api を呼ぶ)
export NEXT_PUBLIC_SITE_URL=http://localhost:43000
export API_URL=http://localhost:43003
EOF

direnv allow .
```

bare clone環境では`core.hooksPath`が不正なパスを指している場合がある。lefthookがworktreeで動作しない場合は以下を実行する（リポジトリに対して一度だけ）。

```bash
git config --local --unset core.hooksPath
```

mainワークツリーはWorktrunkのpre-startフックの対象外のため、初回のみ手動で`.env.local`を作成する。`.envrc`はcommit済みなのでそのまま使える。

```bash
cat > .env.local <<'EOF'
WEB_PORT=43000
API_PORT=43003
NEXT_PUBLIC_SITE_URL=http://localhost:43000
API_URL=http://localhost:43003
PORT=43003
DOCS_PORT=43004
STORYBOOK_PORT=43005
AUTH_PORT=43006
EOF

direnv allow .
```

ポートマッピングに関して、複数worktreeのdev serverを同時に起動できるよう、worktreeごとにポートが自動割り当てされる。`.config/wt.toml`のpre-startフックにより、`wt switch --create`時に`.env.local`と`.envrc`が自動生成される。main の既定は 4300x 帯に揃えて衝突を避けている。

| 変数                   | 内容                             | main（既定）             |
| ---------------------- | -------------------------------- | ------------------------ |
| `WEB_PORT`             | Next.js devサーバーポート        | 43000                    |
| `API_PORT` / `PORT`    | Rust APIポート                   | 43003                    |
| `DOCS_PORT`            | Sphinxドキュメントポート         | 43004                    |
| `STORYBOOK_PORT`       | Storybook devポート              | 43005                    |
| `AUTH_PORT`            | apps/auth（/admin のログイン）   | 43006                    |
| `NEXT_PUBLIC_SITE_URL` | フロントエンドURL                | `http://localhost:43000` |
| `API_URL`              | API URL（サーバー側 / rewrites） | `http://localhost:43003` |

新規worktreeではブランチ名から10000-19999の範囲でポートがサービスごとに決定的に生成される。同じブランチ名なら常に同じポートになる（連番ではない）。現worktreeに割り当てられたポートは `bun run port` で確認できる。

```bash
bun run port
# web         http://localhost:17265
# api         http://localhost:14261
# docs        http://localhost:18224
# storybook   http://localhost:12372
# auth        http://localhost:15530
```

ブランチ作業は、`wt switch --create`で新しいworktreeを作成する。pre-startフックにより`.env.local`（ポート設定）、`.envrc`、依存関係のインストールが自動で行われる。

```bash
# worktree作成＆切り替え
wt switch --create feature/new-thing

# dev server起動
bun run dev
```

初回のみフック承認が求められるので`y`で承認する。承認は`~/.config/worktrunk/approvals.toml`に保存され、次回以降は自動実行される。

```
▲ shuntaka-dev needs approval to execute 4 commands:
○ pre-start env: ...
○ pre-start envrc: ...
○ pre-start copy: ...
○ pre-start install: ...

❯ Allow and remember? [y/N] y
```

その他の操作。

```bash
# 既存worktreeに切り替え
wt switch main

# worktree一覧（URLも表示）
wt list

# worktreeの削除
wt remove feature/new-thing

# mainブランチへマージ＆削除
wt merge
```

## 運用コマンド

### psql接続（DSQL）

admin の認証トークンで接続する。表は `app` スキーマにある。

```bash
export STAGE_NAME=""

HOST=$(aws ssm get-parameter \
  --name "/${STAGE_NAME}/shuntaka/dsql/cluster-endpoint" \
  --query "Parameter.Value" --output text)

TOKEN=$(aws dsql generate-db-connect-admin-auth-token \
  --hostname "$HOST" \
  --region ap-northeast-1)

PGPASSWORD="$TOKEN" PGSSLMODE=require PGOPTIONS='-c search_path=app' psql \
  --dbname postgres \
  --username admin \
  --host "$HOST" \
  --port 5432
```

### dsql-cli

スキーマ、ロール、データ移行を扱う。`--endpoint` には DSQL のエンドポイントか、PostgreSQL の URL（`postgresql://...`）を渡す。DSQL へは admin で接続する。

```bash
cd tools/dsql-cli

export STAGE_NAME=""
export DSQL_CLUSTER_ENDPOINT=$(aws ssm get-parameter \
  --name "/${STAGE_NAME}/shuntaka/dsql/cluster-endpoint" \
  --query "Parameter.Value" --output text)

# dsl/ の DDL を番号順に流す（IF NOT EXISTS なので流し直せる。インデックスは ASYNC の完了まで待つ）
bun run migrate --endpoint $DSQL_CLUSTER_ENDPOINT

# app スキーマの表を消す（既定は消す対象を出すだけ。--yes で消す）
bun run drop --endpoint $DSQL_CLUSTER_ENDPOINT
bun run drop --endpoint $DSQL_CLUSTER_ENDPOINT --yes

# 旧 TiDB の mysqldump（s3://p-st-lab-assets/backup/tidb/20261225/）を空の表に入れ、tag_article_counts を集計し直し、行数を照合する
bun run import-mysqldump --endpoint $DSQL_CLUSTER_ENDPOINT --dump ../../backup/tidb-20261225/blog_dev-20261225-150635.sql

# DB ロール blog_api を作って app の DML を与え、IAM ロールに対応付ける（流し直せる）
bun run grant --endpoint $DSQL_CLUSTER_ENDPOINT --iam-role-arn <arn> --iam-role-arn <arn>

# apps/auth の DB ロール auth_app には auth スキーマだけを与える（admin を有効にしたステージ）
bun run grant --endpoint $DSQL_CLUSTER_ENDPOINT --role auth_app --schema auth --iam-role-arn <arn>

bun run test
```

### markdown-wasm

`apps/blog-api/markdown` crate を wasm-pack でビルドした成果物（`pkg/`）と、TS 向けのローダー・2 パスフェッチヘルパを集約した共有 workspace パッケージ。content-html-backfill はここを参照するため、リポジトリ内の wasm 成果物とビルド定義はこの 1 ヶ所だけになる。

`pkg/` は release ビルドをコミットしてあり、利用側はビルド不要。markdown crate を変更したときだけ再ビルドして差分をコミットする（`rustup target add wasm32-unknown-unknown` 済みが前提。wasm-pack が生成する `pkg/.gitignore` は build:wasm 内で削除される）。

```bash
cd packages/markdown-wasm
bun run build:wasm
git add pkg
```

テストは同一スイートをコミット済み `pkg/` と CI で都度 dev ビルドする `.pkg-fresh/` の両方に対して実行する（CI の `turbo test` でも実行）。wasm バイナリはビルドマシンの絶対パスを含みバイト比較で鮮度検証ができないため、挙動の一致で担保する。crate の挙動を変えたらテストも更新し、古い `pkg/` のままだとコミット済み pkg 側のテストが落ちて再ビルドが強制される。

```bash
cd packages/markdown-wasm
bun run test
```

### content-html-backfill

`articles.content_html` を blog-api と同じ変換ロジック（markdown-wasm 経由）で生成して埋め戻す。UPDATE は `content_html` カラムのみで、`updated_at` は変更しない（DSQL にはトリガーが無い）（webhook 再実行での埋め戻しは upsert が `updated_at` を更新してしまうため使わない）。

content_html が NULL の記事だけ埋め戻す。DSQL へは admin の認証トークンで繋ぐ（`--endpoint` に PostgreSQL の URL を渡すとローカルの PostgreSQL に繋ぐ）

```bash
cd tools/content-html-backfill

export STAGE_NAME=""
export DSQL_CLUSTER_ENDPOINT=$(aws ssm get-parameter \
  --name "/${STAGE_NAME}/shuntaka/dsql/cluster-endpoint" \
  --query "Parameter.Value" --output text)

bun run backfill -- --endpoint $DSQL_CLUSTER_ENDPOINT
```

全記事を再生成する場合は `--all`、特定記事だけなら `--slug <slug>` を付ける。リンクカード・GitHub 埋め込みの外部フェッチは記事ごとに URL を列挙してから並列 fetch し、失敗した URL は変換せず元のまま残す（API 側と同じフォールバック挙動）。生成結果が保存済み `content_html` と同一の記事は UPDATE 自体をスキップする。

本番実行前の事前確認（UPDATE せず、保存済み content_html との差分を新規/一致/差分ありで表示。`--out-dir` で生成 HTML を `<slug>.html` として書き出してブラウザ等で確認できる）

```bash
bun run backfill -- --endpoint $DSQL_CLUSTER_ENDPOINT --all --dry-run --out-dir ./out
```

### 記事の OGP と X のカード

既定は大きいカード（`summary_large_image`）。`misc` を含め、タグでは切り替えない。小さいカード（`summary`）にする記事だけ Markdown の frontmatter に `small_ogp: true` を指定する。

```yaml
---
title: 近況
publish: true
small_ogp: true
---
```

`small_ogp` を省略するか `false` にすると、大きいカードに戻る。`thumbnail` があればどちらのサイズでもその画像を使う。未指定のときは大きいカードに記事名入りの画像、小さいカードにサイト共通の正方形の画像を使う。

自動生成画像は [C3 の台紙](https://www.figma.com/design/ud26uNsyQzfHhpJzJIPDQ1/shuntaka.dev?node-id=1798-112)（1200×630、内側の角丸 26px）を使う。Cloudinary の公開 ID は `blog/og/ogp-c3-20261229` で、`OGP_PUBLIC_ID` で変更できる。API が文字幅と助詞・単語の境界を基に最大 3 行に改行し、中央の 992×324px に収める。全角約 60 文字を超える場合は画像内だけ末尾を省略する。

タイトルの絵文字は、[Cloudinary の画像レイヤー](https://cloudinary.com/documentation/fetch_remote_images#fetching_remote_images_for_overlays_and_underlays)で Google の Noto Emoji を合成する。絵文字ごとの事前アップロードは不要。国旗や肌色付きの絵文字、👩‍💻 のような組み合わせも 1 個として改行を決める。配信 URL の長さを抑えるため、自動生成画像に載せる絵文字は先頭から 8 個までとする。記事名と `og:title` には元の文字列を使う。

画像の生成には [Google が配信する絵文字](https://fonts.gstatic.com/s/e/notoemoji/latest/metadata.json) の PNG を使う。API からの外部通信は増えない。Cloudinary が画像を取得できないと OGP 全体の生成に失敗する場合がある。必要に応じて `thumbnail` で画像を指定できる。

### 記事本文の Mermaid

公開ブログでは、言語を `mermaid` としたコードブロックを図として表示する。

````markdown
```mermaid
flowchart LR
  A[記事を書く] --> B[保存する] --> C[公開する]
```
````

Markdown 変換が出力する `pre[lang="mermaid"]` を Web 側で検出し、Mermaid を遅延読み込みする。ライト / ダークモードに追従し、図は本文の幅に合わせて縮小表示する。クリック（キーボードでは Enter / Space）で拡大し、閉じるボタンまたは Escape で戻れる。描画に失敗した場合は元のコードを表示する。既存記事もこの HTML 形式なら再保存は不要。図内の HTML やクリック処理は Mermaid の `strict` モードで制限する。

Storybook の `Components/ArticleContent` で表示を確認できる。ローカルプレビュー（shuntaka コマンド）でも同じ描画処理で図を表示する。

### shuntaka-cli (shuntaka コマンド)

ブログと同じ変換ロジック（`apps/blog-api/markdown` crate をネイティブのまま呼ぶ）で記事をローカルプレビューする Rust 製の CLI。記事ディレクトリを監視し、ファイルを保存するたびにブラウザの表示を更新する。frontmatter の `title` を本番と同じスタイルで本文の上に表示し、本文だけを Markdown として変換する。タイトルが空のときは見出し領域を表示しない。リンクカード・GitHub 埋め込みは URL 単位でキャッシュし、未取得の URL はいったん元の URL のまま表示して、裏で取得できたら描画し直す（描画が外部フェッチを待たない）。スタイルは `apps/web/src/app/globals.css` を本番と同じ PostCSS 設定（`apps/web/postcss.config.mjs` の `@tailwindcss/postcss`）でコンパイルして配信するため、Tailwind の theme と preflight も本番と同じになる。レイアウトも本番と同じ `article-body` レイアウト（コンテナ幅 1200px + 右サイドバー目次）で表示する。目次は `TableOfContents.tsx` を移植したもので、スクロール追従と 1024px 以下のモーダル目次も本番と同じ挙動になる。

プレビュー画面は左に記事一覧サイドバー、右上に pc / mobile のビューポート切り替えを持つ。記事一覧は記事ディレクトリの `*.md` を frontmatter の title 付きで列挙し、更新日・作成日・ファイル名でソートできる。日付は git のコミット日時（更新 = 最終コミット、作成 = 初回コミット）で、未コミットのファイルだけファイルの日時になる。一覧をクリックするとプレビューするファイルが切り替わる。mobile 表示は iframe の幅を 390px に切り替えるため、media query も本番同様に効く。Mermaid は本番と共通の描画処理で図にする（図を含む記事では Mermaid 12.3.0 を jsDelivr から読み込むためネットワーク接続が必要）。

開発中はリポジトリから `~/.cargo/bin` に入れる。ビルド時に `tools/shuntaka-cli/scripts/compile-globals-css.mjs` を bun で実行して globals.css をコンパイルするため、先にリポジトリのルートで `bun install` しておく

```bash
bun install
cargo install --path tools/shuntaka-cli
```

リリースのたびに tagpr ワークフローの `release-shuntaka-cli` ジョブが macOS (arm64) 向けにビルドし、`shuntaka-aarch64-apple-darwin.tar.gz` を GitHub Release に添付する。dotfiles は nvfetcher で最新リリースのこのファイルを取るため、手元で Rust をコンパイルしない（ブラウザ用のファイルはバイナリに埋め込むため、実行時にチェックアウトも要らない）。リリース直後の数分は添付が終わっていないことがある

```toml
[shuntaka]
src.github = "shuntaka9576/shuntaka-dev"
fetch.url = "https://github.com/shuntaka9576/shuntaka-dev/releases/download/$ver/shuntaka-aarch64-apple-darwin.tar.gz"
```

使い方。一覧の初期表示はファイル名の降順。ディレクトリを渡すと一覧の先頭の記事を開き、ファイルを渡すと指定した記事を開く。終了は Ctrl-C

```bash
shuntaka path/to/article.md
shuntaka path/to/articles/
```

記事の画像は、記事のディレクトリの隣の `images/`（`shuntaka-dev/articles` なら `shuntaka-dev/images`）を `/images/` で返す。本番の `https://<fqdn>/images/` と同じパスなので、記事に `![説明](/images/<slug>/foo.png)` と書けば、プレビューでも公開後もそのまま表示される（公開の仕組みは [運用手順](04_operations.md) の「記事の画像」）。本番が置かない拡張子は 404 にし、10 MiB を超える画像は公開されない旨をログに出す。画像を同じ名前で差し替えると表示も更新する（起動後に作った `images/` は監視しないので、作ったら起動し直す）。

オプションは `--port`（既定 0 = 空いているポート）、`--no-open`（ブラウザを開かない）、`--articles-dir`（記事一覧の対象。既定はプレビューするファイルと同じディレクトリ）、`--images-dir`（`/images/` で返すディレクトリ。既定は記事一覧のディレクトリの隣の `images`）、`--root`（shuntaka-dev のチェックアウト。環境変数 `SHUNTAKA_DEV_ROOT` でも可）。`--root` を付けると globals.css と `tools/shuntaka-cli/static/` を毎回チェックアウトから読むため、CSS を編集しながら見た目を確かめられる。globals.css は、それ自体か `postcss.config.mjs`・`bun.lock` などコンパイルの入力が更新されたときだけ bun でコンパイルし直す（約 0.3 秒。チェックアウトで `bun install` 済みであること。失敗したらバイナリに埋め込んだ CSS を返す）。apps/web の TSX で使う Tailwind のクラスを変えたときは起動し直す。mermaid-renderer.js はビルド時に作るので再ビルドが要る。

```bash
shuntaka --root ~/repos/github.com/shuntaka9576/shuntaka-dev path/to/article.md
```

記事の公開日時・更新日時やサイト共通のヘッダーは表示しない。X ポスト埋め込みは X のウィジェット（widgets.js）を読み込まないため、プレースホルダのまま表示される。

テスト（CI の `turbo test` / `turbo lint` でも実行される）

```bash
cd tools/shuntaka-cli
cargo test
cargo clippy --all-targets -- -D warnings
```

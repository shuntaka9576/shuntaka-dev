# TiDB → Aurora DSQL 移行（Phase E）

blog-api の DB を自宅クラスタの TiDB から Aurora DSQL へ移し、Lambda を VPC から出した。[次期構成](../2026-12-22-next-architecture/index.md)の Phase E にあたる。DSQL の使い方は [データベース](../../01_開発ドキュメント/03_database.md) にまとめた。

## 方針

- データは 2026-12-25 に取った TiDB の mysqldump（`s3://p-st-lab-assets/backup/tidb/20261225/`）から入れる。DSQL に残っていた旧構成のデータ（2026-01 時点の 118 記事）は消して入れ直す
- 移すのは `users` / `tags` / `articles` / `articles_tags`。`tag_article_counts` は投入後に集計し直す。ID（UUID）と時刻（UTC）はそのまま写す
- Lambda の実行ロールは作り直さない。今あるロールを先に DB ロール `blog_api` へ対応付けてから CDK をデプロイし、権限（`dsql:DbConnect`）とコードを同じデプロイで切り替える
- 移行の前後で、記事数、サイトマップの URL の集合、各ページの canonical と noindex を比べる。記事 API が 404 を返すと記事ページはソフト 404（200 + noindex）になり、HTTP の状態だけでは欠けた記事に気づけない

## 変えたもの

| 対象                          | 変更                                                                                                                                                                                                                                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tools/dsql-cli/dsl/`         | `app` スキーマの DDL（01〜07）。インデックスは `CREATE INDEX ASYNC`                                                                                                                                                                                                                         |
| `tools/dsql-cli`              | `migrate`（job の完了待ち）、`drop`、`import-mysqldump`、`grant` を足した                                                                                                                                                                                                                   |
| blog-api                      | sqlx を MySQL から PostgreSQL へ。`aurora-dsql-sqlx-connector` で IAM 認証し、接続時に `search_path=app`。SQL を PostgreSQL に書き換え（`$n`、`= ANY`、`string_agg`、`NULLS LAST`）、記事の取り込みは `40001` を 3 回までやり直す。`MAX_EXECUTION_TIME` はアプリ側の 8 秒の打ち切りに替えた |
| blog-api の設定               | `DSQL_CLUSTER_ENDPOINT` と `DSQL_DB_USER`（既定 `blog_api`）。`DATABASE_URL` は PostgreSQL の URL だけを受け付け、`DSQL_CLUSTER_ENDPOINT` があればそちらを使う                                                                                                                              |
| `iac/aws`                     | 2 つの関数から VPC、SG、network connector、プロキシの環境変数、OTel の送り先を外し、クラスタへの `dsql:DbConnect` を許した。クラスタに削除保護と `RETAIN` を付けた                                                                                                                          |
| `apps/blog-api/Makefile.toml` | ローカル開発は dev の DSQL に admin で繋ぐ（エンドポイントは SSM から読む）                                                                                                                                                                                                                 |

OTel は送り先（tidb-proxy の ADOT Collector）に届かなくなるので止まる。ダッシュボードは Phase F で組み直す。

## 手順

stage ごとに 1 から 8 を行う。dev で通してから prd を行う。コマンドはリポジトリのルートから、AWS の認証が通った状態で実行する（SSO のプロファイルは `AWS_PROFILE=private` を設定し、切れていたら `aws-login` でログインし直す）。

### 1. ダンプを取ってくる

```bash
mkdir -p backup/tidb-20261225
aws s3 cp --recursive s3://p-st-lab-assets/backup/tidb/20261225/ backup/tidb-20261225/
(cd backup/tidb-20261225 && shasum -a 256 -c SHA256SUMS)
```

prd はダンプのあとに記事が更新されていないかを公開 API で確かめる。`updatedAt` の最大がダンプの時刻（2026-12-25 15:06 JST）より前なら取り直さなくてよい。

```bash
curl -s 'https://shuntaka.dev/api/users/shuntaka/articles?perPage=all' | jq -r '[.articles[].updatedAt] | max'
```

### 2. 移行前のサイトを記録する

サイトマップの URL ごとに、状態、canonical、noindex の有無を記録し、記事 API の一覧も残す。dev は閲覧用の認証情報（Secrets Manager の `/dev/shuntaka/site-auth/viewer`）を netrc に書いて渡す。スクリプトは下の「付録: snapshot.sh」。

```bash
mkdir -p backup/phase-e
./snapshot.sh https://shuntaka.dev backup/phase-e/prd-before
./snapshot.sh https://shuntaka.me backup/phase-e/dev-before --netrc-file <netrc>
```

### 3. DSQL の旧データを消す

`drop` は既定で消す表を出すだけ。中身を確かめてから `--yes` を付ける。

```bash
export STAGE_NAME=dev
export DSQL_CLUSTER_ENDPOINT=$(aws ssm get-parameter \
  --name "/${STAGE_NAME}/shuntaka/dsql/cluster-endpoint" \
  --query "Parameter.Value" --output text)
cd tools/dsql-cli
bun run drop --endpoint $DSQL_CLUSTER_ENDPOINT
bun run drop --endpoint $DSQL_CLUSTER_ENDPOINT --yes
```

### 4. スキーマを作り、データを入れる

`import-mysqldump` は空の表にだけ入れ、最後にダンプと DSQL の行数を表で出す。1 つでも合わなければ失敗で終わる。

```bash
bun run migrate --endpoint $DSQL_CLUSTER_ENDPOINT
bun run import-mysqldump --endpoint $DSQL_CLUSTER_ENDPOINT \
  --dump ../../backup/tidb-20261225/blog_${STAGE_NAME}-<timestamp>.sql
```

### 5. TiDB と中身を照合する

記事ごとの本文・HTML・タイトルなどの MD5、状態、時刻（マイクロ秒まで）と、記事とタグの関連、タグの親子、タグ別の記事数を TiDB と DSQL で比べる。スクリプトは「付録: compare.zsh」。TiDB へは Tailnet で繋ぐ。

```bash
export TAILNET=$(tailscale status --json | jq -r '.MagicDNSSuffix')
zsh compare.zsh tidb.${TAILNET} blog_${STAGE_NAME} $DSQL_CLUSTER_ENDPOINT backup/phase-e/compare-${STAGE_NAME}
```

prd は本番の TiDB（`blog_prd`）に直接繋がず、手元の blog-api を prd の DSQL に向けて立て、今の本番 API（TiDB から返している）と応答を比べた。利用者から見える結果をそのまま比べられる。`ogpUrl` は Cloudinary の設定から作る値で、手元には設定が無いので比較から外す。

```bash
cargo build --bin server
DSQL_CLUSTER_ENDPOINT=$DSQL_CLUSTER_ENDPOINT DSQL_DB_USER=admin PORT=48005 ./target/debug/server &

norm() { jq -S 'walk(if type == "object" then del(.ogpUrl) else . end)'; }
paths=(/users/shuntaka/articles '/users/shuntaka/articles?perPage=all' /users/shuntaka/articles/tag-facets
  '/users/shuntaka/articles?tags=tech,misc&mode=and&perPage=all' '/users/shuntaka/articles?tags=tech,misc&mode=or&perPage=all'
  /users/shuntaka/articles/no-such-slug)
for slug in $(curl -s 'https://shuntaka.dev/api/users/shuntaka/articles?perPage=all' | jq -r '.articles[].slug'); do
  paths+=("/users/shuntaka/articles/$slug")
done
for p in "${paths[@]}"; do
  diff -q <(curl -s "https://shuntaka.dev/api$p" | norm) <(curl -s "localhost:48005$p" | norm) >/dev/null || echo "DIFF $p"
done
```

### 6. blog_api ロールを Lambda の実行ロールに対応付ける

CDK をデプロイする前に行う。ロール名はスタックの論理 ID から引く。流し直しても変わらない。

```bash
export PREFIX=${STAGE_NAME:0:1}
role_arn() {
  local name=$(aws cloudformation describe-stack-resources --stack-name "${PREFIX}-st-main" \
    --query "StackResources[?ResourceType=='AWS::IAM::Role' && starts_with(LogicalResourceId, '$1')].PhysicalResourceId" \
    --output text)
  aws iam get-role --role-name "$name" --query Role.Arn --output text
}
bun run grant --endpoint $DSQL_CLUSTER_ENDPOINT \
  --iam-role-arn "$(role_arn BlogAPIWebApiLambdaServiceRole)" \
  --iam-role-arn "$(role_arn BlogAPIWebFunctionExecutionRole)"
```

### 7. デプロイする

dev は main へのマージで、prd は tagpr のリリース PR のマージで出る。デプロイで Lambda が VPC を出て DSQL に繋ぎ替わる。

### 8. 移行後のサイトを確かめる

2 と同じスクリプトで記録し、移行前と比べる。差が出なければよい。

```bash
./snapshot.sh https://shuntaka.dev backup/phase-e/prd-after
for f in urls pages.tsv articles.tsv; do diff backup/phase-e/prd-before.$f backup/phase-e/prd-after.$f && echo "$f: same"; done
```

最後に、Lambda の ENI が外れるのを待って消える SG（`lambda-sg-<stage>`）と network connector が残っていないかを見る。CloudFormation の後片付けで消せなかった場合はスタックの更新自体は成功するので、残っていたら手で消す。

```bash
aws ec2 describe-security-groups --filters Name=group-name,Values=lambda-sg-${STAGE_NAME} --query 'SecurityGroups[].GroupId'
```

## 実行記録

### dev（2026-12-26）

| 手順         | 結果                                                                                                                                                                                                                                           |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. ダンプ    | `blog_dev-20261225-150635.sql`、`blog_prd-20261225-150622.sql` とも SHA256 一致                                                                                                                                                                |
| 2. 移行前    | サイトマップ 94 URL（すべて 200、canonical あり、noindex なし）、記事 API 93 件                                                                                                                                                                |
| 3. 旧データ  | 旧構成の 4 表（2026-01-11 更新の 118 記事）とスキーマを消した                                                                                                                                                                                  |
| 4. 投入      | users 1、tags 65、articles 135（2 回に分けて投入）、articles_tags 214。tag_article_counts は 62 行に集計し直し、TiDB の 62 行と一致                                                                                                            |
| 5. 照合      | articles 135、articles_tags 214、tags 65、tag_article_counts 62 行がすべて一致                                                                                                                                                                 |
| ローカル比較 | TiDB と DSQL に向けた blog-api を並べ、一覧（ページ送り、タグの AND / OR）、タグの件数、公開記事 93 件の詳細、404 の計 119 リクエストの応答が一致                                                                                              |
| 書き込み     | 結合テスト（`adapter/tests/articles_repository.rs`）で、取り込みの作成・タグだけの更新・下書きへの戻し・同時書き込みの競合のやり直しを、`admin` と `blog_api` の両方で確かめた                                                                 |
| 6. 対応付け  | `d-st-main` の 2 つの実行ロールを `blog_api` に対応付けた。`blog_api` の権限は `app` の USAGE と 5 表の DML だけ（TRUNCATE と CREATE は無し）                                                                                                  |
| 7. デプロイ  | #942 のマージで出た。スタックの更新は 05:59 JST に終わり、ここで DSQL に切り替わった                                                                                                                                                           |
| 8. 移行後    | サイトマップ 94 URL・状態・canonical・noindex と記事 API 93 件が、移行前とすべて一致。Web Function の 36 リクエストはすべて 200。Event Function は空の中身で呼び、`blog_api` で DSQL に繋いで起動することを確かめた（何も書かずに 400 を返す） |

`blog_api` での接続は、手元の SSO ロールを一時的に `blog_api` に対応付けて確かめ、終わってから `AWS IAM REVOKE` で外した。

### prd（2026-12-26）

| 手順        | 結果                                                                                                                                                                          |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. ダンプ   | 公開 API の `updatedAt` の最大が 2026-12-18 で、ダンプ（2026-12-25 15:06）より前なので取り直さなかった                                                                        |
| 2. 移行前   | サイトマップ 97 URL（すべて 200、canonical あり、noindex なし）、記事 API 96 件                                                                                               |
| 3. 旧データ | 2026-06 に TiDB へ移したときの残り（2026-06-04 更新の 130 記事）。手元の `backup/dsql-prd-old-20261226/` に TSV で書き出してから消した                                        |
| 4. 投入     | users 1、tags 73、articles 141（2 回に分けて投入）、articles_tags 250。tag_article_counts は 67 行に集計し直した                                                              |
| 5. 照合     | 手元の blog-api を prd の DSQL に向け、本番 API と比べた。一覧、ページ送り、タグの AND / OR、タグの件数、公開記事 96 件の詳細、404 の計 118 リクエストが一致                  |
| 6. 対応付け | `p-st-main` の 2 つの実行ロールを `blog_api` に対応付けた。権限は dev と同じ                                                                                                  |
| 7. デプロイ | 2026.1225.4（#940）で出た。スタックの更新は 06:27 JST に終わり、ここで DSQL に切り替わった                                                                                    |
| 8. 移行後   | サイトマップ 97 URL・状態・canonical・noindex と記事 API 96 件が、移行前とすべて一致。切り替え後の Web Function の 86 リクエストはすべて 200。Event Function の起動も確かめた |

## ハマりどころ

- `sys.wait_for_job` は関数ではなくプロシージャで、`SELECT` で呼ぶと `42809` になる。`CALL sys.wait_for_job($1)` で待ち、`sys.jobs` の `status` が `completed` かを確かめる
- DSQL は `statement_timeout` を設定できない（`setting configuration parameter "statement_timeout" not supported`）。TiDB の `MAX_EXECUTION_TIME` の代わりは、アプリ側の `tokio::time::timeout` にした
- コネクタは 12 分ごとのタイマーでトークンを作り直すが、Lambda の凍結中はタイマーが進まない。凍結明けに新しい接続を張ると期限切れのトークンで落ちうるので、リクエストの入口で壁時計を見て、10 分を過ぎたトークンを作り直すようにした
- `.envrc` が TiDB の `mysql://` を `DATABASE_URL` に入れていると、`DATABASE_URL` を優先する作りでは DSQL に繋がらない。DSQL のエンドポイントを優先し、`mysql://` は分かるエラーで止めるようにした
- PostgreSQL では `HAVING` で `SELECT` の別名を使えない。`DESC` は NULL を先頭に並べるので、TiDB と同じ順にするには `DESC NULLS LAST` が要る。再帰 CTE は、非再帰側の `name` を `name::text` にしないと型が合わない
- `AWS IAM GRANT` の対応付けは IAM ロールの中の ID に結び付く。実行ロールを作り直したら `grant` を流し直す
- デプロイの GitHub Actions は、スタックの更新が終わったあとも、古い SG（`lambda-sg-<stage>`）の削除で待つ。Lambda を VPC から外しても、使っていた ENI を Lambda が消すまで SG を消せないため。切り替えはスタックの更新が終わった時点（`UPDATE_COMPLETE_CLEANUP_IN_PROGRESS`）で済んでいるので、移行後の確認はそこから始めてよい

## 付録: snapshot.sh

```bash
#!/usr/bin/env bash
# 使い方: snapshot.sh <サイトの URL> <出力の接頭辞> [curl に渡す引数...]
set -euo pipefail
base=$1 out=$2
shift 2
curl -fsS "$@" "$base/sitemap.xml" | grep -o '<loc>[^<]*</loc>' | sed -e 's/<loc>//' -e 's#</loc>##' | sort >"$out.urls"
while read -r url; do
  page=$(curl -sS "$@" -w '\n%{http_code}' "$url")
  code=${page##*$'\n'}
  canonical=$(printf '%s' "$page" | grep -o '<link rel="canonical" href="[^"]*"' | head -1 | sed -e 's/.*href="//' -e 's/"$//' || true)
  noindex=$(printf '%s' "$page" | grep -c -E '<meta name="robots" content="[^"]*noindex' || true)
  printf '%s\t%s\t%s\t%s\n' "$url" "$code" "$canonical" "$noindex"
done <"$out.urls" >"$out.pages.tsv"
curl -fsS "$@" "$base/api/users/shuntaka/articles?perPage=all" |
  jq -r '.articles[] | [.slug, .publishedAt, .updatedAt, (.tags | join(","))] | @tsv' | sort >"$out.articles.tsv"
echo "urls=$(wc -l <"$out.urls") pages=$(cut -f2 "$out.pages.tsv" | sort | uniq -c | tr '\n' ' ') noindex=$(awk -F'\t' '$4>0' "$out.pages.tsv" | wc -l) no_canonical=$(awk -F'\t' '$3==""' "$out.pages.tsv" | wc -l) articles=$(wc -l <"$out.articles.tsv")"
```

## 付録: compare.zsh

```zsh
# 使い方: compare.zsh <TiDB のホスト> <TiDB の database> <DSQL のエンドポイント> <出力ディレクトリ>
TIDB_HOST=$1 TIDB_DB=$2 HOST=$3 OUT=$4
mkdir -p "$OUT"
TOKEN=$(aws dsql generate-db-connect-admin-auth-token --hostname "$HOST" --region ap-northeast-1)
tidb() { command mysql -h "$TIDB_HOST" -P 4000 -u root -D "$TIDB_DB" -N -B -e "$1" | LC_ALL=C sort; }
dsql() { PGPASSWORD="$TOKEN" PGSSLMODE=require PGOPTIONS='-c search_path=app' psql -h "$HOST" -U admin -d postgres -X -A -t -F $'\t' -c "$1" | LC_ALL=C sort; }

tidb "SELECT slug, status, IFNULL(type,''), MD5(title), MD5(content), MD5(IFNULL(content_html,'')), MD5(description), MD5(IFNULL(thumbnail,'')),
  IFNULL(DATE_FORMAT(published_at,'%Y-%m-%d %H:%i:%s.%f'),''), DATE_FORMAT(created_at,'%Y-%m-%d %H:%i:%s.%f'), DATE_FORMAT(updated_at,'%Y-%m-%d %H:%i:%s.%f')
  FROM articles" >| "$OUT/tidb.articles.tsv"
dsql "SELECT slug, status, coalesce(type,''), md5(title), md5(content), md5(coalesce(content_html,'')), md5(description), md5(coalesce(thumbnail,'')),
  coalesce(to_char(published_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US'),''), to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US'), to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US')
  FROM articles" >| "$OUT/dsql.articles.tsv"
tidb "SELECT a.slug, t.name FROM articles_tags x JOIN articles a ON a.article_id = x.article_id JOIN tags t ON t.tag_id = x.tag_id" >| "$OUT/tidb.articles_tags.tsv"
dsql "SELECT a.slug, t.name FROM articles_tags x JOIN articles a ON a.article_id = x.article_id JOIN tags t ON t.tag_id = x.tag_id" >| "$OUT/dsql.articles_tags.tsv"
tidb "SELECT t.name, IFNULL(p.name,'') FROM tags t LEFT JOIN tags p ON p.tag_id = t.parent_tag_id" >| "$OUT/tidb.tags.tsv"
dsql "SELECT t.name, coalesce(p.name,'') FROM tags t LEFT JOIN tags p ON p.tag_id = t.parent_tag_id" >| "$OUT/dsql.tags.tsv"
tidb "SELECT t.name, c.article_count FROM tag_article_counts c JOIN tags t ON t.tag_id = c.tag_id WHERE c.article_count > 0" >| "$OUT/tidb.counts.tsv"
dsql "SELECT t.name, c.article_count FROM tag_article_counts c JOIN tags t ON t.tag_id = c.tag_id WHERE c.article_count > 0" >| "$OUT/dsql.counts.tsv"
for f in articles articles_tags tags counts; do
  if command diff -q "$OUT/tidb.$f.tsv" "$OUT/dsql.$f.tsv" >/dev/null; then echo "$f: same ($(wc -l <"$OUT/dsql.$f.tsv") rows)"; else echo "$f: DIFF"; command diff "$OUT/tidb.$f.tsv" "$OUT/dsql.$f.tsv" | head -5; fi
done
```

# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Aurora DSQL（とローカルの PostgreSQL）向けの CLI。blog-api の `app` スキーマと apps/auth の `auth` スキーマの DDL を流し、TiDB の mysqldump からデータを移す。DB ロール（`blog_api`、`auth_app`）と GRANT、IAM ロールとの対応付けは CDK（`iac/aws/lib/api/dsql-access-construct.ts`）が持つ。手で GRANT しない。

## Commands

```bash
# DSQL は admin で繋ぐので、AWS の認証が通った状態で実行する（SSO は AWS_PROFILE=private）
bun run migrate --endpoint $DSQL_CLUSTER_ENDPOINT                   # dsl/ の DDL を番号順に流す
bun run drop --endpoint $DSQL_CLUSTER_ENDPOINT [--yes]              # app の表を消す（既定は対象を出すだけ）
bun run import-mysqldump --endpoint $DSQL_CLUSTER_ENDPOINT --dump <path>   # TiDB のダンプを空の表に入れる
bun run migrate --endpoint postgresql://postgres:postgres@localhost:5432/postgres   # ローカルの PostgreSQL

bun run test        # bun test
bun run type-check  # tsc --noEmit
```

## Architecture

- `src/index.ts` - CLI エントリポイント（commander）
- `src/connection.ts` - DSQL（IAM トークン）か PostgreSQL URL への接続
- `src/migrate.ts` - DDL を 1 文ずつ流す。`CREATE INDEX ASYNC` の job を `CALL sys.wait_for_job` で待つ。ローカルの PostgreSQL では ASYNC を外す
- `src/mysqldump.ts` - mysqldump（拡張 INSERT）の読み取り
- `src/import.ts` - 500 行か 2 MiB ごとのトランザクションで投入し、`tag_article_counts` を集計し直し、行数を照合する
- `src/export.ts`、`src/convert.ts` - 旧 DSQL → TiDB 移行と、DynamoDB → SQL 変換（過去の移行用）
- `dsl/` - DSQL のスキーマ（01: schema、02-06: 表、07: インデックス、08 以降: 足した列と表、10-17: `auth`）。表を足したら、デプロイの前に `migrate` を流す（CDK の custom resource が dsl の表を読み、無ければデプロイを止める。表が増えると GRANT も流し直す）

## DSQL Constraints

AWS DSQL は以下をサポートしない、または制限がある：

- `CREATE DATABASE`、`CREATE FUNCTION` (plpgsql)、`CREATE TRIGGER`、`FOREIGN KEY` 制約、`statement_timeout`
- 1 トランザクションに DDL は 1 文。DDL と DML は混ぜられない
- 1 トランザクションで 3,000 行・10 MiB まで
- インデックスは `CREATE INDEX ASYNC`（`sys.wait_for_job` はプロシージャなので `CALL` で呼ぶ）

## Documentation

詳細な使い方は `docs/source/01_開発ドキュメント/01_development.md` の「dsql-cli」セクションを参照。コマンド変更時は同期すること。

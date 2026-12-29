-- apps/auth（Better Auth）の表を置くスキーマ。blog-api の app とは分け、apps/auth の DB ロールにだけ GRANT する
-- （GRANT は CDK の custom resource が流す。iac/aws/lib/api/dsql-access-construct.ts）。
-- Better Auth の CLI が出す DDL は外部キーを含むので、DSQL 向けに手で書く。表と列の名前は Better Auth の既定のまま
-- （camelCase。Postgres では引用符で囲む）。参照の整合は Better Auth が自分で消して保つ。
-- 列は better-auth 1.7 の getAuthTables（passkey プラグイン、rate limit を DB に置く設定）と揃える。
-- Better Auth の版を上げて表や列が増えたら、ここに足す。
CREATE SCHEMA IF NOT EXISTS auth;

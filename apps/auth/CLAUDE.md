# apps/auth

shuntaka.dev のログイン（Better Auth）。Hono + Better Auth を Node.js 24 の Lambda Web Function で動かし、CloudFront の `/api/auth/*` から呼ぶ。設計は `docs/source/98_tasks/2026-12-29-admin-article-sync/index.md`。

- `src/auth.ts` - Better Auth の設定（パスキーと GitHub、許可リスト、絶対期限のセッション、DB の rate limit、`__Host-` の Cookie）
- `src/app.ts` - Hono のルート。`/api/auth/*` を Better Auth に渡す。`POST /api/auth/cdn-cookies` でログイン中のブラウザに CloudFront の署名付き Cookie（`/api/admin/*` と `/materials/*`）を発行し、ログアウトで消す
- `src/cdn-cookies.ts` - 署名付き Cookie の発行と削除
- `src/config.ts` - 環境変数の読み取り。秘密の値は SSM から CDK が入れる
- `src/db.ts` - `auth` スキーマへの接続（DSQL は IAM トークン）
- `src/server.ts` - Web Function のエントリ。`bun run build` で `dist/index.mjs` にまとめる

表の DDL は `tools/dsql-cli/dsl/10_auth_schema.sql` から `17_auth_indexes.sql`（Better Auth の CLI は使わない。外部キーを含むため）。Better Auth の版を上げたら、`getAuthTables` の列と DDL を見比べる。

## Commands

```bash
bun run dev         # .env.local を読んで手元で動かす（AUTH_PORT 既定 43006。.env.local が無ければ起動しない）
bun run build       # dist/index.mjs
bun run test        # 単体テスト。AUTH_TEST_DATABASE_URL があれば DB の結合テストも走る
bun run type-check
```

秘密の値をログやテストの出力に出さない。認証の設定の中身（許可する利用者など）は公開の文書に書かない。

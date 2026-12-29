-- apps/auth（Better Auth）の表を置くスキーマ。blog-api の app とは分け、apps/auth の DB ロールにだけ GRANT する
-- （dsql-cli grant --role <apps/auth のロール> --schema auth）。
-- Better Auth の CLI が出す DDL は外部キーを含むので、DSQL 向けに手で書く。表と列の名前は Better Auth の既定のまま
-- （camelCase。Postgres では引用符で囲む）。参照の整合は Better Auth が自分で消して保つ。
-- 列は better-auth 1.7 の getAuthTables（passkey プラグイン、rate limit を DB に置く設定）と揃える。
-- Better Auth の版を上げて表や列が増えたら、ここに足す。
CREATE SCHEMA IF NOT EXISTS auth;

CREATE TABLE IF NOT EXISTS auth."user" (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  "emailVerified" BOOLEAN NOT NULL,
  image TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL,
  "updatedAt" TIMESTAMPTZ NOT NULL
);

-- token は Cookie の中身（署名の前）。漏れるとなりすませるので、このスキーマは apps/auth のロールにだけ読ませる
CREATE TABLE IF NOT EXISTS auth.session (
  id TEXT PRIMARY KEY,
  "expiresAt" TIMESTAMPTZ NOT NULL,
  token TEXT NOT NULL UNIQUE,
  "createdAt" TIMESTAMPTZ NOT NULL,
  "updatedAt" TIMESTAMPTZ NOT NULL,
  "ipAddress" TEXT,
  "userAgent" TEXT,
  "userId" TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth.account (
  id TEXT PRIMARY KEY,
  "accountId" TEXT NOT NULL,
  "providerId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "accessToken" TEXT,
  "refreshToken" TEXT,
  "idToken" TEXT,
  "accessTokenExpiresAt" TIMESTAMPTZ,
  "refreshTokenExpiresAt" TIMESTAMPTZ,
  scope TEXT,
  password TEXT,
  "createdAt" TIMESTAMPTZ NOT NULL,
  "updatedAt" TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS auth.verification (
  id TEXT PRIMARY KEY,
  identifier TEXT NOT NULL,
  value TEXT NOT NULL,
  "expiresAt" TIMESTAMPTZ NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL,
  "updatedAt" TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS auth.passkey (
  id TEXT PRIMARY KEY,
  name TEXT,
  "publicKey" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "credentialID" TEXT NOT NULL,
  counter INTEGER NOT NULL,
  "deviceType" TEXT NOT NULL,
  "backedUp" BOOLEAN NOT NULL,
  transports TEXT,
  "createdAt" TIMESTAMPTZ,
  aaguid TEXT
);

-- Better Auth の rate limit。Lambda の実行環境ごとのメモリでは数えられないので DB に置く。lastRequest はミリ秒
CREATE TABLE IF NOT EXISTS auth."rateLimit" (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  count INTEGER NOT NULL,
  "lastRequest" BIGINT NOT NULL
);

CREATE INDEX ASYNC IF NOT EXISTS idx_session_user_id ON auth.session ("userId");

CREATE INDEX ASYNC IF NOT EXISTS idx_account_user_id ON auth.account ("userId");

CREATE INDEX ASYNC IF NOT EXISTS idx_verification_identifier ON auth.verification (identifier);

CREATE INDEX ASYNC IF NOT EXISTS idx_passkey_user_id ON auth.passkey ("userId");

CREATE INDEX ASYNC IF NOT EXISTS idx_passkey_credential_id ON auth.passkey ("credentialID");

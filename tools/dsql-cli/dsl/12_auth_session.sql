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

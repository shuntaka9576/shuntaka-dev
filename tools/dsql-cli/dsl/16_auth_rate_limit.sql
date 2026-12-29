-- Better Auth の rate limit。Lambda の実行環境ごとのメモリでは数えられないので DB に置く。lastRequest はミリ秒
CREATE TABLE IF NOT EXISTS auth."rateLimit" (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  count INTEGER NOT NULL,
  "lastRequest" BIGINT NOT NULL
);

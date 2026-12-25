-- ブログの著者。Better Auth のログインする人（auth スキーマの user）とは別物。
-- DSQL にはトリガーを置かないので、updated_at はアプリが入れる。
CREATE TABLE IF NOT EXISTS app.users (
  user_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(255) NOT NULL UNIQUE,
  email VARCHAR(255) NOT NULL UNIQUE,
  github_installation_id BIGINT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

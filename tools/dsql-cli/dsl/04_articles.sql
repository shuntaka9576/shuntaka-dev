-- 記事。content は生の Markdown、content_html は Webhook の取り込み時に変換して入れる HTML。
-- DSQL の text は 1 列 1 MiB、1 行 2 MiB まで。2026-12-26 時点で最大の記事は content と content_html を合わせて約 230 KB。
-- type（tech / note / misc）は今は読まないが、記事の分類として残す。
CREATE TABLE IF NOT EXISTS app.articles (
  article_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title VARCHAR(500) NOT NULL,
  slug VARCHAR(255) NOT NULL UNIQUE,
  user_id UUID NOT NULL,
  content TEXT NOT NULL,
  content_html TEXT,
  thumbnail TEXT,
  description TEXT NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'review', 'scheduled', 'published', 'archived')),
  type VARCHAR(50),
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

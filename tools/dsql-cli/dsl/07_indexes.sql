-- DSQL のインデックスは CREATE INDEX ASYNC で作る（返る job_id を dsql-cli の migrate が sys.wait_for_job で待つ）。
-- ローカルの PostgreSQL に流すときは、migrate が ASYNC を外す。

-- タグのフルパス展開（WITH RECURSIVE）で親から子をたどる
CREATE INDEX ASYNC IF NOT EXISTS idx_tags_parent_tag_id ON app.tags (parent_tag_id);

-- 記事一覧: user_id と status で絞り、published_at DESC, article_id DESC で並べる
CREATE INDEX ASYNC IF NOT EXISTS idx_articles_user_status_published_at
  ON app.articles (user_id, status, published_at, article_id);

-- タグの絞り込みで、タグから記事を引く
CREATE INDEX ASYNC IF NOT EXISTS idx_articles_tags_tag_id ON app.articles_tags (tag_id);

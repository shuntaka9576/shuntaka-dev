-- 記事と leaf のタグの関連。
CREATE TABLE IF NOT EXISTS app.articles_tags (
  article_id UUID NOT NULL,
  tag_id UUID NOT NULL,
  PRIMARY KEY (article_id, tag_id)
);

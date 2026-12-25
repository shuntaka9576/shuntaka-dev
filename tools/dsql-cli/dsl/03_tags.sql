-- タグ。隣接リストで最大 3 階層（aws/lambda/snapstart）。読み取りは WITH RECURSIVE でフルパスにする。
-- 深さの上限はアプリ（kernel の parse_tag_path）で守る。name は全体で一意で、leaf の名前だけで tag_id を引ける。
-- 外部キーは張らない（アプリで整合を取る）。記事との関連（articles_tags）は leaf のタグにだけ張る。
CREATE TABLE IF NOT EXISTS app.tags (
  tag_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(255) NOT NULL UNIQUE,
  parent_tag_id UUID
);

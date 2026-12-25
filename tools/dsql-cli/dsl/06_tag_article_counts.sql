-- タグごとの公開記事数（祖先のタグにも数える）。タグの絞り込みパネルの初期表示に使う前計算の表。
-- blog-api が記事の取り込みのたびに利用者単位で消して入れ直す。データ移行では移さず、投入後に集計し直す。
-- type は廃止した概念で、新しい行には定数 'all' が入る。主キーに含まれるため列は残している。
CREATE TABLE IF NOT EXISTS app.tag_article_counts (
  user_id UUID NOT NULL,
  type VARCHAR(20) NOT NULL,
  tag_id UUID NOT NULL,
  article_count BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, type, tag_id)
);

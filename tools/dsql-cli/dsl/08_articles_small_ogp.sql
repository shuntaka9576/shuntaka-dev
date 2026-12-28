-- 既存記事は NULL のままにし、読み取り時に false（大きいカード）として扱う。
ALTER TABLE app.articles ADD COLUMN IF NOT EXISTS small_ogp BOOLEAN;

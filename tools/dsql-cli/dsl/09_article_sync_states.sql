-- 記事ごとの、最後の push の取り込みの状態（/admin の articles の画面が読む）。履歴は持たない。
-- 受付（Web Function）が push の payload に載った記事を importing にし、取り込み（Event Function）が
-- imported / failed / removed に進める。取り込みに失敗した新しい記事は articles に行が無いので、別の表にする。
-- received_at は受付の時刻。前の push の取り込みが後から終わっても、後の push の行を上書きしないよう比べてから書く。
-- 表を足したら、デプロイの前に migrate を流す。GRANT は CDK の custom resource が、dsl の表が増えたのを見て流し直す。
CREATE TABLE IF NOT EXISTS app.article_sync_states (
  user_id UUID NOT NULL,
  slug VARCHAR(255) NOT NULL,
  state VARCHAR(20) NOT NULL CHECK (state IN ('importing', 'imported', 'failed', 'removed')),
  result VARCHAR(20) CHECK (result IN ('created', 'updated', 'tags_updated', 'unchanged')),
  commit_sha VARCHAR(40) NOT NULL,
  received_at TIMESTAMPTZ NOT NULL,
  imported_at TIMESTAMPTZ,
  error TEXT,
  PRIMARY KEY (user_id, slug)
);

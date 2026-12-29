use async_trait::async_trait;
use chrono::{DateTime, Utc};

use crate::model::article::UserId;
use crate::model::article_sync_state::ArticleSyncState;

/// 記事ごとの取り込みの状態の読み書き。書き込みはどれも、表にある行の received_at が
/// 書こうとする received_at より新しければ何もしない（前の push の取り込みが後から終わっても、
/// 後の push の行を上書きしない）
#[async_trait]
pub trait ArticleSyncStatesRepository: Send + Sync {
    /// 受付で、push に載った記事を importing にする
    async fn mark_importing(
        &self,
        user_id: &UserId,
        slugs: &[String],
        commit_sha: &str,
        received_at: DateTime<Utc>,
    ) -> anyhow::Result<()>;

    /// 1 人の利用者の行をすべて返す
    async fn list_by_user(&self, user_id: &UserId) -> anyhow::Result<Vec<ArticleSyncState>>;

    /// すべての利用者の行を返す（/admin の一覧）
    async fn list_all(&self) -> anyhow::Result<Vec<ArticleSyncState>>;

    /// 取り込みの結果を書く（行ごとに upsert）
    async fn upsert(&self, rows: &[ArticleSyncState]) -> anyhow::Result<()>;

    /// 行を消す。リポジトリにも articles にも無くなった記事の行に使う
    async fn delete(
        &self,
        user_id: &UserId,
        slugs: &[String],
        received_at: DateTime<Utc>,
    ) -> anyhow::Result<()>;

    /// 取り込みごと止まったとき、この push で importing にした行をまとめて failed にする
    async fn fail_importing(
        &self,
        user_id: &UserId,
        received_at: DateTime<Utc>,
        error: &str,
    ) -> anyhow::Result<()>;
}

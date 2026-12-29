//! 記事ごとの、最後の push の取り込みの状態（`article_sync_states`）。/admin の articles の画面が読む
use chrono::{DateTime, Utc};

use crate::model::article::UserId;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncState {
    /// push を受け付け、取り込みが終わっていない
    Importing,
    /// 取り込みが終わった（result に結果）
    Imported,
    /// 取得・frontmatter の解析・DB への書き込みのどれかに失敗した（error に理由）
    Failed,
    /// 取り込みのとき、リポジトリに記事のファイルが無かった
    Removed,
}

impl SyncState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Importing => "importing",
            Self::Imported => "imported",
            Self::Failed => "failed",
            Self::Removed => "removed",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "importing" => Self::Importing,
            "imported" => Self::Imported,
            "failed" => Self::Failed,
            "removed" => Self::Removed,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncResult {
    Created,
    Updated,
    /// 本文は変わらずタグだけ変わった（articles.updated_at は変わらない）
    TagsUpdated,
    Unchanged,
}

impl SyncResult {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Created => "created",
            Self::Updated => "updated",
            Self::TagsUpdated => "tags_updated",
            Self::Unchanged => "unchanged",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "created" => Self::Created,
            "updated" => Self::Updated,
            "tags_updated" => Self::TagsUpdated,
            "unchanged" => Self::Unchanged,
            _ => return None,
        })
    }
}

/// `article_sync_states` の 1 行
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArticleSyncState {
    pub user_id: UserId,
    pub slug: String,
    pub state: SyncState,
    pub result: Option<SyncResult>,
    pub commit_sha: String,
    /// 受付の時刻。後の push の行を前の push の取り込みが上書きしないよう、書く前に比べる
    pub received_at: DateTime<Utc>,
    pub imported_at: Option<DateTime<Utc>>,
    pub error: Option<String>,
}

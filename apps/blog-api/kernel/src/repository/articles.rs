use async_trait::async_trait;
use chrono::{DateTime, Utc};

use crate::model::article::{Article, ArticleId, Slug, UserId};

/// /admin の記事の一覧の 1 行。本文は持たない（一覧では本文を読まない）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdminArticleSummary {
    pub user_id: UserId,
    pub user_name: String,
    pub slug: String,
    pub title: String,
    pub status: String,
    pub published_at: Option<DateTime<Utc>>,
    pub created_at: Option<DateTime<Utc>>,
    pub updated_at: Option<DateTime<Utc>>,
}

/// Input data for creating or updating an article
#[derive(Debug, Clone)]
pub struct UpsertArticleInput {
    pub user_id: UserId,
    pub slug: Slug,
    pub title: String,
    pub content: String,
    /// 事前生成した変換済みHTML。Some なら保存し、None なら既存値を維持する
    pub content_html: Option<String>,
    pub description: Option<String>,
    pub thumbnail: Option<String>,
    pub small_ogp: bool,
    pub should_publish: bool,
    /// フルパス表記のタグ（例: "rust", "aws/lambda"）。正規化は adapter 側で行う
    pub tags: Vec<String>,
}

/// Result of article upsert operation
#[derive(Debug, Clone)]
pub enum UpsertResult {
    Created(ArticleId),
    Updated(ArticleId),
    /// 記事本文は変更なしでタグのみ更新（articles.updated_at は変わらない）
    TagsUpdated(ArticleId),
    NoChange(ArticleId),
}

#[async_trait]
pub trait ArticlesRepository: Send + Sync {
    /// Find article by user_id and slug
    async fn find_by_user_id_and_slug(
        &self,
        user_id: &UserId,
        slug: &str,
    ) -> Result<Option<Article>, anyhow::Error>;

    /// slug で記事を探す（下書きも含む。slug は記事全体で一意）。/admin のプレビューで使う
    async fn find_by_slug(&self, slug: &str) -> Result<Option<Article>, anyhow::Error>;

    /// すべての記事の一覧（下書きも含む。本文なし）。/admin の一覧で使う
    async fn list_admin_summaries(&self) -> Result<Vec<AdminArticleSummary>, anyhow::Error>;

    /// 利用者の記事の slug をすべて返す（下書きも含む）。取り込みで、リポジトリから消えた記事を見つけるのに使う
    async fn list_slugs(&self, user_id: &UserId) -> Result<Vec<String>, anyhow::Error>;

    /// Create or update an article
    async fn upsert_article(
        &self,
        input: UpsertArticleInput,
    ) -> Result<UpsertResult, anyhow::Error>;
}

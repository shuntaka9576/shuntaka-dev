use async_trait::async_trait;

use crate::model::article::{Article, ArticleId, Slug, UserId};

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

    /// 利用者の記事の slug をすべて返す（下書きも含む）。取り込みで、リポジトリから消えた記事を見つけるのに使う
    async fn list_slugs(&self, user_id: &UserId) -> Result<Vec<String>, anyhow::Error>;

    /// Create or update an article
    async fn upsert_article(
        &self,
        input: UpsertArticleInput,
    ) -> Result<UpsertResult, anyhow::Error>;
}

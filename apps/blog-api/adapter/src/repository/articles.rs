use async_trait::async_trait;
use chrono::{DateTime, Utc};
use derive_new::new;
use kernel::model::article::{
    Article, ArticleId, Content, ContentHtml, Description, Slug, Status, Thumbnail, Title, UserId,
    normalize_tags, parse_tag_path,
};
use kernel::repository::articles::{
    AdminArticleSummary, ArticlesRepository, UpsertArticleInput, UpsertResult,
};
use sqlx::{FromRow, Postgres, Transaction};
use uuid::Uuid;

use crate::database::{ConnectionPool, is_occ_conflict};
use crate::observability::observe_query;

/// sync_tags 全体を 1 span で計装するための代表 SQL（statement_hash 用）
const TAGS_SYNC_SQL: &str = "DELETE FROM articles_tags; INSERT INTO tags ON CONFLICT DO NOTHING; INSERT INTO articles_tags ON CONFLICT DO NOTHING";

/// sync_tag_article_counts 全体を 1 span で計装するための代表 SQL（statement_hash 用）
const TAG_ARTICLE_COUNTS_SYNC_SQL: &str =
    "DELETE FROM tag_article_counts; INSERT INTO tag_article_counts";

/// DSQL の楽観的同時実行制御で競合したときに、upsert を最初からやり直す回数の上限（初回を含む）
const UPSERT_MAX_ATTEMPTS: u32 = 3;

#[derive(FromRow)]
struct ArticleRow {
    article_id: Uuid,
    title: String,
    slug: String,
    user_id: Uuid,
    content: String,
    content_html: Option<String>,
    small_ogp: bool,
    thumbnail: Option<String>,
    description: String,
    status: String,
    /// string_agg したフルパス表記のタグ（カンマ区切り）。タグなしは NULL
    tag_names: Option<String>,
    published_at: Option<DateTime<Utc>>,
    created_at: Option<DateTime<Utc>>,
    updated_at: Option<DateTime<Utc>>,
}

impl TryFrom<ArticleRow> for Article {
    type Error = anyhow::Error;

    fn try_from(row: ArticleRow) -> Result<Self, Self::Error> {
        let status = Status::new(row.status).map_err(|e| anyhow::anyhow!("Invalid status: {e}"))?;

        // normalize_tags(書き込み時) と同じ sort 済み状態に揃えて差分比較を安定させる
        let mut tags: Vec<String> = row
            .tag_names
            .map(|s| s.split(',').map(str::to_string).collect())
            .unwrap_or_default();
        tags.sort();

        Ok(Article::new(
            ArticleId::new(row.article_id),
            Title::new(row.title),
            Slug::new(row.slug),
            UserId::new(row.user_id),
            Content::new(row.content),
            row.content_html.map(ContentHtml::new),
            row.small_ogp,
            row.thumbnail.map(Thumbnail::new),
            Description::new(row.description),
            status,
            tags,
            row.published_at,
            row.created_at,
            row.updated_at,
        ))
    }
}

/// 記事のタグ関連を DELETE ALL + INSERT の冪等方式で同期する。
/// tags はパスの浅い方から順に ON CONFLICT DO NOTHING で存在を保証し（隣接リスト、最大3階層）、
/// articles_tags は leaf タグのみに張る。articles テーブルには触れないため
/// updated_at は変化しない。既存タグ名が別の親で登録済みの場合は
/// ON CONFLICT DO NOTHING により既存の親子関係が維持される（name はグローバル一意）。
async fn sync_tags(
    tx: &mut Transaction<'_, Postgres>,
    article_id: Uuid,
    tags: &[String],
) -> Result<(), anyhow::Error> {
    sqlx::query("DELETE FROM articles_tags WHERE article_id = $1")
        .bind(article_id)
        .execute(&mut **tx)
        .await?;

    for tag in tags {
        let segments = parse_tag_path(tag).map_err(|e| anyhow::anyhow!(e))?;

        for (i, name) in segments.iter().enumerate() {
            if i == 0 {
                sqlx::query("INSERT INTO tags (name) VALUES ($1) ON CONFLICT DO NOTHING")
                    .bind(name)
                    .execute(&mut **tx)
                    .await?;
            } else {
                sqlx::query(
                    "INSERT INTO tags (name, parent_tag_id) \
                     SELECT $1, tag_id FROM tags WHERE name = $2 \
                     ON CONFLICT DO NOTHING",
                )
                .bind(name)
                .bind(&segments[i - 1])
                .execute(&mut **tx)
                .await?;
            }
        }

        let leaf = segments.last().expect("parse_tag_path returns non-empty");
        sqlx::query(
            "INSERT INTO articles_tags (article_id, tag_id) \
             SELECT $1, tag_id FROM tags WHERE name = $2 \
             ON CONFLICT DO NOTHING",
        )
        .bind(article_id)
        .bind(leaf)
        .execute(&mut **tx)
        .await?;
    }

    Ok(())
}

/// user 単位の tag_article_counts を DELETE + INSERT で再計算する。
/// published 記事の articles_tags を祖先ロールアップして集計するため、
/// status 変化・tags 変化のいずれに対しても正しい結果になる。
/// トランザクション内で呼ぶことで、articles / articles_tags の変更と原子的に反映される。
///
/// `type` カラムは廃止済みの概念だが、スキーマの PK (user_id, type, tag_id) が
/// NOT NULL のため定数 'all' を入れる。読み取り側は type を横断して SUM する。
async fn sync_tag_article_counts(
    tx: &mut Transaction<'_, Postgres>,
    user_id: Uuid,
) -> Result<(), anyhow::Error> {
    sqlx::query("DELETE FROM tag_article_counts WHERE user_id = $1")
        .bind(user_id)
        .execute(&mut **tx)
        .await?;

    // published 記事 × leaf タグ × 祖先ロールアップで再集計して INSERT する。
    // tools/dsql-cli（データ移行の集計し直し）も同じ集計を使う
    let insert_sql = r#"WITH RECURSIVE tag_ancestors AS (
    SELECT tag_id AS leaf_tag_id, tag_id AS anc_tag_id FROM tags
    UNION ALL
    SELECT ta.leaf_tag_id, t.parent_tag_id AS anc_tag_id
    FROM tag_ancestors ta
    JOIN tags t ON t.tag_id = ta.anc_tag_id
    WHERE t.parent_tag_id IS NOT NULL
)
INSERT INTO tag_article_counts (user_id, type, tag_id, article_count)
SELECT a.user_id, 'all', ta.anc_tag_id, COUNT(DISTINCT ats.article_id)
FROM articles a
JOIN articles_tags ats ON ats.article_id = a.article_id
JOIN tag_ancestors ta ON ta.leaf_tag_id = ats.tag_id
WHERE a.user_id = $1 AND a.status = 'published'
GROUP BY a.user_id, ta.anc_tag_id"#;

    sqlx::query(insert_sql)
        .bind(user_id)
        .execute(&mut **tx)
        .await?;

    Ok(())
}

#[derive(new)]
pub struct ArticlesRepositoryImpl {
    db: ConnectionPool,
}

impl ArticlesRepositoryImpl {
    /// 既存記事を読んで差分を取り、1 トランザクションで書き込む。
    /// 競合したら読み直しからやり直せるよう、読み取りもここに含める
    async fn upsert_article_once(
        &self,
        input: &UpsertArticleInput,
    ) -> Result<UpsertResult, anyhow::Error> {
        let existing = self
            .find_by_user_id_and_slug(&input.user_id, input.slug.as_str())
            .await?;

        let normalized_tags = normalize_tags(&input.tags);
        // 階層の深さは DB で強制できないため、書き込み前にアプリ層で検証する
        for tag in &normalized_tags {
            parse_tag_path(tag).map_err(|e| anyhow::anyhow!(e))?;
        }

        let user_id = *input.user_id.as_uuid();

        match existing {
            Some(article) => {
                let content_changed = article.content.as_str() != input.content;
                let title_changed = article.title.as_str() != input.title;
                let thumbnail_changed =
                    article.thumbnail.as_ref().map(|t| t.as_str()) != input.thumbnail.as_deref();
                let description_changed = input
                    .description
                    .as_ref()
                    .map(|d| article.description.as_str() != d)
                    .unwrap_or(false);

                let new_status = if input.should_publish {
                    "published"
                } else {
                    "draft"
                };
                let status_changed = article.status.as_str() != new_status;

                let article_changed = content_changed
                    || title_changed
                    || thumbnail_changed
                    || article.small_ogp != input.small_ogp
                    || description_changed
                    || status_changed;
                let tags_changed = article.tags != normalized_tags;

                if !article_changed && !tags_changed {
                    return Ok(UpsertResult::NoChange(article.article_id));
                }

                let article_id = *article.article_id.as_uuid();

                // tag_article_counts の再計算が必要な条件:
                //   status 変化（published ↔ draft）→ カウント対象の増減
                //   tags 変化 → 集計値の増減
                let counts_affected = status_changed || tags_changed;

                let mut tx = self.db.pool().begin().await?;

                if article_changed {
                    let now = Utc::now();
                    let published_at = if input.should_publish && article.published_at.is_none() {
                        Some(now)
                    } else {
                        article.published_at
                    };

                    let new_description = input
                        .description
                        .as_ref()
                        .cloned()
                        .unwrap_or_else(|| article.description.as_str().to_string());

                    let sql = r#"
                        UPDATE articles
                        SET title = $1,
                            content = $2,
                            content_html = COALESCE($3, content_html),
                            thumbnail = $4,
                            description = $5,
                            status = $6,
                            published_at = $7,
                            updated_at = $8,
                            small_ogp = $9
                        WHERE article_id = $10
                        "#;
                    observe_query(
                        "article_update",
                        sql,
                        sqlx::query(sql)
                            .bind(&input.title)
                            .bind(&input.content)
                            .bind(&input.content_html)
                            .bind(&input.thumbnail)
                            .bind(&new_description)
                            .bind(new_status)
                            .bind(published_at)
                            .bind(now)
                            .bind(input.small_ogp)
                            .bind(article_id)
                            .execute(&mut *tx),
                        |res| Some(res.rows_affected() as i64),
                    )
                    .await?;
                }

                // タグのみの変更では articles を UPDATE しない（updated_at を変えない）
                if tags_changed {
                    observe_query(
                        "article_tags_sync",
                        TAGS_SYNC_SQL,
                        sync_tags(&mut tx, article_id, &normalized_tags),
                        |_| None,
                    )
                    .await?;
                }

                // status / tags の変化がある場合、user 単位の集計を再計算する
                if counts_affected {
                    observe_query(
                        "tag_article_counts_sync",
                        TAG_ARTICLE_COUNTS_SYNC_SQL,
                        sync_tag_article_counts(&mut tx, user_id),
                        |_| None,
                    )
                    .await?;
                }

                tx.commit().await?;

                if article_changed {
                    Ok(UpsertResult::Updated(article.article_id))
                } else {
                    Ok(UpsertResult::TagsUpdated(article.article_id))
                }
            }
            None => {
                let article_id = Uuid::new_v4();
                let now = Utc::now();
                let status = if input.should_publish {
                    "published"
                } else {
                    "draft"
                };
                let published_at = if input.should_publish {
                    Some(now)
                } else {
                    None
                };
                let description = input
                    .description
                    .as_ref()
                    .cloned()
                    .unwrap_or_else(|| input.title.clone());

                let mut tx = self.db.pool().begin().await?;

                let sql = r#"
                    INSERT INTO articles (
                        article_id,
                        user_id,
                        title,
                        slug,
                        content,
                        content_html,
                        thumbnail,
                        description,
                        status,
                        published_at,
                        created_at,
                        updated_at,
                        small_ogp
                    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
                    "#;
                observe_query(
                    "article_insert",
                    sql,
                    sqlx::query(sql)
                        .bind(article_id)
                        .bind(user_id)
                        .bind(&input.title)
                        .bind(input.slug.as_str())
                        .bind(&input.content)
                        .bind(&input.content_html)
                        .bind(&input.thumbnail)
                        .bind(&description)
                        .bind(status)
                        .bind(published_at)
                        .bind(now)
                        .bind(now)
                        .bind(input.small_ogp)
                        .execute(&mut *tx),
                    |res| Some(res.rows_affected() as i64),
                )
                .await?;

                if !normalized_tags.is_empty() {
                    observe_query(
                        "article_tags_sync",
                        TAGS_SYNC_SQL,
                        sync_tags(&mut tx, article_id, &normalized_tags),
                        |_| None,
                    )
                    .await?;
                }

                // 新規記事の tag_article_counts を再計算する（draft でも冪等なので常に実行）
                observe_query(
                    "tag_article_counts_sync",
                    TAG_ARTICLE_COUNTS_SYNC_SQL,
                    sync_tag_article_counts(&mut tx, user_id),
                    |_| None,
                )
                .await?;

                tx.commit().await?;

                Ok(UpsertResult::Created(ArticleId::new(article_id)))
            }
        }
    }
}

/// find_by_user_id_and_slug と同じ列を、slug だけで引く（/admin のプレビュー。下書きも含む）
const ARTICLE_BY_SLUG_SQL: &str = r#"
    WITH RECURSIVE tag_paths AS (
        SELECT tag_id, name::text AS path
        FROM tags
        WHERE parent_tag_id IS NULL
        UNION ALL
        SELECT t.tag_id, tp.path || '/' || t.name
        FROM tags t
        JOIN tag_paths tp ON t.parent_tag_id = tp.tag_id
    )
    SELECT
        a.article_id,
        a.title,
        a.slug,
        a.user_id,
        a.content,
        a.content_html,
        COALESCE(a.small_ogp, false) AS small_ogp,
        a.thumbnail,
        a.description,
        a.status,
        (SELECT string_agg(tp.path, ',')
         FROM articles_tags at2
         JOIN tag_paths tp ON at2.tag_id = tp.tag_id
         WHERE at2.article_id = a.article_id) AS tag_names,
        a.published_at,
        a.created_at,
        a.updated_at
    FROM articles a
    WHERE a.slug = $1
    "#;

/// /admin の一覧。本文は読まない
const ADMIN_SUMMARIES_SQL: &str = r#"
    SELECT a.user_id, u.name AS user_name, a.slug, a.title, a.status,
           a.published_at, a.created_at, a.updated_at
    FROM articles a
    JOIN users u ON u.user_id = a.user_id
    ORDER BY a.updated_at DESC
"#;

#[derive(FromRow)]
struct AdminSummaryRow {
    user_id: Uuid,
    user_name: String,
    slug: String,
    title: String,
    status: String,
    published_at: Option<DateTime<Utc>>,
    created_at: Option<DateTime<Utc>>,
    updated_at: Option<DateTime<Utc>>,
}

#[async_trait]
impl ArticlesRepository for ArticlesRepositoryImpl {
    async fn find_by_user_id_and_slug(
        &self,
        user_id: &UserId,
        slug: &str,
    ) -> Result<Option<Article>, anyhow::Error> {
        // タグは再帰CTE（隣接リストをフルパスに展開）で取得。読み取りで得た
        // tags は upsert 時の差分比較（tags_changed）にも使う
        let sql = r#"
            WITH RECURSIVE tag_paths AS (
                SELECT tag_id, name::text AS path
                FROM tags
                WHERE parent_tag_id IS NULL
                UNION ALL
                SELECT t.tag_id, tp.path || '/' || t.name
                FROM tags t
                JOIN tag_paths tp ON t.parent_tag_id = tp.tag_id
            )
            SELECT
                a.article_id,
                a.title,
                a.slug,
                a.user_id,
                a.content,
                a.content_html,
                COALESCE(a.small_ogp, false) AS small_ogp,
                a.thumbnail,
                a.description,
                a.status,
                (SELECT string_agg(tp.path, ',')
                 FROM articles_tags at2
                 JOIN tag_paths tp ON at2.tag_id = tp.tag_id
                 WHERE at2.article_id = a.article_id) AS tag_names,
                a.published_at,
                a.created_at,
                a.updated_at
            FROM articles a
            WHERE a.user_id = $1 AND a.slug = $2
            "#;
        let row: Option<ArticleRow> = observe_query(
            "article_by_user_and_slug",
            sql,
            sqlx::query_as(sql)
                .bind(*user_id.as_uuid())
                .bind(slug)
                .fetch_optional(&self.db.pool()),
            |row| Some(i64::from(row.is_some())),
        )
        .await?;

        row.map(Article::try_from).transpose()
    }

    async fn find_by_slug(&self, slug: &str) -> Result<Option<Article>, anyhow::Error> {
        let row: Option<ArticleRow> = observe_query(
            "article_by_slug",
            ARTICLE_BY_SLUG_SQL,
            sqlx::query_as(ARTICLE_BY_SLUG_SQL)
                .bind(slug)
                .fetch_optional(&self.db.pool()),
            |row| Some(i64::from(row.is_some())),
        )
        .await?;
        row.map(Article::try_from).transpose()
    }

    async fn list_admin_summaries(&self) -> Result<Vec<AdminArticleSummary>, anyhow::Error> {
        let rows: Vec<AdminSummaryRow> = observe_query(
            "admin_article_summaries",
            ADMIN_SUMMARIES_SQL,
            sqlx::query_as(ADMIN_SUMMARIES_SQL).fetch_all(&self.db.pool()),
            |rows| i64::try_from(rows.len()).ok(),
        )
        .await?;
        Ok(rows
            .into_iter()
            .map(|r| AdminArticleSummary {
                user_id: UserId::new(r.user_id),
                user_name: r.user_name,
                slug: r.slug,
                title: r.title,
                status: r.status,
                published_at: r.published_at,
                created_at: r.created_at,
                updated_at: r.updated_at,
            })
            .collect())
    }

    async fn list_slugs(&self, user_id: &UserId) -> Result<Vec<String>, anyhow::Error> {
        let sql = "SELECT slug FROM articles WHERE user_id = $1 ORDER BY slug";
        let slugs: Vec<(String,)> = observe_query(
            "article_slugs_by_user",
            sql,
            sqlx::query_as(sql)
                .bind(*user_id.as_uuid())
                .fetch_all(&self.db.pool()),
            |rows| i64::try_from(rows.len()).ok(),
        )
        .await?;
        Ok(slugs.into_iter().map(|(slug,)| slug).collect())
    }

    /// DSQL は楽観的同時実行制御で、同じ行を同時に書いたトランザクションはコミット時に
    /// 40001 で失敗する（同じ記事への Webhook が重なったときなど）。読み直しからやり直す
    async fn upsert_article(
        &self,
        input: UpsertArticleInput,
    ) -> Result<UpsertResult, anyhow::Error> {
        let mut attempt = 1;
        loop {
            match self.upsert_article_once(&input).await {
                Err(e) if attempt < UPSERT_MAX_ATTEMPTS && is_occ_conflict(&e) => {
                    tracing::warn!(
                        slug = input.slug.as_str(),
                        attempt,
                        error = %e,
                        "article upsert conflicted, retrying"
                    );
                    tokio::time::sleep(std::time::Duration::from_millis(100 * u64::from(attempt)))
                        .await;
                    attempt += 1;
                }
                result => return result,
            }
        }
    }
}

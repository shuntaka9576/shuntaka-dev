use std::collections::HashMap;
use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use derive_new::new;
use kernel::model::article::{
    Article, ArticleId, ArticleSummary, Content, ContentHtml, Description, Slug, Status, TagFilter,
    TagFilterMode, Thumbnail, Title, UserId,
};
use kernel::repository::users_articles::{
    ArticleSummaryPage, TagFacet, TagFacetsResult, UsersArticlesRepository,
};
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use crate::database::ConnectionPool;
use crate::observability::observe_query;

/// タグで絞ったあとのファセット集計を打ち切るまでの時間。
/// DSQL は statement_timeout を設定できないので、クライアント側で待つのをやめる
const FILTERED_FACETS_TIMEOUT: Duration = Duration::from_secs(8);

// ─────────────────────────────────────────
// Row types
// ─────────────────────────────────────────

/// 一覧取得（2クエリ方式）用の行。タグは別クエリで取得する。
#[derive(FromRow)]
struct ArticleSummaryBaseRow {
    article_id: Uuid,
    title: String,
    slug: String,
    user_id: Uuid,
    thumbnail: Option<String>,
    description: String,
    status: String,
    published_at: Option<DateTime<Utc>>,
    created_at: Option<DateTime<Utc>>,
    updated_at: Option<DateTime<Utc>>,
}

impl TryFrom<ArticleSummaryBaseRow> for ArticleSummary {
    type Error = anyhow::Error;

    fn try_from(row: ArticleSummaryBaseRow) -> Result<Self, Self::Error> {
        let status = Status::new(row.status).map_err(|e| anyhow::anyhow!("Invalid status: {e}"))?;

        Ok(ArticleSummary::new(
            ArticleId::new(row.article_id),
            Title::new(row.title),
            Slug::new(row.slug),
            UserId::new(row.user_id),
            row.thumbnail.map(Thumbnail::new),
            Description::new(row.description),
            status,
            Vec::new(), // タグは後からマージする
            row.published_at,
            row.created_at,
            row.updated_at,
        ))
    }
}

/// タグ取得クエリ用の行
#[derive(FromRow)]
struct ArticleTagsRow {
    article_id: Uuid,
    tag_names: String,
}

/// 詳細取得用の行（タグは相関サブクエリで1行にまとめる）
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

fn parse_tag_names(tag_names: Option<String>) -> Vec<String> {
    let mut tags: Vec<String> = tag_names
        .map(|s| s.split(',').map(str::to_string).collect())
        .unwrap_or_default();
    tags.sort();
    tags
}

impl TryFrom<ArticleRow> for Article {
    type Error = anyhow::Error;

    fn try_from(row: ArticleRow) -> Result<Self, Self::Error> {
        let status = Status::new(row.status).map_err(|e| anyhow::anyhow!("Invalid status: {e}"))?;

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
            parse_tag_names(row.tag_names),
            row.published_at,
            row.created_at,
            row.updated_at,
        ))
    }
}

// ─────────────────────────────────────────
// SQL building helpers
// ─────────────────────────────────────────

/// タグのフルパス（aws/lambda/snapstart）を隣接リストから組み立てる CTE の本体。
/// 非再帰の項を text にそろえる（varchar(255) のままだと、連結した再帰の項と型が合わない）
const TAG_PATHS_CTE: &str = "tag_paths AS (
    SELECT tag_id, name::text AS path FROM tags WHERE parent_tag_id IS NULL
    UNION ALL
    SELECT t.tag_id, tp.path || '/' || t.name FROM tags t
    JOIN tag_paths tp ON t.parent_tag_id = tp.tag_id
)";

/// パスの末尾セグメント（leaf 名）を返す。"aws/lambda" → "lambda"
fn leaf_of_path(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// タグパスのリストから leaf 名で tag_id を解決する。
/// 返り値は paths と同じ順序で、該当タグが DB に存在しない場合は None。
async fn resolve_tag_ids_for_paths(
    pool: &PgPool,
    paths: &[String],
) -> Result<Vec<Option<Uuid>>, anyhow::Error> {
    if paths.is_empty() {
        return Ok(vec![]);
    }
    let leaves: Vec<String> = paths.iter().map(|p| leaf_of_path(p).to_string()).collect();
    let rows: Vec<(Uuid, String)> =
        sqlx::query_as("SELECT tag_id, name FROM tags WHERE name = ANY($1)")
            .bind(&leaves)
            .fetch_all(pool)
            .await?;
    let name_to_id: HashMap<String, Uuid> = rows.into_iter().map(|(id, name)| (name, id)).collect();
    Ok(leaves
        .iter()
        .map(|leaf| name_to_id.get(leaf).copied())
        .collect())
}

/// ページ内の記事 ID リストに対するタグを取得し、article_id → タグリストのマップを返す。
async fn fetch_article_tags(
    pool: &PgPool,
    article_ids: &[Uuid],
) -> Result<HashMap<Uuid, Vec<String>>, anyhow::Error> {
    if article_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let sql = format!(
        r#"WITH RECURSIVE {TAG_PATHS_CTE}
SELECT at2.article_id, string_agg(tp.path, ',' ORDER BY tp.path) AS tag_names
FROM articles_tags at2
JOIN tag_paths tp ON at2.tag_id = tp.tag_id
WHERE at2.article_id = ANY($1)
GROUP BY at2.article_id"#
    );
    let rows: Vec<ArticleTagsRow> = sqlx::query_as(sqlx::AssertSqlSafe(sql))
        .bind(article_ids)
        .fetch_all(pool)
        .await?;
    let mut map: HashMap<Uuid, Vec<String>> = HashMap::new();
    for row in rows {
        let mut tags: Vec<String> = row.tag_names.split(',').map(str::to_string).collect();
        tags.sort();
        map.insert(row.article_id, tags);
    }
    Ok(map)
}

/// タグの絞り込みに使う CTE の本体と、記事（別名 `a`）に掛ける WHERE の条件を返す。
/// 選んだタグの tag_id は uuid[] の `$1` 1 つで渡す。
///
/// - AND: 選んだタグそれぞれについて、その子孫を含むどれかのタグが付いている記事。
///   「選んだタグのうち、記事に当てはまらないものが 1 つも無い」と書く
/// - OR: 選んだタグのどれかの子孫を含むタグが付いている記事
///
/// 一覧とファセット集計で共有する。条件の中の別名（`fat`、`req`）は外側の問い合わせと重ならないものにする
fn tag_filter_parts(mode: &TagFilterMode) -> (&'static str, &'static str) {
    match mode {
        TagFilterMode::And => (
            "tag_descendants AS (
    SELECT tag_id, tag_id AS root_tag_id FROM tags WHERE tag_id = ANY($1)
    UNION ALL
    SELECT t.tag_id, td.root_tag_id FROM tags t
    JOIN tag_descendants td ON t.parent_tag_id = td.tag_id
)",
            "  AND NOT EXISTS (
      SELECT 1 FROM unnest($1::uuid[]) AS req(root_tag_id)
      WHERE NOT EXISTS (
          SELECT 1 FROM articles_tags fat
          JOIN tag_descendants td ON fat.tag_id = td.tag_id
          WHERE td.root_tag_id = req.root_tag_id AND fat.article_id = a.article_id))",
        ),
        TagFilterMode::Or => (
            "tag_descendants AS (
    SELECT tag_id FROM tags WHERE tag_id = ANY($1)
    UNION ALL
    SELECT t.tag_id FROM tags t
    JOIN tag_descendants td ON t.parent_tag_id = td.tag_id
)",
            "  AND EXISTS (
      SELECT 1 FROM articles_tags fat
      JOIN tag_descendants td ON fat.tag_id = td.tag_id
      WHERE fat.article_id = a.article_id)",
        ),
    }
}

/// 一覧と件数の SQL を作る。
/// バインド順: タグで絞るときは $1 = tag_ids (uuid[])、続けて user_name, limit, offset（件数は user_name まで）
fn build_list_sql(filter: Option<&TagFilterMode>) -> (String, String) {
    let (cte, conds, user) = match filter {
        None => (String::new(), "", "$1"),
        Some(mode) => {
            let (cte_body, conds) = tag_filter_parts(mode);
            (format!("WITH RECURSIVE {cte_body}\n"), conds, "$2")
        }
    };
    let (limit, offset) = if filter.is_some() {
        ("$3", "$4")
    } else {
        ("$2", "$3")
    };
    // published_at が NULL の公開記事は無い前提だが、MySQL と同じく末尾に並べる（PostgreSQL の DESC は NULL が先頭）
    let list = format!(
        "{cte}SELECT a.article_id, a.title, a.slug, a.user_id, a.thumbnail, a.description,
    a.status, a.published_at, a.created_at, a.updated_at
FROM articles a
WHERE a.user_id = (SELECT user_id FROM users WHERE name = {user})
  AND a.status = 'published'
{conds}
ORDER BY a.published_at DESC NULLS LAST, a.article_id DESC
LIMIT {limit} OFFSET {offset}"
    );
    let count = format!(
        "{cte}SELECT COUNT(*)
FROM articles a
WHERE a.user_id = (SELECT user_id FROM users WHERE name = {user})
  AND a.status = 'published'
{conds}"
    );
    (list, count)
}

/// ファセット集計の SQL を作る。
/// バインド順: タグで絞るときは $1 = tag_ids (uuid[])、続けて user_name
fn build_facets_sql(filter: Option<&TagFilterMode>) -> String {
    match filter {
        // フィルタなし（パネル初期表示・SSR 埋め込み用）: tag_article_counts 前計算テーブルを
        // そのまま読むだけなので O(タグ数) で終わる。type 列は廃止済み概念（書き込みは定数 'all'）だが、
        // 型を横断して SUM で読む
        None => format!(
            r#"WITH RECURSIVE {TAG_PATHS_CTE}
SELECT tp.path, SUM(tac.article_count)::bigint AS cnt
FROM tag_article_counts tac
JOIN tag_paths tp ON tp.tag_id = tac.tag_id
WHERE tac.user_id = (SELECT user_id FROM users WHERE name = $1)
GROUP BY tac.tag_id, tp.path
HAVING SUM(tac.article_count) > 0
ORDER BY cnt DESC, tp.path ASC"#
        ),
        // フィルタあり（タグ選択後の再集計）: 絞り込み後の記事集合を祖先のタグに数え上げる。
        // 集計は anc_tag_id で行い、tag_paths の JOIN は集計後の高々タグ数行に対して行う
        Some(mode) => {
            let (cte_body, conds) = tag_filter_parts(mode);
            format!(
                r#"WITH RECURSIVE
{TAG_PATHS_CTE},
tag_ancestors AS (
    SELECT tag_id AS leaf_tag_id, tag_id AS anc_tag_id FROM tags
    UNION ALL
    SELECT ta.leaf_tag_id, t.parent_tag_id AS anc_tag_id FROM tag_ancestors ta
    JOIN tags t ON t.tag_id = ta.anc_tag_id WHERE t.parent_tag_id IS NOT NULL
),
{cte_body}
SELECT tp.path, agg.cnt
FROM (
    SELECT ta.anc_tag_id, COUNT(DISTINCT ats.article_id) AS cnt
    FROM articles a
    JOIN articles_tags ats ON ats.article_id = a.article_id
    JOIN tag_ancestors ta ON ta.leaf_tag_id = ats.tag_id
    WHERE a.user_id = (SELECT user_id FROM users WHERE name = $2)
      AND a.status = 'published'
    {conds}
    GROUP BY ta.anc_tag_id
    HAVING COUNT(DISTINCT ats.article_id) > 0
) agg
JOIN tag_paths tp ON tp.tag_id = agg.anc_tag_id
ORDER BY agg.cnt DESC, tp.path ASC"#
            )
        }
    }
}

/// タグの絞り込みを tag_id に解決する。
/// - None: 絞り込まない
/// - Some(None): 結果が空と決まった（AND で未知のタグがある、OR で全部未知）
/// - Some(Some(ids)): この tag_id で絞る
async fn resolve_filter(
    pool: &PgPool,
    tag_filter: Option<&TagFilter>,
) -> Result<Option<Option<Vec<Uuid>>>, anyhow::Error> {
    let Some(filter) = tag_filter.filter(|f| !f.is_empty()) else {
        return Ok(None);
    };
    let resolved = resolve_tag_ids_for_paths(pool, &filter.paths).await?;
    let ids = match filter.mode {
        // AND モード: 1つでも未知のタグがあれば空
        TagFilterMode::And if resolved.iter().any(Option::is_none) => None,
        TagFilterMode::And => Some(resolved.into_iter().flatten().collect()),
        // OR モード: 未知のタグは除外する。全て未知なら空
        TagFilterMode::Or => {
            let ids: Vec<Uuid> = resolved.into_iter().flatten().collect();
            (!ids.is_empty()).then_some(ids)
        }
    };
    Ok(Some(ids))
}

// ─────────────────────────────────────────
// Repository implementation
// ─────────────────────────────────────────

#[derive(new)]
pub struct UsersArticlesRepositoryImpl {
    db: ConnectionPool,
}

#[async_trait]
impl UsersArticlesRepository for UsersArticlesRepositoryImpl {
    async fn find_published_by_user_name(
        &self,
        user_name: &str,
        tag_filter: Option<&TagFilter>,
        offset: u64,
        limit: u64,
    ) -> Result<ArticleSummaryPage, anyhow::Error> {
        let pool = self.db.pool();

        let tag_ids = match resolve_filter(&pool, tag_filter).await? {
            None => None,
            Some(None) => {
                return Ok(ArticleSummaryPage {
                    articles: vec![],
                    total_count: 0,
                });
            }
            Some(Some(ids)) => Some(ids),
        };
        let filter_mode = tag_ids.as_ref().and(tag_filter.map(|f| &f.mode));
        let (list_sql, count_sql) = build_list_sql(filter_mode);

        // PostgreSQL は符号なし整数を受け取れないので i64 にする
        let limit = i64::try_from(limit)?;
        let offset = i64::try_from(offset)?;

        let rows_future = {
            let mut q =
                sqlx::query_as::<_, ArticleSummaryBaseRow>(sqlx::AssertSqlSafe(list_sql.as_str()));
            if let Some(ids) = &tag_ids {
                q = q.bind(ids);
            }
            q = q.bind(user_name).bind(limit).bind(offset);
            observe_query(
                "article_list",
                list_sql.as_str(),
                q.fetch_all(&pool),
                |rows| Some(rows.len() as i64),
            )
        };

        let count_future = {
            let mut q = sqlx::query_as::<_, (i64,)>(sqlx::AssertSqlSafe(count_sql.as_str()));
            if let Some(ids) = &tag_ids {
                q = q.bind(ids);
            }
            q = q.bind(user_name);
            observe_query(
                "article_list_count",
                count_sql.as_str(),
                q.fetch_one(&pool),
                |_| Some(1),
            )
        };

        // 一覧と件数は独立しているので並列に投げ、往復の待ちを 1 回分にする
        let (rows, total_count) = tokio::try_join!(rows_future, count_future)?;

        let mut articles: Vec<ArticleSummary> = rows
            .into_iter()
            .map(ArticleSummary::try_from)
            .collect::<Result<_, _>>()?;

        // ページ内記事のタグを別クエリで取得してマージする
        if !articles.is_empty() {
            let article_ids: Vec<Uuid> = articles.iter().map(|a| *a.article_id.as_uuid()).collect();
            let mut tags_map = fetch_article_tags(&pool, &article_ids).await?;
            for article in &mut articles {
                if let Some(tags) = tags_map.remove(article.article_id.as_uuid()) {
                    article.tags = tags;
                }
            }
        }

        Ok(ArticleSummaryPage {
            articles,
            total_count: u64::try_from(total_count.0)?,
        })
    }

    async fn find_published_by_user_name_and_slug(
        &self,
        user_name: &str,
        slug: &str,
    ) -> Result<Option<Article>, anyhow::Error> {
        // 詳細ページは常に1記事のため、相関サブクエリ方式を維持する
        let detail_sql = format!(
            r#"WITH RECURSIVE {TAG_PATHS_CTE}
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
JOIN users u ON a.user_id = u.user_id
WHERE a.status = 'published' AND a.slug = $1 AND u.name = $2"#
        );
        let row: Option<ArticleRow> = observe_query(
            "article_detail",
            detail_sql.as_str(),
            sqlx::query_as(sqlx::AssertSqlSafe(detail_sql.as_str()))
                .bind(slug)
                .bind(user_name)
                .fetch_optional(&self.db.pool()),
            |row| Some(i64::from(row.is_some())),
        )
        .await?;

        row.map(Article::try_from).transpose()
    }

    async fn find_tag_facets(
        &self,
        user_name: &str,
        tag_filter: Option<&TagFilter>,
    ) -> Result<TagFacetsResult, anyhow::Error> {
        let pool = self.db.pool();

        let tag_ids = match resolve_filter(&pool, tag_filter).await? {
            None => None,
            Some(None) => return Ok(TagFacetsResult { facets: vec![] }),
            Some(Some(ids)) => Some(ids),
        };
        let filter_mode = tag_ids.as_ref().and(tag_filter.map(|f| &f.mode));
        let facets_sql = build_facets_sql(filter_mode);

        let mut q = sqlx::query_as::<_, (String, i64)>(sqlx::AssertSqlSafe(facets_sql.as_str()));
        if let Some(ids) = &tag_ids {
            q = q.bind(ids);
        }
        q = q.bind(user_name);

        let query = observe_query(
            "tag_facets",
            facets_sql.as_str(),
            q.fetch_all(&pool),
            |rows| Some(rows.len() as i64),
        );
        let rows: Vec<(String, i64)> = if tag_ids.is_some() {
            // 絞り込み後の集計は記事数に比例して重くなるので、待つ時間に上限を置く
            tokio::time::timeout(FILTERED_FACETS_TIMEOUT, query)
                .await
                .map_err(|_| {
                    anyhow::anyhow!(
                        "tag facets query timed out after {}s",
                        FILTERED_FACETS_TIMEOUT.as_secs()
                    )
                })??
        } else {
            query.await?
        };

        let facets = rows
            .into_iter()
            .map(|(path, cnt)| TagFacet {
                path,
                count: u64::try_from(cnt).unwrap_or(0),
            })
            .collect();

        Ok(TagFacetsResult { facets })
    }
}

// ─────────────────────────────────────────
// Unit tests
// ─────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leaf_of_path_single_segment() {
        assert_eq!(leaf_of_path("rust"), "rust");
    }

    #[test]
    fn leaf_of_path_two_segments() {
        assert_eq!(leaf_of_path("tech/rust"), "rust");
    }

    #[test]
    fn leaf_of_path_three_segments() {
        assert_eq!(leaf_of_path("tech/aws/lambda"), "lambda");
    }

    #[test]
    fn leaf_of_path_empty_str() {
        // split('/').rev().next() on "" yields "", which we return as-is
        assert_eq!(leaf_of_path(""), "");
    }

    #[test]
    fn tag_filter_and_requires_every_selected_root() {
        let (cte, conds) = tag_filter_parts(&TagFilterMode::And);
        assert!(
            cte.contains("root_tag_id"),
            "AND CTE keeps the root of each descendant"
        );
        assert!(
            cte.contains("= ANY($1)"),
            "tag ids come as one uuid[] parameter"
        );
        assert!(
            conds.contains("NOT EXISTS"),
            "AND is written as relational division"
        );
        assert!(conds.contains("unnest($1::uuid[])"));
    }

    #[test]
    fn tag_filter_or_matches_any_descendant() {
        let (cte, conds) = tag_filter_parts(&TagFilterMode::Or);
        assert!(
            !cte.contains("root_tag_id"),
            "OR CTE does not need the root"
        );
        assert!(cte.contains("= ANY($1)"));
        assert_eq!(conds.matches("EXISTS").count(), 1);
        assert!(!conds.contains("NOT EXISTS"));
    }

    #[test]
    fn list_sql_numbers_parameters_without_filter() {
        let (list, count) = build_list_sql(None);
        assert!(!list.contains("WITH RECURSIVE"));
        assert!(list.contains("WHERE name = $1"));
        assert!(list.contains("LIMIT $2 OFFSET $3"));
        assert!(list.contains("DESC NULLS LAST"));
        assert!(count.contains("WHERE name = $1"));
        assert!(!count.contains("$2"));
    }

    #[test]
    fn list_sql_numbers_parameters_with_filter() {
        for mode in [TagFilterMode::And, TagFilterMode::Or] {
            let (list, count) = build_list_sql(Some(&mode));
            assert!(list.starts_with("WITH RECURSIVE tag_descendants"));
            assert!(list.contains("WHERE name = $2"));
            assert!(list.contains("LIMIT $3 OFFSET $4"));
            assert!(count.contains("WHERE name = $2"));
            assert!(!count.contains("$3"));
        }
    }

    #[test]
    fn facets_sql_numbers_parameters() {
        let unfiltered = build_facets_sql(None);
        assert!(unfiltered.contains("FROM tag_article_counts"));
        assert!(unfiltered.contains("WHERE name = $1"));
        // PostgreSQL の HAVING は SELECT の別名を参照できない
        assert!(!unfiltered.contains("HAVING cnt"));

        let filtered = build_facets_sql(Some(&TagFilterMode::And));
        assert!(filtered.contains("tag_descendants AS"));
        assert!(filtered.contains("WHERE name = $2"));
        assert!(!filtered.contains("HAVING cnt"));
    }

    #[test]
    fn no_mysql_only_syntax_left() {
        let mut sqls = vec![build_facets_sql(None)];
        for mode in [TagFilterMode::And, TagFilterMode::Or] {
            let (list, count) = build_list_sql(Some(&mode));
            sqls.extend([list, count, build_facets_sql(Some(&mode))]);
        }
        for sql in sqls {
            for mysql_only in ["GROUP_CONCAT", "SEPARATOR", "SIGNED", "/*+", "?"] {
                assert!(!sql.contains(mysql_only), "{mysql_only} in {sql}");
            }
        }
    }
}

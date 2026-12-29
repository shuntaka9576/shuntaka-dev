//! /admin の画面が読む API（記事の一覧と、1 件のプレビュー）。
//!
//! どれも CloudFront の署名付き Cookie（apps/auth が発行する）が要る。CloudFront の key group が先に確かめ、
//! ここでも同じ公開鍵で確かめ直す。公開鍵が無ければ閉じる（503）。読むだけで、書き換える API は持たない。

use std::collections::HashMap;

use axum::{
    Json,
    extract::{Path, Request, State},
    http::{HeaderMap, HeaderName, HeaderValue, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use chrono::{DateTime, Utc};
use infrastructure::cloudinary::client::{CloudinaryClient, CloudinaryClientImpl};
use kernel::model::article::UserId;
use kernel::model::article_sync_state::ArticleSyncState;
use kernel::repository::articles::AdminArticleSummary;
use markdown::convert_markdown_to_html;
use registry::AppRegistry;
use serde::Serialize;

use crate::error::AppError;

/// 署名付き Cookie の policy の Resource の末尾。apps/auth の CDN_COOKIE_SCOPES と揃える
const ADMIN_RESOURCE_PATH: &str = "/api/admin/*";

// 下書きを含むので、CDN にもブラウザにも残さない
const NO_STORE: [(HeaderName, HeaderValue); 2] = [
    (
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    ),
    (
        HeaderName::from_static("x-robots-tag"),
        HeaderValue::from_static("noindex, nofollow"),
    ),
];

/// Cookie ヘッダー（複数あれば全部）から名前と値を取り出す。同じ名前が重なれば先のものを使う
fn parse_cookies(headers: &HeaderMap) -> HashMap<&str, &str> {
    let mut cookies = HashMap::new();
    for value in headers.get_all(header::COOKIE) {
        let Ok(value) = value.to_str() else { continue };
        for pair in value.split(';') {
            if let Some((name, value)) = pair.trim().split_once('=') {
                cookies.entry(name.trim()).or_insert(value.trim());
            }
        }
    }
    cookies
}

pub async fn require_admin_cookie(
    State(registry): State<AppRegistry>,
    request: Request,
    next: Next,
) -> Response {
    let Some(verifier) = registry.admin_cookie_verifier() else {
        return AppError::service_unavailable("admin API is not configured").into_response();
    };
    let cookies = parse_cookies(request.headers());
    if let Err(reason) = verifier.verify(
        |name| cookies.get(name).copied(),
        ADMIN_RESOURCE_PATH,
        Utc::now(),
    ) {
        tracing::info!(%reason, "admin cookie rejected");
        return AppError::forbidden("forbidden").into_response();
    }
    next.run(request).await
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminSyncStateResponse {
    pub state: &'static str,
    pub result: Option<&'static str>,
    pub commit_sha: String,
    pub received_at: String,
    pub imported_at: Option<String>,
    pub error: Option<String>,
}

impl From<&ArticleSyncState> for AdminSyncStateResponse {
    fn from(s: &ArticleSyncState) -> Self {
        Self {
            state: s.state.as_str(),
            result: s.result.map(|r| r.as_str()),
            commit_sha: s.commit_sha.clone(),
            received_at: s.received_at.to_rfc3339(),
            imported_at: s.imported_at.map(|d| d.to_rfc3339()),
            error: s.error.clone(),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminArticleItem {
    pub slug: String,
    /// 記事がまだ articles に無い（初めての取り込みの途中か失敗）ときは None
    pub user_name: Option<String>,
    pub title: Option<String>,
    pub status: Option<String>,
    pub published_at: Option<String>,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    /// 最後の push の取り込みの状態。この仕組みより前の記事で、まだ push の無いものは None
    pub sync: Option<AdminSyncStateResponse>,
}

#[derive(Debug, Serialize)]
pub struct AdminArticlesResponse {
    pub articles: Vec<AdminArticleItem>,
}

fn rfc3339(value: Option<DateTime<Utc>>) -> Option<String> {
    value.map(|d| d.to_rfc3339())
}

/// 記事と取り込みの状態を slug（と利用者）で突き合わせる。状態だけがある行（記事がまだ無い）も出す。
/// 並びは記事の更新日時の新しい順で、記事の無い行は受け取った日時で混ぜる（並べ替えは画面でもできる）
pub fn merge_admin_items(
    summaries: Vec<AdminArticleSummary>,
    states: &[ArticleSyncState],
) -> Vec<AdminArticleItem> {
    let mut by_key: HashMap<(UserId, String), &ArticleSyncState> = states
        .iter()
        .map(|s| ((s.user_id.clone(), s.slug.clone()), s))
        .collect();
    let mut items: Vec<(DateTime<Utc>, AdminArticleItem)> = Vec::new();
    for a in summaries {
        let sync = by_key.remove(&(a.user_id.clone(), a.slug.clone()));
        let order = sync
            .map(|s| s.received_at)
            .into_iter()
            .chain(a.updated_at)
            .max()
            .unwrap_or(DateTime::<Utc>::MIN_UTC);
        items.push((
            order,
            AdminArticleItem {
                slug: a.slug,
                user_name: Some(a.user_name),
                title: Some(a.title),
                status: Some(a.status),
                published_at: rfc3339(a.published_at),
                created_at: rfc3339(a.created_at),
                updated_at: rfc3339(a.updated_at),
                sync: sync.map(AdminSyncStateResponse::from),
            },
        ));
    }
    for s in by_key.into_values() {
        items.push((
            s.received_at,
            AdminArticleItem {
                slug: s.slug.clone(),
                user_name: None,
                title: None,
                status: None,
                published_at: None,
                created_at: None,
                updated_at: None,
                sync: Some(AdminSyncStateResponse::from(s)),
            },
        ));
    }
    items.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.slug.cmp(&b.1.slug)));
    items.into_iter().map(|(_, item)| item).collect()
}

pub async fn get_admin_articles(
    State(registry): State<AppRegistry>,
) -> Result<([(HeaderName, HeaderValue); 2], Json<AdminArticlesResponse>), AppError> {
    let articles = registry.articles_repository();
    let sync_states = registry.article_sync_states_repository();
    let (summaries, states) =
        tokio::try_join!(articles.list_admin_summaries(), sync_states.list_all(),)
            .map_err(|e| AppError::internal("Failed to list admin articles", e))?;
    let articles = merge_admin_items(summaries, &states);
    Ok((NO_STORE, Json(AdminArticlesResponse { articles })))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminArticleResponse {
    pub slug: String,
    pub title: String,
    pub description: String,
    pub status: String,
    pub content_html: String,
    pub thumbnail: Option<String>,
    /// 自動生成の OGP 画像（Cloudinary の署名付き URL）。公開の記事の API と同じ
    pub ogp_url: String,
    pub small_ogp: bool,
    pub tags: Vec<String>,
    pub published_at: Option<String>,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
}

pub async fn get_admin_article(
    State(registry): State<AppRegistry>,
    Path(slug): Path<String>,
) -> Result<([(HeaderName, HeaderValue); 2], Json<AdminArticleResponse>), AppError> {
    let article = registry
        .articles_repository()
        .find_by_slug(&slug)
        .await
        .map_err(|e| AppError::internal("Failed to find article", e))?
        .ok_or_else(|| AppError::not_found("Article not found"))?;

    let config = registry.webhook_config();
    let cloudinary = CloudinaryClientImpl::new(
        config.cloudinary_cloud_name.clone(),
        config.cloudinary_api_secret.clone(),
    );
    let title = article.title.into_inner();
    // 取り込みで事前生成した HTML を返す。無い旧い行だけここで変換する（公開の記事の API と同じ）
    let content_html = match article.content_html {
        Some(html) => html.into_inner(),
        None => {
            let markdown_content = article.content.into_inner();
            tokio::task::spawn_blocking(move || convert_markdown_to_html(&markdown_content))
                .await
                .map_err(|e| AppError::internal("Failed to convert markdown", e))?
        }
    };
    let ogp_url = cloudinary.create_signed_ogp_url(&config.ogp_public_id, &title, "webp");

    Ok((
        NO_STORE,
        Json(AdminArticleResponse {
            slug: article.slug.into_inner(),
            title,
            description: article.description.into_inner(),
            status: article.status.into_inner(),
            content_html,
            thumbnail: article.thumbnail.map(|t| t.into_inner()),
            ogp_url,
            small_ogp: article.small_ogp,
            tags: article.tags,
            published_at: rfc3339(article.published_at),
            created_at: rfc3339(article.created_at),
            updated_at: rfc3339(article.updated_at),
        }),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use kernel::model::article_sync_state::{SyncResult, SyncState};
    use uuid::Uuid;

    fn at(minute: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 29, 12, minute, 0).unwrap()
    }

    fn summary(user: &UserId, slug: &str, updated: u32) -> AdminArticleSummary {
        AdminArticleSummary {
            user_id: user.clone(),
            user_name: "shuntaka".to_string(),
            slug: slug.to_string(),
            title: format!("title of {slug}"),
            status: "published".to_string(),
            published_at: Some(at(0)),
            created_at: Some(at(0)),
            updated_at: Some(at(updated)),
        }
    }

    fn state(user: &UserId, slug: &str, state: SyncState, received: u32) -> ArticleSyncState {
        ArticleSyncState {
            user_id: user.clone(),
            slug: slug.to_string(),
            state,
            result: (state == SyncState::Imported).then_some(SyncResult::Updated),
            commit_sha: "a".repeat(40),
            received_at: at(received),
            imported_at: None,
            error: None,
        }
    }

    #[test]
    fn merges_states_into_articles_and_keeps_state_only_rows() {
        let user = UserId::new(Uuid::new_v4());
        let items = merge_admin_items(
            vec![summary(&user, "old", 1), summary(&user, "edited", 2)],
            &[
                state(&user, "edited", SyncState::Imported, 30),
                state(&user, "brand-new", SyncState::Importing, 40),
            ],
        );
        let slugs: Vec<&str> = items.iter().map(|i| i.slug.as_str()).collect();
        // 新しく push されたものから並ぶ（記事の無い行も受け取った日時で混ざる）
        assert_eq!(slugs, ["brand-new", "edited", "old"]);
        assert_eq!(items[0].title, None);
        assert_eq!(items[0].sync.as_ref().unwrap().state, "importing");
        assert_eq!(items[1].sync.as_ref().unwrap().result, Some("updated"));
        assert!(items[2].sync.is_none());
    }

    #[test]
    fn does_not_attach_another_users_state() {
        let a = UserId::new(Uuid::new_v4());
        let b = UserId::new(Uuid::new_v4());
        let items = merge_admin_items(
            vec![summary(&a, "same", 1)],
            &[state(&b, "same", SyncState::Failed, 2)],
        );
        assert_eq!(items.len(), 2);
        assert!(items.iter().any(|i| i.title.is_some() && i.sync.is_none()));
        assert!(items.iter().any(|i| i.title.is_none() && i.sync.is_some()));
    }

    #[test]
    fn parses_cookie_headers_and_keeps_the_first_duplicate() {
        let mut headers = HeaderMap::new();
        headers.append(
            header::COOKIE,
            HeaderValue::from_static("CloudFront-Policy=p1; CloudFront-Signature=s~1_"),
        );
        headers.append(
            header::COOKIE,
            HeaderValue::from_static("CloudFront-Policy=p2; x=1"),
        );
        let cookies = parse_cookies(&headers);
        assert_eq!(cookies.get("CloudFront-Policy"), Some(&"p1"));
        assert_eq!(cookies.get("CloudFront-Signature"), Some(&"s~1_"));
        assert_eq!(cookies.get("x"), Some(&"1"));
    }
}

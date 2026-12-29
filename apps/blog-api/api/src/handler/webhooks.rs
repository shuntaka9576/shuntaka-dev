use axum::{Json, body::Bytes, extract::State, http::HeaderMap};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use chrono::{DateTime, Utc};
use futures::future::join_all;
use infrastructure::github::lfs::LfsClient;
use infrastructure::github::{GitHubAppClient, GitHubAppClientImpl, PushEvent};
use infrastructure::webhook::verify_signature;
use kernel::model::article::{Slug, UserId};
use kernel::model::frontmatter::ArticleFrontmatter;
use kernel::repository::articles::UpsertArticleInput;
use markdown::convert_markdown_to_html;
use registry::AppRegistry;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::LazyLock;
use tracing::{error, info, warn};
use utoipa::ToSchema;

use crate::error::AppError;
use crate::image_sync::{GitHubImageSource, ImageSyncReport, manifest_key, sync_images};
use crate::materials_sync::{GitHubMaterialSource, LockSettings, sync_materials, with_lock};
use crate::sync_state::{
    ArticleOutcome, PushContext, article_slug, plan_sync_states, pushed_article_slugs, sync_result,
};

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct WebhookResponse {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub processed: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub succeeded: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failed: Option<usize>,
    /// 記事の画像の同期の結果。同期しない環境や、同期に失敗したときは省く
    #[serde(skip_serializing_if = "Option::is_none")]
    pub images: Option<ImageSyncSummary>,
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct ImageSyncSummary {
    pub uploaded: usize,
    pub deleted: usize,
    pub unchanged: usize,
    pub failed: usize,
}

impl From<&ImageSyncReport> for ImageSyncSummary {
    fn from(report: &ImageSyncReport) -> Self {
        Self {
            uploaded: report.uploaded.len(),
            deleted: report.deleted.len(),
            unchanged: report.unchanged,
            failed: report.failed.len(),
        }
    }
}

/// Web Function から Event Function への Event invoke で受け渡す封筒。Event Function の
/// Lambda Web Adapter が非 HTTP イベントを AWS_LWA_PASS_THROUGH_PATH (POST /events) へ転送してくる。
/// /events は CloudFront の /api/* 経由でも外部から到達できるため、
/// 受信時と同じバイト列で署名を再検証できるよう body は base64 で保持する。
#[derive(Debug, Serialize, Deserialize)]
pub struct GithubPushEnvelope {
    pub signature: String,
    pub body_b64: String,
    /// Web Function が受け付けた時刻。記事の取り込みの状態（article_sync_states）を、後の push の
    /// 行を前の push で上書きしないよう比べるのに使う。無ければ Event Function が受け取った時刻にする
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub received_at: Option<DateTime<Utc>>,
}

fn extract_branch_name(git_ref: &str) -> Option<String> {
    static BRANCH_NAME_RE: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"^refs/heads/(.+)$").unwrap());
    BRANCH_NAME_RE
        .captures(git_ref)
        .and_then(|caps| caps.get(1))
        .map(|m| m.as_str().to_string())
}

/// push イベントを検証し、対象ブランチなら Some(PushEvent) を返す。
/// 対象外 (push 以外・対象外ブランチ等) は Err ではなく Ok(None) 相当の
/// skipped レスポンスを返せるよう、WebhookResponse を返す。
fn screen_push_event(
    event_type: &str,
    parsed_body: serde_json::Value,
) -> Result<Result<PushEvent, WebhookResponse>, AppError> {
    if event_type != "push" {
        return Ok(Err(WebhookResponse {
            status: "skipped".to_string(),
            message: Some(format!("Not a push event: {event_type}")),
            processed: None,
            succeeded: None,
            failed: None,
            images: None,
        }));
    }

    let push_event: PushEvent = serde_json::from_value(parsed_body)
        .map_err(|e| AppError::bad_request_with("Invalid payload", e))?;

    let branch_name = match extract_branch_name(&push_event.git_ref) {
        Some(name) => name,
        None => {
            warn!("Invalid git ref: {}", push_event.git_ref);
            return Ok(Err(WebhookResponse {
                status: "skipped".to_string(),
                message: Some(format!("Invalid git ref: {}", push_event.git_ref)),
                processed: None,
                succeeded: None,
                failed: None,
                images: None,
            }));
        }
    };

    if !["main", "master"].contains(&branch_name.as_str()) {
        info!("Skipping non-target branch: {}", branch_name);
        return Ok(Err(WebhookResponse {
            status: "skipped".to_string(),
            message: Some(format!("Not a target branch: {branch_name}")),
            processed: None,
            succeeded: None,
            failed: None,
            images: None,
        }));
    }

    Ok(Ok(push_event))
}

#[utoipa::path(
    post,
    path = "/webhooks/github",
    responses(
        (status = 200, description = "Webhook accepted or processed", body = WebhookResponse),
        (status = 400, description = "Invalid payload"),
        (status = 401, description = "Unauthorized - Invalid or missing signature"),
        (status = 404, description = "User not found"),
        (status = 500, description = "Internal server error")
    ),
    tag = "webhooks"
)]
pub async fn handle_github_webhook(
    State(registry): State<AppRegistry>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<WebhookResponse>, AppError> {
    // Get config from registry
    let config = registry.webhook_config();

    // Verify X-Hub-Signature-256 signature
    let signature = headers
        .get("X-Hub-Signature-256")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| {
            warn!("Missing X-Hub-Signature-256 header");
            AppError::unauthorized("Missing X-Hub-Signature-256 header")
        })?;

    // Verify signature using webhook secret embedded at deploy time.
    verify_signature(&config.github_webhook_secret, &body, signature).map_err(|e| {
        warn!("Webhook signature verification failed: {}", e);
        AppError::unauthorized("Invalid signature")
    })?;

    // Parse JSON body
    let parsed_body: serde_json::Value =
        serde_json::from_slice(&body).map_err(|e| AppError::bad_request_with("Invalid JSON", e))?;

    // Get X-GitHub-Event header
    let event_type = headers
        .get("X-GitHub-Event")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");

    info!("Received GitHub webhook: event_type={}", event_type);

    let push_event = match screen_push_event(event_type, parsed_body)? {
        Ok(push_event) => push_event,
        Err(skipped) => return Ok(Json(skipped)),
    };

    info!(
        "Processing push event: ref={}, repo={}",
        push_event.git_ref, push_event.repository.full_name
    );

    let received_at = Utc::now();
    // GitHub の配信は 10 秒で切れる。記録が遅いときは諦めて取り込みを先に進める（取り込みの結果は後で書く）
    let marked_user = tokio::time::timeout(
        RECORD_RECEIVED_TIMEOUT,
        record_received(&registry, &push_event, received_at),
    )
    .await
    .unwrap_or_else(|_| {
        warn!("timed out marking the pushed articles as importing");
        None
    });

    // GitHub の webhook 配信タイムアウトは 10 秒固定のため、全記事スキャンを伴う
    // 実処理は Event Function への Event invoke に逃がして即座に 200 を返す。
    // ローカル開発 (Lambda 外) では invoker が無いので従来どおりインラインで処理する。
    match registry.event_invoker() {
        Some(invoker) => {
            let envelope = GithubPushEnvelope {
                signature: signature.to_string(),
                body_b64: BASE64.encode(&body),
                received_at: Some(received_at),
            };
            let payload = serde_json::to_vec(&envelope)
                .map_err(|e| AppError::internal("Failed to serialize envelope", e))?;

            if let Err(e) = invoker.invoke_async(payload).await {
                let error =
                    AppError::internal("Failed to invoke event function for async processing", e);
                // 取り込みが走らないので、importing にした記事を failed にする
                if let Some(user_id) = marked_user
                    && let Err(record_error) = registry
                        .article_sync_states_repository()
                        .fail_importing(&user_id, received_at, &describe(&error))
                        .await
                {
                    warn!(error = %record_error, "failed to mark the importing articles as failed");
                }
                return Err(error);
            }

            info!(
                "Queued push event for async processing: ref={}, repo={}",
                push_event.git_ref, push_event.repository.full_name
            );

            Ok(Json(WebhookResponse {
                status: "accepted".to_string(),
                message: Some("Queued for async processing".to_string()),
                processed: None,
                succeeded: None,
                failed: None,
                images: None,
            }))
        }
        None => process_push_event(&registry, push_event, received_at)
            .await
            .map(Json),
    }
}

/// 受付で importing を書くのに使える時間。GitHub の配信の期限（10 秒）より十分短くする
const RECORD_RECEIVED_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

/// 受付で、push に載った記事を importing にする（/admin に早く出すため）。失敗しても受付は止めない。
/// importing にした利用者を返す
async fn record_received(
    registry: &AppRegistry,
    push_event: &PushEvent,
    received_at: DateTime<Utc>,
) -> Option<UserId> {
    let slugs = pushed_article_slugs(&registry.webhook_config().articles_dir, &push_event.commits);
    if slugs.is_empty() {
        return None;
    }
    let user_id = match registry
        .users_repository()
        .find_by_installation_id(push_event.installation.id)
        .await
    {
        Ok(Some(user_id)) => user_id,
        Ok(None) => return None,
        Err(e) => {
            warn!(error = %e, "failed to find the user to record the received articles");
            return None;
        }
    };
    match registry
        .article_sync_states_repository()
        .mark_importing(&user_id, &slugs, &push_event.after, received_at)
        .await
    {
        Ok(()) => Some(user_id),
        Err(e) => {
            warn!(error = %e, "failed to mark the pushed articles as importing");
            None
        }
    }
}

/// Event Function に Event invoke されたイベントの受け口 (Lambda Web Adapter の passthrough)。
/// CloudFront 経由でも外部から到達できるため、封筒内の署名を必ず再検証する。
pub async fn handle_lambda_events(
    State(registry): State<AppRegistry>,
    body: Bytes,
) -> Result<Json<WebhookResponse>, AppError> {
    let envelope: GithubPushEnvelope = serde_json::from_slice(&body)
        .map_err(|e| AppError::bad_request_with("Invalid event payload", e))?;

    let webhook_body = BASE64
        .decode(&envelope.body_b64)
        .map_err(|e| AppError::bad_request_with("Invalid base64 body", e))?;

    let config = registry.webhook_config();
    verify_signature(
        &config.github_webhook_secret,
        &webhook_body,
        &envelope.signature,
    )
    .map_err(|e| {
        warn!("Event signature verification failed: {}", e);
        AppError::unauthorized("Invalid signature")
    })?;

    let parsed_body: serde_json::Value = serde_json::from_slice(&webhook_body)
        .map_err(|e| AppError::bad_request_with("Invalid JSON", e))?;

    // 封筒は push イベントだけを運ぶので event_type は固定で通す
    let push_event = match screen_push_event("push", parsed_body)? {
        Ok(push_event) => push_event,
        Err(skipped) => return Ok(Json(skipped)),
    };

    info!(
        "Processing async push event: ref={}, repo={}",
        push_event.git_ref, push_event.repository.full_name
    );

    // received_at は署名の外にある。先の時刻を書かれると、後の push の行が古いとして捨てられ続けるので、
    // 今より先の値は今にする
    let now = Utc::now();
    let received_at = envelope.received_at.map_or(now, |at| at.min(now));
    process_push_event(&registry, push_event, received_at)
        .await
        .map(Json)
}

/// push イベントの実処理。articles ディレクトリの全 markdown を取得して upsert する。
/// GitHub の配信タイムアウトを気にしなくてよい経路 (Event Function / ローカル) で呼ばれる。
/// 記事ごとの結果は article_sync_states に書く (/admin の articles の画面が読む)
async fn process_push_event(
    registry: &AppRegistry,
    push_event: PushEvent,
    received_at: DateTime<Utc>,
) -> Result<WebhookResponse, AppError> {
    // Resolve user_id from installation_id
    let user_id = registry
        .users_repository()
        .find_by_installation_id(push_event.installation.id)
        .await
        .map_err(|e| AppError::internal("Failed to find user by installation_id", e))?
        .ok_or_else(|| {
            error!(
                "User not found for installation_id: {}",
                push_event.installation.id
            );
            AppError::not_found("User not found")
        })?;
    let push = PushContext {
        user_id,
        commit_sha: push_event.after.clone(),
        received_at,
    };

    match import_articles(registry, &push_event, &push).await {
        Ok(response) => Ok(response),
        Err(e) => {
            // 取り込みごと止まったら、この push で importing にした記事をまとめて failed にする
            if let Err(record_error) = registry
                .article_sync_states_repository()
                .fail_importing(&push.user_id, push.received_at, &describe(&e))
                .await
            {
                warn!(error = %record_error, "failed to mark the importing articles as failed");
            }
            Err(e)
        }
    }
}

/// 取り込みごと止まった理由。/admin にだけ出す
fn describe(error: &AppError) -> String {
    match &error.source {
        Some(source) => format!("{}: {source:#}", error.message),
        None => error.message.clone(),
    }
}

async fn import_articles(
    registry: &AppRegistry,
    push_event: &PushEvent,
    push: &PushContext,
) -> Result<WebhookResponse, AppError> {
    let config = registry.webhook_config();

    // Create GitHub client using app PEM embedded at deploy time.
    let github_client = GitHubAppClientImpl::new(
        config.github_app_id.clone(),
        config.github_app_secret_pem.clone(),
    );

    let access_token = github_client
        .get_access_token(push_event.installation.id)
        .await
        .map_err(|e| AppError::internal("Failed to get GitHub access token", e))?;

    // Get owner name
    let owner = push_event
        .repository
        .owner
        .name
        .as_ref()
        .unwrap_or(&push_event.repository.owner.login);

    // 画像を先に揃える。記事が公開された時点で、記事が参照する画像が S3 にあるようにする
    let images = match extract_branch_name(&push_event.git_ref) {
        Some(branch) => {
            sync_repository_images(
                registry,
                &github_client,
                owner,
                &push_event.repository.name,
                &branch,
                &access_token,
            )
            .await
        }
        None => None,
    };

    // List files in articles directory
    let contents = github_client
        .list_contents(
            owner,
            &push_event.repository.name,
            &config.articles_dir,
            &access_token,
        )
        .await
        .map_err(|e| AppError::internal("Failed to list articles directory", e))?;

    // Filter markdown files
    let file_paths: Vec<_> = contents
        .into_iter()
        .filter(|c| c.content_type == "file" && c.name.ends_with(".md"))
        .map(|c| c.path)
        .collect();

    info!("Found {} markdown files", file_paths.len());

    // Fetch all file contents in parallel
    let fetch_futures = file_paths.iter().map(|path| {
        github_client.get_content(owner, &push_event.repository.name, path, &access_token)
    });
    let fetch_results = join_all(fetch_futures).await;

    let mut outcomes: BTreeMap<String, ArticleOutcome> = BTreeMap::new();
    for (file_path, fetch_result) in file_paths.iter().zip(fetch_results) {
        let slug = article_slug(&config.articles_dir, file_path).unwrap_or_else(|| {
            file_path
                .rsplit('/')
                .next()
                .unwrap_or(file_path)
                .trim_end_matches(".md")
                .to_string()
        });
        let outcome = match fetch_result {
            Ok(file_content) => {
                match import_article(
                    registry,
                    &github_client,
                    &push.user_id,
                    &slug,
                    &file_content,
                )
                .await
                {
                    Ok(result) => ArticleOutcome::Imported(sync_result(&result)),
                    Err(error) => ArticleOutcome::Failed(error),
                }
            }
            Err(e) => ArticleOutcome::Failed(format!("Failed to fetch content: {e}")),
        };
        if let ArticleOutcome::Failed(error) = &outcome {
            warn!("Article processing error: slug={}, error={}", slug, error);
        }
        outcomes.insert(slug, outcome);
    }

    let processed = outcomes.len();
    let failed = outcomes
        .values()
        .filter(|o| matches!(o, ArticleOutcome::Failed(_)))
        .count();
    let succeeded = processed - failed;

    info!(
        "Webhook processing complete: processed={}, succeeded={}, failed={}",
        processed, succeeded, failed
    );

    record_sync_states(registry, push, &outcomes).await;

    // materials は記事の後に揃える。記事の反映を待たせず、失敗しても記事の取り込みは失敗にしない
    if let Some(branch) = extract_branch_name(&push_event.git_ref) {
        sync_repository_materials(
            registry,
            &github_client,
            owner,
            &push_event.repository.name,
            &branch,
            &access_token,
            &push.commit_sha,
        )
        .await;
    }

    Ok(WebhookResponse {
        status: "success".to_string(),
        message: None,
        processed: Some(processed),
        succeeded: Some(succeeded),
        failed: Some(failed),
        images,
    })
}

/// 記事 1 本を取り込む。失敗したときは理由を返す (article_sync_states の error に入る)
async fn import_article(
    registry: &AppRegistry,
    github_client: &GitHubAppClientImpl,
    user_id: &UserId,
    slug: &str,
    file_content: &infrastructure::github::GitHubFileContent,
) -> Result<kernel::repository::articles::UpsertResult, String> {
    let markdown = github_client
        .decode_content(file_content)
        .map_err(|e| format!("Failed to decode content: {e}"))?;

    let (frontmatter, content) = ArticleFrontmatter::parse(&markdown)
        .map_err(|e| format!("Failed to parse frontmatter: {e}"))?;

    // content が変わった場合と新規作成時のみ HTML を再生成する。
    // それ以外は None を渡して既存の content_html を維持する。
    // 既存レコードの埋め戻しは tools/content-html-backfill で行う
    // （webhook 経由だと UPDATE で updated_at が更新されてしまうため）
    let existing = registry
        .articles_repository()
        .find_by_user_id_and_slug(user_id, slug)
        .await
        .map_err(|e| format!("Database error: {e}"))?;

    let needs_html = match &existing {
        Some(article) => article.content.as_str() != content,
        None => true,
    };

    let content_html = if needs_html {
        // OGP リンクカードや GitHub 埋め込みで同期 HTTP フェッチが走るため
        // blocking スレッドで実行して tokio ワーカーを塞がない
        let markdown_content = content.clone();
        let html = tokio::task::spawn_blocking(move || convert_markdown_to_html(&markdown_content))
            .await
            .map_err(|e| format!("Failed to convert markdown: {e}"))?;
        Some(html)
    } else {
        None
    };

    let input = UpsertArticleInput {
        user_id: user_id.clone(),
        slug: Slug::new(slug.to_string()),
        title: frontmatter.title,
        content,
        content_html,
        description: frontmatter.description,
        thumbnail: frontmatter.thumbnail,
        small_ogp: frontmatter.small_ogp,
        should_publish: frontmatter.publish,
        tags: frontmatter.tags,
    };

    match registry.articles_repository().upsert_article(input).await {
        Ok(result) => {
            info!("Article upserted: slug={}, result={:?}", slug, result);
            Ok(result)
        }
        Err(e) => {
            error!("Failed to upsert article: slug={}, error={}", slug, e);
            Err(format!("Database error: {e}"))
        }
    }
}

/// 記事ごとの取り込みの結果と、リポジトリから消えた記事を article_sync_states に書く。
/// 失敗しても取り込みは成功のままにする (警告のログだけ)
async fn record_sync_states(
    registry: &AppRegistry,
    push: &PushContext,
    outcomes: &BTreeMap<String, ArticleOutcome>,
) {
    let repo = registry.article_sync_states_repository();
    let existing = match repo.list_by_user(&push.user_id).await {
        Ok(rows) => rows,
        Err(e) => {
            warn!(error = %e, "failed to read the article sync states");
            return;
        }
    };
    let article_slugs: BTreeSet<String> = match registry
        .articles_repository()
        .list_slugs(&push.user_id)
        .await
    {
        Ok(slugs) => slugs.into_iter().collect(),
        Err(e) => {
            warn!(error = %e, "failed to list the article slugs");
            return;
        }
    };
    let plan = plan_sync_states(push, outcomes, &existing, &article_slugs, Utc::now());
    if let Err(e) = repo.upsert(&plan.upserts).await {
        warn!(error = %e, "failed to write the article sync states");
    }
    if !plan.deletes.is_empty()
        && let Err(e) = repo
            .delete(&push.user_id, &plan.deletes, push.received_at)
            .await
    {
        warn!(error = %e, "failed to delete the article sync states");
    }
    info!(
        written = plan.upserts.len(),
        deleted = plan.deletes.len(),
        "recorded the article sync states"
    );
}

/// 記事リポジトリの materials を S3 に揃える。MATERIALS_BUCKET が無いステージでは何もしない
async fn sync_repository_materials(
    registry: &AppRegistry,
    github_client: &GitHubAppClientImpl,
    owner: &str,
    repo: &str,
    branch: &str,
    access_token: &str,
    commit: &str,
) {
    let Some(deps) = registry.materials_sync() else {
        return;
    };
    let lfs = LfsClient::new();
    let source = GitHubMaterialSource {
        client: github_client,
        lfs: &lfs,
        owner,
        repo,
        branch,
        token: access_token,
        materials_dir: &deps.materials_dir,
    };
    // 続けて push されたときは、先の同期が終わってから今の木で揃える
    let manifest_key = crate::materials_sync::manifest_key(owner, repo);
    let result = with_lock(
        deps.store.as_ref(),
        &crate::materials_sync::lock_key(owner, repo),
        &LockSettings::default(),
        || {
            sync_materials(
                &source,
                deps.store.as_ref(),
                deps.cdn.as_deref(),
                &manifest_key,
                commit,
                Utc::now(),
            )
        },
    )
    .await;
    match result {
        Ok(report) => {
            for (path, reason) in &report.failed {
                warn!("Materials sync error: path={}, error={}", path, reason);
            }
            info!(
                "Materials sync complete: uploaded={}, deleted={}, unchanged={}, failed={}",
                report.uploaded.len(),
                report.deleted.len(),
                report.unchanged,
                report.failed.len()
            );
        }
        Err(e) => error!("Materials sync failed: {:#}", e),
    }
}

/// 記事リポジトリの画像を S3 に揃える。失敗しても記事の同期は続ける (次の push でやり直す)
async fn sync_repository_images(
    registry: &AppRegistry,
    github_client: &GitHubAppClientImpl,
    owner: &str,
    repo: &str,
    branch: &str,
    access_token: &str,
) -> Option<ImageSyncSummary> {
    let Some(deps) = registry.image_sync() else {
        info!("Image sync is disabled (IMAGES_BUCKET is not set)");
        return None;
    };
    let source = GitHubImageSource {
        client: github_client,
        owner,
        repo,
        branch,
        token: access_token,
        images_dir: &deps.images_dir,
    };
    match sync_images(
        &source,
        deps.store.as_ref(),
        deps.cdn.as_deref(),
        &manifest_key(owner, repo),
    )
    .await
    {
        Ok(report) => {
            for (path, reason) in &report.failed {
                warn!("Image sync error: path={}, error={}", path, reason);
            }
            if !report.skipped.is_empty() {
                info!("Skipped unsupported files in images: {:?}", report.skipped);
            }
            info!(
                "Image sync complete: uploaded={:?}, deleted={:?}, unchanged={}, failed={}",
                report.uploaded,
                report.deleted,
                report.unchanged,
                report.failed.len()
            );
            Some(ImageSyncSummary::from(&report))
        }
        Err(e) => {
            error!("Image sync failed: {:#}", e);
            None
        }
    }
}

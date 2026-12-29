use api::observability::observe_request;
use api::request_start::{mark_ready, mark_started, record_request_start};
use api::route::admin::build_admin_routers;
use api::route::build_swagger_router;
use api::route::health::build_health_check_routers;
use api::route::users_articles::build_users_articles_routers;
use api::route::webhooks::build_webhooks_routers;
use infrastructure::cloudfront_cookie::CloudFrontCookieVerifier;
use infrastructure::images::cdn::{CdnInvalidator, CloudFrontInvalidator};
use infrastructure::images::store::{ObjectStore, S3ObjectStore};
use infrastructure::lambda::{EventInvoker, LambdaEventInvoker};
use registry::{AppRegistry, ImageSyncDeps, MaterialsSyncDeps, WebhookConfig};
use std::sync::Arc;

use adapter::database::{ConnectionPool, connect_database_with};
use anyhow::{Error, Result};
use axum::Router;
use shared::config::AppConfig;
use shared::telemetry::Telemetry;
use tokio::net::TcpListener;
use tower_http::compression::CompressionLayer;
use tower_http::trace::{DefaultMakeSpan, DefaultOnResponse, TraceLayer};
use tracing::Level;
use tracing_subscriber::filter::Targets;
use tracing_subscriber::{Layer, layer::SubscriberExt, util::SubscriberInitExt};

fn main() -> Result<()> {
    // cold start の判定に使う。初期化の時間 (app.ready の initMs) をプロセスの起動から測る
    mark_started();

    // OTLP exporter (reqwest blocking client) は async context 内で生成すると
    // panic し得るため、tokio runtime を起動する前に初期化する。
    let telemetry = shared::telemetry::init_telemetry();

    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?
        .block_on(bootstrap(telemetry))
}

async fn bootstrap(telemetry: Option<Telemetry>) -> Result<()> {
    // CloudWatch の OTLP エンドポイントへの署名に使う認証情報を先に取っておく
    if let Some(t) = &telemetry {
        infrastructure::aws::keep_credentials_fresh(t.credentials.clone()).await;
    }

    // OTel layer は自クレート群の span (lambda.handler / db.query 等) だけを
    // export する。tower_http の request span まで送るとトレースが二重になる。
    let otel_layer = telemetry.map(|t| {
        tracing_opentelemetry::layer()
            .with_tracer(t.tracer)
            .with_filter(
                Targets::new()
                    .with_target("blog_api", Level::INFO)
                    .with_target("api", Level::INFO)
                    .with_target("adapter", Level::INFO)
                    .with_target("shared", Level::INFO)
                    .with_target("infrastructure", Level::INFO),
            )
    });

    tracing_subscriber::registry()
        .with(otel_layer)
        .with(tracing_subscriber::fmt::layer().json().with_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| {
                // shared と opentelemetry_sdk は OTel の送信の失敗を出す (成功は出さない)
                "blog_api=debug,api=debug,adapter=debug,infrastructure=debug,tower_http=debug,shared=info,opentelemetry_sdk=warn"
                    .into()
            }),
        ))
        .init();

    let app_config = AppConfig::new()?;
    let pool = connect_database_with(&app_config.database).await?;

    let webhook_config = WebhookConfig {
        github_app_id: app_config.webhook.github_app_id,
        github_app_secret_pem: app_config.webhook.github_app_secret_pem,
        github_webhook_secret: app_config.webhook.github_webhook_secret,
        articles_dir: app_config.webhook.articles_dir,
        cloudinary_cloud_name: app_config.webhook.cloudinary_cloud_name,
        cloudinary_api_key: app_config.webhook.cloudinary_api_key,
        cloudinary_api_secret: app_config.webhook.cloudinary_api_secret,
        ogp_public_id: app_config.webhook.ogp_public_id,
    };

    // Web Function 上でのみ Some。webhook の実処理を Event Function への Event invoke に逃がすために使う。
    // ローカル開発と Event Function 自身では None となり、webhook はインラインで処理される。
    let event_invoker = LambdaEventInvoker::from_env()
        .await
        .map(|invoker| Arc::new(invoker) as Arc<dyn EventInvoker>);

    // 記事の画像の同期は IMAGES_BUCKET を渡した Event Function (とローカル開発) でだけ行う。
    // materials の同期は MATERIALS_BUCKET も渡した Event Function でだけ行い、CloudFront の
    // invalidation は画像と同じ distribution に送る
    let (image_sync, materials_sync) = match app_config.webhook.images {
        Some(images) => {
            let sdk_config = infrastructure::aws::load_sdk_config().await;
            let cdn = images.distribution_id_parameter.map(|parameter| {
                Arc::new(CloudFrontInvalidator::new(&sdk_config, parameter))
                    as Arc<dyn CdnInvalidator>
            });
            let materials_sync = app_config.materials.map(|materials| MaterialsSyncDeps {
                materials_dir: materials.dir,
                store: Arc::new(S3ObjectStore::new(&sdk_config, materials.bucket))
                    as Arc<dyn ObjectStore>,
                cdn: cdn.clone(),
            });
            let image_sync = ImageSyncDeps {
                images_dir: images.dir,
                store: Arc::new(S3ObjectStore::new(&sdk_config, images.bucket))
                    as Arc<dyn ObjectStore>,
                cdn,
            };
            (Some(image_sync), materials_sync)
        }
        None => (None, None),
    };

    // 公開鍵が読めなければ admin の API だけを止める（公開の API は動かし続ける）
    let admin_cookie_verifier = app_config
        .admin_cookie_public_key
        .as_deref()
        .and_then(|pem| {
            CloudFrontCookieVerifier::from_public_key_pem(pem)
                .inspect_err(|e| tracing::error!(error = %e, "ADMIN_COOKIE_PUBLIC_KEY is invalid"))
                .ok()
        });

    let registry = AppRegistry::new(pool.clone(), webhook_config, event_invoker, image_sync)
        .await
        .with_admin_cookie_verifier(admin_cookie_verifier)
        .with_materials_sync(materials_sync);

    // ブラウザからは CloudFront の同一オリジン (/api/*)、ローカル開発は next dev の rewrites 経由で
    // 呼ばれるため CORS ヘッダーは付けない
    let app = Router::new()
        .merge(build_health_check_routers())
        .merge(build_users_articles_routers())
        .merge(build_webhooks_routers())
        .merge(build_admin_routers(registry.clone()))
        .merge(build_swagger_router())
        // route_layer なので MatchedPath (app.route) が取れる。
        .route_layer(axum::middleware::from_fn(observe_request))
        .layer(
            TraceLayer::new_for_http()
                .make_span_with(DefaultMakeSpan::new().level(Level::INFO))
                .on_response(DefaultOnResponse::new().level(Level::INFO)),
        )
        // syntect がインライン style を吐くため content_html が大きく、gzip の効果が高い
        .layer(CompressionLayer::new())
        // DSQL の認証トークンが古ければ、ハンドラが接続を張る前に作り直す（Lambda の凍結明け）
        .layer(axum::middleware::from_fn_with_state(pool, refresh_db_token))
        // 未マッチの 404 も含めて全リクエストに cold start の判定を付け、app.request を 1 行出す
        .layer(axum::middleware::from_fn(record_request_start))
        .with_state(registry);

    let listener = TcpListener::bind(&app_config.server.bind_addr).await?;
    // bind した時点で接続を受け付ける。初期化を待ったリクエストはこの直後に届く
    mark_ready();

    println!("Listening on {}", app_config.server.bind_addr);

    let result = axum::serve(listener, app).await.map_err(Error::from);
    shared::telemetry::shutdown();
    result
}

async fn refresh_db_token(
    axum::extract::State(pool): axum::extract::State<ConnectionPool>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    pool.refresh_token_if_stale().await;
    next.run(request).await
}

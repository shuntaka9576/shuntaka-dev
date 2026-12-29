use std::sync::Arc;

use adapter::{
    database::ConnectionPool,
    repository::{
        article_sync_states::ArticleSyncStatesRepositoryImpl, articles::ArticlesRepositoryImpl,
        health::HealthCheckRepositoryImpl, users::UsersRepositoryImpl,
        users_articles::UsersArticlesRepositoryImpl,
    },
};
use infrastructure::cloudfront_cookie::CloudFrontCookieVerifier;
use infrastructure::images::cdn::CdnInvalidator;
use infrastructure::images::store::ObjectStore;
use infrastructure::lambda::EventInvoker;
use kernel::repository::{
    article_sync_states::ArticleSyncStatesRepository, articles::ArticlesRepository,
    health::HealthCheckRepository, users::UsersRepository, users_articles::UsersArticlesRepository,
};

/// Configuration for webhook processing
#[derive(Clone)]
pub struct WebhookConfig {
    pub github_app_id: String,
    pub github_app_secret_pem: String,
    pub github_webhook_secret: String,
    pub articles_dir: String,
    pub cloudinary_cloud_name: String,
    pub cloudinary_api_key: String,
    pub cloudinary_api_secret: String,
    pub ogp_public_id: String,
}

/// 記事の画像の同期に使うもの。IMAGES_BUCKET を渡した環境 (Event Function とローカル開発) でだけ Some
#[derive(Clone)]
pub struct ImageSyncDeps {
    /// 記事リポジトリの中で画像を置くディレクトリ
    pub images_dir: String,
    pub store: Arc<dyn ObjectStore>,
    /// None なら CloudFront のキャッシュを消さない
    pub cdn: Option<Arc<dyn CdnInvalidator>>,
}

/// materials の同期に使うもの。MATERIALS_BUCKET を渡した Event Function でだけ Some
#[derive(Clone)]
pub struct MaterialsSyncDeps {
    /// 記事リポジトリの中で materials を置くディレクトリ
    pub materials_dir: String,
    pub store: Arc<dyn ObjectStore>,
    /// None なら CloudFront のキャッシュを消さない
    pub cdn: Option<Arc<dyn CdnInvalidator>>,
}

#[derive(Clone)]
pub struct AppRegistry {
    health_check_repository: Arc<dyn HealthCheckRepository>,
    users_articles_repository: Arc<dyn UsersArticlesRepository>,
    articles_repository: Arc<dyn ArticlesRepository>,
    users_repository: Arc<dyn UsersRepository>,
    article_sync_states_repository: Arc<dyn ArticleSyncStatesRepository>,
    webhook_config: WebhookConfig,
    /// Web Function でのみ Some。webhook の実処理を Event Function への Event invoke に逃がすために使う。
    event_invoker: Option<Arc<dyn EventInvoker>>,
    image_sync: Option<ImageSyncDeps>,
    materials_sync: Option<MaterialsSyncDeps>,
    /// /api/admin/* の署名付き Cookie を確かめる。ADMIN_COOKIE_PUBLIC_KEY が無ければ None（admin の API は 503）
    admin_cookie_verifier: Option<Arc<CloudFrontCookieVerifier>>,
}

impl AppRegistry {
    pub async fn new(
        pool: ConnectionPool,
        webhook_config: WebhookConfig,
        event_invoker: Option<Arc<dyn EventInvoker>>,
        image_sync: Option<ImageSyncDeps>,
    ) -> Self {
        let health_check_repository = Arc::new(HealthCheckRepositoryImpl::new(pool.clone()));
        let users_articles_repository = Arc::new(UsersArticlesRepositoryImpl::new(pool.clone()));
        let articles_repository = Arc::new(ArticlesRepositoryImpl::new(pool.clone()));
        let users_repository = Arc::new(UsersRepositoryImpl::new(pool.clone()));
        let article_sync_states_repository =
            Arc::new(ArticleSyncStatesRepositoryImpl::new(pool.clone()));

        Self {
            health_check_repository,
            users_articles_repository,
            articles_repository,
            users_repository,
            article_sync_states_repository,
            webhook_config,
            event_invoker,
            image_sync,
            materials_sync: None,
            admin_cookie_verifier: None,
        }
    }

    pub fn with_materials_sync(mut self, materials_sync: Option<MaterialsSyncDeps>) -> Self {
        self.materials_sync = materials_sync;
        self
    }

    pub fn with_admin_cookie_verifier(
        mut self,
        verifier: Option<CloudFrontCookieVerifier>,
    ) -> Self {
        self.admin_cookie_verifier = verifier.map(Arc::new);
        self
    }

    pub fn health_check_repository(&self) -> Arc<dyn HealthCheckRepository> {
        self.health_check_repository.clone()
    }

    pub fn users_articles_repository(&self) -> Arc<dyn UsersArticlesRepository> {
        self.users_articles_repository.clone()
    }

    pub fn articles_repository(&self) -> Arc<dyn ArticlesRepository> {
        self.articles_repository.clone()
    }

    pub fn users_repository(&self) -> Arc<dyn UsersRepository> {
        self.users_repository.clone()
    }

    pub fn article_sync_states_repository(&self) -> Arc<dyn ArticleSyncStatesRepository> {
        self.article_sync_states_repository.clone()
    }

    pub fn webhook_config(&self) -> &WebhookConfig {
        &self.webhook_config
    }

    pub fn event_invoker(&self) -> Option<Arc<dyn EventInvoker>> {
        self.event_invoker.clone()
    }

    pub fn image_sync(&self) -> Option<&ImageSyncDeps> {
        self.image_sync.as_ref()
    }

    pub fn materials_sync(&self) -> Option<&MaterialsSyncDeps> {
        self.materials_sync.as_ref()
    }

    pub fn admin_cookie_verifier(&self) -> Option<Arc<CloudFrontCookieVerifier>> {
        self.admin_cookie_verifier.clone()
    }
}

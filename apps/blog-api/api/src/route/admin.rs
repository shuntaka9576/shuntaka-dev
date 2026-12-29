use axum::{Router, middleware::from_fn_with_state, routing::get};
use registry::AppRegistry;

use crate::handler::admin::{get_admin_article, get_admin_articles, require_admin_cookie};

/// /admin の画面が読む API。CloudFront の /api/admin/* から来る（/api は外れている）。
/// どれも署名付き Cookie が要る（CloudFront の key group に加え、ここでも確かめる）
pub fn build_admin_routers(registry: AppRegistry) -> Router<AppRegistry> {
    Router::new()
        .route("/admin/articles", get(get_admin_articles))
        .route("/admin/articles/{slug}", get(get_admin_article))
        .route_layer(from_fn_with_state(registry, require_admin_cookie))
}

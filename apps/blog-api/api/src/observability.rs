//! リクエスト単位の span。
//!
//! この span (`lambda.handler`) の中で出たログにルートとメソッドが付き、配下に `db.query` /
//! `db.connect` 等の span がぶら下がる。`cold_start` は `request_start` の判定
//! (リクエストが実行環境の初期化を待ったか) をそのまま使う。リクエストごとの 1 行
//! (`app.request`) は `request_start` が出す。
//!
//! `Router::route_layer` で適用する前提 (ルーティング後に実行されるため
//! `MatchedPath` が取れる。未マッチの 404 には適用されない)。

use axum::extract::{MatchedPath, Request};
use axum::middleware::Next;
use axum::response::Response;
use tracing::Instrument;

use crate::request_start::RequestStart;

/// 全ルート共通のリクエストの span。`lambda.handler` span を張り、応答の status を記録する。
pub async fn observe_request(req: Request, next: Next) -> Response {
    let route = req
        .extensions()
        .get::<MatchedPath>()
        .map(|m| m.as_str().to_owned())
        .unwrap_or_else(|| req.uri().path().to_owned());
    let method = req.method().as_str().to_owned();

    // record_request_start (Router::layer の一番外側) が付けた判定。付いていない (テストなど) なら warm
    let cold_start = req
        .extensions()
        .get::<RequestStart>()
        .is_some_and(|start| start.cold_start);

    let span = tracing::info_span!(
        "lambda.handler",
        app.route = %route,
        http.request.method = %method,
        cold_start = cold_start,
        http.response.status_code = tracing::field::Empty,
    );

    async {
        let response = next.run(req).await;
        tracing::Span::current().record(
            "http.response.status_code",
            i64::from(response.status().as_u16()),
        );
        response
    }
    .instrument(span)
    .await
}

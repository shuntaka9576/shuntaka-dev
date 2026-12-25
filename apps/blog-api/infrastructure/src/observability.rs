//! 外部サービス呼び出し (GitHub 等) の span。
//!
//! `external.request` span で包み、この中で出たログに呼び出し先を付ける。
//!
//! span 属性にはトークン・署名・レスポンスボディを入れない。URL は実値ではなく
//! 低カーディナリティのテンプレート文字列 (`url.template`) で識別する。

use std::future::Future;

use tracing::Instrument;

/// 外部 API 呼び出し future を `external.request` span で包む。
///
/// - `service`: `github` のような論理サービス名
/// - `operation`: `get_access_token` のような呼び出し側メソッド名
/// - `method`: HTTP メソッド
/// - `url_template`: `repos/{owner}/{repo}/contents/{path}` のようなテンプレート
pub async fn observe_external_request<T, E, F>(
    service: &'static str,
    operation: &'static str,
    method: &'static str,
    url_template: &'static str,
    fut: F,
) -> Result<T, E>
where
    F: Future<Output = Result<T, E>>,
    E: std::fmt::Display,
{
    let span = tracing::info_span!(
        "external.request",
        peer.service = service,
        external.operation = operation,
        http.request.method = method,
        url.template = url_template,
        error.message = tracing::field::Empty,
    );

    let result = fut.instrument(span.clone()).await;

    if let Err(e) = &result {
        span.record("error.message", tracing::field::display(e));
    }

    result
}

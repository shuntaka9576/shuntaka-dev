//! HTTP and WebSocket. Listens on 127.0.0.1 only (never exposed to the LAN)
use std::sync::Arc;

use axum::Router;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, State};
use axum::http::{StatusCode, header};
use axum::response::{Html, IntoResponse, Json, Response};
use axum::routing::get;
use serde::Deserialize;
use tokio::sync::broadcast::error::RecvError;

use crate::App;
use crate::articles;
use crate::assets::{HTML_EMBED_JS, MERMAID_RENDERER_JS, StaticText};
use crate::images;

/// Browser → server (WebSocket)
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum BrowserMessage {
    /// A click in the article list
    Open { path: String },
}

type AppState = State<Arc<App>>;

pub fn router(app: Arc<App>) -> Router {
    Router::new()
        .route("/view", get(view))
        .route("/ws", get(ws))
        .route("/articles", get(list_articles))
        .route("/globals.css", get(globals_css))
        .route(
            "/client.js",
            get(|s: AppState| script(s, StaticText::Client)),
        )
        .route("/toc.js", get(|s: AppState| script(s, StaticText::Toc)))
        .route(
            "/mermaid.js",
            get(|s: AppState| script(s, StaticText::Mermaid)),
        )
        .route("/mermaid-renderer.js", get(mermaid_renderer))
        .route(
            "/html-embed.js",
            get(|| async { ([(header::CONTENT_TYPE, JS)], HTML_EMBED_JS) }),
        )
        .route("/favicon.png", get(favicon))
        .route("/images/{*path}", get(image))
        // Any other path serves the outer page (shell)
        .fallback(shell)
        .with_state(app)
}

async fn shell(State(app): AppState) -> Html<String> {
    Html(app.assets.text(StaticText::Shell).into_owned())
}

async fn view(State(app): AppState) -> Html<String> {
    let (title, html) = app.latest_content();
    Html(app.assets.view_page(title.as_deref(), &html))
}

const JS: &str = "text/javascript; charset=utf-8";

async fn script(State(app): AppState, file: StaticText) -> Response {
    (
        [(header::CONTENT_TYPE, JS)],
        app.assets.text(file).into_owned(),
    )
        .into_response()
}

async fn mermaid_renderer() -> Response {
    ([(header::CONTENT_TYPE, JS)], MERMAID_RENDERER_JS).into_response()
}

async fn globals_css(State(app): AppState) -> Response {
    // With --root this may run bun to compile the checkout's globals.css
    let assets = app.assets.clone();
    match tokio::task::spawn_blocking(move || assets.globals_css()).await {
        Ok(css) => ([(header::CONTENT_TYPE, "text/css; charset=utf-8")], css).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn favicon(State(app): AppState) -> Response {
    ([(header::CONTENT_TYPE, "image/png")], app.assets.favicon()).into_response()
}

/// An article image, served from the local images directory at the same path as shuntaka.dev
async fn image(State(app): AppState, Path(path): Path<String>) -> Response {
    let dir = app.images_dir.clone();
    let found = tokio::task::spawn_blocking(move || {
        let file = images::resolve(&dir, &path)?;
        // shuntaka.dev does not publish other file types, so the preview does not show them either
        let Some(content_type) = images::content_type(&file) else {
            eprintln!("{path}: shuntaka.dev does not publish this file type");
            return None;
        };
        let bytes = std::fs::read(&file).ok()?;
        if bytes.len() as u64 > images::MAX_PUBLISHED_BYTES {
            eprintln!(
                "{path}: {} bytes exceeds {} bytes; shuntaka.dev will not publish it",
                bytes.len(),
                images::MAX_PUBLISHED_BYTES
            );
        }
        Some((content_type, bytes))
    })
    .await
    .ok()
    .flatten();
    match found {
        Some((content_type, bytes)) => (
            [
                (header::CONTENT_TYPE, content_type),
                (header::CACHE_CONTROL, "no-store"),
            ],
            bytes,
        )
            .into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn list_articles(State(app): AppState) -> Json<serde_json::Value> {
    let dir = app.articles_dir.clone();
    let entries = tokio::task::spawn_blocking(move || articles::list_articles(&dir))
        .await
        .unwrap_or_default();
    Json(serde_json::json!({
        "articles": entries,
        "current": app.current_path().map(|p| p.to_string_lossy().into_owned()),
    }))
}

async fn ws(upgrade: WebSocketUpgrade, State(app): AppState) -> Response {
    upgrade.on_upgrade(move |socket| handle_socket(socket, app))
}

async fn handle_socket(mut socket: WebSocket, app: Arc<App>) {
    let mut events = app.events.subscribe();
    // Send a body rendered before this browser connected right away
    if let Some(payload) = app.latest_html_message()
        && socket.send(Message::Text(payload.into())).await.is_err()
    {
        return;
    }
    loop {
        tokio::select! {
            event = events.recv() => {
                let payload = match event {
                    Ok(payload) => payload,
                    // When messages were dropped, resend only the latest body
                    Err(RecvError::Lagged(_)) => match app.latest_html_message() {
                        Some(payload) => payload,
                        None => continue,
                    },
                    Err(RecvError::Closed) => break,
                };
                if socket.send(Message::Text(payload.into())).await.is_err() {
                    break;
                }
            }
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Text(text))) => {
                    if let Ok(BrowserMessage::Open { path }) = serde_json::from_str(&text) {
                        app.open(&path);
                    }
                }
                Some(Ok(_)) => {}
                Some(Err(_)) | None => break,
            },
        }
    }
}

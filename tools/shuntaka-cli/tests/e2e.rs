//! Runs the whole CLI against a temporary articles directory: file watching, rendering,
//! background fetching of link cards, the WebSocket protocol and the HTTP endpoints.
use std::net::SocketAddr;
use std::path::Path;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

const CARD_URL: &str = "https://example.com/card";
const OGP_PAGE: &str =
    r#"<html><head><meta property="og:title" content="Fetched Title"></head></html>"#;

/// Waits until a message matching `pred` arrives, skipping the others
async fn wait_for(ws: &mut Ws, what: &str, pred: impl Fn(&Value) -> bool) -> Value {
    let found = tokio::time::timeout(Duration::from_secs(10), async {
        while let Some(msg) = ws.next().await {
            if let Message::Text(text) = msg.expect("websocket error") {
                let value: Value = serde_json::from_str(&text).expect("invalid JSON");
                if pred(&value) {
                    return value;
                }
            }
        }
        panic!("websocket closed while waiting for {what}");
    })
    .await;
    found.unwrap_or_else(|_| panic!("timed out waiting for {what}"))
}

fn is_html_containing(msg: &Value, needle: &str) -> bool {
    msg["type"] == "html" && msg["html"].as_str().is_some_and(|h| h.contains(needle))
}

async fn get(addr: SocketAddr, path: &str) -> (String, String) {
    let url = format!("http://{addr}{path}");
    tokio::task::spawn_blocking(move || {
        let mut res = ureq::get(&url).call().expect("request failed");
        let content_type = res
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_string();
        (content_type, res.body_mut().read_to_string().unwrap())
    })
    .await
    .unwrap()
}

fn canonical(path: &Path) -> String {
    std::fs::canonicalize(path)
        .unwrap()
        .to_string_lossy()
        .into_owned()
}

#[tokio::test(flavor = "multi_thread")]
async fn previews_saves_switches_articles_and_serves_assets() {
    let dir = tempfile::tempdir().unwrap();
    let article = dir.path().join("a.md");
    let other = dir.path().join("b.md");
    std::fs::write(&article, "---\ntitle: \"Article A\"\n---\n# version one\n").unwrap();
    std::fs::write(&other, "---\ntitle: \"Article B\"\n---\n# article b body\n").unwrap();

    let server = shuntaka::start_with_fetch(
        shuntaka::Config {
            path: article.clone(),
            articles_dir: None,
            images_dir: None,
            port: 0,
            root: None,
        },
        Box::new(|url| {
            if url == CARD_URL {
                Ok(OGP_PAGE.to_string())
            } else {
                Err("offline".to_string())
            }
        }),
    )
    .await
    .unwrap();
    let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{}/ws", server.addr))
        .await
        .unwrap();

    // The first render reaches a browser that connects afterwards
    let initial = wait_for(&mut ws, "the initial render", |m| {
        is_html_containing(m, "version one")
    })
    .await;
    assert_eq!(initial["path"], canonical(&article));
    assert_eq!(initial["title"], "Article A");
    assert!(!initial["html"].as_str().unwrap().contains("Article A"));
    assert!(!initial["html"].as_str().unwrap().contains("title:"));

    // The title can change without a body edit, and must remain plain text.
    let title = "A & <em>更新</em>";
    std::fs::write(
        &article,
        format!("---\ntitle: '{title}'\n---\n# version one\n"),
    )
    .unwrap();
    let renamed = wait_for(&mut ws, "the title edit", |m| m["title"] == title).await;
    assert_eq!(renamed["html"], initial["html"]);
    let (_, view) = get(server.addr, "/view").await;
    assert!(view.contains(r#"<div class="article-title">A &amp; &lt;em&gt;更新&lt;/em&gt;</div>"#));

    // Saving renders right away with the plain URL, then again once the card is fetched
    std::fs::write(
        &article,
        format!("---\ntitle: \"Article A\"\n---\n# version two\n\n{CARD_URL}\n"),
    )
    .unwrap();
    let saved = wait_for(&mut ws, "the render after saving", |m| {
        is_html_containing(m, "version two")
    })
    .await;
    assert!(!saved["html"].as_str().unwrap().contains("Fetched Title"));
    let fetched = wait_for(&mut ws, "the link card", |m| {
        is_html_containing(m, "Fetched Title")
    })
    .await;
    assert_eq!(fetched["title"], "Article A");

    // HTTP endpoints
    let (_, shell) = get(server.addr, "/").await;
    assert!(shell.contains(r#"<ul id="articles">"#));
    let (_, view) = get(server.addr, "/view").await;
    assert!(view.contains("version two"));
    let (css_type, css) = get(server.addr, "/globals.css").await;
    assert!(css_type.starts_with("text/css"));
    assert!(css.contains(".prose") && css.contains("@layer base") && !css.contains("@theme"));
    let (js_type, renderer) = get(server.addr, "/mermaid-renderer.js").await;
    assert!(js_type.starts_with("text/javascript"));
    assert!(renderer.contains("export function enhanceMermaid"));
    let (_, list) = get(server.addr, "/articles").await;
    let list: Value = serde_json::from_str(&list).unwrap();
    assert_eq!(list["articles"].as_array().unwrap().len(), 2);
    assert_eq!(list["current"], canonical(&article));

    // Paths outside the articles directory are ignored
    let outside = dir.path().join("../outside.md");
    ws.send(Message::text(
        json!({"type": "open", "path": outside.to_string_lossy()}).to_string(),
    ))
    .await
    .unwrap();
    // A click in the article list switches the previewed file
    ws.send(Message::text(
        json!({"type": "open", "path": canonical(&other)}).to_string(),
    ))
    .await
    .unwrap();
    let switched = wait_for(&mut ws, "the switched article", |m| {
        is_html_containing(m, "article b body")
    })
    .await;
    assert_eq!(switched["path"], canonical(&other));
    assert_eq!(switched["title"], "Article B");

    std::fs::write(&other, "本文だけ").unwrap();
    let untitled = wait_for(&mut ws, "the removed title", |m| {
        is_html_containing(m, "本文だけ")
    })
    .await;
    assert_eq!(untitled["title"], Value::Null);
    let (_, view) = get(server.addr, "/view").await;
    assert!(!view.contains("Article B"));

    // A new .md file tells the browser to reload the article list
    std::fs::write(dir.path().join("c.md"), "# c").unwrap();
    wait_for(&mut ws, "the articles notification", |m| {
        m["type"] == "articles"
    })
    .await;
}

/// Status, Content-Type and body of a GET, without failing on 4xx
async fn get_status(addr: SocketAddr, path: &str) -> (u16, String, Vec<u8>) {
    let url = format!("http://{addr}{path}");
    tokio::task::spawn_blocking(move || {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .build()
            .into();
        let mut res = agent.get(&url).call().expect("request failed");
        let content_type = res
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_string();
        (
            res.status().as_u16(),
            content_type,
            res.body_mut().read_to_vec().unwrap(),
        )
    })
    .await
    .unwrap()
}

fn image_version(msg: &Value) -> Option<String> {
    let html = msg["html"].as_str()?;
    let start = html.find("/images/post/a.png?v=")? + "/images/post/a.png?v=".len();
    let end = html[start..].find('"')? + start;
    Some(html[start..end].to_string())
}

#[tokio::test(flavor = "multi_thread")]
async fn serves_images_at_the_published_path_and_reloads_replaced_ones() {
    let root = tempfile::tempdir().unwrap();
    let articles = root.path().join("articles");
    let images = root.path().join("images/post");
    std::fs::create_dir_all(&articles).unwrap();
    std::fs::create_dir_all(&images).unwrap();
    let article = articles.join("post.md");
    std::fs::write(
        &article,
        "---\ntitle: \"Post\"\n---\n![図](/images/post/a.png)\n",
    )
    .unwrap();
    std::fs::write(images.join("a.png"), b"first").unwrap();
    std::fs::write(images.join("notes.txt"), b"memo").unwrap();

    let server = shuntaka::start_with_fetch(
        shuntaka::Config {
            path: article.clone(),
            articles_dir: None,
            images_dir: None,
            port: 0,
            root: None,
        },
        Box::new(|_| Err("offline".to_string())),
    )
    .await
    .unwrap();
    assert_eq!(
        server.images_dir,
        std::path::PathBuf::from(canonical(&root.path().join("images")))
    );
    let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{}/ws", server.addr))
        .await
        .unwrap();

    let first = wait_for(&mut ws, "the image URL with a version", |m| {
        image_version(m).is_some()
    })
    .await;
    let first_version = image_version(&first).unwrap();

    let (status, content_type, body) = get_status(server.addr, "/images/post/a.png").await;
    assert_eq!((status, content_type.as_str()), (200, "image/png"));
    assert_eq!(body, b"first");
    // shuntaka.dev does not publish other file types, nor anything outside the directory
    assert_eq!(
        get_status(server.addr, "/images/post/notes.txt").await.0,
        404
    );
    assert_eq!(
        get_status(server.addr, "/images/post/missing.png").await.0,
        404
    );
    assert_eq!(
        get_status(server.addr, "/images/%2e%2e/articles/post.md")
            .await
            .0,
        404
    );

    // Replacing the image under the same name changes its version in the HTML
    tokio::time::sleep(Duration::from_millis(20)).await;
    std::fs::write(images.join("a.png"), b"second").unwrap();
    wait_for(&mut ws, "a new image version", |m| {
        image_version(m).is_some_and(|v| v != first_version)
    })
    .await;
    assert_eq!(
        get_status(server.addr, "/images/post/a.png").await.2,
        b"second"
    );
}

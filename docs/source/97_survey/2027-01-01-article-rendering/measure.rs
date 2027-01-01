// See index.md for build instructions. No network access.
use shuntaka::articles;
use std::time::Instant;

#[allow(dead_code)]
#[path = "../src/render.rs"]
mod render;

#[tokio::main]
async fn main() {
    let path = std::env::args_os().nth(1).expect("pass an article path");
    let source = std::fs::read_to_string(path).unwrap();
    if std::env::args_os()
        .nth(2)
        .is_some_and(|arg| arg == "--browser")
    {
        return measure_saves(&source).await;
    }
    let body = articles::strip_frontmatter(&source);
    let empty = render::ResourceCache::default();
    let baseline = render::render(&source, &empty);
    let urls = baseline.missing;
    println!("body={} bytes, missing={}", body.len(), urls.len());
    assert_eq!(urls.len(), 4, "expected the article with four link cards");

    // Keep the head and the rendered cards identical. Vary only the unused body.
    let cached = |count: usize| {
        let cache = render::ResourceCache::default();
        let padding = "<p>sample</p>".repeat(count);
        let page = format!(
            r#"<html><head><meta property="og:title" content="Example"></head><body>{padding}</body></html>"#
        );
        for url in &urls {
            cache.complete(url, Ok(page.clone()));
        }
        cache
    };
    let small = cached(0);
    let large = cached(4000);
    let cases = [("missing", empty), ("small", small), ("large", large)];
    let outputs = cases
        .each_ref()
        .map(|(_, cache)| render::render(&source, cache).html);
    assert_eq!(outputs[1], outputs[2]);
    assert_eq!(outputs[1].matches("class=\"link-card\"").count(), 4);

    let both = serde_json::json!({"content": body, "contentHtml": outputs[1]});
    let html = serde_json::json!({"contentHtml": outputs[1]});
    println!(
        "JSON: {} vs {} bytes",
        both.to_string().len(),
        html.to_string().len()
    );
    let mut samples = [vec![], vec![], vec![]];
    for round in 0..33 {
        for step in 0..3 {
            let i = (round + step) % 3;
            let start = Instant::now();
            let result = render::render(&source, &cases[i].1);
            let ms = start.elapsed().as_secs_f64() * 1000.0;
            assert_eq!(result.html, outputs[i]);
            if round >= 3 {
                samples[i].push(ms);
            }
        }
    }
    for (i, times) in samples.iter_mut().enumerate() {
        times.sort_by(f64::total_cmp);
        println!(
            "{}: {} bytes, p50={:.2}ms p95={:.2}ms",
            cases[i].0,
            outputs[i].len(),
            times[14],
            times[28]
        );
    }
    measure_saves(&source).await;
}

// Use the real file watcher and WebSocket server on a disposable article copy.
async fn measure_saves(source: &str) {
    use futures_util::StreamExt;
    use std::time::Duration;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("article.md");
    std::fs::write(&path, source).unwrap();
    let server = shuntaka::start_with_fetch(
        shuntaka::Config {
            path: path.clone(),
            articles_dir: None,
            images_dir: None,
            port: 0,
            root: None,
        },
        Box::new(|_| Ok("<html><head><title>Example</title></head></html>".to_owned())),
    )
    .await
    .unwrap();
    if std::env::args_os()
        .nth(2)
        .is_some_and(|arg| arg == "--browser")
    {
        let script = std::env::args_os()
            .nth(3)
            .expect("pass measure-preview.mjs");
        let status = std::process::Command::new("node")
            .arg(script)
            .arg(format!("http://{}/", server.addr))
            .arg(path)
            .status()
            .unwrap();
        assert!(status.success());
        return;
    }
    let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{}/ws", server.addr))
        .await
        .unwrap();
    let rename = std::env::args_os()
        .nth(2)
        .is_some_and(|arg| arg == "--rename");
    let mut times = vec![];
    for i in 0..33 {
        tokio::time::sleep(Duration::from_millis(150)).await;
        let marker = format!("revision{i:03}");
        let updated = format!("{source}\n\n{marker}\n");
        let start = Instant::now();
        if rename {
            let tmp = dir.path().join("new.tmp");
            std::fs::write(&tmp, updated).unwrap();
            std::fs::rename(tmp, &path).unwrap();
        } else {
            std::fs::write(&path, updated).unwrap();
        }
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let msg = ws.next().await.unwrap().unwrap();
                if msg.is_text() && msg.to_text().unwrap().contains(&marker) {
                    break;
                }
            }
        })
        .await
        .expect("save did not arrive");
        if i >= 3 {
            times.push(start.elapsed().as_secs_f64() * 1000.);
        }
    }
    times.sort_by(f64::total_cmp);
    println!("save to WS: p50={:.2}ms p95={:.2}ms", times[14], times[28]);
}

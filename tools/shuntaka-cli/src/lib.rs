//! shuntaka: a CLI that previews articles with the same HTML and styles as shuntaka.dev.
//!
//! It watches the articles directory, converts the previewed file whenever it is saved and
//! pushes the HTML to the browser over a WebSocket. The browser side (static/) handles the
//! article list, the pc / mobile toggle, the table of contents and Mermaid.
pub mod articles;
pub mod assets;
mod css;
pub mod images;
mod render;
mod server;
mod watch;

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use anyhow::{Context, bail};
use serde::Serialize;
use tokio::net::TcpListener;
use tokio::sync::{Notify, broadcast};

use crate::assets::Assets;
use crate::render::ResourceCache;

pub struct Config {
    /// The .md file to preview, or an articles directory
    pub path: PathBuf,
    /// Directory listed in the article sidebar. None means the directory of the previewed file
    pub articles_dir: Option<PathBuf>,
    /// Directory served at /images/. None means the `images` directory next to the articles directory
    pub images_dir: Option<PathBuf>,
    /// 0 picks an ephemeral port
    pub port: u16,
    /// shuntaka-dev checkout. When set, globals.css (compiled with bun when it changes) and static/
    /// are read from it on every request
    pub root: Option<PathBuf>,
}

/// Synchronously fetches an external resource (an OGP page or a raw GitHub file)
pub type FetchFn = dyn Fn(&str) -> Result<String, String> + Send + Sync;

/// Server → browser (WebSocket)
#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum ServerMessage<'a> {
    /// The title and rendered body from the same revision of the previewed file
    Html {
        title: Option<&'a str>,
        html: &'a str,
        path: &'a str,
    },
    /// A .md file in the articles directory was added, removed or changed (reload the list)
    Articles,
}

struct Rendered {
    path: PathBuf,
    title: Option<String>,
    html: String,
}

pub struct App {
    articles_dir: PathBuf,
    /// Served at /images/ (it may not exist yet)
    images_dir: PathBuf,
    assets: Assets,
    current: Mutex<Option<PathBuf>>,
    latest: Mutex<Option<Rendered>>,
    /// Serialized ServerMessage values
    events: broadcast::Sender<String>,
    render_requested: Notify,
    cache: ResourceCache,
    fetch: Box<FetchFn>,
}

impl App {
    fn current_path(&self) -> Option<PathBuf> {
        self.current.lock().unwrap().clone()
    }

    fn set_current(&self, path: PathBuf) {
        *self.current.lock().unwrap() = Some(path);
    }

    /// Requests a render. However many requests arrive during a render, the loop renders
    /// once more afterwards with the latest content
    fn request_render(&self) {
        self.render_requested.notify_one();
    }

    fn articles_changed(&self) {
        let payload =
            serde_json::to_string(&ServerMessage::Articles).expect("ServerMessage serializes");
        // No receivers (browsers) is not an error
        let _ = self.events.send(payload);
    }

    /// The last rendered body, sent to a browser right after it connects
    fn latest_html_message(&self) -> Option<String> {
        let latest = self.latest.lock().unwrap();
        let rendered = latest.as_ref()?;
        let path = rendered.path.to_string_lossy();
        Some(
            serde_json::to_string(&ServerMessage::Html {
                title: rendered.title.as_deref(),
                html: &rendered.html,
                path: &path,
            })
            .expect("ServerMessage serializes"),
        )
    }

    fn latest_content(&self) -> (Option<String>, String) {
        self.latest
            .lock()
            .unwrap()
            .as_ref()
            .map(|r| (r.title.clone(), r.html.clone()))
            .unwrap_or_default()
    }

    /// A click in the article list. Only .md files inside the articles directory are accepted
    fn open(&self, path: &str) {
        let path = PathBuf::from(path);
        let is_markdown = path.extension().is_some_and(|ext| ext == "md");
        if !is_markdown || !articles::is_path_in_dir(&path, &self.articles_dir) || !path.is_file() {
            return;
        }
        self.set_current(path);
        self.request_render();
    }

    /// Fetches the missing URLs in the background and renders again when one succeeds
    fn fetch_missing(self: &Arc<Self>, urls: Vec<String>) {
        for url in self.cache.claim(urls) {
            let app = Arc::clone(self);
            tokio::spawn(async move {
                let fetch_app = Arc::clone(&app);
                let fetch_url = url.clone();
                let result = tokio::task::spawn_blocking(move || (fetch_app.fetch)(&fetch_url))
                    .await
                    .unwrap_or_else(|e| Err(e.to_string()));
                if let Err(e) = &result {
                    eprintln!("fetch failed: {url} ({e})");
                }
                if app.cache.complete(&url, result) {
                    app.request_render();
                }
            });
        }
    }
}

/// Single-flight rendering. On request, rereads the previewed file, converts it and sends
/// the HTML to the browsers
async fn render_loop(app: Arc<App>) {
    loop {
        app.render_requested.notified().await;
        let Some(path) = app.current_path() else {
            continue;
        };
        let started = Instant::now();
        let worker = Arc::clone(&app);
        let target = path.clone();
        let result = tokio::task::spawn_blocking(move || {
            std::fs::read_to_string(&target).map(|text| {
                let mut rendered = render::render(&text, &worker.cache);
                rendered.html = images::version_urls(&rendered.html, &worker.images_dir);
                rendered
            })
        })
        .await
        .expect("the render task panicked");

        let rendered = match result {
            Ok(rendered) => rendered,
            // Some editors briefly remove the file while saving; the next event renders again
            Err(e) => {
                eprintln!("cannot read {}: {e}", path.display());
                continue;
            }
        };
        eprintln!(
            "rendered {} in {:.1}ms",
            path.file_name().unwrap_or_default().to_string_lossy(),
            started.elapsed().as_secs_f64() * 1000.0
        );
        // Store it as the latest before sending, so a browser connecting in between
        // also receives the latest body
        *app.latest.lock().unwrap() = Some(Rendered {
            path,
            title: rendered.title,
            html: rendered.html,
        });
        if let Some(payload) = app.latest_html_message() {
            let _ = app.events.send(payload);
        }
        app.fetch_missing(rendered.missing);
    }
}

pub struct Server {
    pub addr: SocketAddr,
    pub articles_dir: PathBuf,
    pub images_dir: PathBuf,
    pub current: Option<PathBuf>,
    // Dropping the watcher stops watching, so keep it alive
    _watcher: notify::RecommendedWatcher,
}

/// Decides the previewed file and the articles directory
fn resolve_paths(config: &Config) -> anyhow::Result<(PathBuf, Option<PathBuf>)> {
    let canonical = |path: &Path| {
        std::fs::canonicalize(path).with_context(|| format!("{} not found", path.display()))
    };
    let path = canonical(&config.path)?;
    if path.is_dir() {
        let dir = match &config.articles_dir {
            Some(dir) => canonical(dir)?,
            None => path,
        };
        let current = articles::latest_article(&dir);
        return Ok((dir, current));
    }
    if path.extension().is_none_or(|ext| ext != "md") {
        bail!("{} is not a .md file", path.display());
    }
    let dir = match &config.articles_dir {
        Some(dir) => canonical(dir)?,
        None => path
            .parent()
            .context("the file has no parent directory")?
            .to_path_buf(),
    };
    Ok((dir, Some(path)))
}

/// Fetches external resources the same way as production (5 second timeout, same User-Agent)
fn fetch_with_ureq(url: &str) -> Result<String, String> {
    markdown::ResourceFetcher::fetch(&markdown::UreqFetcher, url)
}

pub async fn start(config: Config) -> anyhow::Result<Server> {
    start_with_fetch(config, Box::new(fetch_with_ureq)).await
}

/// `start` with a replaceable fetcher for external resources (for tests)
pub async fn start_with_fetch(config: Config, fetch: Box<FetchFn>) -> anyhow::Result<Server> {
    let (articles_dir, current) = resolve_paths(&config)?;
    let images_dir = match &config.images_dir {
        Some(dir) => std::fs::canonicalize(dir).unwrap_or_else(|_| dir.clone()),
        None => images::default_dir(&articles_dir),
    };
    let (events, _) = broadcast::channel(64);
    let app = Arc::new(App {
        articles_dir: articles_dir.clone(),
        images_dir: images_dir.clone(),
        assets: Assets::new(config.root),
        current: Mutex::new(current.clone()),
        latest: Mutex::new(None),
        events,
        render_requested: Notify::new(),
        cache: ResourceCache::default(),
        fetch,
    });

    // When --articles-dir points elsewhere, also watch the parent of the previewed file
    let mut watch_dirs = vec![articles_dir.clone()];
    if let Some(parent) = current.as_deref().and_then(Path::parent)
        && parent != articles_dir
    {
        watch_dirs.push(parent.to_path_buf());
    }
    // Re-render when an image changes so its ?v= changes and the browser reloads it.
    // A directory created after startup is not watched (restart the preview)
    let image_dirs: Vec<PathBuf> = images_dir
        .is_dir()
        .then(|| images_dir.clone())
        .into_iter()
        .collect();
    let watcher = watch::spawn(Arc::clone(&app), &watch_dirs, &image_dirs)
        .context("cannot start watching files")?;

    let listener = TcpListener::bind(("127.0.0.1", config.port))
        .await
        .with_context(|| format!("cannot listen on 127.0.0.1:{}", config.port))?;
    let addr = listener.local_addr()?;
    let router = server::router(Arc::clone(&app));
    tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, router).await {
            eprintln!("server error: {e}");
        }
    });

    tokio::spawn(render_loop(Arc::clone(&app)));
    app.request_render();

    Ok(Server {
        addr,
        articles_dir,
        images_dir,
        current,
        _watcher: watcher,
    })
}

//! Watches the articles directory. Some editors save by writing a temporary file and renaming
//! it, so this watches the directory (non-recursively) instead of the file and filters by path
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use tokio::sync::mpsc;

use crate::App;

/// One save arrives as several events (create, write, rename), so wait briefly and batch them
const DEBOUNCE: Duration = Duration::from_millis(50);

/// `dirs` are watched non-recursively (articles), `recursive_dirs` with their subdirectories (images)
pub fn spawn(
    app: Arc<App>,
    dirs: &[PathBuf],
    recursive_dirs: &[PathBuf],
) -> notify::Result<RecommendedWatcher> {
    let (tx, mut rx) = mpsc::unbounded_channel::<Event>();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
        if let Ok(event) = res {
            let _ = tx.send(event);
        }
    })?;
    for dir in dirs {
        watcher.watch(dir, RecursiveMode::NonRecursive)?;
    }
    for dir in recursive_dirs {
        watcher.watch(dir, RecursiveMode::Recursive)?;
    }

    tokio::spawn(async move {
        while let Some(first) = rx.recv().await {
            let mut events = vec![first];
            let deadline = tokio::time::sleep(DEBOUNCE);
            tokio::pin!(deadline);
            loop {
                tokio::select! {
                    () = &mut deadline => break,
                    event = rx.recv() => match event {
                        Some(event) => events.push(event),
                        None => return,
                    },
                }
            }
            dispatch(&app, &events);
        }
    });
    Ok(watcher)
}

fn is_markdown_in(path: &Path, dir: &Path) -> bool {
    path.extension().is_some_and(|ext| ext == "md") && path.parent() == Some(dir)
}

fn dispatch(app: &App, events: &[Event]) {
    let current = app.current_path();
    let mut render = false;
    let mut articles = false;
    for event in events {
        // Ignore read-only access events (emitted by inotify on Linux)
        if matches!(event.kind, EventKind::Access(_)) {
            continue;
        }
        for path in &event.paths {
            render |= current.as_deref() == Some(path.as_path());
            // macOS reports canonical paths, so compare with the canonical images directory
            render |= path.starts_with(&app.images_dir);
            articles |= is_markdown_in(path, &app.articles_dir);
        }
    }
    if render {
        app.request_render();
    }
    if articles {
        app.articles_changed();
    }
}

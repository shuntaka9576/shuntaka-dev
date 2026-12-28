use std::path::PathBuf;

use clap::Parser;

// Only tagpr builds carry a release tag. A local --release build is still a development build.
const VERSION: &str = match option_env!("SHUNTAKA_RELEASE_TAG") {
    Some(tag) if !tag.is_empty() => tag,
    _ => "dev",
};

/// Preview articles with the same HTML and styles as shuntaka.dev.
/// The browser updates every time the file is saved.
#[derive(Debug, Parser)]
#[command(name = "shuntaka", version = VERSION)]
struct Args {
    /// The .md file to preview. Given a directory, opens its most recently updated article
    #[arg(default_value = ".")]
    path: PathBuf,

    /// Port to listen on. 0 picks a free port
    #[arg(short, long, default_value_t = 0)]
    port: u16,

    /// Do not open the browser
    #[arg(long)]
    no_open: bool,

    /// Directory listed in the article sidebar. Defaults to the directory of the previewed file
    #[arg(long)]
    articles_dir: Option<PathBuf>,

    /// Directory served at /images/. Defaults to the `images` directory next to the articles directory
    #[arg(long)]
    images_dir: Option<PathBuf>,

    /// shuntaka-dev checkout. When set, globals.css (compiled with bun when it changes) and static/
    /// are read from it on every request
    #[arg(long, env = "SHUNTAKA_DEV_ROOT")]
    root: Option<PathBuf>,
}

fn open_browser(url: &str) {
    let opener = if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    if let Err(e) = std::process::Command::new(opener).arg(url).spawn() {
        eprintln!("cannot open the browser with {opener}: {e}");
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args = Args::parse();
    let server = shuntaka::start(shuntaka::Config {
        path: args.path,
        articles_dir: args.articles_dir,
        images_dir: args.images_dir,
        port: args.port,
        root: args.root,
    })
    .await?;

    let url = format!("http://{}/", server.addr);
    eprintln!("shuntaka: {url}");
    eprintln!("watching {}", server.articles_dir.display());
    eprintln!("serving /images/ from {}", server.images_dir.display());
    if let Some(current) = &server.current {
        eprintln!("previewing {}", current.display());
    }
    if !args.no_open {
        open_browser(&url);
    }

    // Exit without waiting for open WebSockets to close
    tokio::signal::ctrl_c().await?;
    Ok(())
}

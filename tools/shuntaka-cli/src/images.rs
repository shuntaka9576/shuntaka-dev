//! Article images. Articles reference them as `/images/<slug>/<file>`, the same path shuntaka.dev
//! serves them at (blog-api syncs the repository's images directory to S3 behind CloudFront).
//! The preview serves the local images directory at that path, so an article previews and
//! publishes with the same Markdown.
use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;
use std::time::UNIX_EPOCH;

use regex::Regex;

/// blog-api does not publish images larger than this (apps/blog-api/api/src/image_sync.rs)
pub const MAX_PUBLISHED_BYTES: u64 = 10 * 1024 * 1024;

/// The images directory next to the articles directory (`shuntaka-dev/images` for
/// `shuntaka-dev/articles`), matching blog-api's default IMAGES_DIR
pub fn default_dir(articles_dir: &Path) -> PathBuf {
    articles_dir.parent().unwrap_or(articles_dir).join("images")
}

/// The Content-Type shuntaka.dev serves an image with. None for files blog-api does not publish
pub fn content_type(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "svg" => "image/svg+xml",
        _ => return None,
    })
}

/// Resolves a decoded URL path below /images/ to a file inside the images directory.
/// Rejects `..`, absolute paths and symlinks that lead outside the directory
pub fn resolve(images_dir: &Path, path: &str) -> Option<PathBuf> {
    let relative = Path::new(path);
    if !relative
        .components()
        .all(|c| matches!(c, Component::Normal(_)))
    {
        return None;
    }
    let file = std::fs::canonicalize(images_dir.join(relative)).ok()?;
    let dir = std::fs::canonicalize(images_dir).ok()?;
    (file.starts_with(&dir) && file.is_file()).then_some(file)
}

/// Appends `?v=<modified time>` to `/images/...` URLs whose file exists, so the browser
/// reloads an image that was replaced under the same name
pub fn version_urls(html: &str, images_dir: &Path) -> String {
    static IMAGE_URL_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(src|href)="/images/([^"?#]+)""#).unwrap());
    IMAGE_URL_RE
        .replace_all(html, |caps: &regex::Captures| {
            let original = caps[0].to_string();
            let Ok(decoded) = urlencoding::decode(&caps[2]) else {
                return original;
            };
            let modified = resolve(images_dir, &decoded)
                .and_then(|file| std::fs::metadata(file).ok())
                .and_then(|meta| meta.modified().ok())
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok());
            match modified {
                Some(time) => format!(
                    r#"{}="/images/{}?v={}""#,
                    &caps[1],
                    &caps[2],
                    time.as_millis()
                ),
                None => original,
            }
        })
        .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_dir_is_next_to_the_articles_directory() {
        assert_eq!(
            default_dir(Path::new("/repo/shuntaka-dev/articles")),
            PathBuf::from("/repo/shuntaka-dev/images")
        );
    }

    #[test]
    fn resolves_only_files_inside_the_directory() {
        let root = tempfile::tempdir().unwrap();
        let images = root.path().join("images");
        std::fs::create_dir_all(images.join("post")).unwrap();
        std::fs::write(images.join("post/a.png"), b"png").unwrap();
        std::fs::write(root.path().join("secret.md"), b"secret").unwrap();

        assert!(resolve(&images, "post/a.png").is_some());
        assert!(resolve(&images, "post/missing.png").is_none());
        assert!(
            resolve(&images, "post").is_none(),
            "directories are not files"
        );
        assert!(resolve(&images, "../secret.md").is_none());
        assert!(resolve(&images, "/etc/hosts").is_none());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.path().join("secret.md"), images.join("link.png"))
                .unwrap();
            assert!(resolve(&images, "link.png").is_none());
        }
    }

    #[test]
    fn versions_existing_image_urls() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("post")).unwrap();
        std::fs::write(root.path().join("post/画像.png"), b"png").unwrap();

        let html = concat!(
            r#"<img src="/images/post/%E7%94%BB%E5%83%8F.png" alt="">"#,
            r#"<img src="/images/post/missing.png" alt="">"#,
            r#"<img src="https://example.com/images/post/a.png" alt="">"#
        );
        let versioned = version_urls(html, root.path());
        assert!(versioned.contains(r#"src="/images/post/%E7%94%BB%E5%83%8F.png?v="#));
        assert!(versioned.contains(r#"src="/images/post/missing.png""#));
        assert!(versioned.contains(r#"src="https://example.com/images/post/a.png""#));
    }

    #[test]
    fn content_types_match_blog_api() {
        assert_eq!(content_type(Path::new("a/B.PNG")), Some("image/png"));
        assert_eq!(content_type(Path::new("a/b.svg")), Some("image/svg+xml"));
        assert_eq!(content_type(Path::new("a/b.heic")), None);
    }
}

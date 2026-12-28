//! Article files: frontmatter stripping, title extraction and the article list
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArticleEntry {
    pub path: String,
    pub name: String,
    pub title: String,
    /// epoch ms. First commit time (file creation time outside git)
    pub created_at: i64,
    /// epoch ms. Last commit time (file modification time outside git)
    pub updated_at: i64,
}

/// The frontmatter YAML (from the leading `---` up to `\n---`) and the body after it
fn split_frontmatter(markdown: &str) -> Option<(&str, &str)> {
    let trimmed = markdown.trim_start();
    let rest = trimmed.strip_prefix("---")?;
    let end = rest.find("\n---")?;
    Some((&rest[..end], rest[end + 4..].trim_start()))
}

/// Strips the frontmatter the same way as blog-api `ArticleFrontmatter::parse`
/// (kernel/src/model/frontmatter.rs). Production converts the body without it, so the preview does too.
/// Returns the input unchanged when there is no frontmatter or it is not closed
pub fn strip_frontmatter(markdown: &str) -> &str {
    split_frontmatter(markdown).map_or(markdown, |(_, body)| body)
}

/// Decode the title for both the preview and the list, using the same YAML parser as blog-api.
pub fn extract_title(markdown: &str) -> Option<String> {
    #[derive(Deserialize)]
    struct Frontmatter {
        title: String,
    }

    let (yaml, _) = split_frontmatter(markdown)?;
    let title = serde_yaml::from_str::<Frontmatter>(yaml).ok()?.title;
    (!title.trim().is_empty()).then_some(title)
}

/// Resolves `..` and `.` without touching the file system
fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other),
        }
    }
    out
}

/// Whether a path from the browser is inside the articles directory (prevents directory traversal)
pub fn is_path_in_dir(path: &Path, dir: &Path) -> bool {
    let path = normalize(path);
    let dir = normalize(dir);
    path != dir && path.starts_with(&dir)
}

fn epoch_ms(time: SystemTime) -> i64 {
    time.duration_since(UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

/// Runs git log once to collect the first (created) and last (updated) commit times
/// of each file under dir. mtime also changes on clone and checkout and becomes noise,
/// so commit times are always used for tracked files.
/// None outside a git repository (the caller falls back to file times)
fn git_times(dir: &Path) -> Option<HashMap<PathBuf, (i64, i64)>> {
    let git = |args: &[&str]| -> Option<String> {
        let output = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        output
            .status
            .success()
            .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
    };
    let root = PathBuf::from(git(&["rev-parse", "--show-toplevel"])?.trim());
    // --name-only paths are relative to the repository root. \x01 marks the commit time lines
    let log = git(&[
        "-c",
        "core.quotepath=false",
        "log",
        "--format=%x01%ct",
        "--name-only",
        "--",
        ".",
    ])?;

    let mut times: HashMap<PathBuf, (i64, i64)> = HashMap::new();
    let mut commit_at = 0;
    for line in log.lines() {
        if let Some(ts) = line.strip_prefix('\x01') {
            commit_at = ts.parse::<i64>().unwrap_or(0) * 1000;
            continue;
        }
        if line.is_empty() {
            continue;
        }
        // log lists newest first, so later commits are older. Keep overwriting created
        times
            .entry(root.join(line))
            .and_modify(|(created, _)| *created = commit_at)
            .or_insert((commit_at, commit_at));
    }
    Some(times)
}

pub fn list_articles(dir: &Path) -> Vec<ArticleEntry> {
    let Ok(read_dir) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let committed = git_times(dir);
    // git returns paths with symlinks resolved (/var → /private/var on macOS etc.),
    // so canonicalize dir for the lookup too
    let lookup_dir = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());

    let mut entries = Vec::new();
    for entry in read_dir.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.ends_with(".md") {
            continue;
        }
        let path = dir.join(&name);
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        // New uncommitted files have no git times, so use the file times
        let (created_at, updated_at) = committed
            .as_ref()
            .and_then(|t| t.get(&lookup_dir.join(&name)).copied())
            .unwrap_or_else(|| {
                let modified = meta.modified().map_or(0, epoch_ms);
                let created = meta.created().map_or(modified, epoch_ms);
                (created, modified)
            });
        entries.push(ArticleEntry {
            path: path.to_string_lossy().into_owned(),
            title: extract_title(&text).unwrap_or_else(|| name.trim_end_matches(".md").to_string()),
            name,
            created_at,
            updated_at,
        });
    }
    // Date-prefixed slugs and ULIDs sort newest first, even after edits to old posts.
    entries.sort_unstable_by(|a, b| b.name.cmp(&a.name));
    entries
}

/// Open the first article in the sidebar's default order.
pub fn latest_article(dir: &Path) -> Option<PathBuf> {
    list_articles(dir)
        .into_iter()
        .next()
        .map(|a| PathBuf::from(a.path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn strip_frontmatter_returns_body_like_blog_api() {
        let md = "---\ntitle: \"T\"\ntags:\n  - \"a\"\n---\n\n# 本文\n";
        assert_eq!(strip_frontmatter(md), "# 本文\n");
    }

    #[test]
    fn strip_frontmatter_keeps_text_without_frontmatter() {
        assert_eq!(strip_frontmatter("# 本文"), "# 本文");
    }

    #[test]
    fn strip_frontmatter_keeps_text_without_closing_delimiter() {
        let md = "---\ntitle: x\n";
        assert_eq!(strip_frontmatter(md), md);
    }

    #[test]
    fn extract_title_strips_quotes() {
        assert_eq!(
            extract_title("---\ntitle: \"タイトル\"\npublish: true\n---\n本文").as_deref(),
            Some("タイトル")
        );
    }

    #[test]
    fn extract_title_reads_unquoted_title() {
        assert_eq!(
            extract_title("---\ntitle: plain title\n---\n").as_deref(),
            Some("plain title")
        );
    }

    #[test]
    fn extract_title_is_none_without_frontmatter() {
        assert_eq!(extract_title("# 見出し"), None);
    }

    #[test]
    fn extract_title_decodes_yaml_and_ignores_blank_or_unfinished_titles() {
        assert_eq!(
            extract_title("---\ntitle: 'It''s YAML: 🍵' # note\n---\n本文").as_deref(),
            Some("It's YAML: 🍵")
        );
        for yaml in [
            "title:   \npublish: true",
            "title: '  '",
            "title: \"draft",
            "tags: []",
        ] {
            assert_eq!(extract_title(&format!("---\n{yaml}\n---\n本文")), None);
        }
    }

    #[test]
    fn is_path_in_dir_rejects_outside_and_parent_paths() {
        let dir = Path::new("/a/b");
        assert!(is_path_in_dir(Path::new("/a/b/c.md"), dir));
        assert!(!is_path_in_dir(Path::new("/a/other/c.md"), dir));
        assert!(!is_path_in_dir(Path::new("/a/b/../secret.md"), dir));
        assert!(!is_path_in_dir(Path::new("/a/bc/c.md"), dir));
        assert!(!is_path_in_dir(Path::new("/a/b"), dir));
    }

    #[test]
    fn list_articles_lists_only_markdown_with_titles_and_dates() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("a.md"), "---\ntitle: \"記事A\"\n---\n本文").unwrap();
        fs::write(dir.path().join("b.md"), "# タイトル無し").unwrap();
        fs::write(dir.path().join("c.txt"), "not markdown").unwrap();

        let entries = list_articles(dir.path());
        assert_eq!(entries.len(), 2);

        let a = entries.iter().find(|e| e.name == "a.md").unwrap();
        assert_eq!(a.title, "記事A");
        assert!(a.created_at > 0);
        assert!(a.updated_at > 0);

        // A file without a title is shown by its name without the extension
        let b = entries.iter().find(|e| e.name == "b.md").unwrap();
        assert_eq!(b.title, "b");
    }

    #[test]
    fn list_articles_is_empty_for_missing_dir() {
        assert!(list_articles(Path::new("/no/such/dir")).is_empty());
    }

    #[test]
    fn directory_opens_first_by_descending_filename_regardless_of_mtime() {
        let dir = tempfile::tempdir().unwrap();
        let newest = dir.path().join("20251102-vim-conf-2025.md");
        let older = dir.path().join("20241124-vim-conf-2024.md");
        fs::write(&newest, "new").unwrap();
        fs::write(&older, "edited").unwrap();
        fs::File::open(&newest)
            .unwrap()
            .set_modified(UNIX_EPOCH)
            .unwrap();

        let entries = list_articles(dir.path());
        assert_eq!(entries[0].name, "20251102-vim-conf-2025.md");
        assert!(entries[0].updated_at < entries[1].updated_at);
        assert_eq!(latest_article(dir.path()), Some(newest));
    }

    #[test]
    fn list_articles_prefers_commit_dates_and_falls_back_for_drafts() {
        let dir = tempfile::tempdir().unwrap();
        let git = |args: &[&str], date: Option<&str>| {
            let mut cmd = Command::new("git");
            cmd.arg("-C").arg(dir.path()).args(args);
            if let Some(date) = date {
                cmd.env("GIT_AUTHOR_DATE", date)
                    .env("GIT_COMMITTER_DATE", date);
            }
            assert!(cmd.output().unwrap().status.success(), "git {args:?}");
        };
        git(&["init", "-q"], None);
        git(&["config", "user.email", "test@example.com"], None);
        git(&["config", "user.name", "test"], None);
        git(&["config", "commit.gpgsign", "false"], None);

        let created = "2026-01-01T00:00:00Z";
        let updated = "2026-02-01T00:00:00Z";
        fs::write(dir.path().join("a.md"), "---\ntitle: \"記事A\"\n---\nv1").unwrap();
        git(&["add", "."], None);
        git(&["commit", "-q", "-m", "add"], Some(created));
        fs::write(dir.path().join("a.md"), "---\ntitle: \"記事A\"\n---\nv2").unwrap();
        git(&["add", "."], None);
        git(&["commit", "-q", "-m", "update"], Some(updated));
        // mtime is newer than the commit times, but commit times win for tracked files
        fs::write(dir.path().join("draft.md"), "# 未コミットの下書き").unwrap();

        let entries = list_articles(dir.path());
        let a = entries.iter().find(|e| e.name == "a.md").unwrap();
        assert_eq!(a.created_at, 1_767_225_600_000);
        assert_eq!(a.updated_at, 1_769_904_000_000);

        let draft = entries.iter().find(|e| e.name == "draft.md").unwrap();
        assert!(draft.updated_at > 1_769_904_000_000);
    }
}

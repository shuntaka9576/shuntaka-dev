//! Markdown → HTML conversion and the cache of external resources.
//!
//! Each render calls the markdown crate once. URLs needed by link cards and GitHub embeds
//! come from the cache when present; otherwise they are recorded and left as plain URLs (the
//! crate's fallback). The caller fetches the recorded URLs in the background and renders again
//! once they arrive, so rendering never waits on the network.
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use markdown::{MarkdownConverter, ResourceFetcher};

use crate::articles::{extract_title, strip_frontmatter};

/// How long to wait before retrying a failed URL, so fixing a typo in a URL recovers
const FAIL_RETRY: Duration = Duration::from_secs(30);

#[derive(Default)]
struct CacheState {
    /// Fetched bodies, kept for the lifetime of the process
    fetched: HashMap<String, String>,
    failed_at: HashMap<String, Instant>,
    in_flight: HashSet<String>,
}

#[derive(Default)]
pub struct ResourceCache {
    state: Mutex<CacheState>,
}

impl ResourceCache {
    fn get(&self, url: &str) -> Option<String> {
        self.state.lock().unwrap().fetched.get(url).cloned()
    }

    /// Returns only the URLs that may be fetched now and marks them as in flight.
    /// Skips URLs that are fetched, in flight, or failed within the last 30 seconds
    pub fn claim(&self, urls: Vec<String>) -> Vec<String> {
        let mut state = self.state.lock().unwrap();
        let mut claimed = Vec::new();
        for url in urls {
            let retry_ok = state
                .failed_at
                .get(&url)
                .is_none_or(|at| at.elapsed() >= FAIL_RETRY);
            if retry_ok && !state.fetched.contains_key(&url) && state.in_flight.insert(url.clone())
            {
                claimed.push(url);
            }
        }
        claimed
    }

    /// Records a fetch result. Returns true on success (render again)
    pub fn complete(&self, url: &str, result: Result<String, String>) -> bool {
        let mut state = self.state.lock().unwrap();
        state.in_flight.remove(url);
        match result {
            Ok(body) => {
                state.failed_at.remove(url);
                state.fetched.insert(url.to_string(), body);
                true
            }
            Err(_) => {
                state.failed_at.insert(url.to_string(), Instant::now());
                false
            }
        }
    }
}

/// A fetcher that resolves cached URLs only, and records the others and returns Err
struct CachingFetcher<'a> {
    cache: &'a ResourceCache,
    missing: RefCell<Vec<String>>,
}

impl ResourceFetcher for CachingFetcher<'_> {
    fn fetch(&self, url: &str) -> Result<String, String> {
        self.cache.get(url).ok_or_else(|| {
            self.missing.borrow_mut().push(url.to_string());
            format!("not fetched yet: {url}")
        })
    }
}

pub struct Rendered {
    pub title: Option<String>,
    pub html: String,
    /// URLs missing from the cache (deduplicated)
    pub missing: Vec<String>,
}

/// Converts an article file (including its frontmatter) to the same HTML as production
pub fn render(markdown: &str, cache: &ResourceCache) -> Rendered {
    let fetcher = CachingFetcher {
        cache,
        missing: RefCell::new(Vec::new()),
    };
    let html = MarkdownConverter::new().convert_with_fetcher(strip_frontmatter(markdown), &fetcher);
    let mut seen = HashSet::new();
    let mut missing = fetcher.missing.into_inner();
    missing.retain(|url| seen.insert(url.clone()));
    Rendered {
        title: extract_title(markdown),
        html,
        missing,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OGP_PAGE: &str =
        r#"<html><head><meta property="og:title" content="Cached Title"></head></html>"#;

    #[test]
    fn keeps_mermaid_language_line_breaks_and_class_definitions() {
        let html = render(
            "```mermaid\nflowchart TD\n  A[\"NER<br/>固有表現抽出\"] --> B[関係抽出]\n  classDef process fill:#dbeafe\n  class A process\n```",
            &ResourceCache::default(),
        )
        .html;
        assert!(html.contains(r#"lang="mermaid""#));
        assert!(html.contains("&lt;br/&gt;"));
        assert!(html.contains("classDef process fill:#dbeafe"));
    }

    #[test]
    fn converts_plain_markdown_and_strips_frontmatter() {
        let html = render(
            "---\ntitle: \"T\"\n---\n# 見出し\n\n本文",
            &ResourceCache::default(),
        )
        .html;
        assert!(html.contains("見出し"));
        assert!(html.contains("<p>本文</p>"));
        assert!(!html.contains("title:"));
    }

    #[test]
    fn highlights_code_with_inline_styles() {
        let html = render("```rust\nfn main() {}\n```", &ResourceCache::default()).html;
        assert!(html.contains("style=\"background-color:"));
        assert!(html.contains("<span style=\"color:"));
    }

    #[test]
    fn converts_custom_containers() {
        let html = render("::: message info\nテスト\n:::", &ResourceCache::default()).html;
        assert!(html.contains(r#"class="message info""#));
    }

    #[test]
    fn records_uncached_urls_and_keeps_them_as_plain_links() {
        let cache = ResourceCache::default();
        let rendered = render("https://example.com/miss", &cache);
        assert!(!rendered.html.contains("link-card"));
        assert!(rendered.html.contains("https://example.com/miss"));
        assert_eq!(
            rendered.missing,
            vec!["https://example.com/miss".to_string()]
        );
    }

    #[test]
    fn uses_cached_resources_for_link_cards() {
        let cache = ResourceCache::default();
        let url = "https://example.com/hit";
        assert_eq!(cache.claim(vec![url.to_string()]), vec![url.to_string()]);
        assert!(cache.complete(url, Ok(OGP_PAGE.to_string())));

        let rendered = render(url, &cache);
        assert!(rendered.html.contains("link-card"));
        assert!(rendered.html.contains("Cached Title"));
        assert!(rendered.missing.is_empty());
    }

    #[test]
    fn claim_skips_in_flight_fetched_and_recently_failed_urls() {
        let cache = ResourceCache::default();
        let urls = || {
            vec![
                "https://a.example".to_string(),
                "https://b.example".to_string(),
            ]
        };

        assert_eq!(cache.claim(urls()).len(), 2);
        // Do not fetch a URL twice while it is in flight
        assert!(cache.claim(urls()).is_empty());

        assert!(cache.complete("https://a.example", Ok(OGP_PAGE.to_string())));
        assert!(!cache.complete("https://b.example", Err("network down".to_string())));
        // Do not refetch fetched URLs or URLs that failed within the last 30 seconds
        assert!(cache.claim(urls()).is_empty());
    }
}

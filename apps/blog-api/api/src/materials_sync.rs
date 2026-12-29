//! 記事リポジトリの materials (MATERIALS_DIR 以下) を S3 のバケットに揃える。webhook の push ごとに、
//! 記事の取り込みの後で呼ばれる。/admin の materials の画面が読む。
//!
//! リポジトリの `<MATERIALS_DIR>/<path>` を S3 の `materials/<path>` に置き、CloudFront の
//! `/materials/*` から署名付き Cookie のあるブラウザにだけ返す。ファイルの種類は問わない。
//!
//! 記事の画像の同期と同じく、毎回リポジトリ全体と突き合わせる。前回までに置いたファイルの git の
//! blob SHA を S3 のマニフェストに残し、SHA が変わったファイルだけを取って置き直す。LFS のファイルは
//! 木にはポインタが入っているので、ポインタの SHA で変わったかを見て、実体は LFS の batch API から取る。
//! md は、記事と同じ markdown crate で HTML にしたもの (`<path>.html`) も置く。
//! 最後に、画面が木を作るための一覧 (`materials/.index.json`) を書く。
use std::collections::{BTreeMap, BTreeSet, HashMap};

use anyhow::{Context, bail};
use async_trait::async_trait;
use bytes::Bytes;
use chrono::{DateTime, SecondsFormat, Utc};
use futures::StreamExt;
use infrastructure::error::ObjectStoreError;
use infrastructure::github::GitHubAppClient;
use infrastructure::github::lfs::{self, LfsClient, LfsDownload, LfsPointer};
use infrastructure::images::cdn::CdnInvalidator;
use infrastructure::images::store::{ObjectStore, PutCondition};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;
use tracing::{info, warn};

/// materials を置く S3 のキーの接頭辞。CloudFront の `/materials/*` がそのまま S3 のキーになる
pub const OBJECT_KEY_PREFIX: &str = "materials/";

/// 画面が読む一覧。ドットで始まる名前はリポジトリから置かないので、リポジトリのファイルとぶつからない
pub const INDEX_KEY: &str = "materials/.index.json";

/// これより大きいファイルは置かない (GitHub の通常のファイルの上限と同じ。LFS はこれより大きくできる)
pub const MAX_FILE_BYTES: u64 = 100 * 1024 * 1024;

/// CloudFront は 1 年キャッシュし、差し替えたときはキャッシュを消す。ブラウザへは CloudFront の
/// 応答ヘッダーのポリシーが `private, no-cache` に書き換える
pub const CACHE_CONTROL: &str = "public, max-age=3600, s-maxage=31536000";

/// 一覧は push ごとに書き換えるので、CloudFront に長く持たせない
const INDEX_CACHE_CONTROL: &str = "no-cache";

/// 消すパスがこれより多いときは `/materials/*` をまとめて消す
const MAX_INVALIDATION_PATHS: usize = 15;

/// GitHub から同時に取ってくるファイルの数。1 つが最大 MAX_FILE_BYTES なので、メモリはこの数倍まで使う
const FETCH_CONCURRENCY: usize = 4;

/// リポジトリにあるファイル 1 つ。path は MATERIALS_DIR からの相対パス
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceFile {
    pub path: String,
    pub sha: String,
    /// git の blob の大きさ (LFS ならポインタの大きさ)
    pub size: u64,
}

/// ファイルの取り出し元。本番は GitHub、テストはメモリ上の一覧
#[async_trait]
pub trait MaterialSource: Send + Sync {
    async fn list(&self) -> anyhow::Result<Vec<SourceFile>>;
    async fn fetch_blob(&self, file: &SourceFile) -> anyhow::Result<Bytes>;
    /// oid ごとに、LFS の実体を取る URL をもらう。pointers は lfs::BATCH_SIZE 件まで
    async fn lfs_downloads(
        &self,
        pointers: &[LfsPointer],
    ) -> anyhow::Result<HashMap<String, Result<LfsDownload, String>>>;
    async fn fetch_lfs(&self, download: &LfsDownload, max_bytes: u64) -> anyhow::Result<Bytes>;
}

/// push されたブランチの先頭の木から読む (記事の画像と同じ)
pub struct GitHubMaterialSource<'a> {
    pub client: &'a dyn GitHubAppClient,
    pub lfs: &'a LfsClient,
    pub owner: &'a str,
    pub repo: &'a str,
    pub branch: &'a str,
    pub token: &'a str,
    pub materials_dir: &'a str,
}

#[async_trait]
impl MaterialSource for GitHubMaterialSource<'_> {
    async fn list(&self) -> anyhow::Result<Vec<SourceFile>> {
        let tree = self
            .client
            .get_tree(self.owner, self.repo, self.branch, self.token)
            .await
            .context("failed to get the repository tree")?;
        // 一覧が欠けたまま突き合わせると、欠けたファイルを消してしまう
        if tree.truncated {
            bail!("the repository tree is truncated; refusing to sync materials");
        }
        let prefix = format!("{}/", self.materials_dir.trim_end_matches('/'));
        Ok(tree
            .tree
            .into_iter()
            .filter(|entry| entry.entry_type == "blob" && entry.mode != SYMLINK_MODE)
            .filter_map(|entry| {
                let path = entry.path.strip_prefix(&prefix)?.to_string();
                is_listed_path(&path).then_some(SourceFile {
                    path,
                    sha: entry.sha,
                    size: entry.size.unwrap_or(0),
                })
            })
            .collect())
    }

    async fn fetch_blob(&self, file: &SourceFile) -> anyhow::Result<Bytes> {
        self.client
            .get_blob(self.owner, self.repo, &file.sha, self.token)
            .await
            .context("failed to get the blob")
    }

    async fn lfs_downloads(
        &self,
        pointers: &[LfsPointer],
    ) -> anyhow::Result<HashMap<String, Result<LfsDownload, String>>> {
        self.lfs
            .batch_download(self.owner, self.repo, self.token, pointers)
            .await
            .context("failed to ask the LFS server for the objects")
    }

    async fn fetch_lfs(&self, download: &LfsDownload, max_bytes: u64) -> anyhow::Result<Bytes> {
        self.lfs
            .download(download, max_bytes)
            .await
            .context("failed to download the LFS object")
    }
}

/// シンボリックリンクの mode。リンク先のパスが中身なので置かない
const SYMLINK_MODE: &str = "120000";

/// 置くパスか。ドットで始まる名前 (.gitattributes など) と、空や `..` を含むパスは置かない
pub fn is_listed_path(path: &str) -> bool {
    !path.is_empty()
        && path
            .split('/')
            .all(|segment| !segment.is_empty() && !segment.starts_with('.'))
        && !path.chars().any(|c| c.is_control() || c == '\\')
}

/// 前回までに置いたファイル (相対パス → git の blob SHA と、置いた実体の大きさ)
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Manifest {
    pub files: BTreeMap<String, ManifestEntry>,
    /// 置き換えたのに CloudFront の invalidation が通っていないパス。次の同期でもう一度 invalidation する
    /// (CloudFront は 1 年キャッシュするので、取りこぼすと古い版が出続ける)
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub pending_invalidation: BTreeSet<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ManifestEntry {
    pub sha: String,
    pub size: u64,
}

/// マニフェストのキー。`materials/` の外に置くので CloudFront からは見えない
pub fn manifest_key(owner: &str, repo: &str) -> String {
    format!("sync/{owner}/{repo}/materials.json")
}

/// 同じリポジトリの同期を 1 本ずつにするロックのキー
pub fn lock_key(owner: &str, repo: &str) -> String {
    format!("sync/{owner}/{repo}/materials.lock")
}

/// ロックの長さと待ち方
#[derive(Debug, Clone)]
pub struct LockSettings {
    /// 持ち主が消せずに死んだときに、取って代われるまでの長さ。Event Function の時間切れ（15 分）にする。
    /// ロックは関数が動き出してから取るので、持ち主はこの長さが過ぎる前に必ず終わっている
    pub lease: chrono::Duration,
    /// 先の同期が終わるのを待つ長さ。過ぎたら、この push の同期は諦める（次の push で揃う）
    pub wait: std::time::Duration,
    pub poll: std::time::Duration,
}

impl Default for LockSettings {
    fn default() -> Self {
        Self {
            lease: chrono::Duration::minutes(15),
            wait: std::time::Duration::from_secs(10 * 60),
            poll: std::time::Duration::from_secs(3),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Lease {
    expires_at: DateTime<Utc>,
}

/// 続けて push されると Event Function が同時に走る。同期が重なると、古い木の一覧で上げたファイルが
/// 新しいものを上書きしたり、マニフェストの書き込みが片方を消したりするので、S3 の条件付きの書き込みで
/// リポジトリごとに 1 本ずつにする。f は、ロックを取ってから一覧を読む
pub async fn with_lock<T, F, Fut>(
    store: &dyn ObjectStore,
    key: &str,
    settings: &LockSettings,
    f: F,
) -> anyhow::Result<T>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<T>>,
{
    acquire_lock(store, key, settings).await?;
    let result = f().await;
    if let Err(e) = store.delete(&[key.to_string()]).await {
        // 消せなくても、lease が過ぎれば次の同期が取って代わる
        warn!(error = %e, "failed to release the materials sync lock");
    }
    result
}

async fn acquire_lock(
    store: &dyn ObjectStore,
    key: &str,
    settings: &LockSettings,
) -> anyhow::Result<()> {
    let deadline = tokio::time::Instant::now() + settings.wait;
    loop {
        let lease = Bytes::from(serde_json::to_vec(&Lease {
            expires_at: Utc::now() + settings.lease,
        })?);
        match store
            .put_if(
                key,
                lease.clone(),
                "application/json",
                &PutCondition::Absent,
            )
            .await
        {
            Ok(()) => return Ok(()),
            Err(ObjectStoreError::PreconditionFailed) => {}
            Err(e) => return Err(e).context("failed to take the materials sync lock"),
        }
        // 持ち主の lease が過ぎていれば（消せずに死んだ）、その版を条件に取って代わる
        if let Some((body, etag)) = store
            .get_with_etag(key)
            .await
            .context("failed to read the materials sync lock")?
        {
            let expired = serde_json::from_slice::<Lease>(&body)
                .map_or(true, |held| held.expires_at <= Utc::now());
            if expired {
                match store
                    .put_if(key, lease, "application/json", &PutCondition::Matches(etag))
                    .await
                {
                    Ok(()) => {
                        warn!("took over an expired materials sync lock");
                        return Ok(());
                    }
                    Err(ObjectStoreError::PreconditionFailed) => {}
                    Err(e) => return Err(e).context("failed to take the materials sync lock"),
                }
            }
        }
        if tokio::time::Instant::now() >= deadline {
            bail!("another materials sync is still running; the next push will sync the materials");
        }
        tokio::time::sleep(settings.poll).await;
    }
}

/// 画面が読む一覧 (`materials/.index.json`)
#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Index {
    /// 同期した push の commit
    pub commit: String,
    pub generated_at: String,
    pub files: Vec<IndexFile>,
    /// 置けなかったファイルと理由。次の push でやり直す
    pub failed: Vec<IndexFailure>,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct IndexFile {
    pub path: String,
    pub size: u64,
    /// md を HTML にしたもののパス
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub html: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct IndexFailure {
    pub path: String,
    pub reason: String,
}

#[derive(Debug, Default)]
pub struct MaterialsSyncReport {
    pub uploaded: Vec<String>,
    pub deleted: Vec<String>,
    pub unchanged: usize,
    /// (相対パス, 理由)。次の push でやり直す
    pub failed: Vec<(String, String)>,
}

fn extension(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default()
}

pub fn is_markdown(path: &str) -> bool {
    matches!(extension(path).as_str(), "md" | "markdown")
}

/// md を HTML にしたもののパス。同じ名前の .html がリポジトリにあってもぶつからないよう、.md に足す
pub fn html_path(path: &str) -> String {
    format!("{path}.html")
}

/// 拡張子から Content-Type を決める。知らない拡張子はダウンロードさせる
pub fn content_type(path: &str) -> &'static str {
    match extension(path).as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "md" | "markdown" | "txt" | "text" | "log" | "csv" | "tsv" | "yaml" | "yml" | "toml"
        | "tex" | "bib" | "py" | "rs" | "ts" | "tsx" | "sh" => "text/plain; charset=utf-8",
        "json" => "application/json",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "pdf" => "application/pdf",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}

static HREF: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"href="([^"]*)""#).unwrap());

/// ほかの md への相対リンクを、HTML にしたほうへ向ける。ほかのリンクはそのまま
fn rewrite_markdown_link(url: &str) -> Option<String> {
    let end = url.find(['?', '#']).unwrap_or(url.len());
    let (path, rest) = url.split_at(end);
    // 空、ページ内、絶対パス、スキームのあるもの (https:, mailto:, javascript: など) は触らない
    if path.is_empty() || path.starts_with('/') || path.contains(':') || !is_markdown(path) {
        return None;
    }
    Some(format!("{}{rest}", html_path(path)))
}

fn html_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// md を 1 枚の HTML にする。外のページは取りに行かない (リンクカードは普通のリンクになる)
pub fn render_markdown(path: &str, markdown: &str) -> String {
    let body = markdown::convert_markdown_to_html_with_resources(markdown, HashMap::new());
    let body = HREF.replace_all(&body, |caps: &regex::Captures| match rewrite_markdown_link(
        &caps[1],
    ) {
        Some(url) => format!("href=\"{url}\""),
        None => caps[0].to_string(),
    });
    let title = html_escape(path.rsplit('/').next().unwrap_or(path));
    format!(
        "<!DOCTYPE html>\n<html lang=\"ja\">\n<head>\n<meta charset=\"utf-8\">\n\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n\
         <meta name=\"robots\" content=\"noindex, nofollow\">\n<title>{title}</title>\n\
         <style>{MARKDOWN_CSS}</style>\n</head>\n<body>\n<main>\n{body}</main>\n</body>\n</html>\n"
    )
}

const MARKDOWN_CSS: &str = "\
body{margin:0;color:#1f2328;background:#fff;font:16px/1.8 system-ui,-apple-system,'Hiragino Sans','Noto Sans JP',sans-serif}\
main{max-width:860px;margin:0 auto;padding:24px 20px 64px}\
h1,h2,h3,h4{line-height:1.4;margin:1.8em 0 .6em}h1{font-size:1.8em}h2{font-size:1.45em;border-bottom:1px solid #d0d7de;padding-bottom:.2em}\
a{color:#0969da}img{max-width:100%;height:auto}\
.heading-anchor{margin-right:.35em;color:#8c959f;text-decoration:none}.heading-anchor:hover{color:#e4007f}\
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.9em;background:#f3f4f6;border-radius:4px;padding:.1em .3em}\
pre{overflow:auto;padding:12px 16px;border-radius:8px;line-height:1.5}pre code{background:none;padding:0}\
table{border-collapse:collapse;display:block;overflow:auto}th,td{border:1px solid #d0d7de;padding:4px 10px}\
blockquote{margin:0;padding:0 1em;color:#59636e;border-left:4px solid #d0d7de}\
details{border:1px solid #d0d7de;border-radius:6px;padding:6px 12px;margin:1em 0}\
.message{border-left:4px solid #54aeff;background:#f6f8fa;padding:8px 14px;margin:1em 0}\
.message.warn{border-color:#d4a72c}.message.error{border-color:#cf222e}";

/// 差し替えや削除をしたファイルについて、CloudFront で消すパスを決める。
/// `<dir>/...` はディレクトリごとに `/materials/<dir>/*` にまとめる。直下のファイルは、md の HTML も
/// 消えるよう `/materials/<name>*` にする
pub fn invalidation_paths<'a>(paths: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut targets = BTreeSet::new();
    for path in paths {
        let target = match path.split_once('/') {
            Some((dir, _)) => format!("/materials/{}/*", urlencoding::encode(dir)),
            None => format!("/materials/{}*", urlencoding::encode(path)),
        };
        targets.insert(target);
    }
    if targets.len() > MAX_INVALIDATION_PATHS {
        return vec!["/materials/*".to_string()];
    }
    targets.into_iter().collect()
}

fn object_key(path: &str) -> String {
    format!("{OBJECT_KEY_PREFIX}{path}")
}

/// 置くファイルと、その中身の取り方
enum Body {
    /// 先に読んだ小さな blob
    Ready(Bytes),
    /// これから git の blob を読む
    Blob,
    /// LFS の実体を取る
    Lfs(LfsPointer, LfsDownload),
}

struct Job {
    file: SourceFile,
    body: Body,
}

/// リポジトリの materials を S3 に揃える。一覧かマニフェストを読めないときは何も変えずに Err を返す。
/// ファイルごとの失敗は report.failed に入れて続け、マニフェストには成功した分だけを書く
pub async fn sync_materials(
    source: &dyn MaterialSource,
    store: &dyn ObjectStore,
    cdn: Option<&dyn CdnInvalidator>,
    manifest_key: &str,
    commit: &str,
    now: DateTime<Utc>,
) -> anyhow::Result<MaterialsSyncReport> {
    let files = source.list().await?;
    let previous = match store
        .get(manifest_key)
        .await
        .context("failed to read the materials manifest")?
    {
        Some(body) => serde_json::from_slice::<Manifest>(&body).unwrap_or_else(|e| {
            warn!(error = %e, "the materials manifest is broken; uploading every file again");
            Manifest::default()
        }),
        None => Manifest::default(),
    };

    let mut report = MaterialsSyncReport::default();
    let wanted: BTreeSet<String> = files.iter().map(|f| f.path.clone()).collect();
    // md の HTML を置くパス。リポジトリに同じ名前のファイルがあっても、HTML を優先してそのファイルは置かない
    let generated: BTreeMap<String, String> = files
        .iter()
        .filter(|f| is_markdown(&f.path))
        .map(|f| (html_path(&f.path), f.path.clone()))
        .collect();
    let mut small = Vec::new();
    let mut jobs = Vec::new();
    for file in files {
        if let Some(markdown) = generated.get(&file.path) {
            let reason = format!("the HTML made from {markdown} uses this path; rename the file");
            report.failed.push((file.path, reason));
        } else if previous.files.get(&file.path).map(|e| &e.sha) == Some(&file.sha) {
            report.unchanged += 1;
        } else if file.size < lfs::MAX_POINTER_BYTES {
            small.push(file);
        } else if file.size > MAX_FILE_BYTES {
            let reason = format!(
                "{} bytes exceeds the {MAX_FILE_BYTES} byte limit",
                file.size
            );
            report.failed.push((file.path, reason));
        } else {
            jobs.push(Job {
                file,
                body: Body::Blob,
            });
        }
    }

    // 小さな blob は先に読み、LFS のポインタか確かめる (ポインタでなければそのまま置く)
    let small_bodies: Vec<(SourceFile, anyhow::Result<Bytes>)> =
        futures::stream::iter(small.into_iter().map(|file| async move {
            let body = source.fetch_blob(&file).await;
            (file, body)
        }))
        .buffer_unordered(FETCH_CONCURRENCY)
        .collect()
        .await;
    let mut pointers = Vec::new();
    for (file, body) in small_bodies {
        match body {
            Ok(body) => match lfs::parse_pointer(&body) {
                Some(pointer) if pointer.size > MAX_FILE_BYTES => {
                    let reason = format!(
                        "{} bytes exceeds the {MAX_FILE_BYTES} byte limit",
                        pointer.size
                    );
                    report.failed.push((file.path, reason));
                }
                Some(pointer) => pointers.push((file, pointer)),
                None => jobs.push(Job {
                    file,
                    body: Body::Ready(body),
                }),
            },
            Err(e) => report.failed.push((file.path, format!("{e:#}"))),
        }
    }

    // LFS の実体の URL を、batch API で 100 件ずつもらう
    for chunk in pointers.chunks(lfs::BATCH_SIZE) {
        let asked: Vec<LfsPointer> = chunk.iter().map(|(_, p)| p.clone()).collect();
        match source.lfs_downloads(&asked).await {
            Ok(downloads) => {
                for (file, pointer) in chunk {
                    match downloads.get(&pointer.oid) {
                        Some(Ok(download)) => jobs.push(Job {
                            file: file.clone(),
                            body: Body::Lfs(pointer.clone(), download.clone()),
                        }),
                        Some(Err(reason)) => {
                            report.failed.push((file.path.clone(), reason.clone()))
                        }
                        None => report.failed.push((
                            file.path.clone(),
                            "the LFS server did not answer for this object".to_string(),
                        )),
                    }
                }
            }
            Err(e) => {
                for (file, _) in chunk {
                    report.failed.push((file.path.clone(), format!("{e:#}")));
                }
            }
        }
    }

    let uploads: Vec<(SourceFile, anyhow::Result<u64>)> =
        futures::stream::iter(jobs.into_iter().map(|job| upload_job(source, store, job)))
            .buffer_unordered(FETCH_CONCURRENCY)
            .collect()
            .await;

    let mut next = previous.clone();
    // HTML に譲ったファイルは、マニフェストから外す（キーは HTML のものなので消さない）
    for path in generated.keys() {
        next.files.remove(path);
    }
    for (file, result) in uploads {
        match result {
            Ok(size) => {
                next.files.insert(
                    file.path.clone(),
                    ManifestEntry {
                        sha: file.sha,
                        size,
                    },
                );
                report.uploaded.push(file.path);
            }
            Err(e) => report.failed.push((file.path, format!("{e:#}"))),
        }
    }
    report.uploaded.sort();

    let removed: Vec<String> = previous
        .files
        .keys()
        .filter(|path| !wanted.contains(*path))
        .cloned()
        .collect();
    if !removed.is_empty() {
        // md の HTML のキーは、リポジトリの同じ名前のファイルが今持っていれば消さない。
        // 消えたファイルのキーも、今は md の HTML が使っていれば消さない
        let keys: Vec<String> = removed
            .iter()
            .flat_map(|path| {
                let own = (!generated.contains_key(path)).then(|| object_key(path));
                let html = (is_markdown(path) && !wanted.contains(&html_path(path)))
                    .then(|| object_key(&html_path(path)));
                own.into_iter().chain(html)
            })
            .collect();
        match store.delete(&keys).await {
            Ok(()) => {
                for path in &removed {
                    next.files.remove(path);
                }
                report.deleted = removed;
            }
            // マニフェストに残し、次の push でもう一度消す
            Err(e) => {
                for path in removed {
                    report.failed.push((path, format!("failed to delete: {e}")));
                }
            }
        }
    }
    report.failed.sort();

    // 置き換えたパスと、前の同期で invalidation が通らなかったパスを invalidation する。
    // 通らなければマニフェストに残し、次の同期でもう一度行う
    let mut pending: BTreeSet<String> = previous
        .pending_invalidation
        .iter()
        .chain(report.uploaded.iter())
        .chain(report.deleted.iter())
        .cloned()
        .collect();
    if let Some(cdn) = cdn
        && !pending.is_empty()
    {
        let paths = invalidation_paths(pending.iter().map(String::as_str));
        match cdn.invalidate(&paths).await {
            Ok(()) => {
                info!(paths = ?paths, "invalidated materials paths on CloudFront");
                pending.clear();
            }
            Err(e) => warn!(
                error = %e,
                paths = ?paths,
                "failed to invalidate materials paths; retrying on the next sync"
            ),
        }
    } else {
        pending.clear();
    }
    next.pending_invalidation = pending;

    if next != previous {
        let body =
            serde_json::to_vec(&next).context("failed to serialize the materials manifest")?;
        store
            .put(
                manifest_key,
                Bytes::from(body),
                "application/json",
                "no-store",
            )
            .await
            .context("failed to write the materials manifest")?;
    }

    // 一覧は毎回書く。消えていても次の push で戻る
    let index = build_index(&next, &report.failed, commit, now);
    let body = serde_json::to_vec(&index).context("failed to serialize the materials index")?;
    store
        .put(
            INDEX_KEY,
            Bytes::from(body),
            "application/json",
            INDEX_CACHE_CONTROL,
        )
        .await
        .context("failed to write the materials index")?;

    Ok(report)
}

fn build_index(
    manifest: &Manifest,
    failed: &[(String, String)],
    commit: &str,
    now: DateTime<Utc>,
) -> Index {
    Index {
        commit: commit.to_string(),
        generated_at: now.to_rfc3339_opts(SecondsFormat::Secs, true),
        files: manifest
            .files
            .iter()
            .map(|(path, entry)| IndexFile {
                path: path.clone(),
                size: entry.size,
                html: is_markdown(path).then(|| html_path(path)),
            })
            .collect(),
        failed: failed
            .iter()
            .map(|(path, reason)| IndexFailure {
                path: path.clone(),
                reason: reason.clone(),
            })
            .collect(),
    }
}

async fn upload_job(
    source: &dyn MaterialSource,
    store: &dyn ObjectStore,
    job: Job,
) -> (SourceFile, anyhow::Result<u64>) {
    let result = upload(source, store, &job.file, job.body).await;
    (job.file, result)
}

async fn upload(
    source: &dyn MaterialSource,
    store: &dyn ObjectStore,
    file: &SourceFile,
    body: Body,
) -> anyhow::Result<u64> {
    let body = match body {
        Body::Ready(body) => body,
        Body::Blob => source.fetch_blob(file).await?,
        Body::Lfs(pointer, download) => {
            let body = source.fetch_lfs(&download, pointer.size).await?;
            lfs::verify(&pointer, &body).map_err(anyhow::Error::msg)?;
            body
        }
    };
    let size = body.len() as u64;
    if is_markdown(&file.path) {
        let path = file.path.clone();
        let text = String::from_utf8_lossy(&body).into_owned();
        let html = tokio::task::spawn_blocking(move || render_markdown(&path, &text))
            .await
            .context("failed to render the markdown")?;
        store
            .put(
                &object_key(&html_path(&file.path)),
                Bytes::from(html),
                "text/html; charset=utf-8",
                CACHE_CONTROL,
            )
            .await
            .context("failed to upload the HTML of the markdown")?;
    }
    store
        .put(
            &object_key(&file.path),
            body,
            content_type(&file.path),
            CACHE_CONTROL,
        )
        .await
        .context("failed to upload")?;
    Ok(size)
}

#[cfg(test)]
mod tests {
    use super::*;
    use infrastructure::error::{CdnInvalidationError, ObjectStoreError};
    use sha2::{Digest, Sha256};
    use std::sync::Mutex;

    /// テストのリポジトリ。LFS のファイルは木にポインタを置き、実体は lfs に入れる
    #[derive(Default)]
    struct FakeSource {
        files: Vec<SourceFile>,
        blobs: HashMap<String, Bytes>,
        lfs: HashMap<String, Bytes>,
        blob_fetches: Mutex<Vec<String>>,
        lfs_fetches: Mutex<Vec<String>>,
        lfs_unknown: Vec<String>,
    }

    impl FakeSource {
        fn file(mut self, path: &str, sha: &str, body: &[u8]) -> Self {
            self.files.push(SourceFile {
                path: path.to_string(),
                sha: sha.to_string(),
                size: body.len() as u64,
            });
            self.blobs
                .insert(sha.to_string(), Bytes::copy_from_slice(body));
            self
        }

        fn lfs_file(self, path: &str, sha: &str, body: &[u8]) -> Self {
            let oid = hex::encode(Sha256::digest(body));
            let pointer = [
                "version https://git-lfs.github.com/spec/v1".to_string(),
                format!("oid sha256:{oid}"),
                format!("size {}", body.len()),
                String::new(),
            ]
            .join("\n");
            let mut this = self.file(path, sha, pointer.as_bytes());
            this.lfs.insert(oid, Bytes::copy_from_slice(body));
            this
        }
    }

    #[async_trait]
    impl MaterialSource for FakeSource {
        async fn list(&self) -> anyhow::Result<Vec<SourceFile>> {
            Ok(self.files.clone())
        }
        async fn fetch_blob(&self, file: &SourceFile) -> anyhow::Result<Bytes> {
            self.blob_fetches.lock().unwrap().push(file.path.clone());
            self.blobs.get(&file.sha).cloned().context("no such blob")
        }
        async fn lfs_downloads(
            &self,
            pointers: &[LfsPointer],
        ) -> anyhow::Result<HashMap<String, Result<LfsDownload, String>>> {
            assert!(pointers.len() <= lfs::BATCH_SIZE);
            Ok(pointers
                .iter()
                .filter(|p| !self.lfs_unknown.contains(&p.oid))
                .map(|p| {
                    let download = LfsDownload {
                        href: format!("https://lfs.example/{}", p.oid),
                        headers: HashMap::new(),
                    };
                    (p.oid.clone(), Ok(download))
                })
                .collect())
        }
        async fn fetch_lfs(&self, download: &LfsDownload, max_bytes: u64) -> anyhow::Result<Bytes> {
            let oid = download.href.rsplit('/').next().unwrap();
            self.lfs_fetches.lock().unwrap().push(oid.to_string());
            let body = self.lfs.get(oid).cloned().context("no such object")?;
            if body.len() as u64 > max_bytes {
                bail!("too large");
            }
            Ok(body)
        }
    }

    #[derive(Default)]
    struct FakeStore {
        objects: Mutex<HashMap<String, (Bytes, String, String)>>,
    }

    impl FakeStore {
        fn keys(&self) -> Vec<String> {
            let mut keys: Vec<String> = self.objects.lock().unwrap().keys().cloned().collect();
            keys.sort();
            keys
        }
        fn object(&self, key: &str) -> (Bytes, String, String) {
            self.objects.lock().unwrap()[key].clone()
        }
        fn index(&self) -> Index {
            serde_json::from_slice(&self.object(INDEX_KEY).0).unwrap()
        }
    }

    #[async_trait]
    impl ObjectStore for FakeStore {
        async fn get(&self, key: &str) -> Result<Option<Bytes>, ObjectStoreError> {
            Ok(self.objects.lock().unwrap().get(key).map(|o| o.0.clone()))
        }
        async fn put(
            &self,
            key: &str,
            body: Bytes,
            content_type: &str,
            cache_control: &str,
        ) -> Result<(), ObjectStoreError> {
            self.objects.lock().unwrap().insert(
                key.to_string(),
                (body, content_type.to_string(), cache_control.to_string()),
            );
            Ok(())
        }
        async fn delete(&self, keys: &[String]) -> Result<(), ObjectStoreError> {
            let mut objects = self.objects.lock().unwrap();
            for key in keys {
                objects.remove(key);
            }
            Ok(())
        }
        async fn get_with_etag(
            &self,
            key: &str,
        ) -> Result<Option<(Bytes, String)>, ObjectStoreError> {
            Ok(self
                .objects
                .lock()
                .unwrap()
                .get(key)
                .map(|o| (o.0.clone(), hex::encode(Sha256::digest(&o.0)))))
        }
        async fn put_if(
            &self,
            key: &str,
            body: Bytes,
            content_type: &str,
            condition: &PutCondition,
        ) -> Result<(), ObjectStoreError> {
            let mut objects = self.objects.lock().unwrap();
            let current = objects.get(key).map(|o| hex::encode(Sha256::digest(&o.0)));
            let ok = match condition {
                PutCondition::Absent => current.is_none(),
                PutCondition::Matches(etag) => current.as_ref() == Some(etag),
            };
            if !ok {
                return Err(ObjectStoreError::PreconditionFailed);
            }
            objects.insert(
                key.to_string(),
                (body, content_type.to_string(), "no-store".to_string()),
            );
            Ok(())
        }
    }

    #[derive(Default)]
    struct FakeCdn {
        calls: Mutex<Vec<Vec<String>>>,
        fail: std::sync::atomic::AtomicBool,
    }

    #[async_trait]
    impl CdnInvalidator for FakeCdn {
        async fn invalidate(&self, paths: &[String]) -> Result<(), CdnInvalidationError> {
            self.calls.lock().unwrap().push(paths.to_vec());
            if self.fail.load(std::sync::atomic::Ordering::SeqCst) {
                return Err(CdnInvalidationError::Sdk("throttled".to_string()));
            }
            Ok(())
        }
    }

    fn now() -> DateTime<Utc> {
        DateTime::parse_from_rfc3339("2026-12-29T06:00:00Z")
            .unwrap()
            .with_timezone(&Utc)
    }

    async fn run(source: &FakeSource, store: &FakeStore, cdn: &FakeCdn) -> MaterialsSyncReport {
        sync_materials(
            source,
            store,
            Some(cdn),
            &manifest_key("o", "r"),
            "abc1234",
            now(),
        )
        .await
        .unwrap()
    }

    const PDF: &[u8] = b"%PDF-1.7 a large paper body that lives in LFS";

    #[tokio::test]
    async fn uploads_plain_and_lfs_files_and_writes_the_index() {
        let store = FakeStore::default();
        let cdn = FakeCdn::default();
        let source = FakeSource::default()
            .file("paper/notes.md", "s1", b"# Notes\n\n[next](next.md#top)\n")
            .file("paper/figure.svg", "s2", b"<svg/>")
            .lfs_file("paper/ja.pdf", "s3", PDF)
            .file("top.txt", "s4", b"memo");

        let report = run(&source, &store, &cdn).await;
        assert!(report.failed.is_empty(), "{:?}", report.failed);
        assert_eq!(
            report.uploaded,
            vec![
                "paper/figure.svg",
                "paper/ja.pdf",
                "paper/notes.md",
                "top.txt"
            ]
        );
        assert_eq!(
            store.keys(),
            vec![
                INDEX_KEY,
                "materials/paper/figure.svg",
                "materials/paper/ja.pdf",
                "materials/paper/notes.md",
                "materials/paper/notes.md.html",
                "materials/top.txt",
                "sync/o/r/materials.json",
            ]
        );
        // LFS は実体を置く (ポインタではない)
        let (pdf, content_type, cache_control) = store.object("materials/paper/ja.pdf");
        assert_eq!(pdf.as_ref(), PDF);
        assert_eq!(content_type, "application/pdf");
        assert_eq!(cache_control, CACHE_CONTROL);
        // md の HTML は、ほかの md へのリンクを HTML に向ける
        let (html, content_type, _) = store.object("materials/paper/notes.md.html");
        let html = String::from_utf8(html.to_vec()).unwrap();
        assert_eq!(content_type, "text/html; charset=utf-8");
        assert!(html.contains("href=\"next.md.html#top\""), "{html}");
        assert!(html.contains("<title>notes.md</title>"));

        let index = store.index();
        assert_eq!(index.commit, "abc1234");
        assert_eq!(index.generated_at, "2026-12-29T06:00:00Z");
        let pdf_entry = index
            .files
            .iter()
            .find(|f| f.path == "paper/ja.pdf")
            .unwrap();
        // 大きさはポインタではなく実体の大きさ
        assert_eq!(pdf_entry.size, PDF.len() as u64);
        let md_entry = index
            .files
            .iter()
            .find(|f| f.path == "paper/notes.md")
            .unwrap();
        assert_eq!(md_entry.html.as_deref(), Some("paper/notes.md.html"));
        assert_eq!(
            store.object(INDEX_KEY).2,
            INDEX_CACHE_CONTROL,
            "the index must not stay in the CloudFront cache"
        );
        assert_eq!(
            cdn.calls.lock().unwrap().as_slice(),
            [vec![
                "/materials/paper/*".to_string(),
                "/materials/top.txt*".to_string()
            ]]
        );
    }

    #[tokio::test]
    async fn the_second_push_fetches_only_what_changed_and_deletes_what_is_gone() {
        let store = FakeStore::default();
        let cdn = FakeCdn::default();
        let first = FakeSource::default()
            .lfs_file("paper/ja.pdf", "s1", PDF)
            .file("paper/old.md", "s2", b"# old")
            .file("paper/figure.svg", "s3", b"<svg/>");
        run(&first, &store, &cdn).await;

        let second = FakeSource::default()
            .lfs_file("paper/ja.pdf", "s1", PDF)
            .file("paper/figure.svg", "s3b", b"<svg version=\"2\"/>");
        let report = run(&second, &store, &cdn).await;

        assert_eq!(report.unchanged, 1);
        assert_eq!(report.uploaded, vec!["paper/figure.svg"]);
        assert_eq!(report.deleted, vec!["paper/old.md"]);
        // 変わっていない LFS のファイルは、ポインタも実体も取りに行かない
        assert_eq!(
            second.blob_fetches.lock().unwrap().as_slice(),
            ["paper/figure.svg"]
        );
        assert!(second.lfs_fetches.lock().unwrap().is_empty());
        // md を消したら HTML も消す
        assert!(
            !store
                .keys()
                .contains(&"materials/paper/old.md.html".to_string())
        );
        assert!(!store.keys().contains(&"materials/paper/old.md".to_string()));
        let paths: Vec<String> = store.index().files.into_iter().map(|f| f.path).collect();
        assert_eq!(paths, vec!["paper/figure.svg", "paper/ja.pdf"]);
    }

    #[tokio::test]
    async fn failures_are_listed_and_retried_on_the_next_push() {
        let store = FakeStore::default();
        let cdn = FakeCdn::default();
        let mut source = FakeSource::default()
            .lfs_file("paper/missing.pdf", "s1", PDF)
            .file("paper/ok.txt", "s2", b"ok");
        // LFS のサーバーに実体が無い
        let oid = hex::encode(Sha256::digest(PDF));
        source.lfs_unknown.push(oid.clone());

        let report = run(&source, &store, &cdn).await;
        assert_eq!(report.uploaded, vec!["paper/ok.txt"]);
        assert_eq!(report.failed.len(), 1);
        assert_eq!(report.failed[0].0, "paper/missing.pdf");
        let index = store.index();
        assert_eq!(index.failed[0].path, "paper/missing.pdf");
        assert!(index.files.iter().all(|f| f.path != "paper/missing.pdf"));

        // 次の push で実体が取れれば置く
        source.lfs_unknown.clear();
        let report = run(&source, &store, &cdn).await;
        assert_eq!(report.uploaded, vec!["paper/missing.pdf"]);
        assert!(store.index().failed.is_empty());
    }

    #[tokio::test]
    async fn a_failed_invalidation_is_retried_on_the_next_sync() {
        let store = FakeStore::default();
        let cdn = FakeCdn::default();
        let first = FakeSource::default().file("paper/a.pdf", "s1", b"%PDF-1");
        run(&first, &store, &cdn).await;

        // 差し替えた版の invalidation が通らない
        cdn.fail.store(true, std::sync::atomic::Ordering::SeqCst);
        let second = FakeSource::default().file("paper/a.pdf", "s2", b"%PDF-2");
        run(&second, &store, &cdn).await;

        // 次の同期では a.pdf は変わっていないが、もう一度 invalidation する
        cdn.fail.store(false, std::sync::atomic::Ordering::SeqCst);
        let third = FakeSource::default()
            .file("paper/a.pdf", "s2", b"%PDF-2")
            .file("top.txt", "s3", b"memo");
        let report = run(&third, &store, &cdn).await;
        assert_eq!(report.uploaded, vec!["top.txt"]);
        let calls = cdn.calls.lock().unwrap().clone();
        assert_eq!(
            calls.last().unwrap(),
            &vec![
                "/materials/paper/*".to_string(),
                "/materials/top.txt*".to_string()
            ]
        );
        // 通ったら残さない
        let manifest: Manifest =
            serde_json::from_slice(&store.object(&manifest_key("o", "r")).0).unwrap();
        assert!(manifest.pending_invalidation.is_empty());
    }

    #[tokio::test]
    async fn the_html_of_a_markdown_file_wins_over_a_file_with_the_same_path() {
        let store = FakeStore::default();
        let cdn = FakeCdn::default();
        // export した HTML を md の隣に置いている
        let first = FakeSource::default()
            .file("paper/notes.md", "s1", b"# Notes")
            .file("paper/notes.md.html", "s2", b"<p>exported</p>");
        let report = run(&first, &store, &cdn).await;
        assert_eq!(report.uploaded, vec!["paper/notes.md"]);
        assert_eq!(report.failed[0].0, "paper/notes.md.html");
        let html = store.object("materials/paper/notes.md.html").0;
        assert!(String::from_utf8_lossy(&html).contains("<h1"));
        let index = store.index();
        assert_eq!(index.files.len(), 1);
        assert_eq!(index.files[0].html.as_deref(), Some("paper/notes.md.html"));

        // md を消すと、リポジトリの HTML がそのパスに置かれ、md の HTML として消されない
        let second = FakeSource::default().file("paper/notes.md.html", "s2", b"<p>exported</p>");
        let report = run(&second, &store, &cdn).await;
        assert_eq!(report.uploaded, vec!["paper/notes.md.html"]);
        assert_eq!(report.deleted, vec!["paper/notes.md"]);
        assert_eq!(
            store.object("materials/paper/notes.md.html").0.as_ref(),
            b"<p>exported</p>"
        );
        assert!(
            !store
                .keys()
                .contains(&"materials/paper/notes.md".to_string())
        );
    }

    #[tokio::test]
    async fn lfs_files_with_the_same_content_are_all_uploaded() {
        let store = FakeStore::default();
        let cdn = FakeCdn::default();
        let source = FakeSource::default()
            .lfs_file("a/logo.pdf", "s1", PDF)
            .lfs_file("b/logo.pdf", "s1", PDF);
        let report = run(&source, &store, &cdn).await;
        assert!(report.failed.is_empty(), "{:?}", report.failed);
        assert_eq!(report.uploaded, vec!["a/logo.pdf", "b/logo.pdf"]);
    }

    fn quick_lock() -> LockSettings {
        LockSettings {
            lease: chrono::Duration::minutes(15),
            wait: std::time::Duration::from_millis(50),
            poll: std::time::Duration::from_millis(10),
        }
    }

    #[tokio::test]
    async fn the_lock_runs_one_sync_at_a_time_and_is_released() {
        let store = FakeStore::default();
        let key = lock_key("o", "r");
        let held = with_lock(&store, &key, &quick_lock(), || async {
            // 持っている間は、ほかの同期は待って諦める
            let other = with_lock(&store, &key, &quick_lock(), || async { Ok(()) }).await;
            assert!(other.unwrap_err().to_string().contains("still running"));
            Ok(1)
        })
        .await
        .unwrap();
        assert_eq!(held, 1);
        assert!(!store.keys().contains(&key));
        // 失敗した同期も、ロックは返す
        let failed: anyhow::Result<()> =
            with_lock(&store, &key, &quick_lock(), || async { bail!("boom") }).await;
        assert!(failed.is_err());
        assert!(!store.keys().contains(&key));
    }

    #[tokio::test]
    async fn an_expired_lock_is_taken_over() {
        let store = FakeStore::default();
        let key = lock_key("o", "r");
        let stale = serde_json::to_vec(&Lease {
            expires_at: now() - chrono::Duration::minutes(1),
        })
        .unwrap();
        store
            .put(&key, Bytes::from(stale), "application/json", "no-store")
            .await
            .unwrap();
        let ran = with_lock(&store, &key, &quick_lock(), || async { Ok(true) })
            .await
            .unwrap();
        assert!(ran);
    }

    #[tokio::test]
    async fn rejects_an_lfs_object_that_does_not_match_its_pointer() {
        let store = FakeStore::default();
        let cdn = FakeCdn::default();
        let mut source = FakeSource::default().lfs_file("paper/ja.pdf", "s1", PDF);
        let oid = hex::encode(Sha256::digest(PDF));
        let mut tampered = PDF.to_vec();
        tampered[0] = b'X';
        source.lfs.insert(oid, Bytes::from(tampered));

        let report = run(&source, &store, &cdn).await;
        assert!(report.uploaded.is_empty());
        assert!(report.failed[0].1.contains("sha256"), "{:?}", report.failed);
        assert!(!store.keys().contains(&"materials/paper/ja.pdf".to_string()));
    }

    #[tokio::test]
    async fn refuses_to_sync_when_the_listing_fails() {
        struct Broken;
        #[async_trait]
        impl MaterialSource for Broken {
            async fn list(&self) -> anyhow::Result<Vec<SourceFile>> {
                bail!("truncated")
            }
            async fn fetch_blob(&self, _: &SourceFile) -> anyhow::Result<Bytes> {
                unreachable!()
            }
            async fn lfs_downloads(
                &self,
                _: &[LfsPointer],
            ) -> anyhow::Result<HashMap<String, Result<LfsDownload, String>>> {
                unreachable!()
            }
            async fn fetch_lfs(&self, _: &LfsDownload, _: u64) -> anyhow::Result<Bytes> {
                unreachable!()
            }
        }
        let store = FakeStore::default();
        let result = sync_materials(&Broken, &store, None, "m", "c", now()).await;
        assert!(result.is_err());
        assert!(store.keys().is_empty());
    }

    #[test]
    fn lists_only_safe_visible_paths() {
        assert!(is_listed_path("paper/ja.pdf"));
        assert!(is_listed_path("論文/図 1.png"));
        assert!(!is_listed_path(".gitattributes"));
        assert!(!is_listed_path("paper/.DS_Store"));
        assert!(!is_listed_path(".index.json"));
        assert!(!is_listed_path("paper/../secret"));
        assert!(!is_listed_path("paper//x"));
        assert!(!is_listed_path(""));
        assert!(!is_listed_path("paper\\x"));
    }

    #[test]
    fn picks_content_types_by_extension() {
        assert_eq!(content_type("a/B.PDF"), "application/pdf");
        assert_eq!(content_type("a/photo.JPEG"), "image/jpeg");
        assert_eq!(content_type("a/page.html"), "text/html; charset=utf-8");
        assert_eq!(content_type("a/notes.md"), "text/plain; charset=utf-8");
        assert_eq!(content_type("a/data.bin"), "application/octet-stream");
        assert_eq!(content_type("a/Makefile"), "application/octet-stream");
        assert_eq!(content_type("dir.v2/README"), "application/octet-stream");
    }

    #[test]
    fn rewrites_only_relative_markdown_links() {
        assert_eq!(
            rewrite_markdown_link("other.md").as_deref(),
            Some("other.md.html")
        );
        assert_eq!(
            rewrite_markdown_link("../a/b.MD?x=1#y").as_deref(),
            Some("../a/b.MD.html?x=1#y")
        );
        assert_eq!(rewrite_markdown_link("https://example.com/a.md"), None);
        assert_eq!(rewrite_markdown_link("/abs/a.md"), None);
        assert_eq!(rewrite_markdown_link("#a.md"), None);
        assert_eq!(rewrite_markdown_link("figure.png"), None);
        assert_eq!(rewrite_markdown_link("javascript:a.md"), None);
    }

    #[test]
    fn groups_invalidation_paths_by_directory() {
        assert_eq!(
            invalidation_paths(["論文/a.pdf", "論文/b.png", "top.md"]),
            vec![
                format!("/materials/{}/*", urlencoding::encode("論文")),
                "/materials/top.md*".to_string()
            ]
        );
        let many: Vec<String> = (0..20).map(|i| format!("d{i}/x")).collect();
        assert_eq!(
            invalidation_paths(many.iter().map(String::as_str)),
            vec!["/materials/*"]
        );
    }
}

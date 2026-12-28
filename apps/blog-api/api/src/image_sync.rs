//! 記事リポジトリの画像 (IMAGES_DIR 以下) を S3 のバケットに揃える。webhook の push ごとに呼ばれる。
//!
//! リポジトリの `<IMAGES_DIR>/<path>` を S3 の `images/<path>` に置き、CloudFront の `/images/*` から
//! `https://<fqdn>/images/<path>` で配信する。記事の Markdown では `/images/<slug>/foo.png` と書く。
//!
//! 毎回リポジトリ全体と突き合わせる (記事の同期と同じ)。前回までに置いた画像の git の blob SHA を
//! S3 のマニフェストに残しておき、SHA が変わった画像だけを GitHub から取ってきて置き直す。
//! git から消えた画像は S3 からも消す。webhook を取りこぼしても、次の push で揃う。
use std::collections::{BTreeMap, BTreeSet};

use anyhow::{Context, bail};
use async_trait::async_trait;
use bytes::Bytes;
use futures::StreamExt;
use infrastructure::github::GitHubAppClient;
use infrastructure::images::cdn::CdnInvalidator;
use infrastructure::images::metadata::strip_metadata;
use infrastructure::images::store::ObjectStore;
use serde::{Deserialize, Serialize};
use tracing::{info, warn};

/// 画像を置く S3 のキーの接頭辞。CloudFront の `/images/*` がそのまま S3 のキーになる
pub const IMAGE_KEY_PREFIX: &str = "images/";

/// これより大きい画像は置かない (Cloudinary の無料プランの上限と同じ)
pub const MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;

/// ブラウザは 1 時間、CloudFront は 1 年キャッシュする。差し替えたときは CloudFront のキャッシュを消す
pub const CACHE_CONTROL: &str = "public, max-age=3600, s-maxage=31536000";

/// 消すパスがこれより多いときは `/images/*` をまとめて消す (CloudFront の invalidation は月 1,000 パスまで無料)
const MAX_INVALIDATION_PATHS: usize = 15;

/// GitHub から同時に取ってくる画像の数
const FETCH_CONCURRENCY: usize = 4;

/// リポジトリにある画像 1 つ。path は IMAGES_DIR からの相対パス (`<slug>/foo.png`)
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceImage {
    pub path: String,
    pub sha: String,
    pub size: u64,
}

/// 画像の取り出し元。本番は GitHub、テストはメモリ上の一覧
#[async_trait]
pub trait ImageSource: Send + Sync {
    async fn list(&self) -> anyhow::Result<Vec<SourceImage>>;
    async fn fetch(&self, image: &SourceImage) -> anyhow::Result<Bytes>;
}

/// push されたブランチの先頭のツリーから画像を読む。push のコミットではなくブランチを読むので、
/// 古い push の処理が新しい push の処理より後に走っても、最新の状態に揃う
pub struct GitHubImageSource<'a> {
    pub client: &'a dyn GitHubAppClient,
    pub owner: &'a str,
    pub repo: &'a str,
    pub branch: &'a str,
    pub token: &'a str,
    pub images_dir: &'a str,
}

#[async_trait]
impl ImageSource for GitHubImageSource<'_> {
    async fn list(&self) -> anyhow::Result<Vec<SourceImage>> {
        let tree = self
            .client
            .get_tree(self.owner, self.repo, self.branch, self.token)
            .await
            .context("failed to get the repository tree")?;
        // 一覧が欠けたまま突き合わせると、欠けた画像を消してしまう
        if tree.truncated {
            bail!("the repository tree is truncated; refusing to sync images");
        }
        let prefix = format!("{}/", self.images_dir.trim_end_matches('/'));
        Ok(tree
            .tree
            .into_iter()
            .filter(|entry| entry.entry_type == "blob")
            .filter_map(|entry| {
                let path = entry.path.strip_prefix(&prefix)?.to_string();
                Some(SourceImage {
                    path,
                    sha: entry.sha,
                    size: entry.size.unwrap_or(0),
                })
            })
            .collect())
    }

    async fn fetch(&self, image: &SourceImage) -> anyhow::Result<Bytes> {
        self.client
            .get_blob(self.owner, self.repo, &image.sha, self.token)
            .await
            .context("failed to get the blob")
    }
}

/// 前回までに S3 に置いた画像 (相対パス → git の blob SHA)
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Manifest {
    pub files: BTreeMap<String, String>,
}

/// マニフェストのキー。リポジトリごとに分け、別のリポジトリの push で画像を消さないようにする。
/// `images/` の外に置くので CloudFront からは見えない
pub fn manifest_key(owner: &str, repo: &str) -> String {
    format!("sync/{owner}/{repo}/images.json")
}

#[derive(Debug, Default)]
pub struct ImageSyncReport {
    pub uploaded: Vec<String>,
    pub deleted: Vec<String>,
    pub unchanged: usize,
    /// 対応していない拡張子のファイル (置かない)
    pub skipped: Vec<String>,
    /// (相対パス, 理由)。次の push でやり直す
    pub failed: Vec<(String, String)>,
}

/// 拡張子から Content-Type を決める。対応していない拡張子は None
pub fn content_type(path: &str) -> Option<&'static str> {
    let ext = path.rsplit_once('.')?.1.to_ascii_lowercase();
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

/// 差し替えや削除をした画像について、CloudFront で消すパスを決める。
/// `<slug>/...` はスラッグごとに `/images/<slug>/*` にまとめる (日本語のファイル名もこれで消える)
pub fn invalidation_paths<'a>(paths: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut targets = BTreeSet::new();
    for path in paths {
        let target = match path.split_once('/') {
            Some((dir, _)) => format!("/images/{}/*", urlencoding::encode(dir)),
            None => format!("/images/{}", urlencoding::encode(path)),
        };
        targets.insert(target);
    }
    if targets.len() > MAX_INVALIDATION_PATHS {
        return vec!["/images/*".to_string()];
    }
    targets.into_iter().collect()
}

/// リポジトリの画像を S3 に揃える。一覧かマニフェストを読めないときは何も変えずに Err を返す。
/// 画像ごとの失敗は report.failed に入れて続け、マニフェストには成功した分だけを書く
pub async fn sync_images(
    source: &dyn ImageSource,
    store: &dyn ObjectStore,
    cdn: Option<&dyn CdnInvalidator>,
    manifest_key: &str,
) -> anyhow::Result<ImageSyncReport> {
    let images = source.list().await?;
    let previous = match store
        .get(manifest_key)
        .await
        .context("failed to read the image manifest")?
    {
        Some(body) => serde_json::from_slice::<Manifest>(&body).unwrap_or_else(|e| {
            // 壊れていたら全部置き直す。前回の画像を消せなくなるだけで、表示には困らない
            warn!(error = %e, "the image manifest is broken; uploading every image again");
            Manifest::default()
        }),
        None => Manifest::default(),
    };

    let mut report = ImageSyncReport::default();
    let mut wanted = BTreeSet::new();
    let mut to_upload = Vec::new();
    for image in images {
        if content_type(&image.path).is_none() {
            report.skipped.push(image.path);
            continue;
        }
        wanted.insert(image.path.clone());
        if previous.files.get(&image.path) == Some(&image.sha) {
            report.unchanged += 1;
            continue;
        }
        if image.size > MAX_IMAGE_BYTES {
            report.failed.push((
                image.path,
                format!(
                    "{} bytes exceeds the {MAX_IMAGE_BYTES} byte limit",
                    image.size
                ),
            ));
            continue;
        }
        to_upload.push(image);
    }

    let uploads: Vec<(SourceImage, anyhow::Result<()>)> = futures::stream::iter(
        to_upload
            .into_iter()
            .map(|image| upload_one(source, store, image)),
    )
    .buffer_unordered(FETCH_CONCURRENCY)
    .collect()
    .await;

    let mut next = previous.clone();
    for (image, result) in uploads {
        match result {
            Ok(()) => {
                next.files.insert(image.path.clone(), image.sha);
                report.uploaded.push(image.path);
            }
            Err(e) => report.failed.push((image.path, format!("{e:#}"))),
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
        let keys: Vec<String> = removed
            .iter()
            .map(|path| format!("{IMAGE_KEY_PREFIX}{path}"))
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

    if next != previous {
        let body = serde_json::to_vec(&next).context("failed to serialize the image manifest")?;
        store
            .put(
                manifest_key,
                Bytes::from(body),
                "application/json",
                "no-store",
            )
            .await
            .context("failed to write the image manifest")?;
    }

    let touched = report
        .uploaded
        .iter()
        .chain(report.deleted.iter())
        .map(String::as_str);
    let paths = invalidation_paths(touched);
    if let Some(cdn) = cdn
        && !paths.is_empty()
    {
        match cdn.invalidate(&paths).await {
            Ok(()) => info!(paths = ?paths, "invalidated image paths on CloudFront"),
            // 画像は置けているので失敗にはしない。キャッシュの期限 (最長 1 年) か次の invalidation で直る
            Err(e) => warn!(error = %e, paths = ?paths, "failed to invalidate image paths"),
        }
    }

    Ok(report)
}

async fn upload_one(
    source: &dyn ImageSource,
    store: &dyn ObjectStore,
    image: SourceImage,
) -> (SourceImage, anyhow::Result<()>) {
    let result = upload(source, store, &image).await;
    (image, result)
}

async fn upload(
    source: &dyn ImageSource,
    store: &dyn ObjectStore,
    image: &SourceImage,
) -> anyhow::Result<()> {
    let content_type = content_type(&image.path).context("unsupported file type")?;
    let body = source.fetch(image).await?;
    // 位置情報を消せない画像は公開しない
    let body = strip_metadata(body).context("failed to strip metadata")?;
    store
        .put(
            &format!("{IMAGE_KEY_PREFIX}{}", image.path),
            body,
            content_type,
            CACHE_CONTROL,
        )
        .await
        .context("failed to upload")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use infrastructure::error::{CdnInvalidationError, ObjectStoreError};
    use std::collections::HashMap;
    use std::sync::Mutex;

    struct FakeSource {
        images: Vec<SourceImage>,
        bodies: HashMap<String, Bytes>,
    }

    impl FakeSource {
        fn new(files: &[(&str, &str, &[u8])]) -> Self {
            Self {
                images: files
                    .iter()
                    .map(|(path, sha, body)| SourceImage {
                        path: path.to_string(),
                        sha: sha.to_string(),
                        size: body.len() as u64,
                    })
                    .collect(),
                bodies: files
                    .iter()
                    .map(|(_, sha, body)| (sha.to_string(), Bytes::copy_from_slice(body)))
                    .collect(),
            }
        }
    }

    #[async_trait]
    impl ImageSource for FakeSource {
        async fn list(&self) -> anyhow::Result<Vec<SourceImage>> {
            Ok(self.images.clone())
        }
        async fn fetch(&self, image: &SourceImage) -> anyhow::Result<Bytes> {
            self.bodies.get(&image.sha).cloned().context("no such blob")
        }
    }

    #[derive(Default)]
    struct FakeStore {
        objects: Mutex<HashMap<String, (Bytes, String, String)>>,
        fail_delete: bool,
    }

    impl FakeStore {
        fn keys(&self) -> Vec<String> {
            let mut keys: Vec<String> = self.objects.lock().unwrap().keys().cloned().collect();
            keys.sort();
            keys
        }
        fn manifest(&self) -> Manifest {
            let objects = self.objects.lock().unwrap();
            serde_json::from_slice(&objects[&manifest_key("o", "r")].0).unwrap()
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
            if self.fail_delete {
                return Err(ObjectStoreError::Sdk("denied".to_string()));
            }
            let mut objects = self.objects.lock().unwrap();
            for key in keys {
                objects.remove(key);
            }
            Ok(())
        }
    }

    #[derive(Default)]
    struct FakeCdn {
        calls: Mutex<Vec<Vec<String>>>,
    }

    #[async_trait]
    impl CdnInvalidator for FakeCdn {
        async fn invalidate(&self, paths: &[String]) -> Result<(), CdnInvalidationError> {
            self.calls.lock().unwrap().push(paths.to_vec());
            Ok(())
        }
    }

    const GIF: &[u8] = b"GIF89a\x01\0\x01\0\0\0\0;";

    async fn run(source: &FakeSource, store: &FakeStore, cdn: &FakeCdn) -> ImageSyncReport {
        sync_images(source, store, Some(cdn), &manifest_key("o", "r"))
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn uploads_new_images_and_skips_unchanged_ones() {
        let store = FakeStore::default();
        let cdn = FakeCdn::default();
        let source = FakeSource::new(&[
            ("post-a/one.gif", "sha1", GIF),
            ("post-a/notes.txt", "sha2", b"memo"),
            ("post-b/two.svg", "sha3", b"<svg/>"),
        ]);

        let report = run(&source, &store, &cdn).await;
        assert_eq!(report.uploaded, vec!["post-a/one.gif", "post-b/two.svg"]);
        assert_eq!(report.skipped, vec!["post-a/notes.txt"]);
        assert!(report.failed.is_empty());
        assert_eq!(
            store.keys(),
            vec![
                "images/post-a/one.gif",
                "images/post-b/two.svg",
                "sync/o/r/images.json"
            ]
        );
        let (_, content_type, cache_control) =
            store.objects.lock().unwrap()["images/post-b/two.svg"].clone();
        assert_eq!(content_type, "image/svg+xml");
        assert_eq!(cache_control, CACHE_CONTROL);
        assert_eq!(
            cdn.calls.lock().unwrap().as_slice(),
            [vec![
                "/images/post-a/*".to_string(),
                "/images/post-b/*".to_string()
            ]]
        );

        // 2 回目は何も変わらない
        let report = run(&source, &store, &cdn).await;
        assert!(report.uploaded.is_empty());
        assert_eq!(report.unchanged, 2);
        assert_eq!(cdn.calls.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn replaces_changed_images_and_deletes_removed_ones() {
        let store = FakeStore::default();
        let cdn = FakeCdn::default();
        run(
            &FakeSource::new(&[("a/one.gif", "v1", GIF), ("b/two.gif", "v1", GIF)]),
            &store,
            &cdn,
        )
        .await;

        let report = run(&FakeSource::new(&[("a/one.gif", "v2", GIF)]), &store, &cdn).await;
        assert_eq!(report.uploaded, vec!["a/one.gif"]);
        assert_eq!(report.deleted, vec!["b/two.gif"]);
        assert_eq!(
            store.keys(),
            vec!["images/a/one.gif", "sync/o/r/images.json"]
        );
        assert_eq!(
            store.manifest().files,
            BTreeMap::from([("a/one.gif".to_string(), "v2".to_string())])
        );
        assert_eq!(
            cdn.calls.lock().unwrap().last().unwrap(),
            &vec!["/images/a/*".to_string(), "/images/b/*".to_string()]
        );
    }

    #[tokio::test]
    async fn failed_images_are_retried_on_the_next_push() {
        let store = FakeStore {
            fail_delete: true,
            ..Default::default()
        };
        let cdn = FakeCdn::default();
        run(&FakeSource::new(&[("a/old.gif", "v1", GIF)]), &store, &cdn).await;

        // 壊れた JPEG は置かない。消せなかった画像はマニフェストに残す
        let broken: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE1, 0x00, 0x40, b'E'];
        let report = run(
            &FakeSource::new(&[("a/new.jpg", "v1", broken)]),
            &store,
            &cdn,
        )
        .await;
        let failed: Vec<&str> = report.failed.iter().map(|(p, _)| p.as_str()).collect();
        assert_eq!(failed, vec!["a/new.jpg", "a/old.gif"]);
        assert_eq!(
            store.manifest().files,
            BTreeMap::from([("a/old.gif".to_string(), "v1".to_string())])
        );
        assert!(!store.keys().contains(&"images/a/new.jpg".to_string()));
    }

    #[tokio::test]
    async fn too_large_images_are_not_fetched() {
        let store = FakeStore::default();
        let cdn = FakeCdn::default();
        let mut source = FakeSource::new(&[("a/huge.png", "v1", b"")]);
        source.images[0].size = MAX_IMAGE_BYTES + 1;
        let report = run(&source, &store, &cdn).await;
        assert_eq!(report.failed.len(), 1);
        assert!(
            store.keys().is_empty(),
            "何も変わらなければマニフェストも書かない"
        );
    }

    #[test]
    fn invalidation_paths_group_by_slug() {
        assert_eq!(
            invalidation_paths(["post/a.png", "post/画像.png", "top.png", "日本語/a.png"]),
            vec![
                "/images/%E6%97%A5%E6%9C%AC%E8%AA%9E/*",
                "/images/post/*",
                "/images/top.png"
            ]
        );
        let many: Vec<String> = (0..20).map(|i| format!("post-{i}/a.png")).collect();
        assert_eq!(
            invalidation_paths(many.iter().map(String::as_str)),
            vec!["/images/*"]
        );
    }

    #[test]
    fn content_types() {
        assert_eq!(content_type("a/B.PNG"), Some("image/png"));
        assert_eq!(content_type("a/b.jpeg"), Some("image/jpeg"));
        assert_eq!(content_type("a/b.avif"), Some("image/avif"));
        assert_eq!(content_type("a/.DS_Store"), None);
        assert_eq!(content_type("a/README"), None);
    }
}

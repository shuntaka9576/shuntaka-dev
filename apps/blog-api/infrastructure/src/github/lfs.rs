//! Git LFS の実体を GitHub から取る。materials の同期で使う。
//!
//! リポジトリの木には LFS のポインタ（実体の sha256 と大きさを書いた小さなテキスト）が入っている。
//! batch API（<https://github.com/git-lfs/git-lfs/blob/main/docs/api/batch.md>）に oid を渡すと、
//! 実体を取る URL とヘッダーが返る。GitHub App の installation token は `x-access-token` の
//! Basic 認証で batch API に使える（actions/checkout の LFS と同じ）。
use std::collections::HashMap;
use std::time::Duration;

use base64::Engine;
use bytes::{Bytes, BytesMut};
use reqwest::{Client, redirect};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::error::GitHubError;
use crate::observability::observe_external_request;

/// ポインタのファイルはこれより小さい（LFS の仕様）。これ以上の blob はポインタとして読まない
pub const MAX_POINTER_BYTES: u64 = 1024;

/// batch API に 1 回で渡す oid の数（GitHub の上限）
pub const BATCH_SIZE: usize = 100;

const POINTER_VERSION: &str = "version https://git-lfs.github.com/spec/v1";
const LFS_MEDIA_TYPE: &str = "application/vnd.git-lfs+json";

/// LFS のポインタ。oid は実体の sha256（16 進の小文字）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LfsPointer {
    pub oid: String,
    pub size: u64,
}

/// blob が LFS のポインタなら読む。ポインタでなければ None
pub fn parse_pointer(body: &[u8]) -> Option<LfsPointer> {
    if body.len() as u64 >= MAX_POINTER_BYTES {
        return None;
    }
    let text = std::str::from_utf8(body).ok()?;
    let mut lines = text.lines();
    if lines.next()? != POINTER_VERSION {
        return None;
    }
    let mut oid = None;
    let mut size = None;
    for line in lines {
        if let Some(value) = line.strip_prefix("oid sha256:") {
            if value.len() != 64 || !value.bytes().all(|b| b.is_ascii_hexdigit()) {
                return None;
            }
            oid = Some(value.to_ascii_lowercase());
        } else if let Some(value) = line.strip_prefix("size ") {
            size = Some(value.parse::<u64>().ok()?);
        }
    }
    Some(LfsPointer {
        oid: oid?,
        size: size?,
    })
}

/// 実体を取るための URL とヘッダー。URL には署名が入るので、ログやエラーに出さない
#[derive(Clone, PartialEq, Eq)]
pub struct LfsDownload {
    pub href: String,
    pub headers: HashMap<String, String>,
}

impl std::fmt::Debug for LfsDownload {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LfsDownload").finish_non_exhaustive()
    }
}

#[derive(Serialize)]
struct BatchRequest<'a> {
    operation: &'static str,
    transfers: [&'static str; 1],
    objects: Vec<BatchObjectRequest<'a>>,
    hash_algo: &'static str,
}

#[derive(Serialize)]
struct BatchObjectRequest<'a> {
    oid: &'a str,
    size: u64,
}

#[derive(Deserialize)]
struct BatchResponse {
    #[serde(default)]
    objects: Vec<BatchObjectResponse>,
}

#[derive(Deserialize)]
struct BatchObjectResponse {
    oid: String,
    #[serde(default)]
    actions: Option<BatchActions>,
    #[serde(default)]
    error: Option<BatchObjectError>,
}

#[derive(Deserialize)]
struct BatchActions {
    download: Option<BatchAction>,
}

#[derive(Deserialize)]
struct BatchAction {
    href: String,
    #[serde(default)]
    header: HashMap<String, String>,
}

#[derive(Deserialize)]
struct BatchObjectError {
    code: u16,
    message: String,
}

/// batch API の応答を oid ごとの結果にする。応答に無い oid は Err にする。
/// 中身が同じファイル（同じ oid）が複数あっても、同じ結果を返す
fn downloads_from_response(
    pointers: &[LfsPointer],
    response: BatchResponse,
) -> HashMap<String, Result<LfsDownload, String>> {
    let by_oid: HashMap<String, Result<LfsDownload, String>> = response
        .objects
        .into_iter()
        .map(|object| {
            let oid = object.oid.to_ascii_lowercase();
            let result = match (object.actions.and_then(|a| a.download), object.error) {
                (_, Some(error)) => Err(format!(
                    "LFS error {}: {}",
                    error.code,
                    error.message.chars().take(200).collect::<String>()
                )),
                (Some(action), None) if action.href.starts_with("https://") => Ok(LfsDownload {
                    href: action.href,
                    headers: action.header,
                }),
                (Some(_), None) => Err("the LFS download URL is not https".to_string()),
                (None, None) => Err("the LFS server returned no download URL".to_string()),
            };
            (oid, result)
        })
        .collect();
    pointers
        .iter()
        .map(|pointer| {
            let result = by_oid
                .get(&pointer.oid)
                .cloned()
                .unwrap_or_else(|| Err("the LFS server did not answer for this object".into()));
            (pointer.oid.clone(), result)
        })
        .collect()
}

/// 取った実体が、ポインタの大きさと sha256 に合うか確かめる
pub fn verify(pointer: &LfsPointer, body: &[u8]) -> Result<(), String> {
    if body.len() as u64 != pointer.size {
        return Err(format!(
            "the LFS object is {} bytes, but the pointer says {}",
            body.len(),
            pointer.size
        ));
    }
    let digest = hex::encode(Sha256::digest(body));
    if digest != pointer.oid {
        return Err("the LFS object does not match the pointer's sha256".to_string());
    }
    Ok(())
}

pub struct LfsClient {
    http_client: Client,
}

impl Default for LfsClient {
    fn default() -> Self {
        Self::new()
    }
}

impl LfsClient {
    pub fn new() -> Self {
        // 止まった接続で Event Function を 15 分止めないよう、接続と読み取りに期限を付ける
        // (読み取りの期限はチャンクの間隔に掛かるので、大きなファイルでも途中で切れない)。
        // 実体の URL は GitHub の応答から来るが、リダイレクトでも https の外には出ない
        let http_client = Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(60))
            .redirect(redirect::Policy::custom(|attempt| {
                if attempt.previous().len() >= 5 {
                    attempt.error("too many redirects")
                } else if attempt.url().scheme() != "https" {
                    attempt.error("redirected outside https")
                } else {
                    attempt.follow()
                }
            }))
            .build()
            .expect("the LFS HTTP client settings are valid");
        Self { http_client }
    }

    /// oid ごとに実体を取る URL をもらう。pointers は BATCH_SIZE 件までにする
    pub async fn batch_download(
        &self,
        owner: &str,
        repo: &str,
        token: &str,
        pointers: &[LfsPointer],
    ) -> Result<HashMap<String, Result<LfsDownload, String>>, GitHubError> {
        if pointers.is_empty() {
            return Ok(HashMap::new());
        }
        // 同じ oid は 1 回だけ尋ねる
        let mut asked = std::collections::HashSet::new();
        let body = BatchRequest {
            operation: "download",
            transfers: ["basic"],
            objects: pointers
                .iter()
                .filter(|p| asked.insert(p.oid.as_str()))
                .map(|p| BatchObjectRequest {
                    oid: &p.oid,
                    size: p.size,
                })
                .collect(),
            hash_algo: "sha256",
        };
        let credentials =
            base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{token}"));
        let response: BatchResponse = observe_external_request(
            "github",
            "lfs_batch",
            "POST",
            "{owner}/{repo}.git/info/lfs/objects/batch",
            async {
                let response = self
                    .http_client
                    .post(format!(
                        "https://github.com/{owner}/{repo}.git/info/lfs/objects/batch"
                    ))
                    .header("Authorization", format!("Basic {credentials}"))
                    .header("Accept", LFS_MEDIA_TYPE)
                    .header("Content-Type", LFS_MEDIA_TYPE)
                    .header("User-Agent", "blog-api")
                    .json(&body)
                    .send()
                    .await?;
                if !response.status().is_success() {
                    let status = response.status().as_u16();
                    let message = response.text().await.unwrap_or_default();
                    return Err(GitHubError::Api {
                        status,
                        message: message.chars().take(200).collect(),
                    });
                }
                response.json().await.map_err(GitHubError::from)
            },
        )
        .await?;
        Ok(downloads_from_response(pointers, response))
    }

    /// 実体を取る。max_bytes を超えたらやめる。エラーに URL（署名入り）を含めない
    pub async fn download(
        &self,
        download: &LfsDownload,
        max_bytes: u64,
    ) -> Result<Bytes, GitHubError> {
        observe_external_request("github", "lfs_download", "GET", "{lfs_object}", async {
            let mut request = self
                .http_client
                .get(&download.href)
                .header("User-Agent", "blog-api");
            for (name, value) in &download.headers {
                request = request.header(name, value);
            }
            let mut response = request.send().await.map_err(|e| e.without_url())?;
            if !response.status().is_success() {
                return Err(GitHubError::Api {
                    status: response.status().as_u16(),
                    message: "failed to download the LFS object".to_string(),
                });
            }
            let mut body = BytesMut::new();
            while let Some(chunk) = response.chunk().await.map_err(|e| e.without_url())? {
                if (body.len() + chunk.len()) as u64 > max_bytes {
                    return Err(GitHubError::Api {
                        status: 413,
                        message: format!("the LFS object exceeds {max_bytes} bytes"),
                    });
                }
                body.extend_from_slice(&chunk);
            }
            Ok(body.freeze())
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OID: &str = "4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393";

    fn pointer_text(oid: &str, size: u64) -> String {
        [
            POINTER_VERSION,
            &format!("oid sha256:{oid}"),
            &format!("size {size}"),
            "",
        ]
        .join("\n")
    }

    #[test]
    fn parses_a_pointer() {
        let pointer = parse_pointer(pointer_text(OID, 12345).as_bytes()).unwrap();
        assert_eq!(
            pointer,
            LfsPointer {
                oid: OID.to_string(),
                size: 12345
            }
        );
    }

    #[test]
    fn ignores_files_that_are_not_pointers() {
        assert_eq!(parse_pointer(b"hello"), None);
        assert_eq!(parse_pointer(b""), None);
        // oid が短い、size が数でない
        assert_eq!(parse_pointer(pointer_text("abc", 1).as_bytes()), None);
        let bad_size = pointer_text(OID, 1).replace("size 1", "size x");
        assert_eq!(parse_pointer(bad_size.as_bytes()), None);
        // 大きいファイルはポインタとして読まない
        let mut big = pointer_text(OID, 1).into_bytes();
        big.resize(MAX_POINTER_BYTES as usize, b'\n');
        assert_eq!(parse_pointer(&big), None);
    }

    #[test]
    fn maps_the_batch_response_by_oid() {
        let other = "a".repeat(64);
        let missing = "b".repeat(64);
        let insecure = "c".repeat(64);
        let pointers: Vec<LfsPointer> = [OID, &other, &missing, &insecure]
            .iter()
            .map(|oid| LfsPointer {
                oid: oid.to_string(),
                size: 1,
            })
            .collect();
        let response: BatchResponse = serde_json::from_value(serde_json::json!({
            "transfer": "basic",
            "objects": [
                {"oid": OID.to_uppercase(), "size": 1, "actions": {"download": {
                    "href": "https://media.example/obj", "header": {"Authorization": "RemoteAuth x"}
                }}},
                {"oid": other, "size": 1, "error": {"code": 404, "message": "Object does not exist"}},
                {"oid": insecure, "size": 1, "actions": {"download": {"href": "http://media.example/obj"}}}
            ]
        }))
        .unwrap();
        let result = downloads_from_response(&pointers, response);
        let ok = result[OID].as_ref().unwrap();
        assert_eq!(ok.href, "https://media.example/obj");
        assert_eq!(ok.headers["Authorization"], "RemoteAuth x");
        assert_eq!(
            result[&other].as_ref().unwrap_err(),
            "LFS error 404: Object does not exist"
        );
        assert!(result[&missing].is_err());
        assert!(result[&insecure].as_ref().unwrap_err().contains("https"));
    }

    #[test]
    fn files_with_the_same_content_share_one_answer() {
        // a/logo.png と b/logo.png のように中身が同じなら、ポインタの oid も同じ
        let pointers = vec![
            LfsPointer {
                oid: OID.to_string(),
                size: 1,
            };
            2
        ];
        let response: BatchResponse = serde_json::from_value(serde_json::json!({
            "objects": [
                {"oid": OID, "size": 1, "actions": {"download": {"href": "https://media.example/obj"}}}
            ]
        }))
        .unwrap();
        let result = downloads_from_response(&pointers, response);
        assert_eq!(
            result[OID].as_ref().unwrap().href,
            "https://media.example/obj"
        );
    }

    #[test]
    fn verifies_the_size_and_sha256() {
        let body = b"hello lfs";
        let pointer = LfsPointer {
            oid: hex::encode(Sha256::digest(body)),
            size: body.len() as u64,
        };
        assert!(verify(&pointer, body).is_ok());
        assert!(verify(&pointer, b"hello lfx").is_err());
        assert!(verify(&pointer, b"hello").is_err());
    }

    #[test]
    fn debug_output_hides_the_signed_url() {
        let download = LfsDownload {
            href: "https://media.example/obj?X-Amz-Signature=secret".to_string(),
            headers: HashMap::new(),
        };
        assert!(!format!("{download:?}").contains("secret"));
    }
}

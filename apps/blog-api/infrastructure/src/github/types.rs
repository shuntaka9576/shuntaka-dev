use serde::{Deserialize, Serialize};

/// GitHub Push Event from webhook
#[derive(Debug, Clone, Deserialize)]
pub struct PushEvent {
    #[serde(rename = "ref")]
    pub git_ref: String,
    /// push の後の先頭のコミット
    #[serde(default)]
    pub after: String,
    /// push に含まれるコミット（GitHub は先頭から 20 件までしか載せない）
    #[serde(default)]
    pub commits: Vec<PushCommit>,
    pub repository: Repository,
    pub installation: Installation,
}

/// push の payload の commits[] の 1 件。変わったファイルのパスだけを読む
#[derive(Debug, Clone, Default, Deserialize)]
pub struct PushCommit {
    #[serde(default)]
    pub added: Vec<String>,
    #[serde(default)]
    pub modified: Vec<String>,
    #[serde(default)]
    pub removed: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Repository {
    pub name: String,
    pub full_name: String,
    pub owner: Owner,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Owner {
    pub name: Option<String>,
    pub login: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Installation {
    pub id: i64,
}

/// GitHub content list item (directory listing)
#[derive(Debug, Clone, Deserialize)]
pub struct GitHubContentItem {
    #[serde(rename = "type")]
    pub content_type: String,
    pub name: String,
    pub path: String,
    pub sha: String,
    pub size: u64,
    pub download_url: Option<String>,
}

/// GitHub file content (single file)
#[derive(Debug, Clone, Deserialize)]
pub struct GitHubFileContent {
    pub name: String,
    pub path: String,
    pub content: String,
    pub encoding: String,
    pub sha: String,
}

/// Git Trees API のレスポンス (GET /repos/{owner}/{repo}/git/trees/{tree_sha}?recursive=1)
#[derive(Debug, Clone, Deserialize)]
pub struct GitTree {
    pub sha: String,
    pub tree: Vec<GitTreeEntry>,
    /// 項目数が上限 (100,000 件 / 7 MB) を超えると true になり、一覧の一部が欠ける
    pub truncated: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GitTreeEntry {
    pub path: String,
    /// blob (ファイル)、tree (ディレクトリ)、commit (サブモジュール)
    #[serde(rename = "type")]
    pub entry_type: String,
    pub sha: String,
    /// blob のときだけ入る
    pub size: Option<u64>,
    /// 100644 (ファイル)、100755 (実行できるファイル)、120000 (シンボリックリンク) など
    #[serde(default)]
    pub mode: String,
}

/// Access token response from GitHub App
#[derive(Debug, Clone, Deserialize)]
pub struct AccessTokenResponse {
    pub token: String,
    pub expires_at: String,
}

/// JWT claims for GitHub App authentication
#[derive(Debug, Serialize)]
pub struct JwtClaims {
    pub iat: i64,
    pub exp: i64,
    pub iss: String,
}

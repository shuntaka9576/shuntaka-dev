//! DB アクセスの span。
//!
//! リポジトリ層の各 SQL 実行を `observe_query` で包み、この中で出たログにクエリの論理名
//! (`db.query_type`) と SQL のハッシュ (`db.statement_hash`) を付ける。
//!
//! span 属性には生 SQL・バインド値・ユーザー ID 等を入れない。SQL は正規化後の
//! ハッシュ (`db.statement_hash`) と論理名 (`db.query_type`) のみで識別する。

use std::future::Future;
use std::sync::OnceLock;

use sha2::{Digest, Sha256};
use tracing::Instrument;

/// `SELECT 1` ヘルスチェックを示す論理クエリ名。
pub const HEALTHCHECK_QUERY_TYPE: &str = "select_1";

struct DbMeta {
    peer_name: String,
    db_name: String,
}

static DB_META: OnceLock<DbMeta> = OnceLock::new();

/// net.peer.name / db.name を保持する。認証情報は含めない。
/// `connect_database_with` から一度だけ呼ばれる。
pub fn set_db_meta(peer_name: String, db_name: String) {
    let _ = DB_META.set(DbMeta { peer_name, db_name });
}

/// (net.peer.name, db.name) を返す。未設定なら "unknown"。
pub fn db_meta_pair() -> (&'static str, &'static str) {
    DB_META
        .get()
        .map(|m| (m.peer_name.as_str(), m.db_name.as_str()))
        .unwrap_or(("unknown", "unknown"))
}

/// SQL 実行 future を `db.query` span で包む。
///
/// - `query_type`: `article_list` のような安定した論理名 (低カーディナリティ)。
///   `SELECT 1` のヘルスチェックは [`HEALTHCHECK_QUERY_TYPE`]
/// - `sql`: 属性用のハッシュ計算にのみ使い、span には生 SQL を入れない
/// - `rows_of`: 成功時の結果から返却行数を取り出す (無ければ `|_| None`)
pub async fn observe_query<T, E, F, R>(
    query_type: &'static str,
    sql: &str,
    fut: F,
    rows_of: R,
) -> Result<T, E>
where
    F: Future<Output = Result<T, E>>,
    E: std::fmt::Display,
    R: FnOnce(&T) -> Option<i64>,
{
    let (peer_name, db_name) = db_meta_pair();
    let span = tracing::info_span!(
        "db.query",
        db.system = "postgresql",
        db.name = db_name,
        db.operation = sql_operation(sql),
        db.statement_hash = %statement_hash(sql),
        db.query_type = query_type,
        net.peer.name = peer_name,
        db.rows_returned = tracing::field::Empty,
        error.message = tracing::field::Empty,
    );

    let result = fut.instrument(span.clone()).await;

    match &result {
        Ok(value) => {
            if let Some(rows) = rows_of(value) {
                span.record("db.rows_returned", rows);
            }
        }
        Err(e) => {
            span.record("error.message", tracing::field::display(e));
        }
    }

    result
}

fn sql_operation(sql: &str) -> &'static str {
    let first = sql
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_ascii_uppercase();
    match first.as_str() {
        "SELECT" => "SELECT",
        "INSERT" => "INSERT",
        "UPDATE" => "UPDATE",
        "DELETE" => "DELETE",
        _ => "OTHER",
    }
}

/// 空白正規化した SQL の SHA-256 先頭 8 バイト。同じ SQL を時系列で追うための
/// 安定した識別子として使う (DB 側の digest との完全一致は不要)。
fn statement_hash(sql: &str) -> String {
    let normalized = sql.split_whitespace().collect::<Vec<_>>().join(" ");
    let digest = Sha256::digest(normalized.as_bytes());
    format!("sha256:{}", hex::encode(&digest[..8]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sql_operation_detects_select_with_comment() {
        assert_eq!(sql_operation("SELECT /* comment */ 1"), "SELECT");
        assert_eq!(sql_operation("\n UPDATE articles SET x = 1"), "UPDATE");
    }

    #[test]
    fn statement_hash_is_whitespace_insensitive() {
        assert_eq!(
            statement_hash("SELECT 1\n  FROM t"),
            statement_hash("SELECT 1 FROM t")
        );
    }
}

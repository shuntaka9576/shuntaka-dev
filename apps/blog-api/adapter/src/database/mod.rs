use std::str::FromStr;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::Result;
use aurora_dsql_sqlx_connector::{DsqlConnectOptions, DsqlConnectOptionsBuilder};
use shared::config::DatabaseConfig;
use sqlx::PgPool;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use tracing::Instrument;

use crate::observability;

/// 表を置くスキーマ。tools/dsql-cli/dsl/ の DDL と合わせる。
/// 接続時の search_path で指定し、リポジトリ層の SQL ではスキーマを省いて書く
pub const APP_SCHEMA: &str = "app";

/// DSQL の database は postgres の 1 つだけ
const DSQL_DATABASE: &str = "postgres";

/// DSQL の認証トークンを、作ってからこれだけ経ったら作り直す。トークンの寿命は 15 分（コネクタの既定）
const TOKEN_REFRESH_AFTER: Duration = Duration::from_secs(10 * 60);

#[derive(Clone)]
pub struct ConnectionPool {
    pool: PgPool,
    /// DSQL のときだけ Some
    token: Option<Arc<TokenRefresher>>,
}

impl ConnectionPool {
    pub fn pool(&self) -> PgPool {
        self.pool.clone()
    }

    /// DSQL の認証トークンが古ければ作り直して、これから張る接続に使わせる。
    ///
    /// コネクタもバックグラウンドのタイマー（12 分ごと）で作り直すが、Lambda が凍結している間は
    /// タイマーが進まない。解凍の直後に新しい接続を張ると、期限切れのトークンで認証に落ちる。
    /// そこでリクエストの入口で、凍結中も進む壁時計で古さを確かめる。張ってある接続はトークンが
    /// 切れても使えるので、作り直しに失敗しても警告だけ出して続ける
    pub async fn refresh_token_if_stale(&self) {
        let Some(token) = &self.token else {
            return;
        };
        if !token.is_stale(unix_now()) {
            return;
        }
        // 同時に来たリクエストで何度も作らないよう、1 つだけが作る
        let _guard = token.refreshing.lock().await;
        if !token.is_stale(unix_now()) {
            return;
        }
        if let Err(e) = self.refresh_token().await {
            tracing::warn!(error = %e, "failed to refresh the DSQL auth token");
        }
    }

    /// DSQL の認証トークンを今すぐ作り直す。PostgreSQL では何もしない
    pub async fn refresh_token(&self) -> Result<()> {
        let Some(token) = &self.token else {
            return Ok(());
        };
        let opts = token.config.authenticated_pg_options().await?;
        self.pool.set_connect_options(opts);
        token.issued_at.store(unix_now(), Ordering::Relaxed);
        Ok(())
    }
}

struct TokenRefresher {
    config: DsqlConnectOptions,
    /// 今のトークンを作った時刻（UNIX 秒）
    issued_at: AtomicU64,
    refreshing: tokio::sync::Mutex<()>,
}

impl TokenRefresher {
    fn new(config: DsqlConnectOptions) -> Self {
        Self {
            config,
            issued_at: AtomicU64::new(unix_now()),
            refreshing: tokio::sync::Mutex::new(()),
        }
    }

    fn is_stale(&self, now: u64) -> bool {
        is_stale(self.issued_at.load(Ordering::Relaxed), now)
    }
}

fn is_stale(issued_at: u64, now: u64) -> bool {
    now.saturating_sub(issued_at) >= TOKEN_REFRESH_AFTER.as_secs()
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn pool_options() -> PgPoolOptions {
    // DSQL は 1 接続を 60 分で切る。sqlx の既定の max_lifetime（30 分）で先に張り替わるので、既定のままにする
    PgPoolOptions::new().max_connections(10)
}

/// DB の接続プールを作る。
///
/// - DSQL: IAM 認証のトークンを作って繋ぐ。admin 以外のロール（Lambda の blog_api）は
///   dsql:DbConnect のトークンになる。トークンは期限の前に作り直してプールに渡す
///   （コネクタのタイマーと [`ConnectionPool::refresh_token_if_stale`]）
/// - PostgreSQL: DATABASE_URL にそのまま繋ぐ（ローカルの compose など）
pub async fn connect_database_with(cfg: &DatabaseConfig) -> Result<ConnectionPool> {
    let (peer_name, db_name) = match cfg {
        DatabaseConfig::Dsql { endpoint, .. } => (endpoint.clone(), DSQL_DATABASE.to_string()),
        DatabaseConfig::Postgres { url } => {
            let opts = PgConnectOptions::from_str(url)?;
            (
                opts.get_host().to_string(),
                opts.get_database().unwrap_or(DSQL_DATABASE).to_string(),
            )
        }
    };
    observability::set_db_meta(peer_name, db_name);
    let (peer_name, db_name) = observability::db_meta_pair();

    // 最初の 1 接続をここで張るので、cold start の接続確立（トークン作成 + TLS + 認証）の実測値になる
    let span = tracing::info_span!(
        "db.connect",
        otel.kind = "client",
        db.system = "postgresql",
        db.name = db_name,
        net.peer.name = peer_name,
        otel.status_code = tracing::field::Empty,
        error.message = tracing::field::Empty,
    );

    let start = Instant::now();
    let result = connect(cfg).instrument(span.clone()).await;
    observability::record_connection_duration(start.elapsed().as_secs_f64() * 1000.0);

    match result {
        Ok((pool, token)) => Ok(ConnectionPool { pool, token }),
        Err(e) => {
            span.record("otel.status_code", "ERROR");
            span.record("error.message", tracing::field::display(&e));
            Err(e)
        }
    }
}

async fn connect(cfg: &DatabaseConfig) -> Result<(PgPool, Option<Arc<TokenRefresher>>)> {
    let search_path = [("search_path", APP_SCHEMA)];
    match cfg {
        DatabaseConfig::Dsql { endpoint, user } => {
            let pg = PgConnectOptions::new()
                .host(endpoint)
                .port(5432)
                .username(user)
                .database(DSQL_DATABASE)
                .options(search_path);
            let config = DsqlConnectOptionsBuilder::default()
                .pg_connect_options(pg)
                .build()?;
            let pool =
                aurora_dsql_sqlx_connector::pool::connect_with(&config, pool_options()).await?;
            Ok((pool, Some(Arc::new(TokenRefresher::new(config)))))
        }
        DatabaseConfig::Postgres { url } => {
            let opts = PgConnectOptions::from_str(url)?.options(search_path);
            Ok((pool_options().connect_with(opts).await?, None))
        }
    }
}

/// DSQL の楽観的同時実行制御の競合（SQLSTATE 40001、OC000 / OC001）か。
/// 競合したトランザクションは最初からやり直せば通る
pub fn is_occ_conflict(err: &anyhow::Error) -> bool {
    err.chain()
        .filter_map(|e| e.downcast_ref::<sqlx::Error>())
        .any(|e| aurora_dsql_sqlx_connector::is_occ_error(e).is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_is_refreshed_after_ten_minutes() {
        assert!(!is_stale(1_000, 1_000));
        assert!(!is_stale(1_000, 1_000 + 599));
        assert!(is_stale(1_000, 1_000 + 600));
        // 凍結が明けて 1 時間後でも作り直す
        assert!(is_stale(1_000, 1_000 + 3_600));
    }

    #[test]
    fn clock_going_backwards_does_not_count_as_stale() {
        assert!(!is_stale(1_000, 900));
    }
}

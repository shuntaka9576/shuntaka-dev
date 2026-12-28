use anyhow::Result;

pub struct AppConfig {
    pub database: DatabaseConfig,
    pub server: ServerConfig,
    pub webhook: WebhookConfig,
}

impl AppConfig {
    pub fn new() -> Result<Self> {
        let database = DatabaseConfig::from_env()?;

        // Lambda Web Functions は待ち受け先を AWS_LAMBDA_HTTP_ENDPOINT (host:port) で渡し、
        // その host と port ちょうどに bind することを求める。Event Function (LWA) とローカル開発は PORT
        let bind_addr = std::env::var("AWS_LAMBDA_HTTP_ENDPOINT").unwrap_or_else(|_| {
            let port = std::env::var("PORT")
                .ok()
                .and_then(|p| p.parse::<u16>().ok())
                .unwrap_or(8080);
            format!("0.0.0.0:{port}")
        });

        let server = ServerConfig { bind_addr };

        let webhook = WebhookConfig {
            github_app_id: std::env::var("GH_APP_ID").unwrap_or_default(),
            github_app_secret_pem: std::env::var("GH_APP_SECRET_PEM").unwrap_or_default(),
            github_webhook_secret: std::env::var("GH_WEBHOOK_SECRET").unwrap_or_default(),
            articles_dir: std::env::var("ARTICLES_DIR").unwrap_or_else(|_| "articles".to_string()),
            cloudinary_cloud_name: std::env::var("CLOUDINARY_CLOUD_NAME").unwrap_or_default(),
            cloudinary_api_key: std::env::var("CLOUDINARY_API_KEY").unwrap_or_default(),
            cloudinary_api_secret: std::env::var("CLOUDINARY_API_SECRET").unwrap_or_default(),
            ogp_public_id: std::env::var("OGP_PUBLIC_ID")
                .unwrap_or_else(|_| "blog/og/ogp-c3-20261229".to_string()),
        };

        Ok(Self {
            database,
            server,
            webhook,
        })
    }
}

/// 接続先の DB。表はすべて `app` スキーマにあり、接続時に search_path で指定する
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DatabaseConfig {
    /// Aurora DSQL。IAM 認証のトークンで繋ぐ（Lambda とローカル開発の dev クラスタ）
    Dsql {
        /// クラスタのエンドポイント。例: <cluster-id>.dsql.ap-northeast-1.on.aws
        endpoint: String,
        /// DB のロール。Lambda は blog_api（dsql:DbConnect）、ローカル開発は admin
        user: String,
    },
    /// 素の PostgreSQL。例: postgres://postgres:postgres@localhost:5433/postgres
    Postgres { url: String },
}

/// Lambda が使う DB のロール。tools/dsql-cli の grant が作り、app スキーマの表に読み書きの権限を持つ
const DEFAULT_DSQL_USER: &str = "blog_api";

impl DatabaseConfig {
    /// DSQL_CLUSTER_ENDPOINT があれば DSQL、無ければ DATABASE_URL の PostgreSQL に繋ぐ。
    /// DSQL を先に見るのは、TiDB 時代の `.envrc` が DATABASE_URL に mysql:// の URL を入れているため
    pub fn from_env() -> Result<Self> {
        Self::from_vars(
            std::env::var("DATABASE_URL").ok(),
            std::env::var("DSQL_CLUSTER_ENDPOINT").ok(),
            std::env::var("DSQL_DB_USER").ok(),
        )
    }

    fn from_vars(
        database_url: Option<String>,
        dsql_endpoint: Option<String>,
        dsql_user: Option<String>,
    ) -> Result<Self> {
        let non_empty = |v: Option<String>| v.filter(|s| !s.is_empty());
        if let Some(endpoint) = non_empty(dsql_endpoint) {
            let user = non_empty(dsql_user).unwrap_or_else(|| DEFAULT_DSQL_USER.to_string());
            return Ok(Self::Dsql { endpoint, user });
        }
        let url = non_empty(database_url).ok_or_else(|| {
            anyhow::anyhow!("set DSQL_CLUSTER_ENDPOINT (Aurora DSQL) or DATABASE_URL (PostgreSQL)")
        })?;
        // URL は資格情報を含み得るので、エラーに載せない
        if !(url.starts_with("postgres://") || url.starts_with("postgresql://")) {
            anyhow::bail!(
                "DATABASE_URL is not a PostgreSQL URL (postgres://...). TiDB (mysql://) is no longer \
                 supported: set DSQL_CLUSTER_ENDPOINT, or unset DATABASE_URL"
            );
        }
        Ok(Self::Postgres { url })
    }
}

pub struct ServerConfig {
    /// 待ち受けアドレス (host:port)
    pub bind_addr: String,
}

pub struct WebhookConfig {
    pub github_app_id: String,
    pub github_app_secret_pem: String,
    pub github_webhook_secret: String,
    pub articles_dir: String,
    pub cloudinary_cloud_name: String,
    pub cloudinary_api_key: String,
    pub cloudinary_api_secret: String,
    pub ogp_public_id: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &str) -> Option<String> {
        Some(v.to_string())
    }

    #[test]
    fn dsql_wins_over_database_url() {
        let cfg = DatabaseConfig::from_vars(
            s("mysql://root@tidb.example:4000/blog_dev"),
            s("x.dsql"),
            None,
        )
        .unwrap();
        assert!(matches!(cfg, DatabaseConfig::Dsql { .. }));
    }

    #[test]
    fn database_url_is_used_without_dsql() {
        let cfg = DatabaseConfig::from_vars(s("postgres://localhost/db"), None, None).unwrap();
        assert_eq!(
            cfg,
            DatabaseConfig::Postgres {
                url: "postgres://localhost/db".to_string()
            }
        );
    }

    #[test]
    fn mysql_database_url_is_rejected_without_leaking_it() {
        let err =
            DatabaseConfig::from_vars(s("mysql://root:secret@tidb:4000/blog_dev"), None, None)
                .unwrap_err()
                .to_string();
        assert!(err.contains("not a PostgreSQL URL"));
        assert!(!err.contains("secret"));
    }

    #[test]
    fn dsql_defaults_to_blog_api_role() {
        let cfg = DatabaseConfig::from_vars(None, s("x.dsql.ap-northeast-1.on.aws"), None).unwrap();
        assert_eq!(
            cfg,
            DatabaseConfig::Dsql {
                endpoint: "x.dsql.ap-northeast-1.on.aws".to_string(),
                user: "blog_api".to_string()
            }
        );
    }

    #[test]
    fn dsql_user_can_be_overridden() {
        let cfg =
            DatabaseConfig::from_vars(s("postgres://ignored"), s("x.dsql"), s("admin")).unwrap();
        assert_eq!(
            cfg,
            DatabaseConfig::Dsql {
                endpoint: "x.dsql".to_string(),
                user: "admin".to_string()
            }
        );
    }

    #[test]
    fn missing_endpoint_is_an_error_and_empty_values_are_ignored() {
        assert!(DatabaseConfig::from_vars(s(""), s(""), s("admin")).is_err());
    }
}

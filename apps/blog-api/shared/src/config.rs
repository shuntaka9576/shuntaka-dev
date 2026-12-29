use anyhow::Result;

pub struct AppConfig {
    pub database: DatabaseConfig,
    pub server: ServerConfig,
    pub webhook: WebhookConfig,
    /// /api/admin/* の署名付き Cookie を確かめる公開鍵（PEM）。無ければ admin の API は 503 を返す
    pub admin_cookie_public_key: Option<String>,
    /// materials の同期。MATERIALS_BUCKET が無ければ None（materials は同期しない）
    pub materials: Option<MaterialsConfig>,
}

/// 記事リポジトリの materials を S3 に同期する設定（admin を有効にしたステージの Event Function）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MaterialsConfig {
    /// 記事リポジトリの中で materials を置くディレクトリ。未設定なら materials
    pub dir: String,
    pub bucket: String,
}

impl MaterialsConfig {
    fn from_vars(dir: Option<String>, bucket: Option<String>) -> Option<Self> {
        let non_empty = |v: Option<String>| v.filter(|s| !s.trim().is_empty());
        Some(Self {
            bucket: non_empty(bucket)?,
            dir: non_empty(dir)
                .map(|d| d.trim_matches('/').to_string())
                .unwrap_or_else(|| "materials".to_string()),
        })
    }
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
            images: ImagesConfig::from_vars(
                std::env::var("ARTICLES_DIR").ok(),
                std::env::var("IMAGES_DIR").ok(),
                std::env::var("IMAGES_BUCKET").ok(),
                std::env::var("SITE_DISTRIBUTION_ID_PARAMETER").ok(),
            ),
            cloudinary_cloud_name: std::env::var("CLOUDINARY_CLOUD_NAME").unwrap_or_default(),
            cloudinary_api_key: std::env::var("CLOUDINARY_API_KEY").unwrap_or_default(),
            cloudinary_api_secret: std::env::var("CLOUDINARY_API_SECRET").unwrap_or_default(),
            ogp_public_id: std::env::var("OGP_PUBLIC_ID")
                .unwrap_or_else(|_| "blog/og/ogp-c3-20261229".to_string()),
        };

        let admin_cookie_public_key = std::env::var("ADMIN_COOKIE_PUBLIC_KEY")
            .ok()
            .filter(|v| !v.trim().is_empty());

        let materials = MaterialsConfig::from_vars(
            std::env::var("MATERIALS_DIR").ok(),
            std::env::var("MATERIALS_BUCKET").ok(),
        );

        Ok(Self {
            database,
            server,
            webhook,
            admin_cookie_public_key,
            materials,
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

/// Lambda が使う DB のロール。main スタックの custom resource（iac/aws の DsqlAccessConstruct）が作り、app スキーマの表に読み書きの権限を持つ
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
    /// 記事の画像の同期。IMAGES_BUCKET が無ければ None (画像は同期しない)
    pub images: Option<ImagesConfig>,
    pub cloudinary_cloud_name: String,
    pub cloudinary_api_key: String,
    pub cloudinary_api_secret: String,
    pub ogp_public_id: String,
}

/// 記事の画像を S3 に同期する設定 (Event Function とローカル開発)
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImagesConfig {
    /// 記事リポジトリの中で画像を置くディレクトリ。未設定なら ARTICLES_DIR の隣の images
    pub dir: String,
    pub bucket: String,
    /// 公開サイトの CloudFront の distribution ID を入れた SSM パラメータの名前。
    /// 未設定なら CloudFront のキャッシュを消さない (ローカル開発)
    pub distribution_id_parameter: Option<String>,
}

impl ImagesConfig {
    fn from_vars(
        articles_dir: Option<String>,
        images_dir: Option<String>,
        bucket: Option<String>,
        distribution_id_parameter: Option<String>,
    ) -> Option<Self> {
        let non_empty = |v: Option<String>| v.filter(|s| !s.is_empty());
        let bucket = non_empty(bucket)?;
        let dir = non_empty(images_dir).unwrap_or_else(|| {
            let articles_dir = non_empty(articles_dir).unwrap_or_else(|| "articles".to_string());
            match articles_dir.trim_end_matches('/').rsplit_once('/') {
                Some((parent, _)) => format!("{parent}/images"),
                None => "images".to_string(),
            }
        });
        Some(Self {
            dir,
            bucket,
            distribution_id_parameter: non_empty(distribution_id_parameter),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &str) -> Option<String> {
        Some(v.to_string())
    }

    #[test]
    fn materials_need_a_bucket() {
        assert_eq!(MaterialsConfig::from_vars(s("materials"), None), None);
        assert_eq!(MaterialsConfig::from_vars(s("materials"), s(" ")), None);
        assert_eq!(
            MaterialsConfig::from_vars(None, s("bucket")),
            Some(MaterialsConfig {
                dir: "materials".to_string(),
                bucket: "bucket".to_string()
            })
        );
        assert_eq!(
            MaterialsConfig::from_vars(s("shuntaka-dev/materials/"), s("bucket"))
                .unwrap()
                .dir,
            "shuntaka-dev/materials"
        );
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

    #[test]
    fn images_are_disabled_without_a_bucket() {
        assert_eq!(
            ImagesConfig::from_vars(s("articles"), None, None, None),
            None
        );
        assert_eq!(
            ImagesConfig::from_vars(s("articles"), None, s(""), None),
            None
        );
    }

    #[test]
    fn images_dir_defaults_to_the_sibling_of_articles_dir() {
        let dir = |articles: Option<String>| {
            ImagesConfig::from_vars(articles, None, s("bucket"), None)
                .unwrap()
                .dir
        };
        assert_eq!(dir(s("shuntaka-dev/articles")), "shuntaka-dev/images");
        assert_eq!(dir(s("articles")), "images");
        assert_eq!(dir(None), "images");

        let cfg =
            ImagesConfig::from_vars(s("articles"), s("assets"), s("bucket"), s("/p")).unwrap();
        assert_eq!(
            cfg,
            ImagesConfig {
                dir: "assets".to_string(),
                bucket: "bucket".to_string(),
                distribution_id_parameter: Some("/p".to_string()),
            }
        );
    }
}

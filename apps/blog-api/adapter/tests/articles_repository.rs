//! 記事の書き込み（Webhook の取り込み）を実際の DB で確かめる結合テスト。
//!
//! DB が要るので既定では走らない。dev の DSQL に対して流すときは、AWS の認証が通ったシェルで:
//!
//! ```sh
//! DSQL_CLUSTER_ENDPOINT=<dev のエンドポイント> DSQL_DB_USER=admin \
//!   cargo test -p adapter --test articles_repository -- --ignored --nocapture
//! ```
//!
//! 使い捨ての利用者 ID と `zzit<乱数>` のタグ名だけを使い、最後に作った行を消す。
//! 既存の記事・タグ・集計には触れない。

use std::collections::BTreeMap;

use adapter::database::{ConnectionPool, connect_database_with};
use adapter::repository::articles::ArticlesRepositoryImpl;
use adapter::repository::users_articles::UsersArticlesRepositoryImpl;
use kernel::model::article::{Slug, UserId};
use kernel::repository::articles::{ArticlesRepository, UpsertArticleInput, UpsertResult};
use kernel::repository::users_articles::UsersArticlesRepository;
use shared::config::DatabaseConfig;
use uuid::Uuid;

struct Fixture {
    pool: ConnectionPool,
    user_id: Uuid,
    tag_prefix: String,
}

impl Fixture {
    fn input(&self, slug: &str, content: &str, publish: bool, tags: &[&str]) -> UpsertArticleInput {
        UpsertArticleInput {
            user_id: UserId::new(self.user_id),
            slug: Slug::new(slug.to_string()),
            title: format!("title of {slug}"),
            content: content.to_string(),
            content_html: Some(format!("<p>{content}</p>")),
            description: Some("description".to_string()),
            thumbnail: None,
            small_ogp: false,
            should_publish: publish,
            tags: tags.iter().map(|t| t.to_string()).collect(),
        }
    }

    /// この利用者の tag_article_counts を「タグ名 → 記事数」で返す
    async fn counts(&self) -> anyhow::Result<BTreeMap<String, i64>> {
        let rows: Vec<(String, i64)> = sqlx::query_as(
            "SELECT t.name::text, c.article_count FROM tag_article_counts c \
             JOIN tags t ON t.tag_id = c.tag_id WHERE c.user_id = $1",
        )
        .bind(self.user_id)
        .fetch_all(&self.pool.pool())
        .await?;
        Ok(rows.into_iter().collect())
    }

    async fn cleanup(&self) -> anyhow::Result<()> {
        let pool = self.pool.pool();
        sqlx::query(
            "DELETE FROM articles_tags WHERE article_id IN \
             (SELECT article_id FROM articles WHERE user_id = $1)",
        )
        .bind(self.user_id)
        .execute(&pool)
        .await?;
        sqlx::query("DELETE FROM articles WHERE user_id = $1")
            .bind(self.user_id)
            .execute(&pool)
            .await?;
        sqlx::query("DELETE FROM tag_article_counts WHERE user_id = $1")
            .bind(self.user_id)
            .execute(&pool)
            .await?;
        sqlx::query("DELETE FROM tags WHERE name LIKE $1")
            .bind(format!("{}%", self.tag_prefix))
            .execute(&pool)
            .await?;
        sqlx::query("DELETE FROM users WHERE user_id = $1")
            .bind(self.user_id)
            .execute(&pool)
            .await?;
        Ok(())
    }
}

async fn scenario(fx: &Fixture) -> anyhow::Result<()> {
    let repo = ArticlesRepositoryImpl::new(fx.pool.clone());
    let p = &fx.tag_prefix;
    // タグ名は全体で一意なので、どの段も接頭辞付きの名前にして既存のタグと重ならないようにする
    let (a, b) = (format!("{p}a"), format!("{p}b"));
    let child = format!("{a}/{p}Child");
    let leaf = format!("{a}/{p}child/{p}leaf");
    let slug = format!("{p}-article");

    // 新規作成: 階層タグ（3 階層）と、大文字・重複の正規化
    let created = repo
        .upsert_article(fx.input(
            &slug,
            "v1",
            true,
            &[&child, &leaf, &b, &leaf.to_uppercase()],
        ))
        .await?;
    let UpsertResult::Created(article_id) = created else {
        anyhow::bail!("expected Created, got {created:?}");
    };

    let user = UserId::new(fx.user_id);
    let article = repo
        .find_by_user_id_and_slug(&user, &slug)
        .await?
        .expect("created article is readable");
    assert_eq!(article.article_id, article_id);
    assert!(!article.small_ogp);
    let (child_path, leaf_path) = (format!("{a}/{p}child"), format!("{a}/{p}child/{p}leaf"));
    assert_eq!(
        article.tags,
        vec![child_path.clone(), leaf_path.clone(), b.clone()]
    );
    assert_eq!(article.status.as_str(), "published");
    assert!(article.published_at.is_some());
    let first_updated_at = article.updated_at;

    // leaf のタグだけを記事に張り、祖先のタグにも数える
    let expected: BTreeMap<String, i64> = [
        (a.clone(), 1),
        (format!("{p}child"), 1),
        (format!("{p}leaf"), 1),
        (b.clone(), 1),
    ]
    .into_iter()
    .collect();
    assert_eq!(fx.counts().await?, expected);

    // 同じ内容なら何もしない
    let same = repo
        .upsert_article(fx.input(&slug, "v1", true, &[&child, &leaf, &b]))
        .await?;
    assert!(matches!(same, UpsertResult::NoChange(_)), "{same:?}");

    // タグだけ変えたら、articles の updated_at は変えない
    let tags_only = repo
        .upsert_article(fx.input(&slug, "v1", true, &[&child, &leaf]))
        .await?;
    assert!(
        matches!(tags_only, UpsertResult::TagsUpdated(_)),
        "{tags_only:?}"
    );
    let article = repo.find_by_user_id_and_slug(&user, &slug).await?.unwrap();
    assert_eq!(article.updated_at, first_updated_at);
    assert_eq!(article.tags, vec![child_path, leaf_path]);
    let counts = fx.counts().await?;
    assert_eq!(
        counts.get(&b),
        None,
        "b is no longer on a published article"
    );
    assert_eq!(counts.get(&a), Some(&1));

    // 列追加前の既存記事は NULL。再取り込みなしで大きいカードになる。
    let public = UsersArticlesRepositoryImpl::new(fx.pool.clone());
    sqlx::query("INSERT INTO users (user_id, name, email) VALUES ($1, $2, $3)")
        .bind(fx.user_id)
        .bind(p)
        .bind(format!("{p}@example.com"))
        .execute(&fx.pool.pool())
        .await?;
    sqlx::query("UPDATE articles SET small_ogp = NULL WHERE article_id = $1")
        .bind(article_id.as_uuid())
        .execute(&fx.pool.pool())
        .await?;
    let published = public
        .find_published_by_user_name_and_slug(p, &slug)
        .await?
        .unwrap();
    assert!(!published.small_ogp);

    // 本文を変更せずカードだけを切り替え、指定を外すと既定に戻る
    for small_ogp in [true, false] {
        let mut input = fx.input(&slug, "v1", true, &[&child, &leaf]);
        input.small_ogp = small_ogp;
        input.content_html = None;
        assert!(matches!(
            repo.upsert_article(input).await?,
            UpsertResult::Updated(_)
        ));
        let saved = public
            .find_published_by_user_name_and_slug(p, &slug)
            .await?
            .unwrap();
        assert_eq!(saved.small_ogp, small_ogp);
        assert_eq!(saved.content_html.unwrap().as_str(), "<p>v1</p>");
    }

    // 本文を変えて下書きに戻すと、集計から外れ、published_at は残る
    let updated = repo
        .upsert_article(fx.input(&slug, "v2", false, &[&child, &leaf]))
        .await?;
    assert!(matches!(updated, UpsertResult::Updated(_)), "{updated:?}");
    let article = repo.find_by_user_id_and_slug(&user, &slug).await?.unwrap();
    assert_eq!(article.content.as_str(), "v2");
    assert_eq!(article.status.as_str(), "draft");
    assert!(article.published_at.is_some());
    assert!(article.updated_at > first_updated_at);
    assert!(fx.counts().await?.is_empty());

    // /admin は下書きも slug だけで引け、一覧には本文なしで利用者の名前が付く
    let by_slug = repo.find_by_slug(&slug).await?.unwrap();
    assert_eq!(by_slug.status.as_str(), "draft");
    assert_eq!(by_slug.content.as_str(), "v2");
    assert!(repo.find_by_slug("zzit-no-such-article").await?.is_none());
    let summaries = repo.list_admin_summaries().await?;
    let mine = summaries.iter().find(|s| s.slug == slug).unwrap();
    assert_eq!(&mine.user_name, p);
    assert_eq!(mine.status, "draft");
    assert_eq!(mine.updated_at, article.updated_at);

    // 同じ記事への書き込みが重なっても、楽観ロックの競合はやり直しで吸収して両方とも成功する
    let (r1, r2, r3) = tokio::join!(
        repo.upsert_article(fx.input(&slug, "v3", true, &[&child])),
        repo.upsert_article(fx.input(&slug, "v4", true, &[&leaf])),
        repo.upsert_article(fx.input(&slug, "v5", true, &[&child, &leaf])),
    );
    for result in [r1, r2, r3] {
        result?;
    }
    let article = repo.find_by_user_id_and_slug(&user, &slug).await?.unwrap();
    assert!(["v3", "v4", "v5"].contains(&article.content.as_str()));

    Ok(())
}

#[tokio::test]
#[ignore = "needs a database: DSQL_CLUSTER_ENDPOINT (+ DSQL_DB_USER) or DATABASE_URL"]
async fn upsert_article_round_trip() -> anyhow::Result<()> {
    let pool = connect_database_with(&DatabaseConfig::from_env()?).await?;
    let suffix = Uuid::new_v4().simple().to_string();
    let fx = Fixture {
        pool,
        user_id: Uuid::new_v4(),
        tag_prefix: format!("zzit{}", &suffix[..8]),
    };

    let result = scenario(&fx).await;
    // 失敗しても作った行は消す
    let cleaned = fx.cleanup().await;
    result?;
    cleaned
}

#[tokio::test]
#[ignore = "needs a database: DSQL_CLUSTER_ENDPOINT (+ DSQL_DB_USER) or DATABASE_URL"]
async fn new_connections_use_the_refreshed_token() -> anyhow::Result<()> {
    use sqlx::Connection;

    let pool = connect_database_with(&DatabaseConfig::from_env()?).await?;
    pool.refresh_token().await?;

    // プールの外で、作り直した接続設定（トークン、TLS、search_path）だけで新しく繋ぐ
    let options = pool.pool().connect_options();
    let mut conn = sqlx::PgConnection::connect_with(&options).await?;
    let schema: String = sqlx::query_scalar("SELECT current_schema()::text")
        .fetch_one(&mut conn)
        .await?;
    assert_eq!(schema, "app");
    conn.close().await?;
    Ok(())
}

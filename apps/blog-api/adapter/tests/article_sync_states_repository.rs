//! 記事の取り込みの状態（`article_sync_states`）の読み書きを実際の DB で確かめる結合テスト。
//!
//! DB が要るので既定では走らない。手元の PostgreSQL（`dsql-cli migrate` 済み）に流すときは:
//!
//! ```sh
//! DSQL_CLUSTER_ENDPOINT= DATABASE_URL=postgresql://postgres@localhost:5432/postgres \
//!   cargo test -p adapter --test article_sync_states_repository -- --ignored
//! ```
//!
//! 使い捨ての利用者 ID だけを使い、最後に作った行を消す。

use adapter::database::{ConnectionPool, connect_database_with};
use adapter::repository::article_sync_states::ArticleSyncStatesRepositoryImpl;
use chrono::{DateTime, Duration, TimeZone, Utc};
use kernel::model::article::UserId;
use kernel::model::article_sync_state::{ArticleSyncState, SyncResult, SyncState};
use kernel::repository::article_sync_states::ArticleSyncStatesRepository;
use shared::config::DatabaseConfig;
use uuid::Uuid;

fn at(minute: i64) -> DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 12, 29, 12, 0, 0).unwrap() + Duration::minutes(minute)
}

fn imported(user_id: &UserId, slug: &str, received_at: DateTime<Utc>) -> ArticleSyncState {
    ArticleSyncState {
        user_id: user_id.clone(),
        slug: slug.to_string(),
        state: SyncState::Imported,
        result: Some(SyncResult::Updated),
        commit_sha: "b".repeat(40),
        received_at,
        imported_at: Some(received_at + Duration::seconds(5)),
        error: None,
    }
}

async fn cleanup(pool: &ConnectionPool, user_id: &UserId) -> anyhow::Result<()> {
    sqlx::query("DELETE FROM article_sync_states WHERE user_id = $1")
        .bind(*user_id.as_uuid())
        .execute(&pool.pool())
        .await?;
    Ok(())
}

async fn run(repo: &ArticleSyncStatesRepositoryImpl, user_id: &UserId) -> anyhow::Result<()> {
    let sha_a = "a".repeat(40);
    repo.mark_importing(user_id, &["post-1".into(), "post-2".into()], &sha_a, at(1))
        .await?;
    let rows = repo.list_by_user(user_id).await?;
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|r| r.state == SyncState::Importing));
    assert_eq!(rows[0].commit_sha, sha_a);

    // 取り込みの結果で進める
    repo.upsert(&[imported(user_id, "post-1", at(1))]).await?;
    let rows = repo.list_by_user(user_id).await?;
    assert_eq!(rows[0].state, SyncState::Imported);
    assert_eq!(rows[0].result, Some(SyncResult::Updated));
    assert!(rows[0].imported_at.is_some());

    // 取り込みごと止まったら、この push の importing だけを failed にする
    repo.fail_importing(user_id, at(1), "boom").await?;
    let rows = repo.list_by_user(user_id).await?;
    assert_eq!(rows[0].state, SyncState::Imported, "終わった行は変えない");
    assert_eq!(rows[1].state, SyncState::Failed);
    assert_eq!(rows[1].error.as_deref(), Some("boom"));

    // 後の push（at(3)）を受け付けたあとに、前の push（at(2)）の取り込みが終わっても上書きしない
    repo.mark_importing(user_id, &["post-1".into()], &sha_a, at(3))
        .await?;
    repo.upsert(&[imported(user_id, "post-1", at(2))]).await?;
    let post1 = repo
        .list_by_user(user_id)
        .await?
        .into_iter()
        .find(|r| r.slug == "post-1")
        .unwrap();
    assert_eq!(post1.state, SyncState::Importing);
    assert_eq!(post1.received_at, at(3));

    // 消すときも同じ。前の push では消えない
    repo.delete(user_id, &["post-1".into()], at(2)).await?;
    assert_eq!(repo.list_by_user(user_id).await?.len(), 2);
    repo.delete(user_id, &["post-1".into()], at(3)).await?;
    let rows = repo.list_by_user(user_id).await?;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].slug, "post-2");

    assert!(
        repo.list_all()
            .await?
            .iter()
            .any(|r| r.user_id == *user_id && r.slug == "post-2")
    );
    Ok(())
}

#[tokio::test]
#[ignore = "needs a database: DSQL_CLUSTER_ENDPOINT (+ DSQL_DB_USER) or DATABASE_URL"]
async fn sync_states_follow_the_latest_push() -> anyhow::Result<()> {
    let pool = connect_database_with(&DatabaseConfig::from_env()?).await?;
    let repo = ArticleSyncStatesRepositoryImpl::new(pool.clone());
    let user_id = UserId::new(Uuid::new_v4());
    let result = run(&repo, &user_id).await;
    cleanup(&pool, &user_id).await?;
    result
}

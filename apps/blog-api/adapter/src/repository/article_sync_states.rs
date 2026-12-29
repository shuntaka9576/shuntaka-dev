use std::future::Future;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use derive_new::new;
use kernel::model::article::UserId;
use kernel::model::article_sync_state::{ArticleSyncState, SyncResult, SyncState};
use kernel::repository::article_sync_states::ArticleSyncStatesRepository;
use sqlx::FromRow;
use uuid::Uuid;

use crate::database::{ConnectionPool, is_occ_conflict};
use crate::observability::observe_query;

/// DSQL の楽観的同時実行制御で競合したときに、1 文をやり直す回数の上限（初回を含む）
const MAX_ATTEMPTS: u32 = 3;

const SELECT_BY_USER_SQL: &str = "SELECT user_id, slug, state, result, commit_sha, received_at, \
     imported_at, error FROM article_sync_states WHERE user_id = $1 ORDER BY slug";

const SELECT_ALL_SQL: &str = "SELECT user_id, slug, state, result, commit_sha, received_at, \
     imported_at, error FROM article_sync_states ORDER BY slug";

/// 1 行を upsert する。表にある行の received_at のほうが新しければ書かない
const UPSERT_SQL: &str = r#"
    INSERT INTO article_sync_states
        (user_id, slug, state, result, commit_sha, received_at, imported_at, error)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    ON CONFLICT (user_id, slug) DO UPDATE SET
        state = EXCLUDED.state,
        result = EXCLUDED.result,
        commit_sha = EXCLUDED.commit_sha,
        received_at = EXCLUDED.received_at,
        imported_at = EXCLUDED.imported_at,
        error = EXCLUDED.error
    WHERE article_sync_states.received_at <= EXCLUDED.received_at
    "#;

#[derive(FromRow)]
struct SyncStateRow {
    user_id: Uuid,
    slug: String,
    state: String,
    result: Option<String>,
    commit_sha: String,
    received_at: DateTime<Utc>,
    imported_at: Option<DateTime<Utc>>,
    error: Option<String>,
}

impl TryFrom<SyncStateRow> for ArticleSyncState {
    type Error = anyhow::Error;

    fn try_from(row: SyncStateRow) -> Result<Self, Self::Error> {
        let state = SyncState::parse(&row.state)
            .ok_or_else(|| anyhow::anyhow!("unknown sync state: {}", row.state))?;
        let result = row
            .result
            .map(|r| SyncResult::parse(&r).ok_or_else(|| anyhow::anyhow!("unknown result: {r}")))
            .transpose()?;
        Ok(Self {
            user_id: UserId::new(row.user_id),
            slug: row.slug,
            state,
            result,
            commit_sha: row.commit_sha,
            received_at: row.received_at,
            imported_at: row.imported_at,
            error: row.error,
        })
    }
}

#[derive(new)]
pub struct ArticleSyncStatesRepositoryImpl {
    db: ConnectionPool,
}

/// 1 文を、DSQL の競合（40001）のときだけやり直す
async fn retry_on_conflict<F, Fut>(mut run: F) -> anyhow::Result<u64>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = anyhow::Result<u64>>,
{
    let mut attempt = 1;
    loop {
        match run().await {
            Err(e) if attempt < MAX_ATTEMPTS && is_occ_conflict(&e) => {
                tokio::time::sleep(std::time::Duration::from_millis(50 * u64::from(attempt))).await;
                attempt += 1;
            }
            other => return other,
        }
    }
}

impl ArticleSyncStatesRepositoryImpl {
    async fn upsert_one(&self, row: &ArticleSyncState) -> anyhow::Result<u64> {
        retry_on_conflict(|| async {
            let done = observe_query(
                "article_sync_state_upsert",
                UPSERT_SQL,
                sqlx::query(UPSERT_SQL)
                    .bind(*row.user_id.as_uuid())
                    .bind(&row.slug)
                    .bind(row.state.as_str())
                    .bind(row.result.map(SyncResult::as_str))
                    .bind(&row.commit_sha)
                    .bind(row.received_at)
                    .bind(row.imported_at)
                    .bind(row.error.as_deref())
                    .execute(&self.db.pool()),
                |done| i64::try_from(done.rows_affected()).ok(),
            )
            .await?;
            Ok(done.rows_affected())
        })
        .await
    }

    async fn select(
        &self,
        query_type: &'static str,
        user_id: Option<&UserId>,
    ) -> anyhow::Result<Vec<ArticleSyncState>> {
        let (sql, query) = match user_id {
            Some(user_id) => (
                SELECT_BY_USER_SQL,
                sqlx::query_as::<_, SyncStateRow>(SELECT_BY_USER_SQL).bind(*user_id.as_uuid()),
            ),
            None => (
                SELECT_ALL_SQL,
                sqlx::query_as::<_, SyncStateRow>(SELECT_ALL_SQL),
            ),
        };
        let rows = observe_query(query_type, sql, query.fetch_all(&self.db.pool()), |rows| {
            i64::try_from(rows.len()).ok()
        })
        .await?;
        rows.into_iter().map(ArticleSyncState::try_from).collect()
    }
}

#[async_trait]
impl ArticleSyncStatesRepository for ArticleSyncStatesRepositoryImpl {
    async fn mark_importing(
        &self,
        user_id: &UserId,
        slugs: &[String],
        commit_sha: &str,
        received_at: DateTime<Utc>,
    ) -> anyhow::Result<()> {
        for slug in slugs {
            self.upsert_one(&ArticleSyncState {
                user_id: user_id.clone(),
                slug: slug.clone(),
                state: SyncState::Importing,
                result: None,
                commit_sha: commit_sha.to_string(),
                received_at,
                imported_at: None,
                error: None,
            })
            .await?;
        }
        Ok(())
    }

    async fn list_by_user(&self, user_id: &UserId) -> anyhow::Result<Vec<ArticleSyncState>> {
        self.select("article_sync_states_by_user", Some(user_id))
            .await
    }

    async fn list_all(&self) -> anyhow::Result<Vec<ArticleSyncState>> {
        self.select("article_sync_states_all", None).await
    }

    async fn upsert(&self, rows: &[ArticleSyncState]) -> anyhow::Result<()> {
        for row in rows {
            self.upsert_one(row).await?;
        }
        Ok(())
    }

    async fn delete(
        &self,
        user_id: &UserId,
        slugs: &[String],
        received_at: DateTime<Utc>,
    ) -> anyhow::Result<()> {
        let sql = "DELETE FROM article_sync_states \
                   WHERE user_id = $1 AND slug = $2 AND received_at <= $3";
        for slug in slugs {
            retry_on_conflict(|| async {
                let done = observe_query(
                    "article_sync_state_delete",
                    sql,
                    sqlx::query(sql)
                        .bind(*user_id.as_uuid())
                        .bind(slug)
                        .bind(received_at)
                        .execute(&self.db.pool()),
                    |done| i64::try_from(done.rows_affected()).ok(),
                )
                .await?;
                Ok(done.rows_affected())
            })
            .await?;
        }
        Ok(())
    }

    async fn fail_importing(
        &self,
        user_id: &UserId,
        received_at: DateTime<Utc>,
        error: &str,
    ) -> anyhow::Result<()> {
        let sql = "UPDATE article_sync_states SET state = 'failed', error = $3 \
                   WHERE user_id = $1 AND received_at = $2 AND state = 'importing'";
        retry_on_conflict(|| async {
            let done = observe_query(
                "article_sync_state_fail_importing",
                sql,
                sqlx::query(sql)
                    .bind(*user_id.as_uuid())
                    .bind(received_at)
                    .bind(error)
                    .execute(&self.db.pool()),
                |done| i64::try_from(done.rows_affected()).ok(),
            )
            .await?;
            Ok(done.rows_affected())
        })
        .await?;
        Ok(())
    }
}

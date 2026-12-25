use async_trait::async_trait;
use derive_new::new;
use kernel::model::article::UserId;
use kernel::repository::users::UsersRepository;
use sqlx::FromRow;
use uuid::Uuid;

use crate::database::ConnectionPool;
use crate::observability::observe_query;

#[derive(FromRow)]
struct UserIdRow {
    user_id: Uuid,
}

#[derive(new)]
pub struct UsersRepositoryImpl {
    db: ConnectionPool,
}

#[async_trait]
impl UsersRepository for UsersRepositoryImpl {
    async fn find_by_installation_id(
        &self,
        installation_id: i64,
    ) -> Result<Option<UserId>, anyhow::Error> {
        let sql = r#"
            SELECT user_id
            FROM users
            WHERE github_installation_id = $1
            "#;
        let row: Option<UserIdRow> = observe_query(
            "user_by_installation_id",
            sql,
            sqlx::query_as(sql)
                .bind(installation_id)
                .fetch_optional(&self.db.pool()),
            |row| Some(i64::from(row.is_some())),
        )
        .await?;

        Ok(row.map(|r| UserId::new(r.user_id)))
    }
}

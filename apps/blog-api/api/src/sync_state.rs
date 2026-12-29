//! 記事ごとの取り込みの状態（`article_sync_states`）に何を書くかを決める。/admin の articles の画面が読む。
//!
//! - 受付（Web Function）: push の payload の commits[] から記事のファイルを拾い、importing にする
//! - 取り込み（Event Function）: 記事ごとの結果と、リポジトリから消えた記事を書く
//!
//! 書くのは変わった行だけにする。取り込みは push のたびに全記事を読むので、変わらない記事まで
//! 書くと、記事の数だけ書き込みが増える。
use std::collections::{BTreeMap, BTreeSet};

use chrono::{DateTime, Utc};
use infrastructure::github::PushCommit;
use kernel::model::article::UserId;
use kernel::model::article_sync_state::{ArticleSyncState, SyncResult, SyncState};
use kernel::repository::articles::UpsertResult;

/// 前の push が importing にした行を、取り込み中とみなす長さ。Event Function の時間切れ（15 分）を過ぎた
/// importing は、その取り込みがもう終わらないので、後の push が書き換えてよい
const IMPORTING_EXPIRES_AFTER: chrono::Duration = chrono::Duration::minutes(15);

/// どの push の取り込みか
#[derive(Debug, Clone)]
pub struct PushContext {
    pub user_id: UserId,
    pub commit_sha: String,
    /// 受付の時刻。この push で importing にした行は、この時刻を持つ
    pub received_at: DateTime<Utc>,
}

/// 記事 1 本の取り込みの結果
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ArticleOutcome {
    Imported(SyncResult),
    Failed(String),
}

/// 記事の upsert の結果を、記録の結果に直す
pub fn sync_result(result: &UpsertResult) -> SyncResult {
    match result {
        UpsertResult::Created(_) => SyncResult::Created,
        UpsertResult::Updated(_) => SyncResult::Updated,
        UpsertResult::TagsUpdated(_) => SyncResult::TagsUpdated,
        UpsertResult::NoChange(_) => SyncResult::Unchanged,
    }
}

/// 書く行と消す行
#[derive(Debug, Default, PartialEq, Eq)]
pub struct SyncPlan {
    pub upserts: Vec<ArticleSyncState>,
    pub deletes: Vec<String>,
}

/// 記事のファイルのパス（`<articles_dir>/<slug>.md`）から slug を取り出す。
/// 取り込みは articles_dir の直下だけを読むので、さらに下のディレクトリのファイルは記事ではない
pub fn article_slug(articles_dir: &str, path: &str) -> Option<String> {
    let dir = articles_dir.trim_matches('/');
    let name = if dir.is_empty() {
        path
    } else {
        path.strip_prefix(dir)?.strip_prefix('/')?
    };
    let slug = name.strip_suffix(".md")?;
    if slug.is_empty() || slug.contains('/') {
        return None;
    }
    Some(slug.to_string())
}

/// push の payload に載った、変わった記事の slug（足した・変えた・消したもの）。
/// commits[] は 20 件までしか載らないので漏れることがある。漏れた記事も取り込みの結果で行ができる
pub fn pushed_article_slugs(articles_dir: &str, commits: &[PushCommit]) -> Vec<String> {
    let slugs: BTreeSet<String> = commits
        .iter()
        .flat_map(|c| c.added.iter().chain(&c.modified).chain(&c.removed))
        .filter_map(|path| article_slug(articles_dir, path))
        .collect();
    slugs.into_iter().collect()
}

/// 取り込みの結果から、書く行と消す行を決める。
///
/// - `outcomes`: リポジトリにある記事（slug → 結果）。取り込みは毎回全部並べるので、これが今の一覧
/// - `existing`: 表にある、この利用者の行
/// - `article_slugs`: articles にある、この利用者の記事
pub fn plan_sync_states(
    push: &PushContext,
    outcomes: &BTreeMap<String, ArticleOutcome>,
    existing: &[ArticleSyncState],
    article_slugs: &BTreeSet<String>,
    now: DateTime<Utc>,
) -> SyncPlan {
    let existing: BTreeMap<&str, &ArticleSyncState> = existing
        .iter()
        .map(|row| (row.slug.as_str(), row))
        .collect();
    let row = |slug: &str, state: SyncState, result: Option<SyncResult>, error: Option<String>| {
        ArticleSyncState {
            user_id: push.user_id.clone(),
            slug: slug.to_string(),
            state,
            result,
            commit_sha: push.commit_sha.clone(),
            received_at: push.received_at,
            imported_at: Some(now),
            error,
        }
    };

    let mut plan = SyncPlan::default();
    for (slug, outcome) in outcomes {
        let previous = existing.get(slug.as_str());
        match outcome {
            ArticleOutcome::Imported(SyncResult::Unchanged) => {
                // 行の無い記事と、前の取り込みで imported になった記事は書かない。
                // この push で importing にした記事と、失敗・削除から戻った記事は imported にする
                let Some(previous) = previous else { continue };
                if previous.state == SyncState::Imported && previous.received_at != push.received_at
                {
                    continue;
                }
                // 前の push の取り込みがまだ走っている記事。DB はもうその取り込みで変わっているので、ここでは
                // 変わらないと見える。unchanged で上書きすると、前の取り込みの updated が古い行として捨てられる
                if previous.state == SyncState::Importing
                    && previous.received_at < push.received_at
                    && push.received_at - previous.received_at < IMPORTING_EXPIRES_AFTER
                {
                    continue;
                }
                plan.upserts.push(row(
                    slug,
                    SyncState::Imported,
                    Some(SyncResult::Unchanged),
                    None,
                ));
            }
            ArticleOutcome::Imported(result) => {
                plan.upserts
                    .push(row(slug, SyncState::Imported, Some(*result), None));
            }
            ArticleOutcome::Failed(error) => {
                plan.upserts
                    .push(row(slug, SyncState::Failed, None, Some(error.clone())));
            }
        }
    }

    // リポジトリから消えた記事。取り込みは記事を消さないので、articles に残っていれば removed にする。
    // articles にも無い記事（取り込む前に消した新しい記事）の行は消す
    let known: BTreeSet<&str> = existing
        .keys()
        .copied()
        .chain(article_slugs.iter().map(String::as_str))
        .collect();
    for slug in known {
        if outcomes.contains_key(slug) {
            continue;
        }
        if article_slugs.contains(slug) {
            if existing.get(slug).map(|r| r.state) != Some(SyncState::Removed) {
                plan.upserts.push(row(slug, SyncState::Removed, None, None));
            }
        } else {
            plan.deletes.push(slug.to_string());
        }
    }
    plan
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{Duration, TimeZone};
    use uuid::Uuid;

    fn at(minute: i64) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 29, 12, 0, 0).unwrap() + Duration::minutes(minute)
    }

    fn push(user_id: &UserId) -> PushContext {
        PushContext {
            user_id: user_id.clone(),
            commit_sha: "c".repeat(40),
            received_at: at(10),
        }
    }

    fn existing(
        user_id: &UserId,
        slug: &str,
        state: SyncState,
        received_at: i64,
    ) -> ArticleSyncState {
        ArticleSyncState {
            user_id: user_id.clone(),
            slug: slug.to_string(),
            state,
            result: None,
            commit_sha: "p".repeat(40),
            received_at: at(received_at),
            imported_at: None,
            error: None,
        }
    }

    fn summary(plan: &SyncPlan) -> Vec<(String, SyncState, Option<SyncResult>)> {
        plan.upserts
            .iter()
            .map(|r| (r.slug.clone(), r.state, r.result))
            .collect()
    }

    #[test]
    fn article_slugs_are_files_directly_under_the_articles_dir() {
        assert_eq!(
            article_slug("articles", "articles/hello.md"),
            Some("hello".into())
        );
        assert_eq!(
            article_slug("shuntaka-dev/articles/", "shuntaka-dev/articles/a-b.md"),
            Some("a-b".into())
        );
        assert_eq!(article_slug("articles", "articles/sub/hello.md"), None);
        assert_eq!(article_slug("articles", "articles/hello.png"), None);
        assert_eq!(article_slug("articles", "articles-old/hello.md"), None);
        assert_eq!(article_slug("articles", "images/hello.md"), None);
        assert_eq!(article_slug("articles", "articles/.md"), None);
    }

    #[test]
    fn pushed_slugs_include_added_modified_and_removed_articles() {
        let commits = vec![
            PushCommit {
                added: vec!["articles/new.md".into(), "images/new/a.png".into()],
                modified: vec!["articles/edit.md".into()],
                removed: vec![],
            },
            PushCommit {
                added: vec![],
                modified: vec!["articles/edit.md".into(), "README.md".into()],
                removed: vec!["articles/gone.md".into()],
            },
        ];
        assert_eq!(
            pushed_article_slugs("articles", &commits),
            vec!["edit", "gone", "new"]
        );
    }

    #[test]
    fn writes_only_rows_that_change() {
        let user = UserId::new(Uuid::new_v4());
        let outcomes = BTreeMap::from([
            (
                "created".to_string(),
                ArticleOutcome::Imported(SyncResult::Created),
            ),
            (
                "tags".to_string(),
                ArticleOutcome::Imported(SyncResult::TagsUpdated),
            ),
            (
                "broken".to_string(),
                ArticleOutcome::Failed("bad frontmatter".into()),
            ),
            // 行が無く変わらない記事は書かない
            (
                "quiet".to_string(),
                ArticleOutcome::Imported(SyncResult::Unchanged),
            ),
            // 前の取り込みで imported になり、この push で変わらない記事も書かない
            (
                "done".to_string(),
                ArticleOutcome::Imported(SyncResult::Unchanged),
            ),
            // この push で importing にした記事は、変わらなくても imported にする
            (
                "marked".to_string(),
                ArticleOutcome::Imported(SyncResult::Unchanged),
            ),
            // 前に失敗した記事が変わらず通ったら imported に戻す
            (
                "fixed".to_string(),
                ArticleOutcome::Imported(SyncResult::Unchanged),
            ),
        ]);
        let rows = vec![
            existing(&user, "done", SyncState::Imported, 1),
            existing(&user, "marked", SyncState::Importing, 10),
            existing(&user, "fixed", SyncState::Failed, 1),
        ];
        let articles: BTreeSet<String> = ["created", "tags", "quiet", "done", "marked", "fixed"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let plan = plan_sync_states(&push(&user), &outcomes, &rows, &articles, at(11));
        assert_eq!(
            summary(&plan),
            vec![
                ("broken".into(), SyncState::Failed, None),
                (
                    "created".into(),
                    SyncState::Imported,
                    Some(SyncResult::Created)
                ),
                (
                    "fixed".into(),
                    SyncState::Imported,
                    Some(SyncResult::Unchanged)
                ),
                (
                    "marked".into(),
                    SyncState::Imported,
                    Some(SyncResult::Unchanged)
                ),
                (
                    "tags".into(),
                    SyncState::Imported,
                    Some(SyncResult::TagsUpdated)
                ),
            ]
        );
        assert!(plan.deletes.is_empty());
        let broken = &plan.upserts[0];
        assert_eq!(broken.error.as_deref(), Some("bad frontmatter"));
        assert_eq!(broken.received_at, at(10));
        assert_eq!(broken.imported_at, Some(at(11)));
    }

    #[test]
    fn leaves_an_article_that_an_earlier_push_is_still_importing() {
        let user = UserId::new(Uuid::new_v4());
        let unchanged = ArticleOutcome::Imported(SyncResult::Unchanged);
        let outcomes = BTreeMap::from([
            ("running".to_string(), unchanged.clone()),
            ("stuck".to_string(), unchanged),
        ]);
        let rows = vec![
            // 9 分の push の取り込みがまだ走っている。その取り込みが updated を書く
            existing(&user, "running", SyncState::Importing, 9),
            // 時間切れを過ぎた importing は、この push で直す
            existing(&user, "stuck", SyncState::Importing, -10),
        ];
        let articles: BTreeSet<String> =
            ["running", "stuck"].iter().map(|s| s.to_string()).collect();
        let plan = plan_sync_states(&push(&user), &outcomes, &rows, &articles, at(11));
        assert_eq!(
            summary(&plan),
            vec![(
                "stuck".into(),
                SyncState::Imported,
                Some(SyncResult::Unchanged)
            )]
        );
    }

    #[test]
    fn articles_missing_from_the_repository_become_removed() {
        let user = UserId::new(Uuid::new_v4());
        let outcomes = BTreeMap::from([(
            "kept".to_string(),
            ArticleOutcome::Imported(SyncResult::Unchanged),
        )]);
        let rows = vec![
            existing(&user, "already-removed", SyncState::Removed, 1),
            // 取り込む前に消した新しい記事（articles に無い）
            existing(&user, "never-imported", SyncState::Importing, 10),
        ];
        let articles: BTreeSet<String> = ["kept", "gone", "already-removed"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let plan = plan_sync_states(&push(&user), &outcomes, &rows, &articles, at(11));
        assert_eq!(
            summary(&plan),
            vec![("gone".into(), SyncState::Removed, None)]
        );
        assert_eq!(plan.deletes, vec!["never-imported"]);
    }

    #[test]
    fn a_removed_article_that_comes_back_is_imported_again() {
        let user = UserId::new(Uuid::new_v4());
        let outcomes = BTreeMap::from([(
            "back".to_string(),
            ArticleOutcome::Imported(SyncResult::Unchanged),
        )]);
        let rows = vec![existing(&user, "back", SyncState::Removed, 1)];
        let articles = BTreeSet::from(["back".to_string()]);
        let plan = plan_sync_states(&push(&user), &outcomes, &rows, &articles, at(11));
        assert_eq!(
            summary(&plan),
            vec![(
                "back".into(),
                SyncState::Imported,
                Some(SyncResult::Unchanged)
            )]
        );
    }
}

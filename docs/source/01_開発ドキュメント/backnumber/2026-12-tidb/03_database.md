# データベース（TiDB 構成）

:::{note}
2026-12-26 に廃止した構成（TiDB、tidb-proxy、自宅クラスタ）のバックナンバー。Phase E のマージ直前（2026-12-25）の内容をそのまま残している。今の構成は[環境構築](../../01_development.md)を参照。
:::

自作クラスタ上の TiDB（MySQL 互換）に、`blog_dev` と `blog_prd` の 2 つの database を置いている。2 つは同じスキーマで、正本は `tools/dsql-cli/dsl-tidb/schema/` の DDL（`${SCHEMA}` に database 名を入れて流す。適用は `dsl-tidb/load.sh`）。

## ER 図

表と参照は HTML の ER 図（`05_db/er.html`）にまとめている。表か列にカーソルを重ねると関連が強調され、クリックで固定できる。Ctrl / ⌘ + ホイールかピンチで拡大縮小する。

```{html-page} 05_db/er.html
:title: TiDB（blog_dev / blog_prd）の ER 図
:height: 760px
```

- 外部キー制約は張らない。線はアプリで守っている論理的な参照
- 表を変えたら、DDL と一緒に ER 図も直す。ER 図は AI に DDL から書き直させる
- 2026-12-25 に tbls の生成をやめた。決定論的に描ける利点はあったが、図が読みにくかった。生成物も web-todo の 7 表が入っておらず、DDL とずれていた
- 次期構成（Aurora DSQL）の案は[次期構成](../../../98_tasks/2026-12-22-next-architecture/index.md)の ER 図

## 表の一覧

| グループ | 表                                                                                                                                               | 中身                                                         |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| ブログ   | `users`                                                                                                                                          | 著者                                                         |
| ブログ   | `articles`                                                                                                                                       | 記事。本文の Markdown と、取り込み時に作る HTML              |
| ブログ   | `tags`                                                                                                                                           | タグ。`parent_tag_id` で 3 階層まで                          |
| ブログ   | `articles_tags`                                                                                                                                  | 記事と末端のタグの関連                                       |
| ブログ   | `tag_article_counts`                                                                                                                             | タグの絞り込みに出す記事数                                   |
| 意味検索 | `article_embedding_chunks`                                                                                                                       | 記事を分けた塊と PLaMo の埋め込み（`vector(2048)`、TiFlash） |
| moments  | `moments`                                                                                                                                        | 写真とひとこと                                               |
| 管理画面 | `admin_sessions`                                                                                                                                 | 管理画面のセッションと Cognito のトークン                    |
| labs     | `labs`、`lab_chapters`                                                                                                                           | ハンズオン教材と章                                           |
| web-todo | `todo_settings`、`todo_template_items`、`todo_daily_items`、`todo_meals`、`todo_shopping_items`、`todo_quick_items`、`todo_morning_achievements` | 日次のチェックリスト、献立、買い物リスト、振り返り           |

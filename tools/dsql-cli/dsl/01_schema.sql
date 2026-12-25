-- blog-api の表を置くスキーマ。dev / prd は DSQL のクラスタで分けるので、スキーマ名は stage で変えない。
-- blog-api は接続時に search_path=app を渡し、SQL ではスキーマを省いて書く。
-- DSQL は 1 トランザクションに DDL を 1 文しか置けない。dsql-cli の migrate は 1 文ずつ流す。
CREATE SCHEMA IF NOT EXISTS app;

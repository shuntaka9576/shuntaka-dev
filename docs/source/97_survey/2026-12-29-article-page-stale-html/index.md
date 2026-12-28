# 画像を消した直後に記事ページが古い HTML を返し、壊れた画像が出る

- 対象: apps/web の記事ページのキャッシュ（Next.js の `use cache` と CloudFront）、記事の画像の同期（#971）
- 調査日: 2026-12-29
- きっかけ: dev で articles-v2 の記事から WebP の参照を外し、画像も消して push した。その後に開いた記事画面で WebP が壊れた画像になり、再読み込みで新しい本文に変わった

## 背景

#971 は、記事リポジトリの `images/` を S3 に同期する。git から消した画像は、push の webhook で S3 からも消し、`/images/<slug>/*` の CloudFront のキャッシュを無効化する。記事ページの HTML のキャッシュは消さない（[タスク文書](../../98_tasks/2026-12-29-article-images-s3/index.md)）。

検証では、articles-v2 のテスト記事 `image-sync-test` を次の順に push した（時刻は UTC）。

| 時刻        | 操作                                                           | 記事の WebP の参照 |
| ----------- | -------------------------------------------------------------- | ------------------ |
| 20:38–20:43 | #971 のブランチを dev にデプロイ（Web のビルドはこの中で行う） | あり（当時の記事） |
| 20:43:44    | 本文だけを変えた push                                          | あり               |
| 20:46:06    | `sky.png` を差し替え、WebP の参照と画像を消した push           | なし               |
| 20:47:57    | 画像を変えない push                                            | なし               |

20:52 以降に dev の記事画面を開くと、WebP が壊れた画像になった（PNG と JPEG は表示された）。20:56:14 の再読み込みで本文が新しい版になり、WebP の参照が消えた。

## 結論

- 画像の同期と記事の更新は正しく動いていた。WebP は意図どおり S3 から消え、記事の本文も更新されていた
- 古い本文が返ったのは、記事ページの HTML を持つ 2 段のキャッシュが、どちらも stale-while-revalidate（古い版を先に返し、裏で取り直す）で動くため
  - Next: `cacheLife('blog')`（stale と revalidate は 30 秒、expire は 1 日）。キャッシュは実行環境ごとにあり、新しい実行環境はビルド時に描いた版から始まる
  - CloudFront: Next が返す `s-maxage=30, stale-while-revalidate=86370` に従ってページをキャッシュする
- 記事を変えた後、最初の 1〜2 回の表示が古い版になる。古い版が消した画像を参照していると、S3 にはもう無いので壊れた画像になる
- 古い版は時間では消えず、アクセスで入れ替わる。古い版を返したリクエストが裏の取り直しを起こし、次のリクエストから新しい版になる。アクセスが無い間は古い版がキャッシュに残る。CloudFront は最後に取ってから約 1 日（s-maxage と stale-while-revalidate の和）を過ぎると、古い版を返さずにオリジンから取り直す
- 重大度は低い。何も漏れず、次の表示で直る。文章の更新でも前から同じ遅れがある。ただし画像を消したり名前を変えたりすると、遅れの間は壊れた画像が見える。同じ名前の差し替えは、画像の無効化で新しい画像が出るので壊れない

## 根拠

### 記事の更新は成功していた

- Event Function（`/aws/lambda/d-st-blog-api`）の 20:46:09 のログ
  - `Image sync complete: uploaded=["image-sync-test/sky.png"], deleted=["image-sync-test/日本語の名前.webp"], unchanged=1, failed=0`
  - 続けて `Webhook processing complete: processed=5, succeeded=5, failed=0`
- S3 の WebP には削除マーカーが付き、無効化 `/images/image-sync-test/*` は `Completed` になった
- 20:56:14 に見えた新しい本文は、20:52:34 に Web が API から読んだデータで描かれている（下の時系列）。API はそれまでに新しい本文を返していた

### Web と blog-api に届いたリクエスト

Lambda Web Adapter の `app.request` ログ（`/aws/lambda-web/d-st-web`、`/aws/lambda-web/d-st-blog-api-web`）から、記事に関係する行を抜いた。W1 と W2 は Web の実行環境。

| 時刻              | 届いた先           | リクエスト                                                                                   | 応答時間 |
| ----------------- | ------------------ | -------------------------------------------------------------------------------------------- | -------- |
| 20:52:07.217      | Web W1（起動直後） | `GET /shuntaka/articles/image-sync-test`                                                     | 119ms    |
| 20:52:07.490      | blog-api           | `GET /users/shuntaka/articles/image-sync-test`                                               | 167ms    |
| 20:52:34.718      | Web W2             | `GET /shuntaka/articles/image-sync-test`                                                     | 17ms     |
| 20:52:34.770      | blog-api           | `GET /users/shuntaka/articles/image-sync-test`                                               | 6ms      |
| 20:55:50.799      | Web W2             | `GET /shuntaka/articles/image-sync-test`                                                     | 13ms     |
| 20:55:50.912      | blog-api           | `GET /users/shuntaka/articles/image-sync-test`                                               | 7ms      |
| 20:56:13.866–.885 | Web W1 / W2        | `/assets/ochaIcon.svg`、`/hashi-bow.svg`、`/icons/icon.png` だけ（記事ページは届いていない） | —        |

- 3 回とも、Web が応答を返し終えた後に API を読んでいる。Next がキャッシュ済みの版を返し、裏で描き直している
- 20:56:14 の再読み込みでは、記事ページが Web に届いていない。CloudFront が自分のコピーから返した

### 時系列の解釈

1. 20:52:07: W1 は起動した直後で、ビルド時（20:38〜20:43、WebP を参照していた頃）に描いた版しか持っていない。それを返し、裏で API から新しい本文を読んだ。CloudFront はこの古い版をキャッシュした
2. 20:52:34: W2 も同じく、ビルド時の版を返し、裏で新しい本文を読んだ
3. 20:55:50: CloudFront のコピー（20:52:07 の古い版）は `s-maxage` を過ぎていたので、それを返しつつ、裏で W2 から取り直した。W2 はすでに新しい版を持っていた
4. 20:56:14: CloudFront のコピーが新しい版になっていたので、それを返した

### キャッシュの設定

- Next: `apps/web/next.config.ts` の `cacheLife.blog = { stale: 30, revalidate: 30, expire: 86400 }`。記事ページは `generateStaticParams` でビルド時に描く
- 記事ページのレスポンスヘッダー。dev は Basic 認証の後ろにあるので、同じコードが動く本番の記事に 2 回 GET して確かめた

  ```text
  x-nextjs-cache: STALE
  x-nextjs-stale-time: 30
  cache-control: s-maxage=30, stale-while-revalidate=86370
  x-cache: Miss from cloudfront          （1 回目）
  x-cache: Hit from cloudfront, age: 2   （2 回目）
  ```

- CloudFront のキャッシュポリシー
  - 既定（ページ）: `d-st-web-page`。TTL は最小 0、既定 0、最大 365 日で、オリジンの `Cache-Control` に従う
  - `/api/*`: `CachingDisabled`。Web が読む API のレスポンスはキャッシュされない
  - `/images/*`: `CachingOptimized`
- dev の CloudFront はアクセスログを取っていない

## 対策案（未実施）

1. 画像の削除を遅らせる: git から消えた画像を、同期ですぐには消さず、時間を置いてから消す。HTML が遅れている間も、古い本文の画像は表示される。消した画像が公開 URL に残る時間は延びる
2. 同期の後に記事ページのキャッシュも消す: CloudFront で `/<user>/articles/<slug>` を無効化し、Next では `revalidateTag` などで描き直す。Next のキャッシュは実行環境ごとにあるので、全部の環境に届ける仕組みが要る。新しい実行環境がビルド時の版から始まる点は残る
3. そのままにする: 画像を消すのは、記事から参照を外すときに限られる。壊れるのは遅れている間だけ

## 未検証 / TODO

- [ ] DB の本文を直接は見ていない（DSQL の接続トークンの発行を避けた）。API が新しい本文を返していたことは、時系列から推定した
- [ ] dev のレスポンスヘッダーは見ていない（Basic 認証の後ろ）。同じコードが動く本番で代わりに確かめた
- [ ] 20:52:34 のリクエストが、ページの読み込みと一覧からのクライアント遷移（RSC）のどちらだったか。ログに RSC ヘッダーが残らない
- [ ] 新しい実行環境で、ビルドから expire（1 日）を過ぎた版を、Next が古い版として返すのか、同期的に描き直すのか
- [ ] 最下部のアイコン（`/assets/ochaIcon.svg`）が 20:52:07 の初回だけ壊れた件。このリクエストは Web に届いておらず、CloudFront のアクセスログも無いので、原因は分からない

# 記事の画像を記事リポジトリから S3 に同期し、/images/ で配信する

- 起票日: 2026-12-29
- 関連: [運用手順の「記事の画像」](../../01_開発ドキュメント/04_operations.md)、[shuntaka コマンド](../../01_開発ドキュメント/01_development.md)
- ステータス: 実装中

## 起票理由

記事の画像は Cloudinary に手で上げ、その URL を記事に書いていた。記事は記事リポジトリへの push で webhook が同期するのに、画像だけ別の場所へ別の手順で置くことになる。また、手元のプレビュー（shuntaka コマンド）では、上げる前の画像を表示できない。

記事リポジトリの `images/<slug>/` に画像を置けば、プレビューでき、push でそのまま記事にも出るようにする。置き場は Cloudinary をやめて S3 にする。

## 設計方針

| 論点                 | 決定                                                                                                                                                                                                                                                                                               |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 配信の URL           | `https://<fqdn>/images/<path>`。今の公開サイトの CloudFront に S3 の `/images/*` を足す。`images.<fqdn>` に分けると、記事のパスを変換時にホスト名付きの URL へ書き換える必要があり（dev と prd で違う）、別ホストへの接続も増える。同じオリジンなら Markdown に書いたパスがそのまま公開 URL になる |
| リポジトリの置き場所 | 記事のディレクトリの隣の `images/`（prd は article の `shuntaka-dev/images`、dev は articles-v2 の `images`）。中は `<slug>/<file>` を推奨するが強制しない                                                                                                                                         |
| 記事での書き方       | `![説明](/images/<slug>/foo.png)`。Zenn の `/images/...` と同じ形。frontmatter の `thumbnail` も同じパスで書ける（Next.js の `metadataBase` が OGP では絶対 URL にする）                                                                                                                           |
| 同期の経路           | 今の GitHub App の webhook（Event Function）で、記事より先に画像を揃える。GitHub Actions の `aws s3 sync` は、記事リポジトリごとに OIDC のロールが要り、checkout で日時が変わるので毎回全部を送り直し、webhook との順番も保証されないためやめた                                                    |
| 差分の取り方         | push されたブランチの先頭のツリーを Git Trees API で 1 回読み、S3 のマニフェスト（パス → blob SHA）と比べる。変わった画像だけを Git Blobs API で取る。コミットではなくブランチを読むので、古い push の処理が後から走っても最新に揃う                                                               |
| 削除                 | git から消えた画像は S3 からも消す。マニフェストはリポジトリごとに分け、別のリポジトリの push では消さない。バケットのバージョニングで 30 日は戻せる                                                                                                                                               |
| 位置情報             | 記事リポジトリは private なので、S3 に置いた時点で画像が初めて公開される。置く前に EXIF と位置情報入りの XMP を消す（img-parts。再エンコードしない）                                                                                                                                               |
| 変換・リサイズ       | しない。今の Cloudinary の画像も webp を変換なしで配っている。圧縮はコミットの前にする。10 MiB を超える画像は置かない                                                                                                                                                                              |
| キャッシュ           | `Cache-Control: public, max-age=3600, s-maxage=31536000`。差し替えと削除をしたパスだけ `/images/<slug>/*` で invalidation する                                                                                                                                                                     |
| SVG                  | 同じオリジンで直接開かれてもスクリプトが動かないよう、`/images/*` に `Content-Security-Policy: default-src 'none'; ... sandbox` と `X-Content-Type-Options: nosniff` を付ける                                                                                                                      |
| distribution ID      | Event Function の環境変数に渡すと CloudFormation の参照が循環する（distribution → blog-api の Web Function → Event Function）。SSM の `/<stage>/shuntaka/site/distribution-id` に書き、実行時に読む。invalidation の権限も Event Function の既定のポリシーとは別のポリシーにする                   |
| 範囲外               | 既存の記事の Cloudinary の画像は移さない。blog-api が作る OGP 画像（Cloudinary の署名付き URL）も今回は触らない                                                                                                                                                                                    |

## 実装フェーズ

- [x] Phase A: blog-api の画像の同期（`apps/blog-api/api/src/image_sync.rs`、`infrastructure/src/images/`）
- [x] Phase B: CDK（画像のバケット、`/images/*`、Event Function の環境変数と権限、distribution ID の SSM パラメータ）
- [x] Phase C: shuntaka コマンドで `/images/*` を返す
- [ ] Phase D: dev にデプロイし、articles-v2 で置く・差し替える・消すを確かめる（同期、S3、CloudFront の無効化と設定は確認済み。dev の配信は Basic 認証の後ろにあり、HTTP での確認は未実施）
- [ ] Phase E: prd にリリースし、article リポジトリの README に書き方を足す（執筆スキルはこのブランチで更新済み）

## 作業ログ

### 2026-12-29

- 方針を決めて実装した。単体テストは同期の差分（追加・差し替え・削除・失敗のやり直し・サイズ超過）、メタデータの削除（JPEG / PNG / WebP）、CDK の `/images/*` とバケット、プレビューの `/images/*` の配信と差し替え
- CDK のテンプレートから依存関係のグラフを作り、参照の循環が無いことを確かめた（Event Function はバケットにだけ依存し、distribution には依存しない）
- 生成したテスト画像（GPS 入りの EXIF を足した JPEG、PNG、WebP）に `strip_metadata` をかけ、JPEG の GPS が消えること、3 枚とも画素が変わらないこと（ImageMagick の `compare -metric AE` が 0）を確かめた
- shuntaka コマンドで articles-v2 のテスト記事をプレビューし、3 枚が `/images/...?v=...` で表示されること、`notes.txt` と記事ディレクトリへの `..` は 404 になることを確かめた
- ブランチを `deploy.yaml` の手動実行で dev にデプロイした（成功）。バケット、`/dev/shuntaka/site/distribution-id`、Event Function の `IMAGES_DIR` / `IMAGES_BUCKET` / `SITE_DISTRIBUTION_ID_PARAMETER` ができたことを確かめた。同期前の `/images/...` は S3 の 403 で、CSP、`nosniff`、dev の `Cache-Control: private, no-store` が付いていた
- articles-v2 の main にテスト記事 `image-sync-test` と画像を push した。Event Function は 3 枚をアップロードし、`notes.txt` を飛ばし、`/images/image-sync-test/*` を無効化した
- その後 #970 と Release 2026.1228.5 の main が dev にデプロイされ、dev のスタックから画像のリソースが外れた。バケットは `RETAIN` なのでスタックの外に残った（テスト画像とマニフェストだけ）。ブランチを最新の main に rebase し、dev にデプロイし直すと新しいバケットができた。マージ前のブランチを dev で試すときは、main のデプロイで外れることに気を付ける
- 作り直したバケットで次の 3 回の push を確かめた（いずれも webhook は 5 件とも成功）
  - 本文だけを変えた push: マニフェストが無いので 3 枚をアップロードした。S3 の Content-Type と Cache-Control、マニフェストの blob SHA が git と一致すること、`photo.jpg` の EXIF が消えて画素が変わらないことを確かめた
  - `sky.png` を同じ名前で差し替え、`日本語の名前.webp` を消した push: `uploaded=[sky.png]`、`deleted=[日本語の名前.webp]`、`unchanged=1`。S3 の `sky.png` は新しい画像になり（古い版は非現行バージョンで残る）、webp は削除マーカーで読めなくなった。無効化 `/images/image-sync-test/*` は `Completed` になった
  - 画像を変えない push: `uploaded=[]`、`deleted=[]`、`unchanged=2`。無効化もマニフェストの書き換えも起きなかった
- CloudFront の設定を API で確かめた。`/images/*` は新しいバケットの OAC 付きオリジンを向き、GET / HEAD だけ、HTTPS へのリダイレクト、レスポンスヘッダーポリシー、dev の認証関数が付いている。バケットポリシーは CloudFront のサービスプリンシパルにこの distribution の `SourceArn` でだけ `s3:GetObject` を許す。認証なしの `/images/...` は 401
- dev の `/images/...` は Basic 認証の後ろにあるため、閲覧用の資格情報を使わない方針で HTTP では確かめていない。記事画面はユーザーがブラウザで確かめ、PNG と JPEG は表示された
- 画像を消した push の後、記事画面に消した WebP が壊れた画像で出て、再読み込みで直った。Next と CloudFront のページのキャッシュが古い HTML を先に返すためで、同期の不具合ではない（[調査メモ](../../97_survey/2026-12-29-article-page-stale-html/index.md)）
- Event Function に `BatchSpanProcessor.ExportError`（トレースの送信失敗）が出るが、このブランチの前（12/28 08:21）から、webhook の後に実行環境が再び起きたときに 1 回ずつ出ている。画像の同期とは関係しない

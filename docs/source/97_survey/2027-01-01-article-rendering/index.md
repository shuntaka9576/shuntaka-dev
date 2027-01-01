# 公開記事の表示と保存後のプレビューを速くするには

- 調査日 2027-01-01
- 対象 [shuntaka-dev の 883170d](https://github.com/shuntaka9576/shuntaka-dev/tree/883170d512717ec34bf2e8a44a4d5d5bc32996d0) の公開ブログと `shuntaka` CLI
- Rex で agy と Claude Code にそれぞれ案を聞き、現行コードと照合した。比較用に CLI の一時コピーだけを変更した

## 結論

**公開ブログでは、現在の先読みを維持する。** 本番で URL を直接開いたときの LCP は p50 で短文 80 ms、長文 140 ms。一覧で 500 ms マウスを乗せると 20 回ともクリック前に本文が届いた。すぐクリックすると本文の冒頭を含む応答が 2 本届くが、先読みを止めても表示時間は一貫して短くならなかった。

**プレビューは保存イベントをまとめる時間の短縮が第一候補。** 長文を保存してからブラウザの描画までの p50 は、一時コピーで待ち時間を 50 ms から 15 ms にすると 133.81 ms から 93.99 ms に縮んだ。連続保存時の安定性は別途確認する。

### agy と Claude Code の提案

| 提案元      | 公開ブログ                                                        | ローカルプレビュー                                                       |
| ----------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------ |
| 両者        | ビルド時に生成する記事を増やす。キャッシュ設定を見直す            | リンクカードの解析結果を保持する。保存時の一覧取得と本文の再描画を減らす |
| agy         | 詳細 API で生の Markdown を省く。目次とコピー用ボタンを事前に作る | 特に Git 履歴の再取得と Mermaid の再描画を減らす                         |
| Claude Code | マウスを乗せた記事の本文まで先読みする                            | 加工前の HTML を比較して変更のある部分を更新する                         |

保存イベントの待ち時間を変える案は、両者の提案に加えて今回試した。公開ブログは本番をブラウザから計測し、プレビューは手元の CLI で比較した。

## 公開ブログの実測

### URL を直接開いたとき

| 記事 | TTFB p50 | FCP p50 | LCP p50 / p95 | HTML の圧縮後サイズ p50 | CloudFront Hit |
| ---- | -------: | ------: | ------------: | ----------------------: | -------------: |
| 短文 |  38.4 ms |   80 ms |   80 / 140 ms |                 7,259 B |          10/10 |
| 長文 |  39.6 ms |  140 ms |  140 / 180 ms |               111,943 B |           8/10 |

最初のバイトが届くまでの時間（TTFB）の p50 は 1.2 ms 差だが、LCP は 60 ms 差だった。長文で CloudFront が Miss だった 2 回の TTFB は 77.9 ms と 82.1 ms、LCP は 176 ms と 180 ms。Hit の 8 回の LCP は 132〜140 ms だった。全試行で配信拠点は `NRT57-P10`。Next.js が API を待ったかはブラウザから特定できない。

### 一覧からクリックしたとき

**現行の先読みで本文まで届いていた。** 500 ms マウスを乗せてからクリックした 20 回すべてで、クリック前に本文の冒頭を含む RSC を受信した。前に候補に挙げた `Link prefetch={true}` への切り替えは見送る。

| 記事 | 操作                             | クリックから本文表示まで p50 / p95 | RSC 転送量 p50 | 本文冒頭を含む応答が 2 本あった回数 |
| ---- | -------------------------------- | ---------------------------------: | -------------: | ----------------------------------: |
| 短文 | 即クリック                       |                    76.0 / 369.0 ms |       14,507 B |                               10/10 |
| 短文 | 500 ms hover 後                  |                     59.4 / 65.5 ms |        5,481 B |                                0/10 |
| 短文 | hover イベントを止めて即クリック |                    73.0 / 394.2 ms |        9,028 B |                                0/10 |
| 長文 | 即クリック                       |                   111.1 / 134.3 ms |      161,588 B |                               10/10 |
| 長文 | 500 ms hover 後                  |                   106.7 / 116.1 ms |       54,090 B |                                0/10 |
| 長文 | hover イベントを止めて即クリック |                   128.0 / 418.2 ms |      107,502 B |                                0/10 |

`apps/web/src/components/ProgressLink.tsx` はマウスが乗ったときとタッチ開始時に `router.prefetch` を呼ぶ。マウスで即クリックした場合にも先読みが始まり、本文冒頭を含む応答が毎回 2 本（Hit と Miss が 1 本ずつ）届いた。応答のサイズは異なる。ここから API 呼び出しも 2 回あったとは判断できない。

対照実験ではブラウザ内で `mouseover` と `mouseenter` の伝播を止めた。即クリック時の RSC は 3 本から 1 本に減り、長文の転送量は p50 で 54,086 B 減った。一方で、長文の表示時間は p50 で 16.9 ms 延びた。短文は 3 ms 短かった。実行順やキャッシュ状態の影響もあり、先読みを止めると表示が速くなるとは言えない。**現状は先読みを維持する。** 転送量を減らす場合は、ポインターが短時間で通過したときだけ先読みを抑える案を試す。[画面内の全リンクを先読みしたときの負荷](../2026-07-02-next-viewport-prefetch-burst/index.md) も再発させない。

短文を即クリックして 369 ms かかった回は、本文冒頭を含む両方の応答がクリック後 44 ms までに届き、最初の段落を検出したのは 359 ms 後だった。遅かったのは受信後の区間。原因を絞るには、この遅延が出た回の Chrome の Performance トレースが必要になる。

### 計測条件と生データ

2027-01-01 の 08:20〜08:22（JST）に、[本番の一覧](https://shuntaka.dev/) と次の 2 記事を Chrome 159.0.8154.113（ヘッドレス、1440 × 900）で開いた。

- 短文は [映画館2026](https://shuntaka.dev/shuntaka/articles/20261123-poem)
- 長文は [TiDB のセマンティック検索の記事](https://shuntaka.dev/shuntaka/articles/20260716-selfhosted-tidb-vector-plamo-embedding-1b-hybrid-search)。プレビューの計測にもこの原稿を使った
- Apple M4 の Mac で CPU・回線の速度制限なし。Google タグマネージャー、Google Analytics、Clarity の通信は除外した。試行ごとにブラウザコンテキストを作り直した。事前に動作確認しており、CDN のキャッシュは消していない
- 各条件 10 回。直接表示、即クリック、hover 後のクリックは順番を入れ替えて実行し、イベントを止めた対照実験はその後に実行した。p50 は昇順の 5 番目、p95 は 10 番目（最大値）。少数の試行なので p95 は参考値
- 直接表示は Navigation Timing の `responseStart`、最初のコンテンツ描画（FCP）、最大要素の描画（LCP）を記録。本文を検出し、load イベントを確認してから 1.8 秒後に集計を打ち切った
- 一覧からは load 後 600 ms 待ち、対象リンクまでスクロールした。クリックイベントから `.article-content-wrapper .prose p` の最初の段落がレイアウトされ、2 回目の `requestAnimationFrame` が来るまでを表示時間の目安にした。これは LCP とは別の指標。500 ms の hover はクリック前なので含まない
- React Server Components（RSC）の応答に最初の段落の先頭 18 文字があったかを調べた。転送量は記事 URL の `_rsc` リクエストの `encodedBodySize` の合計。先読み分を含み、ヘッダー・JS・画像は除く。観測は上記の表示から 250 ms 後まで

{download}`本番の計測結果 <web.jsonl>` は 1 行 1 試行。時刻は UTC、時間は ms、サイズはバイト。`documentCache` は最初に開いた HTML のキャッシュ状態で、遷移時には一覧を指す。`rsc` の `start` と `end` はクリックを 0 とした時刻、`marker` は本文冒頭との一致を示す。

## 公開ブログの改善案

### URL を直接開いたときの API 転送量を減らす

`apps/blog-api/api/src/handler/webhooks.rs` で記事同期時に HTML を作る。詳細 API の `get_users_article` は保存済みの `content_html` を使い、NULL の旧記事だけ Markdown を変換する。通常の閲覧に対しては、Markdown 変換を速くしても効果は限られる。

`adapter/src/repository/users_articles.rs` の `find_published_by_user_name_and_slug` は DSQL から `a.content` と `a.content_html` の両方を読み、API は両方を JSON に入れる。`apps/web/src/app/[userName]/articles/[slug]/page.tsx` の本文表示は `contentHtml` しか使わず、`generateMetadata` にも生の Markdown は要らない。

上の長文記事の原稿で本文関連のフィールドだけを `serde_json` でシリアライズした。カードの参照先には小さいテスト用 HTML を使った。

| JSON に含めたフィールド    | 圧縮前のバイト数 |
| -------------------------- | ---------------: |
| `content` と `contentHtml` |          407,224 |
| `contentHtml` のみ         |          271,827 |
| 差                         |          135,397 |

削減できるのは **API → Next.js 間** のデータ。ブラウザが受け取るページ全体の削減量には換算できない。CloudFront や Next.js がキャッシュから返して API を待たない場合、初回表示への効果は期待しにくい。

1. Web 専用の取得方法を追加し、既存 API の既定レスポンスは維持する。専用の型を使い、HTML がある行は SQL でも Markdown の返却を省く。NULL の行は変換に必要な Markdown を残す
2. 長短の記事と HTML が NULL の記事で、現行との本文・OGP の一致と 404 の扱いを確認する
3. 同じ記事で CloudFront の Hit / Miss と Next.js が API の応答を待ったかを記録し、API のバイト数、TTFB（最初のバイトまで）、LCP（最大要素の描画まで）を比較する。HTML と RSC は [CloudFront のキャッシュキー](https://github.com/shuntaka9576/shuntaka-dev/blob/883170d512717ec34bf2e8a44a4d5d5bc32996d0/iac/aws/lib/api/site-construct.ts#L99-L118) が異なるため分けて集計する

`generateStaticParams` がビルドするのは最新 1 件。事前生成の対象を増やす案は、初回生成が遅い記事の割合を確かめてから判断する。[画像削除後も以前の HTML が返った事例](../2026-12-29-article-page-stale-html/index.md) があるため、キャッシュの有効期間を延ばす案は保留する。

### 長文の目次とコピーボタン

`TableOfContents.tsx` はブラウザで本文の見出しを走査してツリーを作る。`ArticleContent.tsx` は全 `pre` のテキストを読み、コピーボタンの `data-code` に複製する。見出しとコードが多い記事でこの処理が長ければ、目次の項目を変換時に抽出し、コピー対象はクリックしたときに読む。ボタンまで事前生成すると配信 HTML が増えるため、まずクリック時の読み取りだけを試す。

ブラウザの Performance で本文表示直後のメインスレッドの処理時間と転送量を比べる。旧記事の見出し ID、日本語のアンカー、ファイル名付きコード、図のソースのコピーも確認する。

## ローカルプレビュー

### 保存からブラウザの描画まで

| 保存イベントをまとめる時間 |       p50 |       p95 |
| -------------------------- | --------: | --------: |
| 50 ms（現行）              | 133.81 ms | 136.02 ms |
| 15 ms（比較用）            |  93.99 ms |  97.66 ms |

同じ長文のコピーを 1 件だけ置き、Chrome でプレビューを開いてから上書き保存を繰り返した。書き込み直前から、iframe の本文 DOM に今回の文字列が入り、2 回目の `requestAnimationFrame` を経て Playwright に制御が戻るまでを測った。実際に画面に映る時刻の近似で、ブラウザとの通信時間も含む。外部通信は遮断し、リンクカード 4 件には固定の HTML を返した。全記事がある作業環境での一覧更新や、外部の図・画像の読み込み完了までは評価していない。

p50 は **39.82 ms 短縮**した。待ち時間の設定差は 35 ms で、描画フレームのタイミングなどでも値は変わる。下の WebSocket だけの計測とは別に実行したため、両者の差をブラウザだけの処理時間としては扱えない。{download}`各回の記録 <preview.jsonl>` の 1 行目が 50 ms、2 行目が 15 ms。

### 保存から WebSocket 受信まで

`tools/shuntaka-cli/src/watch.rs` の `spawn` は、最初のイベントから 50 ms 分の変更をまとめて `dispatch` する。1 回の保存で作成・書き込み・リネームなど複数の通知が来るため。続いて `src/lib.rs` の `render_loop` がファイルを読み、本文を変換し、画像 URL に更新時刻を付けて WebSocket に送る。

一時ディレクトリにコピーした記事の末尾に毎回異なる文字列を付け、書き込み開始からその文字列が含まれるメッセージの受信までを測った。外部 URL には固定のテスト用 HTML を返した。ブラウザでの DOM 更新、図の描画、サイドバーの再取得は含まない。

| 保存イベントをまとめる時間 |       p50 |       p95 |
| -------------------------- | --------: | --------: |
| 50 ms（現行）              | 107.15 ms | 110.22 ms |
| 15 ms（比較用）            |  72.15 ms |  76.17 ms |

上の比較は単発の上書き。15 ms 版では一時ファイルをリネームする保存も試し、p50 は 72.55 ms、p95 は 76.95 ms だった。既存テスト 32 件も通った。いずれの計測も前の受信から 150 ms 空けている。採用前に短い間隔の連続保存や同名画像の差し替えを試し、途中の本文が表示されないか、最後の保存が反映されるか、描画回数が増えないかを確認する。

### リンクカードの解析結果を再利用する

[前回の調査](../2026-12-28-shuntaka-preview-cli/index.md) で、URL の取得はバックグラウンドに移した。`src/render.rs` の `ResourceCache` に残るのは取得先の HTML 全文。保存のたびに文字列を複製し、`apps/blog-api/markdown/src/lib.rs` の `process_link_cards` → `parse_ogp` で再解析する。

同じ記事をメモリ上で繰り返し `render::render` に渡し、4 件のリンク先の HTML だけを変えた。小・大の出力 HTML が完全一致することも確認した。

| 4 件のリンク先                                         |      p50 |      p95 |
| ------------------------------------------------------ | -------: | -------: |
| 未取得（通常のリンク）                                 | 12.58 ms | 13.09 ms |
| 小（タイトルだけの OGP、空の body）                    | 12.61 ms | 13.00 ms |
| 大（小の body に各 4,000 個の `<p>sample</p>` を追加） | 16.13 ms | 16.50 ms |

この条件では、カードの見た目が同じでも p50 が 3.52 ms 増えた。取得済みのページが大きい記事では、URL ごとに解析済みの OGP 情報を持たせる。GitHub のコード埋め込みには元のテキストが必要なのでキャッシュを分ける。再取得時は解析結果も更新する。

この表は同一スレッドで連続実行した変換単体の値。保存時はファイル監視やワーカースレッドへの移動があり、変換時間自体も変動する。上の保存時間からこの表の値を引いて他の処理時間を推定することはできない。

### 受信後の再描画を減らす

`static/client.js` の `applyHtml` は iframe の本文全体を `innerHTML` で置き換え、目次と Mermaid を作り直す。まず同じ記事でタイトルだけ変わった場合に本文更新を省く。比較には前回受信した HTML を使い、画像 URL の更新時刻も含める。iframe の再読み込み時は必ず反映する。

保存時は別途 `articles` 通知でサイドバーも更新する。`src/articles.rs` の `list_articles` は Git の履歴と全記事を読み直す。本文送信とは別に走るため、一覧の処理時間を本文の待ち時間に足さない。WebSocket 受信から次の描画までをブラウザの Performance で調べ、本文だけの編集でも一覧が負荷になる場合は変更ファイルだけ更新する。

## 再現方法

### Chrome の計測

Chrome と Node.js を使う。リポジトリ直下から {download}`公開ブログ用 <measure-web.mjs>` と {download}`プレビュー用 <measure-preview.mjs>` を一時ディレクトリにコピーする。`measure-web.mjs` は本番にアクセスする。引数の 10 は条件ごとの試行回数。

```bash
bench=$(mktemp -d)
cp docs/source/97_survey/2027-01-01-article-rendering/measure-*.mjs "$bench/"
npm install --prefix "$bench" --ignore-scripts --no-audit --no-fund playwright-core@1.58.2
node "$bench/measure-web.mjs" 10 > "$bench/web.jsonl"
node "$bench/measure-web.mjs" 10 --no-hover >> "$bench/web.jsonl"
```

### プレビューと Markdown 変換

Apple M4、macOS、Rust 1.97.1 の release ビルド。プレビューと変換は各条件で 3 回の予備実行後に 30 回計測し、昇順の 15 番目と 29 番目を p50・p95 とした。変換単体の表は現行版の実行結果。記事は [article の 89bef1f](https://github.com/shuntaka9576/article/tree/89bef1f834bf2173ed1b85a6b17c819ff16185e0) で、frontmatter を除いた本文は 133,205 バイト。

リポジトリ直下で実行する。隣に `article` のチェックアウトがあり、`bun install` 済みの環境を想定する。{download}`計測コード <measure.rs>` は一時コピーの Cargo example としてビルドする。

```bash
set -e
work=$(mktemp -d)
cli="$work/tools/shuntaka-cli"
mkdir -p "$cli/examples"
mkdir -p "$work/apps/blog-api"
ln -s "$PWD/apps/web" "$work/apps/web"
cp -R apps/blog-api/markdown "$work/apps/blog-api/"
ln -s "$PWD/bun.lock" "$work/bun.lock"
cp -R tools/shuntaka-cli/{Cargo.toml,Cargo.lock,build.rs,src,static,scripts,tests} "$cli/"
cp docs/source/97_survey/2027-01-01-article-rendering/measure.rs "$cli/examples/"

article=../article/shuntaka-dev/articles/20260716-selfhosted-tidb-vector-plamo-embedding-1b-hybrid-search.md
cargo run --release --locked --manifest-path "$cli/Cargo.toml" --example measure -- "$article"
cargo run --release --locked --manifest-path "$cli/Cargo.toml" --example measure -- "$article" --browser "$bench/measure-preview.mjs" > "$bench/preview.jsonl"
sed -i.bak 's/from_millis(50)/from_millis(15)/' "$cli/src/watch.rs"
cargo run --release --locked --manifest-path "$cli/Cargo.toml" --example measure -- "$article"
cargo run --release --locked --manifest-path "$cli/Cargo.toml" --example measure -- "$article" --rename
cargo run --release --locked --manifest-path "$cli/Cargo.toml" --example measure -- "$article" --browser "$bench/measure-preview.mjs" >> "$bench/preview.jsonl"
cargo test --release --locked --manifest-path "$cli/Cargo.toml" --tests
```

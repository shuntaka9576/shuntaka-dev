---
name: shuntaka-markdown
description: shuntaka.dev の記事を執筆・編集・レビューするときや、article リポジトリの shuntaka-dev/articles/*.md で独自 Markdown 記法、frontmatter、OGP、X のカード、shuntaka コマンドによるプレビューを扱うときに使う。Zenn と DevelopersIO の原稿には適用しない。
---

# shuntaka.dev の記事を書く

## 原稿と公開状態

- 原稿は `shuntaka9576/article` の `shuntaka-dev/articles/<slug>.md` 直下。チェックアウトを探すには `ghq list -p | grep '/shuntaka9576/article$'` を使える。サブディレクトリは同期対象外。
- 拡張子を除いたファイル名が公開 URL の slug になる。既存記事の改題時もファイル名を保つ。新規は近い記事の命名やタグに合わせ、既存ファイルと重複しない名前を選ぶ。
- 公開の指定がない新規記事は下書きにする。既存記事は依頼の対象外の設定や文体を維持する。`article` の `master` への push で webhook が同期する。執筆・プレビューの依頼だけで push しない。
- 画像は `shuntaka-dev/images/<slug>/<ファイル名>` に置き、本文では `![代替テキスト](/images/<slug>/<ファイル名>)` と書く。この `/images/...` がそのまま `https://shuntaka.dev/images/...` の公開 URL になる。push すると webhook が記事より先に画像を公開し、git から消した画像は公開からも消える。
- 置ける画像は png、jpg / jpeg、gif、webp、avif、svg で、1 枚 10 MiB まで。公開時に EXIF の位置情報は消えるが、画質は変えないので、大きな写真はコミットの前に縮小・圧縮する。
- 画像は記事の `publish` に関係なく、push した時点で公開 URL から取れる。下書きの記事の画像も見られてよいものだけを push する。

## 原稿の例

```markdown
---
title: 'Rustで記事をプレビューする 🍵'
description: '保存するたびに本文の表示を更新する仕組みを紹介します。'
publish: false
tags:
  - 'tech/開発環境'
---

## 保存後に表示を更新する

ファイルの変更を検知したら、本文をもう一度HTMLに変換します。
```

- 先頭の YAML を `---` で囲む。`title` は必須。本文は通常 `##` から始め、記事名を繰り返さない。
- `publish` は真偽値で、省略時は `false`。Zenn の `published` は効かない。旧 `type` は不要。
- `tags` は文字列の配列。スラッシュ区切りで最大3階層。各階層は前後の空白を除いて小文字化され、重複は統合される。省略時は空配列になるため、既存のタグを落とさない。

## OGP と X のカード

| 希望               | frontmatter                        | 画像                                                         |
| ------------------ | ---------------------------------- | ------------------------------------------------------------ |
| 通常の大きいカード | `small_ogp` を省略、または `false` | 記事名入りの自動生成画像                                     |
| 小さいカード       | `small_ogp: true`                  | サイト共通の正方形画像                                       |
| 指定した画像       | `thumbnail: "/images/<slug>/…"`    | どちらのサイズでも指定画像が優先され、記事冒頭にも表示される |

`thumbnail` には記事リポジトリの画像のパスのほか、`https://…` の URL も書ける。`misc` タグも既定は大きいカード。自動生成に戻す場合は `thumbnail` を外す。小さくしたいだけなら `small_ogp` だけを変える。真偽値は引用符で囲まない。

C3 の自動生成画像は 1200×630。右下のお茶とサイト名は台紙に含まれる。記事名は中央で最大3行に自動改行し、全角約60文字を超えると画像内だけ末尾を省略する。改行用の HTML をタイトルに入れない。絵文字はタイトルに直接書く。先頭・文中・末尾に使え、国旗や肌色付きの組み合わせも1個として画像内では最大8個まで。元の `og:title` は維持される。絵文字ごとのアップロードは不要。

## 本文の記法

補足・注意は `:::message`、折りたたみは `:::details 見出し`。行頭から始め、閉じる行は開始と同じ数のコロンだけにする。入れ子は外側のコロンを増やす。補足枠の色を指定するときは `info`、`success`、`warning`、`error` を使う。会話の吹き出し専用の記法はない。

```markdown
::::details 実行前の確認

:::message warning
作業中のファイルを保存してください。
:::

確認が終わったらコマンドを実行します。
::::
```

コードは言語の後ろに `:` とファイル名を続けると見出しが付く。図は言語名を `mermaid` にする。

````markdown
```json:settings.json
{
  "preview": true
}
```

```mermaid
flowchart LR
  A[保存] --> B[本文を更新]
```
````

- HTML と CSS で図を描く場合は言語名を `html-embed` にしてフェンスを閉じる。通常の `html` はソース表示になる。1ブロックは変換後も UTF-8 で 50 KiB までで、高さが 500px を超えると内側でスクロールする。JavaScript、外部 CSS、外部フォント、リンク遷移は使えない。チェックボックスやラジオボタンと CSS で表示を切り替えられる。実例は `shuntaka-dev` の `apps/blog-api/markdown/examples/html-embed.md` にある。
- 脚注は本文に `[^note]`、別の段落に `[^note]: 補足文`。数式は文中で `$x^2$`、別行で `$$` を前後の行に置く。表、取り消し線、タスクリストも使える。
- 通常のリンクは `[表示名](URL)`、画像は `![代替テキスト](/images/<slug>/<ファイル名>)`。外部の画像は公開時に読める URL を使う。URL だけを独立した行に置くとリンクカードの取得対象になる。
- X は `https://x.com/<user>/status/<数値ID>`、GitHub のコードは `https://github.com/<owner>/<repo>/blob/<commit>/<path>#L10-L20` を単独行に置く。コードの参照先を固定する場合はコミット SHA を使う。
- Speaker Deck は `@[sd](スライドID,開始ページ,560/315,1.78)`。先頭からなら開始ページを空にしてカンマを2つ続ける。Zenn の埋め込み記法をそのまま移さない。

## 確認

`article` のルートで対象ファイルを指定して実行する。自動でブラウザを開く場合は `--no-open` を外す。

```sh
shuntaka --no-open shuntaka-dev/articles/20261219-tmux-to-rex.md
```

実際のファイル名に置き換え、出力されたローカル URL で確認する。保存時に再描画される。`shuntaka-dev/images/` の画像も公開時と同じ `/images/...` で表示され、同じ名前で差し替えると表示も変わる。公開されない拡張子は表示されない。PC と mobile で見出し、コード、図、補足枠を確認する。X の投稿はプレースホルダー表示。CLI は本文用で、frontmatter の妥当性や OGP の完成画像は別途確認する。実際の配信結果が必要なときは、対象環境の公開ページの `twitter:card` と `og:image` を確認する。未公開の記事を確認目的で公開しない。

仕様差が疑われる場合は `shuntaka9576/shuntaka-dev` の `apps/blog-api/kernel/src/model/frontmatter.rs`、`apps/blog-api/markdown/src/lib.rs`、`apps/blog-api/infrastructure/src/cloudinary/`、`apps/blog-api/api/src/image_sync.rs`、`apps/web/src/app/[userName]/articles/[slug]/page.tsx` を該当箇所だけ確認する。

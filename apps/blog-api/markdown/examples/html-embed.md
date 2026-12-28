# HTML と CSS で図を描く

`html-embed` のコードブロックが図になります。下の「変換の詳細を表示」を押すと、CSS の `:checked` で説明が開きます。

```html-embed
<style>
  body { margin: 0; padding: 16px; line-height: 1.6; }
  .flow { display: flex; align-items: center; justify-content: center; gap: 8px; margin: 0 0 16px; }
  .step { border: 1px solid; border-radius: 8px; padding: 8px; }
  .step:nth-child(3) { border-color: #e4007f; }
  label { cursor: pointer; }
  #more:not(:checked) ~ p { display: none; }
  @media (max-width: 380px) {
    .flow { flex-direction: column; gap: 0; }
    .step { padding: 2px 8px; }
    .arrow { transform: rotate(90deg); }
  }
</style>
<div class="flow">
  <span class="step">Markdown</span>
  <span class="arrow">→</span>
  <span class="step">Rust</span>
  <span class="arrow">→</span>
  <span class="step">HTML</span>
</div>
<input type="checkbox" id="more">
<label for="more">変換の詳細を表示</label>
<p>Rust が図を独立した iframe に入れるので、図の CSS は記事本文に影響しません。</p>
```

## 書くときの注意

- 通常の `html` はコードとして表示されます。図には閉じフェンスまで含めて `html-embed` を使います。
- 1 ブロックの上限は UTF-8 で 50 KiB です。変換時に閉じタグなどを補った後も上限を適用します。
- JavaScript、リンク遷移、フォーム、文字入力、外部 CSS と外部フォントは使えません。チェックボックスとラジオボタンは使えます。
- 画像には HTTPS と `data:` が使えます。HTTPS の画像は読者のブラウザが取得します。
- 図の高さは内容に応じて最大 500px まで変わります。超えた部分は内側でスクロールできます。ダークモードでは `[data-theme="dark"]` が使えます。

## Zenn との違い

[Zenn の記法](https://zenn.dev/zenn/articles/markdown-guide)に合わせています。
[Zenn Editor の変換処理](https://github.com/zenn-dev/zenn-editor/blob/3bb8e753a07eeccf888c5a6b00ddf1a2e8409df7/packages/zenn-markdown-html/src/utils/html-embed.ts)では、処理した HTML を[専用サーバーの iframe](https://github.com/zenn-dev/zenn-editor/blob/3bb8e753a07eeccf888c5a6b00ddf1a2e8409df7/packages/zenn-markdown-html/src/utils/embed-helper.ts)に渡します。
この試作は HTML を `srcdoc` に格納し、`sandbox` と CSP を併用します。テーマ同期と高さ通知のための固定スクリプトだけをハッシュで許可します。隔離の対象は図の中身だけです。記事全体は従来どおり信頼できる投稿者が書く前提です。

# shuntaka-preview.nvim が重い原因と、Rust 製 CLI への置き換え

- 調査日: 2026-12-28
- 対象: `tools/shuntaka-preview.nvim`（Neovim → Bun サーバー → ブラウザ）、`packages/markdown-wasm`
- きっかけ: プレビューの反映が遅く、編集がすぐ反映されないことが多い
- ステータス: 完了（`tools/shuntaka-cli` の `shuntaka` コマンドに置き換えた）

## 結論

- 遅さの原因は 3 つ。wasm 版の変換を 1 回の更新で 2 回走らせていること、新しいリンクカード URL の取得が終わるまで描画全体が止まること、打鍵ごとに HTML を丸ごと差し替えていること
- markdown crate をネイティブのまま呼ぶ Rust 製の CLI に置き換えた。同じ記事・同じ取得済みリソースで、1 回の描画は wasm 版の 91〜144ms から 45〜51ms になった。初回は 430ms から 29ms
- 未取得の URL は元の URL のまま描画し、裏で取得できたら描画し直す。描画がネットワークを待つことはなくなった
- 反映はファイルの保存時だけにした（エディタに依存しない）。Neovim プラグインは削除し、カーソル位置のスクロール同期と、記事クリック時の `:edit` はなくなった

## 旧構成の処理の流れ

1. Neovim が `TextChanged` / `TextChangedI` を 150ms デバウンスし、バッファ全文を JSON にして Bun サーバーの stdin に送る
2. Bun サーバーが wasm の `collectResourceUrls` を呼ぶ。この関数は URL を集めるために、記録だけする fetcher で変換を丸ごと 1 回走らせる
3. 集めた URL のうち未取得のものを fetch し、終わるまで待つ（5 秒タイムアウト）。変換は単一フライトなので、その間の更新はすべて待たされる
4. `convertMarkdownWithResources` でもう一度変換を丸ごと走らせる
5. 約 210KB の HTML を WebSocket で送り、ブラウザが `innerHTML` を差し替えて目次と Mermaid を作り直す

URL を入力している間は、打鍵ごとに別の URL（`https://e`、`https://ex`、…）になる。取得はどれも失敗するが、それぞれ最大 5 秒待つため、反映が止まったように見える。

## 計測

対象は 1,693 行・コードブロック 53 個・リンクカード 4 件の記事（`20260716-selfhosted-tidb-vector-plamo-embedding-1b-hybrid-search.md`）。Apple Silicon の Mac で計測した。

| 条件                               | wasm 版（Bun）  | ネイティブ版（shuntaka） |
| ---------------------------------- | --------------- | ------------------------ |
| 初回                               | 430ms（取得後） | 29ms（取得前）           |
| 定常・リンクカード未取得           | 約 70ms         | 19〜29ms                 |
| 定常・リンクカード取得済み（4 件） | 91〜144ms       | 45〜51ms                 |

- wasm 版は `collectResourceUrls` + `convertMarkdownWithResources` の合計。リソースなしで計ると初回は約 900ms（wasm の fancy-regex 版 syntect の初期化）
- ネイティブ版は CLI が出す `rendered ... in Xms`（ファイルの読み込みを含む）。取得済みのときに遅くなるのは、crate がリンクカードのページ全体を毎回 HTML としてパースしているため。本番と同じ処理なので CLI 側では手を入れていない

wasm 版の計測

```bash
bun -e '
import { loadWasm, fetchResources } from "./packages/markdown-wasm/src/index.ts";
const raw = await Bun.file(process.argv[1]).text();
const md = raw.replace(/^---[\s\S]*?\n---/, "").trimStart();
const w = await loadWasm();
const res = await fetchResources(w.collectResourceUrls(md));
for (let i = 0; i < 8; i++) {
  const t = performance.now();
  w.collectResourceUrls(md);
  w.convertMarkdownWithResources(md, res);
  console.log((performance.now() - t).toFixed(1), "ms");
}' path/to/article.md
```

ネイティブ版の計測（記事のコピーに追記して保存を繰り返し、標準エラーの描画時間を読む）

```bash
cargo build --release --manifest-path tools/shuntaka-cli/Cargo.toml
tools/shuntaka-cli/target/release/shuntaka path/to/copy/article.md --no-open --port 47821
for i in 1 2 3 4 5; do printf '\nedit %s\n' $i >> path/to/copy/article.md; sleep 0.6; done
```

## 実装言語の比較

本番と同じ HTML を出せるのは `apps/blog-api/markdown` crate（Rust）だけで、これが言語選びの前提になる。

| 案     | 変換                                                                                                                                          | 判断   |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Rust   | crate をネイティブのまま 1 パスで呼べる。syntect も onig 版                                                                                   | 採用   |
| Bun/TS | 既存の `src/` を流用できるが、変換は wasm の 2 パスのまま                                                                                     | 不採用 |
| Go     | wazero で wasm を動かす（wasm-bindgen の JS グルーは使えないので ABI を作り直す。速度も wasm のまま）か、別実装で再現する（本番と一致しない） | 不採用 |

導入のしやすさは差がない。どの言語でもリリースにビルド済みのバイナリを添付すれば、dotfiles は nvfetcher で取れる。

## 置き換え後の構成

- `tools/shuntaka-cli` は独立した Cargo ワークスペース。ルートに入れると blog-api の CI・Lambda ビルドに影響し、`Cargo.lock` も aws-sdk などワークスペース全体の依存と混ざるため
- ブラウザ用のファイル（`static/`、`globals.css`、型を消した `mermaid-renderer.ts`）はバイナリに埋め込む。dotfiles で入れたマシンにチェックアウトは要らない
- 配布はビルド済みバイナリ。リリースのたびに tagpr ワークフローが macOS (arm64) 向けにビルドして GitHub Release に添付し、dotfiles は nvfetcher で取る。dotfiles 側でソースからビルドすると、src がリポジトリ全体なので CLI に関係ないリリースでもビルドし直しになる（この Mac でクリーンビルドに 37 秒、CPU 時間の合計は 268 秒）
- 記事ディレクトリを notify で監視する。リネームで保存するエディタに対応するため、ファイルではなくディレクトリを見る
- `mermaid-renderer.ts` の型の除去は oxc で build.rs から行う（旧構成の `Bun.Transpiler` の代わり）。oxc 0.159 以降は rustc 1.98 が必要なので、リポジトリの toolchain（1.97.1）に合わせて 0.158 にした

## 未検証 / TODO

- [ ] `tools/content-html-backfill` もネイティブの Rust に移せば、`packages/markdown-wasm`（コミット済み `pkg/`、wasm-pack のビルド、CI の `.pkg-fresh` テスト）を丸ごと消せる
- [ ] リリースにバイナリが添付されることの確認と、dotfiles の nvfetcher での取り込み（このリポジトリのリリース後）

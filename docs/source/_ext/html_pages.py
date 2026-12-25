"""HTML で直接書いた文書を Sphinx のサイトに載せる拡張。

Sphinx は .md / .rst しか出力しないので、次の 3 つを足す。

- source 配下の `*.html` と、同じディレクトリにある画像・CSS・JS を、ビルド先の同じ相対パスにコピーする。
  `_` で始まるディレクトリ（`_static`、`_templates`、`_ext`）は対象外
- `{html-page}` ディレクティブで、その HTML を iframe で埋め込む。`:height:` を省くと中身の高さに合わせて伸ばす
- コピーした HTML の相対リンク（a / link / img / script / iframe）の行き先がビルド先に無ければ警告する

共通の見た目と部品（文書の CSS、ER 図）は `_static/htmldoc/` に置く。
"""

from __future__ import annotations

import shutil
from html import escape
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urlsplit

from docutils import nodes
from docutils.parsers.rst import directives
from sphinx.application import Sphinx
from sphinx.util import logging
from sphinx.util.docutils import SphinxDirective

logger = logging.getLogger(__name__)

# HTML ページと一緒にコピーするファイル。.md / .rst は Sphinx が出力する
COPY_SUFFIXES = {
    ".html",
    ".css",
    ".js",
    ".mjs",
    ".json",
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".svg",
    ".webp",
}
SOURCE_SUFFIXES = {".md", ".rst"}
LINK_ATTRS = {
    "a": "href",
    "link": "href",
    "img": "src",
    "script": "src",
    "iframe": "src",
    "source": "src",
}


def _is_skipped(rel: Path) -> bool:
    return any(part.startswith(("_", ".")) for part in rel.parts[:-1])


def _html_pages(srcdir: Path) -> list[Path]:
    pages = []
    for path in sorted(srcdir.rglob("*.html")):
        rel = path.relative_to(srcdir)
        if _is_skipped(rel):
            continue
        if any(path.with_suffix(suffix).exists() for suffix in SOURCE_SUFFIXES):
            # index.md と index.html が並ぶと、Sphinx の出力を上書きしてしまう
            logger.warning(
                "html-page: %s は同名の .md / .rst の出力とぶつかるのでコピーしない",
                rel,
                location=str(path),
            )
            continue
        pages.append(path)
    return pages


class HtmlPage(SphinxDirective):
    """HTML ページを iframe で埋め込む。

    ```{html-page} plan.html
    :title: 次期構成
    :height: 80vh
    ```
    """

    required_arguments = 1
    option_spec = {
        "title": directives.unchanged,
        "height": directives.unchanged,
    }

    def run(self) -> list[nodes.Node]:
        target = self.arguments[0]
        docdir = Path(self.env.doc2path(self.env.docname)).parent
        path = (docdir / target).resolve()
        if path.is_file():
            # HTML を直したら、埋め込んだ側のページも作り直す
            self.env.note_dependency(str(path))
        else:
            logger.warning(
                "html-page: %s が見つからない", target, location=self.get_location()
            )

        src = escape(target, quote=True)
        title = escape(self.options.get("title", target), quote=True)
        height = self.options.get("height")
        sizing = (
            f' style="height: {escape(height, quote=True)}"'
            if height
            else " data-autoheight"
        )
        html = (
            '<div class="html-page">'
            f'<p class="html-page-open"><a href="{src}" target="_blank" rel="noopener">'
            "別のタブで全画面表示</a></p>"
            f'<iframe class="html-page-frame" src="{src}" title="{title}"{sizing}></iframe>'
            "</div>"
        )
        return [nodes.raw("", html, format="html")]


class _LinkCollector(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.links: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        name = LINK_ATTRS.get(tag)
        if not name:
            return
        for key, value in attrs:
            if key == name and value:
                self.links.append(value)


def _check_links(outfile: Path, outdir: Path, source: Path) -> None:
    collector = _LinkCollector()
    collector.feed(outfile.read_text(encoding="utf-8"))
    for link in collector.links:
        parts = urlsplit(link)
        if parts.scheme or parts.netloc or not parts.path:
            continue  # 外部 URL、ページ内のアンカー
        target = (outfile.parent / unquote(parts.path)).resolve()
        if parts.path.endswith("/"):
            target = target / "index.html"
        if not target.is_relative_to(outdir.resolve()) or not target.exists():
            logger.warning("html-page: リンク切れ %s", link, location=str(source))


def _copy_pages(app: Sphinx, exception: Exception | None) -> None:
    if exception or app.builder.format != "html":
        return
    srcdir = Path(app.srcdir)
    outdir = Path(app.outdir)
    pages = _html_pages(srcdir)
    for directory in sorted({page.parent for page in pages}):
        dest = outdir / directory.relative_to(srcdir)
        dest.mkdir(parents=True, exist_ok=True)
        for file in sorted(directory.iterdir()):
            if not file.is_file() or file.suffix.lower() not in COPY_SUFFIXES:
                continue
            if file.suffix == ".html" and file not in pages:
                continue
            shutil.copy2(file, dest / file.name)
    for page in pages:
        _check_links(outdir / page.relative_to(srcdir), outdir, page)
    if pages:
        logger.info("html-page: %d 件の HTML ページをコピーした", len(pages))


def setup(app: Sphinx) -> dict[str, object]:
    app.add_directive("html-page", HtmlPage)
    app.add_css_file("html-page.css")
    app.add_js_file("html-page.js", defer="defer")
    app.connect("build-finished", _copy_pages)
    return {"version": "1", "parallel_read_safe": True, "parallel_write_safe": True}

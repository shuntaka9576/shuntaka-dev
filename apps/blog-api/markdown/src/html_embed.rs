//! `html-embed` の図を記事の DOM と分離する。通常の Markdown 本文のサニタイズは行わない。
use super::{MarkdownConverter, html_escape};
use base64::{Engine, engine::general_purpose::STANDARD};
use comrak::{Arena, nodes::NodeValue, parse_document};
use regex::Regex;
use scraper::{Html, Node};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

const MAX_BYTES: usize = 50 * 1024;
const TOO_LARGE: &str = "<p>HTML の埋め込みは 50 KB 以内にしてください。</p>";

/// URL 取得や独自記法の置換より先に、対象のフェンスだけを HTML コメントに退避する。
/// 引用・リスト・より長いフェンス内の記法例の判定は comrak に任せる。
pub(super) fn convert(markdown: &str, convert_body: impl FnOnce(&str) -> String) -> String {
    if !markdown.contains("html-embed") {
        return convert_body(markdown);
    }

    // comrak は単独の CR も改行として数えるので、行番号と置換範囲を揃える。
    let normalized;
    let markdown = if markdown.contains('\r') {
        normalized = markdown.replace("\r\n", "\n").replace('\r', "\n");
        &normalized
    } else {
        markdown
    };

    // 本文に同じコメントが書かれていても置換しない。
    static PLACEHOLDER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"<!-- html-embed:[0-9]+ -->").unwrap());
    let reserved: HashSet<_> = PLACEHOLDER
        .find_iter(markdown)
        .map(|m| m.as_str())
        .collect();
    let mut markers = (0..)
        .map(|id| format!("<!-- html-embed:{id} -->"))
        .filter(|marker| !reserved.contains(marker.as_str()));

    let arena = Arena::new();
    let root = parse_document(&arena, markdown, &MarkdownConverter::options());
    let mut blocks = HashMap::new();
    let mut frames = HashMap::new();
    for node in root.descendants() {
        let ast = node.data();
        if let NodeValue::CodeBlock(block) = &ast.value
            && block.fenced
            && block.closed
            && block.info == "html-embed"
        {
            let pos = ast.sourcepos;
            let marker = markers.next().unwrap();
            blocks.insert(
                pos.start.line,
                (pos.end.line, block.fence_char, marker.clone()),
            );
            frames.insert(marker, render(&block.literal));
        }
    }
    if blocks.is_empty() {
        return convert_body(markdown);
    }

    let mut body = String::new();
    let mut skip_until = 0;
    for (i, line) in markdown.split_inclusive('\n').enumerate() {
        let number = i + 1;
        if number <= skip_until {
            continue;
        }
        if let Some((end, fence, marker)) = blocks.get(&number) {
            let indent = line.split(char::from(*fence)).next().unwrap_or_default();
            body.push_str(&format!("{indent}{marker}\n"));
            skip_until = *end;
        } else {
            body.push_str(line);
        }
    }

    let html = convert_body(&body);
    PLACEHOLDER
        .replace_all(&html, |caps: &regex::Captures| {
            frames
                .get(&caps[0])
                .cloned()
                .unwrap_or_else(|| caps[0].to_owned())
        })
        .into_owned()
}

// 著者が書いた JS は許可しない。テーマ・寸法通知の固定スクリプトだけを CSP で許可する。
// sandbox の allow-same-origin は付けず、親の DOM とストレージを分離する。
// スクリプトも content_html に保存される。通信形式の変更時は旧形式も受け付けるか、
// 対象記事を content-html-backfill で再生成してから旧形式のサポートを外す。
static FRAME_HEAD: LazyLock<String> = LazyLock::new(|| {
    let script = include_str!("html-embed.js").replace("\r\n", "\n");
    let hash = STANDARD.encode(Sha256::digest(script.as_bytes()));
    format!(
        r#"<!doctype html><html lang="ja"><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-{hash}'; style-src 'unsafe-inline'; img-src https: data:; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<style>:root{{color-scheme:light dark}}body{{margin:0;display:flow-root;font-family:system-ui,sans-serif}}</style>
<script>{script}</script></head><body>"#
    )
});

fn render(source: &str) -> String {
    let mut content = source.trim();
    let mut buffer;
    // ブラウザでの再解析で木が変わる場合を考慮し、出力が安定するまで検査する。
    for _ in 0..5 {
        if content.len() > MAX_BYTES {
            return TOO_LARGE.to_owned();
        }
        let cleaned = clean(content);
        if cleaned == content {
            let doc = format!("{}{cleaned}", FRAME_HEAD.as_str());
            return format!(
                r#"<iframe class="html-embed" title="HTML と CSS による図" loading="lazy" sandbox="allow-scripts" referrerpolicy="no-referrer" style="display:block;width:100%;height:300px;max-height:500px;border:0" srcdoc="{}"></iframe>"#,
                html_escape(&doc)
            );
        }
        buffer = cleaned;
        content = &buffer;
    }
    "<p>HTML の埋め込みを変換できませんでした。</p>".to_owned()
}

fn clean(source: &str) -> String {
    let mut fragment = Html::parse_fragment(source);
    let ids: Vec<_> = fragment
        .tree
        .nodes()
        .filter(|n| n.value().is_element())
        .map(|n| n.id())
        .collect();
    for id in ids {
        let mut node = fragment.tree.get_mut(id).unwrap();
        let Node::Element(element) = node.value() else {
            continue;
        };
        let discard = match element.name() {
            "input" => {
                element.name.ns.as_ref() != "http://www.w3.org/1999/xhtml"
                    || !element.attr("type").is_some_and(|ty| {
                        ty.eq_ignore_ascii_case("checkbox") || ty.eq_ignore_ascii_case("radio")
                    })
            }
            "script" | "meta" | "base" | "link" | "iframe" | "frame" | "frameset" | "object"
            | "embed" | "portal" | "template" | "noscript" | "noembed" | "noframes" | "xmp"
            | "plaintext" | "mglyph" | "malignmark" | "form" | "button" | "textarea" | "select"
            | "option" | "optgroup" | "datalist" | "set" | "animate" => true,
            _ => false,
        };
        if discard {
            node.detach();
            continue;
        }
        let svg_use =
            element.name.ns.as_ref() == "http://www.w3.org/2000/svg" && element.name() == "use";
        element.attrs.retain(|(name, value)| {
            let attr = name.local.as_ref();
            // SVG の図形を同じ文書内で再利用できるようにする。外部参照やリンク遷移は許可しない。
            if attr == "href" {
                return svg_use && value.starts_with('#') && value.len() > 1;
            }
            !attr.starts_with("on") && !matches!(attr, "contenteditable" | "autofocus" | "ping")
        });
    }
    fragment.root_element().inner_html()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{collect_resource_urls, convert_markdown_to_html_with_resources};
    use scraper::Selector;

    fn convert_article(md: &str) -> String {
        convert_markdown_to_html_with_resources(md, Default::default())
    }

    #[test]
    fn isolates_html_and_preserves_css_and_controls() {
        let html = convert_article(
            r#"```html-embed
<style>#toggle:checked ~ p { display: block }</style>
<input type="checkbox" id="toggle"><label for="toggle">開く</label>
<input type="RADIO" name="tab">
<p title="A &amp; B">図</p>
<svg viewBox="0 0 12 12"><circle cx="6" cy="6" r="4"/></svg>
```"#,
        );
        let document = Html::parse_fragment(&html);
        let frame = document
            .select(&Selector::parse("iframe").unwrap())
            .next()
            .unwrap();
        assert_eq!(frame.attr("sandbox"), Some("allow-scripts"));
        assert!(frame.attr("src").is_none());
        assert!(!html.contains("<style>"));
        let doc = frame.attr("srcdoc").unwrap();
        assert!(doc.contains("default-src 'none'; script-src 'sha256-"));
        assert_eq!(doc.matches("<script>").count(), 1);
        assert!(doc.contains("#toggle:checked ~ p"));
        assert!(doc.contains("A &amp; B"));
        assert!(doc.contains("<circle"));
        assert_eq!(doc.matches("<input").count(), 2);
    }

    #[test]
    fn removes_active_content_and_navigation() {
        let input = r#"<meta http-equiv="refresh" content="0"><base href="/"><link rel="stylesheet">
            <script>removed()</script><iframe src="about:blank"></iframe>
            <form><p>removed</p></form><button>removed</button>
            <input type="text"><input type="checkbox "><textarea>removed</textarea>
            <a href="https://example.com" onclick="removed()" contenteditable>残す</a>
            <svg><a xlink:href="/"><text>図</text></a></svg>"#;
        let cleaned = clean(input);
        assert_eq!(
            cleaned.split_whitespace().collect::<String>(),
            "<a>残す</a><svg><a><text>図</text></a></svg>"
        );
    }

    #[test]
    fn preserves_only_local_svg_use_references() {
        let svg = clean(
            r##"<svg><use href="#star"/><use xlink:href="#moon"/>
            <use href="https://example.com/icons.svg#star"/><a href="#jump">text</a></svg>"##,
        );
        assert!(svg.contains(r##"href="#star""##));
        assert!(svg.contains(r##"href="#moon""##));
        assert!(!svg.contains("example.com"));
        assert!(!svg.contains("#jump"));
    }

    #[test]
    fn keeps_other_markdown_processors_out_of_the_frame() {
        let md = "~~~html-embed\nhttps://example.com/inside\n@[sd](abc,,16/9,1)\n:::message\n**図**\n:::\n~~~\n\nhttps://example.com/outside";
        assert_eq!(collect_resource_urls(md), ["https://example.com/outside"]);
        let html = convert_article(md);
        assert!(html.contains("@[sd](abc,,16/9,1)"));
        assert!(html.contains("**図**"));
        assert!(!html.contains("speakerdeck"));
    }

    #[test]
    fn recognizes_only_dedicated_closed_fences() {
        for md in [
            "```html\n<p>code</p>\n```",
            "```html:index.html\n<p>code</p>\n```",
            "````markdown\n```html-embed\n<p>code</p>\n```\n````",
            "```html-embed\n<p>code</p>",
        ] {
            let html = convert_article(md);
            assert!(html.contains("<pre"));
            assert!(!html.contains("<iframe"));
        }
    }

    #[test]
    fn handles_multiple_embeds_and_nested_blocks() {
        let md = "<!-- html-embed:0 -->\n\n> ```html-embed\n> A\n> ```\n\n- item\n  ~~~html-embed\n  B\n  ~~~\n\n:::details 図\n```html-embed\nC\n```\n:::\n\n**後続**";
        let html = convert_article(md);
        let document = Html::parse_fragment(&html);
        assert!(html.contains("<!-- html-embed:0 -->"));
        assert_eq!(html.matches("<iframe").count(), 3);
        for (parent, content) in [("blockquote", "A"), ("li", "B"), ("details", "C")] {
            let selector = Selector::parse(&format!("{parent} iframe")).unwrap();
            let frame = document.select(&selector).next().unwrap();
            assert!(frame.attr("srcdoc").unwrap().ends_with(content));
        }
        assert!(html.contains("<strong>後続</strong>"));
    }

    #[test]
    fn handles_mixed_line_endings() {
        let md = "前\r\n\r```html-embed\r<p>図</p>\r```\n後";
        let html = convert_article(md);
        assert!(html.contains("<iframe"));
        assert!(html.contains("&lt;p&gt;図&lt;/p&gt;"));
        assert!(html.contains("<p>後</p>"));
    }

    #[test]
    fn limits_utf8_size_before_and_after_parsing() {
        assert!(render(&"x".repeat(MAX_BYTES)).contains("<iframe"));
        assert_eq!(render(&"図".repeat(MAX_BYTES / 3 + 1)), TOO_LARGE);
        assert_eq!(render(&"&".repeat(MAX_BYTES / 2)), TOO_LARGE);
    }
}

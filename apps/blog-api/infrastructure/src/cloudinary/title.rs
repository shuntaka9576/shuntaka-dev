//! Cloudinary のタイトルレイヤー。絵文字は書記素ごとに Noto Emoji の画像に置き換える。
use base64::Engine;
use unicode_segmentation::UnicodeSegmentation;

use super::layout::{advance, layout};

const OBJECT: char = '\u{fffc}'; // cspell:ignore fffc
// 画像ごとに署名対象の URL とレイヤー数が増えるため、画像内だけ上限を設ける。
const MAX_EMOJI: usize = 8;

fn text_layer(text: &str, size: u32) -> String {
    // Cloudinary が変換パスを解釈する段階でも区切り記号をエスケープしておく。
    let encoded = urlencoding::encode(text)
        .replace("%25", "%2525")
        .replace("%2F", "%252F")
        .replace("%2C", "%252C")
        .replace('~', "%257E");
    format!("co_rgb:525457,l_text:notesansjpmid.otf_{size}_bold_center:{encoded}")
}

fn emoji_layer(emoji: &str, size: u32) -> String {
    let key = emoji
        .chars()
        .map(|c| format!("{:04x}", c as u32))
        .collect::<Vec<_>>()
        .join("_");
    let url = format!("https://fonts.gstatic.com/s/e/notoemoji/latest/{key}/512.png");
    // 日本語の文字レイヤーと併用すると末尾の '=' で 404 になるので padding を付けない。
    let source = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(url);
    format!("l_fetch:{source},w_{size}")
}

pub(super) fn transformation(title: &str) -> String {
    // 1 個の絵文字を全角 1 文字として改行を決める。ZWJ や肌色修飾子を途中で分割しない。
    let mut icons = Vec::new();
    let mut plain = String::new();
    for cluster in title.graphemes(true) {
        if let Some(emoji) = emojis::get(cluster) {
            if icons.len() < MAX_EMOJI {
                icons.push(emoji.as_str());
                plain.push(OBJECT);
            }
        } else if !cluster.contains(OBJECT) {
            plain.push_str(cluster);
        }
    }
    let plain = plain.split_whitespace().collect::<Vec<_>>().join(" ");
    let (text, size) = layout(if plain.is_empty() {
        "shuntaka.dev"
    } else {
        &plain
    });
    if !text.contains(OBJECT) {
        return format!(
            "{}/c_limit,h_324,w_992/fl_layer_apply,g_center",
            text_layer(&text, size)
        );
    }

    // Cloudinary は文字レイヤーの両端の空白を詰めるため、文字列と画像を個別に中央基準で配置する。
    let mut icons = icons.into_iter();
    let mut layers = Vec::new();
    let rows = text.lines().count() as i32;
    let px = |units: i32| (units as f64 * size as f64 / 1000.0).round() as i32;
    let width = |s: &str| s.chars().map(advance).sum::<u32>() as i32;
    for (index, line) in text.lines().enumerate() {
        // Noto Sans JP の行送りは約 1.45 em。
        let y = px((2 * index as i32 + 1 - rows) * 725);
        let mut cursor = -width(line) / 2;
        let mut place = |layer: String, center: i32| {
            let x = px(center);
            layers.push(format!("{layer}/fl_layer_apply,g_center,x_{x},y_{y}"));
        };
        for (i, part) in line.split(OBJECT).enumerate() {
            if i > 0 {
                let icon = icons.next().expect("one image per object");
                place(emoji_layer(icon, size), cursor + 500);
                cursor += 1000;
            }
            let trimmed = part.trim();
            if !trimmed.is_empty() {
                let leading = width(part) - width(part.trim_start());
                place(
                    text_layer(trimmed, size),
                    cursor + leading + width(trimmed) / 2,
                );
            }
            cursor += width(part);
        }
    }
    layers.join("/")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sources(path: &str) -> Vec<String> {
        path.split('/')
            .filter_map(|s| s.strip_prefix("l_fetch:"))
            .map(|s| {
                let (encoded, _) = s.split_once(',').unwrap();
                let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
                    .decode(encoded)
                    .unwrap();
                String::from_utf8(bytes).unwrap()
            })
            .collect()
    }

    #[test]
    fn treats_joined_emoji_as_single_images() {
        let path = transformation("👩🏽‍💻開発🇯🇵日記👍🏽");
        let urls = sources(&path);
        assert_eq!(urls.len(), 3);
        assert!(urls[0].ends_with("/1f469_1f3fd_200d_1f4bb/512.png"));
        assert!(urls[1].ends_with("/1f1ef_1f1f5/512.png"));
        assert!(urls[2].ends_with("/1f44d_1f3fd/512.png"));
        assert!(!path.contains("%EF%BF%BC"));
    }

    #[test]
    fn keeps_each_line_centered() {
        let path = transformation("あ🍛い");
        assert!(path.contains("x_-80,y_0/l_fetch:"));
        assert!(path.contains("x_0,y_0/co_rgb:"));
        assert!(path.ends_with("x_80,y_0"));
        let path = transformation("🚀開発環境を整えるために新しいツールを作った話☕");
        assert_eq!(sources(&path).len(), 2);
        assert!(path.contains(",y_-"));
        assert!(!path.ends_with(",y_0"));
    }

    #[test]
    fn handles_emoji_only_titles_and_preserves_plain_digits() {
        let path = transformation("1️⃣❤️👨‍👩‍👧‍👦");
        assert!(!path.contains("l_text:"));
        assert!(sources(&path)[0].ends_with("/0031_fe0f_20e3/512.png"));
        assert_eq!(sources(&path).len(), 3);
        assert!(sources(&transformation("1 + 2 = 3")).is_empty());
    }

    #[test]
    fn limits_layers_without_removing_the_rest_of_the_title() {
        let path = transformation(&format!("{}OK", "🍵".repeat(20)));
        assert_eq!(sources(&path).len(), MAX_EMOJI);
        assert!(path.contains(":OK/"));
        let path = transformation(&format!("{}🍛", "あ".repeat(70)));
        assert!(sources(&path).is_empty());
    }
}

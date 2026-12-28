//! C3 台紙の中央に収まるよう、行数・行の長さ・区切り位置から改行を選ぶ。

// Noto Sans JP Medium の ASCII (U+0020〜U+007E) の送り幅。単位は 1/1000 em。
pub(super) fn advance(c: char) -> u32 {
    const ASCII: [u32; 95] = [
        225, 343, 518, 570, 570, 939, 706, 298, 356, 356, 484, 570, 298, 357, 298, 390, 570, 570,
        570, 570, 570, 570, 570, 570, 570, 570, 298, 298, 570, 570, 570, 492, 972, 622, 667, 646,
        699, 600, 566, 701, 741, 309, 549, 664, 558, 830, 734, 754, 648, 754, 656, 608, 611, 733,
        594, 894, 596, 553, 607, 356, 390, 356, 570, 562, 615, 575, 629, 517, 630, 566, 346, 578,
        621, 288, 289, 575, 298, 943, 624, 615, 630, 630, 409, 480, 396, 620, 545, 829, 526, 544,
        491, 356, 281, 356, 570,
    ];
    match c {
        ' '..='~' => ASCII[c as usize - 32],
        '×' | '¥' => 570,
        _ => 1000,
    }
}

fn break_cost(line: &[char], right: char) -> u32 {
    let Some(&left) = line.last() else { return 0 };
    let hiragana = |c| ('ぁ'..='ゖ').contains(&c);
    let katakana = |c| ('ァ'..='ヿ').contains(&c);
    let kanji = |c| ('一'..='鿿').contains(&c);
    let word = |c: char| c.is_ascii_alphanumeric() || "._-/#".contains(c);
    let particles = "をにがはとへでのも";
    if "（(「【[".contains(left) || "、。）」】)]！？っょゃゅぁぃぅぇぉー".contains(right)
    {
        100
    } else if word(left) && word(right) {
        60
    } else if particles.contains(right)
        || (hiragana(left) && hiragana(right))
        || (katakana(left) && katakana(right))
        || (kanji(left) && kanji(right))
    {
        24
    } else if particles.contains(left)
        || "、。】）]".contains(left)
        || line.ends_with(&['か', 'ら'])
        || line.ends_with(&['×', ' '])
    {
        0
    } else if left == ' ' || "（(「【[".contains(right) {
        5
    } else if left.is_ascii() != right.is_ascii() || katakana(left) != katakana(right) {
        7
    } else {
        12
    }
}

pub(super) fn layout(title: &str) -> (String, u32) {
    let mut chars = Vec::new();
    let mut widths = vec![0];
    // 3 行 × 約 20 全角。極端に長い入力でも URL 長と候補数を抑える。
    for c in title.chars() {
        let width = widths[chars.len()] + advance(c);
        if width > 60_000 {
            widths.push(widths[chars.len()] + 1000);
            chars.push('…');
            break;
        }
        chars.push(c);
        widths.push(width);
    }
    let n = chars.len();
    let total = widths[n];
    let costs: Vec<_> = (0..n).map(|i| break_cost(&chars[..i], chars[i])).collect();
    let mut best = (u32::MAX, 0, 0, 80);
    // 先頭に空行を許して 1〜3 行を同じループで扱う。空行は出力しない。
    for i in 0..n {
        for j in if i == 0 { 0..n } else { i + 1..n } {
            if chars[i] == ' ' || chars[j] == ' ' {
                continue;
            }
            let lines = [widths[i], widths[j] - widths[i], total - widths[j]];
            let rows = 1 + u32::from(i > 0) + u32::from(j > 0);
            let lines = &lines[3 - rows as usize..];
            let longest = *lines.iter().max().unwrap();
            let shortest = *lines.iter().min().unwrap();
            let max_size = if rows == 3 { 72 } else { 80 };
            let size = (976_000 / longest).min(max_size) / 4 * 4;
            let breaks = costs[i] + costs[j];
            // 字を大きく保ちつつ、短い行だけが取り残される改行を避ける。
            let cost = 80 - size
                + 2 * 52u32.saturating_sub(size)
                + (rows - 1) * 8
                + breaks
                + (longest - shortest) * 20 / longest;
            if cost < best.0 {
                best = (cost, i, j, size);
            }
        }
    }
    let (_, i, j, size) = best;
    let lines = [&chars[..i], &chars[i..j], &chars[j..]]
        .into_iter()
        .filter(|line| !line.is_empty())
        .map(|line| line.iter().collect::<String>().trim_end().to_owned())
        .collect::<Vec<_>>();
    (lines.join("\n"), size)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn balances_japanese_and_english() {
        assert_eq!(layout("Figma備忘録"), ("Figma備忘録".into(), 80));
        assert_eq!(
            layout("tmuxからRexへ操作体験を移植したまとめ"),
            ("tmuxからRexへ\n操作体験を移植したまとめ".into(), 80)
        );
        let (text, size) = layout(
            "Rust(axum) on Lambda × Aurora DSQL × Next.js on Vercelで個人ブログをリーアーキした話",
        );
        assert_eq!(text.lines().count(), 3);
        assert!(text.contains("Next.js"));
        assert!((48..=72).contains(&size));
    }

    #[test]
    fn limits_oversized_titles() {
        let (text, _) = layout(&"あ".repeat(1000));
        assert!(text.ends_with('…'));
        assert_eq!(text.lines().count(), 3);
    }
}

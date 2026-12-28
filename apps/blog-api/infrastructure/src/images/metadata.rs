//! 記事の画像から、撮影場所などのメタデータを取り除く。
//!
//! 記事リポジトリは private なので、S3 に置いた時点で画像が初めて公開される。
//! スマートフォンの写真の EXIF には GPS の位置情報が入るため、アップロードの前に消す。
//! 画素は再エンコードせず、コンテナのチャンクやセグメントを外すだけにする (画質は変わらない)。
use img_parts::jpeg::markers;
use img_parts::png::Png;
use img_parts::webp::CHUNK_XMP;
use img_parts::{Bytes, DynImage, ImageEXIF};

use crate::error::ImageMetadataError;

/// JPEG の APP1 のうち XMP を入れるセグメントの先頭
const XMP_PREFIX: &[u8] = b"http://ns.adobe.com/xap/1.0/\0";

/// PNG でメタデータを持つチャンク。どれも表示には使われない
const PNG_METADATA_CHUNKS: [[u8; 4]; 4] = [*b"eXIf", *b"iTXt", *b"tEXt", *b"zTXt"];

/// 画像の形式をファイルの先頭のバイト列で判別し、メタデータを取り除いたバイト列を返す。
///
/// - JPEG: EXIF をすべて消す。XMP は位置情報 (GPS) を含むものだけを消す。iPhone の HDR 写真は
///   XMP と MPF (APP2) でゲインマップを指しているため、位置情報の無い XMP は残す
/// - PNG: eXIf と、XMP を入れることもあるテキストのチャンク (iTXt / tEXt / zTXt) を消す
/// - WebP: EXIF と XMP のチャンクを消す (VP8X のフラグも合わせて直す)
/// - GIF / AVIF / SVG など、上のどれでもない形式はそのまま返す
///
/// JPEG の MPF に続く 2 枚目以降の画像 (ゲインマップなど) の中のメタデータは対象外。
pub fn strip_metadata(data: Bytes) -> Result<Bytes, ImageMetadataError> {
    let image =
        DynImage::from_bytes(data.clone()).map_err(|e| ImageMetadataError::Parse(e.to_string()))?;

    let stripped = match image {
        Some(DynImage::Jpeg(mut jpeg)) => {
            jpeg.set_exif(None);
            jpeg.segments_mut().retain(|segment| {
                !(segment.marker() == markers::APP1 && is_xmp_with_location(segment.contents()))
            });
            jpeg.encoder().bytes()
        }
        Some(DynImage::Png(png)) => strip_png(png),
        Some(DynImage::WebP(mut webp)) => {
            webp.remove_chunks_by_id(CHUNK_XMP);
            // set_exif は VP8X のフラグ (EXIF / XMP の有無) を残ったチャンクから作り直す
            webp.set_exif(None);
            webp.encoder().bytes()
        }
        None => data,
    };
    Ok(stripped)
}

fn strip_png(mut png: Png) -> Bytes {
    for kind in PNG_METADATA_CHUNKS {
        png.remove_chunks_by_type(kind);
    }
    png.encoder().bytes()
}

fn is_xmp_with_location(contents: &[u8]) -> bool {
    contents.starts_with(XMP_PREFIX) && contents.windows(3).any(|w| w == b"GPS")
}

#[cfg(test)]
mod tests {
    use super::*;
    use img_parts::jpeg::{Jpeg, JpegSegment};
    use img_parts::png::PngChunk;
    use img_parts::riff::{RiffChunk, RiffContent};
    use img_parts::webp::WebP;

    /// 最小の JPEG (SOI, APP0, 位置情報入りの EXIF, XMP 2 つ, SOS, EOI)。
    /// img-parts が読めればよいので、SOS の中身は意味のあるデータでなくてよい
    fn sample_jpeg() -> Bytes {
        let mut bytes = vec![0xFF, 0xD8];
        let mut segment = |marker: u8, contents: &[u8]| {
            bytes.extend_from_slice(&[0xFF, marker]);
            bytes.extend_from_slice(&((contents.len() + 2) as u16).to_be_bytes());
            bytes.extend_from_slice(contents);
        };
        segment(markers::APP0, b"JFIF\0\x01\x01\0\0\x01\0\x01\0\0");
        segment(markers::APP1, b"Exif\0\0MM\0\x2a\0\0\0\x08GPSLatitude");
        segment(
            markers::APP1,
            b"http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>exif:GPSLatitude</x:xmpmeta>",
        );
        segment(
            markers::APP1,
            b"http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>HDRGainMapVersion</x:xmpmeta>",
        );
        segment(markers::SOF0, &[8, 0, 1, 0, 1, 1, 1, 0x11, 0]);
        segment(markers::SOS, &[1, 1, 0, 0, 0x3F, 0]);
        bytes.extend_from_slice(&[0x12, 0x34, 0xFF, 0xD9]);
        Bytes::from(bytes)
    }

    #[test]
    fn jpeg_drops_exif_and_located_xmp_only() {
        let stripped = strip_metadata(sample_jpeg()).unwrap();
        let jpeg = Jpeg::from_bytes(stripped.clone()).unwrap();

        assert!(jpeg.exif().is_none());
        let app1: Vec<&JpegSegment> = jpeg.segments_by_marker(markers::APP1).collect();
        assert_eq!(app1.len(), 1, "位置情報の無い XMP は残す");
        assert!(
            app1[0]
                .contents()
                .windows(17)
                .any(|w| w == b"HDRGainMapVersion")
        );
        assert!(!stripped.windows(3).any(|w| w == b"GPS"));
        // 画素のデータ (SOS 以降) は変えない
        assert!(stripped.ends_with(&[0x12, 0x34, 0xFF, 0xD9]));
    }

    fn sample_png() -> Bytes {
        let mut png = Vec::from(&b"\x89PNG\r\n\x1a\n"[..]);
        let mut chunk = |kind: &[u8; 4], data: &[u8]| {
            let encoded = PngChunk::new(*kind, Bytes::copy_from_slice(data))
                .encoder()
                .bytes();
            png.extend_from_slice(&encoded);
        };
        chunk(b"IHDR", &[0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
        chunk(b"eXIf", b"MM\0\x2a\0\0\0\x08GPS");
        chunk(b"iTXt", b"XML:com.adobe.xmp\0\0\0\0\0exif:GPSLatitude");
        chunk(b"tEXt", b"Comment\0GPS");
        chunk(b"IDAT", &[0x78, 0x9C, 0x63, 0, 0, 0, 0x02, 0, 0x01]);
        chunk(b"IEND", &[]);
        Bytes::from(png)
    }

    #[test]
    fn png_drops_exif_and_text_chunks() {
        let stripped = strip_metadata(sample_png()).unwrap();
        let png = Png::from_bytes(stripped.clone()).unwrap();
        let kinds: Vec<[u8; 4]> = png.chunks().iter().map(|c| c.kind()).collect();
        assert_eq!(kinds, vec![*b"IHDR", *b"IDAT", *b"IEND"]);
        assert!(!stripped.windows(3).any(|w| w == b"GPS"));
    }

    fn sample_webp() -> Bytes {
        let data = |bytes: &[u8]| RiffContent::Data(Bytes::copy_from_slice(bytes));
        // VP8X (EXIF と XMP のフラグが立っている) + 画像 + EXIF + XMP
        let chunks = vec![
            RiffChunk::new(*b"VP8X", data(&[0b0000_1100, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
            RiffChunk::new(
                *b"VP8L",
                data(&[
                    0x2F, 0, 0, 0, 0x10, 0x07, 0x10, 0x11, 0x11, 0x88, 0x88, 0xFE, 0x07,
                ]),
            ),
            RiffChunk::new(*b"EXIF", data(b"MM\0\x2a\0\0\0\x08GPS")),
            RiffChunk::new(*b"XMP ", data(b"<x:xmpmeta>exif:GPSLatitude</x:xmpmeta>")),
        ];
        let riff = RiffChunk::new(
            *b"RIFF",
            RiffContent::List {
                kind: Some(*b"WEBP"),
                subchunks: chunks,
            },
        );
        riff.encoder().bytes()
    }

    #[test]
    fn webp_drops_exif_and_xmp_and_fixes_flags() {
        let stripped = strip_metadata(sample_webp()).unwrap();
        let webp = WebP::from_bytes(stripped.clone()).unwrap();
        let ids: Vec<[u8; 4]> = webp.chunks().iter().map(|c| c.id()).collect();
        assert!(!ids.contains(b"EXIF"));
        assert!(!ids.contains(b"XMP "));
        assert!(!stripped.windows(3).any(|w| w == b"GPS"));
        if let Some(vp8x) = webp.chunk_by_id(*b"VP8X") {
            let flags = vp8x.content().data().unwrap()[0];
            assert_eq!(flags & 0b0000_1100, 0, "EXIF と XMP のフラグを下ろす");
        }
    }

    #[test]
    fn unknown_formats_pass_through() {
        let gif = Bytes::from_static(b"GIF89a\x01\0\x01\0\0\0\0;");
        assert_eq!(strip_metadata(gif.clone()).unwrap(), gif);
        let svg = Bytes::from_static(b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>");
        assert_eq!(strip_metadata(svg.clone()).unwrap(), svg);
    }

    #[test]
    fn broken_jpeg_is_an_error() {
        // JPEG の SOI で始まるが途中で切れている
        let broken = Bytes::from_static(&[0xFF, 0xD8, 0xFF, 0xE1, 0x00, 0x40, b'E']);
        assert!(strip_metadata(broken).is_err());
    }
}

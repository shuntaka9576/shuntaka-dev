//! 記事の画像の置き場 (S3) と配信 (CloudFront)。同期の手順は api::image_sync が持つ
pub mod cdn;
pub mod metadata;
pub mod store;

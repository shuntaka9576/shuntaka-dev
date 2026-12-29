use async_trait::async_trait;
use aws_sdk_s3::primitives::ByteStream;
use aws_sdk_s3::types::{Delete, ObjectIdentifier};
use bytes::Bytes;

use crate::error::ObjectStoreError;
use crate::observability::observe_external_request;

/// DeleteObjects が 1 回で受け付けるキーの上限
const DELETE_BATCH: usize = 1000;

/// 条件付きの書き込みの条件
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PutCondition {
    /// キーが無いときだけ置く
    Absent,
    /// 今のオブジェクトの ETag がこれのときだけ置き換える
    Matches(String),
}

/// 画像のバケットへの読み書き。テストでは HashMap の実装に差し替える
#[async_trait]
pub trait ObjectStore: Send + Sync {
    /// キーが無ければ None
    async fn get(&self, key: &str) -> Result<Option<Bytes>, ObjectStoreError>;

    async fn put(
        &self,
        key: &str,
        body: Bytes,
        content_type: &str,
        cache_control: &str,
    ) -> Result<(), ObjectStoreError>;

    async fn delete(&self, keys: &[String]) -> Result<(), ObjectStoreError>;

    /// get と同じ。条件付きの書き込みに使う ETag も返す
    async fn get_with_etag(&self, _key: &str) -> Result<Option<(Bytes, String)>, ObjectStoreError> {
        Err(ObjectStoreError::Unsupported)
    }

    /// 条件が合うときだけ置く。合わなければ PreconditionFailed。キャッシュはさせない
    async fn put_if(
        &self,
        _key: &str,
        _body: Bytes,
        _content_type: &str,
        _condition: &PutCondition,
    ) -> Result<(), ObjectStoreError> {
        Err(ObjectStoreError::Unsupported)
    }
}

pub struct S3ObjectStore {
    client: aws_sdk_s3::Client,
    bucket: String,
}

impl S3ObjectStore {
    pub fn new(config: &aws_config::SdkConfig, bucket: String) -> Self {
        Self {
            client: aws_sdk_s3::Client::new(config),
            bucket,
        }
    }
}

#[async_trait]
impl ObjectStore for S3ObjectStore {
    async fn get(&self, key: &str) -> Result<Option<Bytes>, ObjectStoreError> {
        observe_external_request("s3", "get_object", "GET", "{bucket}/{key}", async {
            let output = match self
                .client
                .get_object()
                .bucket(&self.bucket)
                .key(key)
                .send()
                .await
            {
                Ok(output) => output,
                Err(e) if e.as_service_error().is_some_and(|e| e.is_no_such_key()) => {
                    return Ok(None);
                }
                Err(e) => return Err(ObjectStoreError::Sdk(format!("{e:?}"))),
            };
            let body = output
                .body
                .collect()
                .await
                .map_err(|e| ObjectStoreError::Sdk(e.to_string()))?;
            Ok(Some(body.into_bytes()))
        })
        .await
    }

    async fn put(
        &self,
        key: &str,
        body: Bytes,
        content_type: &str,
        cache_control: &str,
    ) -> Result<(), ObjectStoreError> {
        observe_external_request("s3", "put_object", "PUT", "{bucket}/{key}", async {
            self.client
                .put_object()
                .bucket(&self.bucket)
                .key(key)
                .content_type(content_type)
                .cache_control(cache_control)
                .body(ByteStream::from(body))
                .send()
                .await
                .map_err(|e| ObjectStoreError::Sdk(format!("{e:?}")))?;
            Ok(())
        })
        .await
    }

    async fn get_with_etag(&self, key: &str) -> Result<Option<(Bytes, String)>, ObjectStoreError> {
        observe_external_request("s3", "get_object", "GET", "{bucket}/{key}", async {
            let output = match self
                .client
                .get_object()
                .bucket(&self.bucket)
                .key(key)
                .send()
                .await
            {
                Ok(output) => output,
                Err(e) if e.as_service_error().is_some_and(|e| e.is_no_such_key()) => {
                    return Ok(None);
                }
                Err(e) => return Err(ObjectStoreError::Sdk(format!("{e:?}"))),
            };
            let etag = output
                .e_tag()
                .ok_or_else(|| ObjectStoreError::Sdk("S3 returned no ETag".to_string()))?
                .to_string();
            let body = output
                .body
                .collect()
                .await
                .map_err(|e| ObjectStoreError::Sdk(e.to_string()))?;
            Ok(Some((body.into_bytes(), etag)))
        })
        .await
    }

    async fn put_if(
        &self,
        key: &str,
        body: Bytes,
        content_type: &str,
        condition: &PutCondition,
    ) -> Result<(), ObjectStoreError> {
        observe_external_request("s3", "put_object", "PUT", "{bucket}/{key}", async {
            let request = self
                .client
                .put_object()
                .bucket(&self.bucket)
                .key(key)
                .content_type(content_type)
                .cache_control("no-store")
                .body(ByteStream::from(body));
            let request = match condition {
                PutCondition::Absent => request.if_none_match("*"),
                PutCondition::Matches(etag) => request.if_match(etag),
            };
            match request.send().await {
                Ok(_) => Ok(()),
                // 412: 条件が合わない。409: 同じキーへの条件付きの書き込みが重なった
                Err(e)
                    if e.raw_response()
                        .is_some_and(|r| matches!(r.status().as_u16(), 409 | 412)) =>
                {
                    Err(ObjectStoreError::PreconditionFailed)
                }
                Err(e) => Err(ObjectStoreError::Sdk(format!("{e:?}"))),
            }
        })
        .await
    }

    async fn delete(&self, keys: &[String]) -> Result<(), ObjectStoreError> {
        for batch in keys.chunks(DELETE_BATCH) {
            let objects = batch
                .iter()
                .map(|key| ObjectIdentifier::builder().key(key).build())
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| ObjectStoreError::Sdk(e.to_string()))?;
            let delete = Delete::builder()
                .set_objects(Some(objects))
                .quiet(true)
                .build()
                .map_err(|e| ObjectStoreError::Sdk(e.to_string()))?;

            let output = observe_external_request(
                "s3",
                "delete_objects",
                "POST",
                "{bucket}?delete",
                async {
                    self.client
                        .delete_objects()
                        .bucket(&self.bucket)
                        .delete(delete)
                        .send()
                        .await
                        .map_err(|e| ObjectStoreError::Sdk(format!("{e:?}")))
                },
            )
            .await?;

            // quiet モードでは失敗したキーだけが返る
            let errors = output.errors();
            if let Some(first) = errors.first() {
                return Err(ObjectStoreError::PartialDelete {
                    count: errors.len(),
                    first: format!(
                        "{} ({})",
                        first.key().unwrap_or_default(),
                        first.code().unwrap_or_default()
                    ),
                });
            }
        }
        Ok(())
    }
}

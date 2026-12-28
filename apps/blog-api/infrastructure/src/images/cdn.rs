use async_trait::async_trait;
use aws_sdk_cloudfront::types::{InvalidationBatch, Paths};
use tokio::sync::OnceCell;

use crate::error::CdnInvalidationError;
use crate::observability::observe_external_request;
use crate::ssm::client::{ParameterStoreClient, ParameterStoreClientImpl};

/// 差し替えた画像のパスについて、CloudFront のエッジのキャッシュを消す
#[async_trait]
pub trait CdnInvalidator: Send + Sync {
    /// paths は `/images/...` の形。空なら何もしない
    async fn invalidate(&self, paths: &[String]) -> Result<(), CdnInvalidationError>;
}

/// 公開サイトの distribution の ID は SSM から読む。CloudFront は blog-api の Web Function を
/// オリジンに持ち、Web Function は Event Function を名前で参照するため、Event Function の環境変数に
/// distribution の ID を渡すと CloudFormation の参照が循環する
pub struct CloudFrontInvalidator {
    client: aws_sdk_cloudfront::Client,
    ssm: ParameterStoreClientImpl,
    distribution_id_parameter: String,
    distribution_id: OnceCell<String>,
}

impl CloudFrontInvalidator {
    pub fn new(config: &aws_config::SdkConfig, distribution_id_parameter: String) -> Self {
        Self {
            client: aws_sdk_cloudfront::Client::new(config),
            ssm: ParameterStoreClientImpl::new_with_client(aws_sdk_ssm::Client::new(config)),
            distribution_id_parameter,
            distribution_id: OnceCell::new(),
        }
    }

    async fn distribution_id(&self) -> Result<&str, CdnInvalidationError> {
        let id = self
            .distribution_id
            .get_or_try_init(|| async {
                self.ssm
                    .get_parameter(&self.distribution_id_parameter, false)
                    .await
            })
            .await?;
        Ok(id.as_str())
    }
}

#[async_trait]
impl CdnInvalidator for CloudFrontInvalidator {
    async fn invalidate(&self, paths: &[String]) -> Result<(), CdnInvalidationError> {
        if paths.is_empty() {
            return Ok(());
        }
        let distribution_id = self.distribution_id().await?;
        let paths = Paths::builder()
            .quantity(paths.len() as i32)
            .set_items(Some(paths.to_vec()))
            .build()
            .map_err(|e| CdnInvalidationError::Sdk(e.to_string()))?;
        let caller_reference = format!(
            "article-images-{}",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
        );
        let batch = InvalidationBatch::builder()
            .paths(paths)
            .caller_reference(caller_reference)
            .build()
            .map_err(|e| CdnInvalidationError::Sdk(e.to_string()))?;

        observe_external_request(
            "cloudfront",
            "create_invalidation",
            "POST",
            "distribution/{id}/invalidation",
            async {
                self.client
                    .create_invalidation()
                    .distribution_id(distribution_id)
                    .invalidation_batch(batch)
                    .send()
                    .await
                    .map_err(|e| CdnInvalidationError::Sdk(format!("{e:?}")))
            },
        )
        .await?;
        Ok(())
    }
}

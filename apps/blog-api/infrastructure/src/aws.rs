use std::sync::{Arc, RwLock};
use std::time::Duration;

use aws_credential_types::Credentials;
use aws_credential_types::provider::{ProvideCredentials, SharedCredentialsProvider};
use aws_smithy_http_client::{Connector, tls};
use aws_smithy_runtime_api::client::http::{SharedHttpConnector, http_client_fn};

/// rustls (aws-lc) のコネクタを使う SdkConfig をロードする。AWS SDK クライアントはこの config で組む。
pub async fn load_sdk_config() -> aws_config::SdkConfig {
    let http_client = http_client_fn(|settings, _components| {
        let connector = Connector::builder()
            .connector_settings(settings.clone())
            .tls_provider(tls::Provider::Rustls(
                tls::rustls_provider::CryptoMode::AwsLc,
            ))
            .build();
        SharedHttpConnector::new(connector)
    });

    aws_config::defaults(aws_config::BehaviorVersion::latest())
        .http_client(http_client)
        .load()
        .await
}

/// 認証情報を入れる置き場 (shared::telemetry::sigv4::CredentialsSlot と同じ型)。
pub type CredentialsSlot = Arc<RwLock<Option<Credentials>>>;

/// 入れ替えの間隔。Lambda の実行ロールの認証情報は期限まで十分あるが、凍結明けにも追いつけるよう短めにする
const CREDENTIALS_REFRESH_INTERVAL: Duration = Duration::from_secs(5 * 60);

/// SDK の既定の手順で認証情報を取り、`slot` に入れる。以後は一定の間隔で入れ替える。
///
/// OTel の exporter はバックグラウンドのスレッドで同期的に署名するので、非同期の取得はここで済ませておく。
pub async fn keep_credentials_fresh(slot: CredentialsSlot) {
    let config = load_sdk_config().await;
    let Some(provider) = config.credentials_provider() else {
        tracing::warn!("no AWS credentials provider; telemetry to AWS endpoints is disabled");
        return;
    };
    refresh_credentials(&provider, &slot).await;
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(CREDENTIALS_REFRESH_INTERVAL).await;
            refresh_credentials(&provider, &slot).await;
        }
    });
}

async fn refresh_credentials(provider: &SharedCredentialsProvider, slot: &CredentialsSlot) {
    match provider.provide_credentials().await {
        Ok(credentials) => {
            if let Ok(mut guard) = slot.write() {
                *guard = Some(credentials);
            }
        }
        Err(e) => tracing::warn!(error = %e, "failed to refresh AWS credentials for telemetry"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use aws_smithy_runtime_api::client::http::HttpConnector;
    use aws_smithy_runtime_api::client::orchestrator::HttpRequest;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    /// 本番と同じ rustls-aws-lc コネクタが HTTP リクエストを完走できること。
    /// legacy rustls 0.21 を外した後も、このコネクタが SDK の送信経路になる。
    #[tokio::test]
    async fn rustls_aws_lc_connector_completes_local_http_request() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0_u8; 2048];
            let _ = socket.read(&mut buf).await.unwrap();
            let body = b"ok";
            let headers = format!(
                "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                body.len()
            );
            socket.write_all(headers.as_bytes()).await.unwrap();
            socket.write_all(body).await.unwrap();
        });

        let connector = Connector::builder()
            .tls_provider(tls::Provider::Rustls(
                tls::rustls_provider::CryptoMode::AwsLc,
            ))
            .build();
        let response = connector
            .call(HttpRequest::get(format!("http://{addr}/")).unwrap())
            .await
            .expect("rustls-aws-lc connector request");

        assert_eq!(response.status().as_u16(), 200);
    }
}

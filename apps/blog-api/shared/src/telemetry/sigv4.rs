//! CloudWatch の OTLP エンドポイントへ送るための、SigV4 で署名する HTTP クライアント。
//!
//! OTLP exporter は署名を付けないので、exporter に渡す HTTP クライアントで署名する。
//! 宛先が `<service>.<region>.amazonaws.com` なら、ホスト名の先頭をサービス名
//! (traces は `xray`、metrics は `monitoring`)、次をリージョンとして署名する。それ以外の
//! 宛先 (手元の Collector など) には署名せずに送る。
//!
//! exporter はバックグラウンドのスレッドから呼ぶので、送信は blocking のクライアントで行い、
//! 認証情報は tokio 側のタスクが [`CredentialsSlot`] に入れたものを読む。

use std::sync::{Arc, RwLock};
use std::time::SystemTime;

use async_trait::async_trait;
use aws_credential_types::Credentials;
use aws_sigv4::http_request::{SignableBody, SignableRequest, SigningSettings, sign};
use aws_sigv4::sign::v4;
use aws_smithy_runtime_api::client::identity::Identity;
use bytes::Bytes;
use http::{Request, Response};
use opentelemetry_http::{HttpClient, HttpError};

/// 署名に使う認証情報。起動後に tokio 側で取得し、期限の前に入れ替える。
pub type CredentialsSlot = Arc<RwLock<Option<Credentials>>>;

#[derive(Debug, Clone)]
pub struct SigV4HttpClient {
    inner: reqwest::blocking::Client,
    credentials: CredentialsSlot,
}

impl SigV4HttpClient {
    pub fn new(inner: reqwest::blocking::Client, credentials: CredentialsSlot) -> Self {
        Self { inner, credentials }
    }

    fn sign(&self, request: &mut Request<Bytes>) -> Result<(), HttpError> {
        let Some((service, region)) = request.uri().host().and_then(aws_service_and_region) else {
            return Ok(());
        };
        let credentials = self
            .credentials
            .read()
            .map_err(|_| "credentials lock poisoned")?
            .clone()
            .ok_or("AWS credentials are not loaded yet")?;
        let identity: Identity = credentials.into();
        let params = v4::SigningParams::builder()
            .identity(&identity)
            .region(region)
            .name(service)
            .time(SystemTime::now())
            .settings(SigningSettings::default())
            .build()?
            .into();

        let uri = request.uri().to_string();
        let headers = request
            .headers()
            .iter()
            .map(|(name, value)| Ok((name.as_str(), value.to_str()?)))
            .collect::<Result<Vec<_>, http::header::ToStrError>>()?;
        let signable = SignableRequest::new(
            request.method().as_str(),
            uri,
            headers.into_iter(),
            SignableBody::Bytes(request.body()),
        )?;
        let (instructions, _signature) = sign(signable, &params)?.into_parts();
        instructions.apply_to_request_http1x(request);
        Ok(())
    }
}

#[async_trait]
impl HttpClient for SigV4HttpClient {
    async fn send_bytes(&self, mut request: Request<Bytes>) -> Result<Response<Bytes>, HttpError> {
        self.sign(&mut request)?;
        let request: reqwest::blocking::Request = request.try_into()?;
        let mut response = self.inner.execute(request)?;
        let status = response.status();
        if !status.is_success() {
            // 拒否の理由 (権限、宛先の設定など) は本文にしか書かれないので、エラーに含める
            let url = response.url().to_string();
            let body = response.text().unwrap_or_default();
            let body: String = body.chars().take(500).collect();
            // SDK は失敗の中身を DEBUG でしか出さないので、ここで WARN にして Lambda のログに残す
            tracing::warn!(%status, %url, %body, "OTLP export rejected");
            return Err(format!("HTTP {status} from {url}: {body}").into());
        }
        let headers = std::mem::take(response.headers_mut());
        let mut http_response = Response::builder()
            .status(response.status())
            .body(response.bytes()?)?;
        *http_response.headers_mut() = headers;
        Ok(http_response)
    }
}

/// `xray.ap-northeast-1.amazonaws.com` を `("xray", "ap-northeast-1")` にする。AWS の宛先でなければ None。
fn aws_service_and_region(host: &str) -> Option<(&str, &str)> {
    let rest = host.strip_suffix(".amazonaws.com")?;
    let (service, region) = rest.split_once('.')?;
    (!service.is_empty() && !region.is_empty() && !region.contains('.'))
        .then_some((service, region))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn service_and_region_come_from_the_host() {
        assert_eq!(
            aws_service_and_region("xray.ap-northeast-1.amazonaws.com"),
            Some(("xray", "ap-northeast-1"))
        );
        assert_eq!(
            aws_service_and_region("monitoring.ap-northeast-1.amazonaws.com"),
            Some(("monitoring", "ap-northeast-1"))
        );
        assert_eq!(aws_service_and_region("localhost"), None);
        assert_eq!(aws_service_and_region("a.b.c.amazonaws.com"), None);
    }

    fn client(credentials: Option<Credentials>) -> SigV4HttpClient {
        SigV4HttpClient::new(
            reqwest::blocking::Client::new(),
            Arc::new(RwLock::new(credentials)),
        )
    }

    fn request(uri: &str) -> Request<Bytes> {
        Request::post(uri)
            .header("content-type", "application/x-protobuf")
            .body(Bytes::from_static(b"payload"))
            .unwrap()
    }

    #[test]
    fn aws_requests_are_signed_for_the_service_in_the_host() {
        let credentials = Credentials::new(
            "test-access-key",
            "secret",
            Some("token".into()),
            None,
            "test",
        );
        let mut req = request("https://xray.ap-northeast-1.amazonaws.com/v1/traces");
        client(Some(credentials)).sign(&mut req).unwrap();

        let authorization = req.headers()["authorization"].to_str().unwrap();
        assert!(authorization.starts_with("AWS4-HMAC-SHA256 Credential=test-access-key/"));
        assert!(authorization.contains("/ap-northeast-1/xray/aws4_request"));
        assert!(authorization.contains("content-type"));
        assert_eq!(req.headers()["x-amz-security-token"], "token");
        assert!(req.headers().contains_key("x-amz-date"));
    }

    #[test]
    fn other_hosts_are_sent_without_a_signature() {
        let mut req = request("http://localhost:4318/v1/traces");
        client(None).sign(&mut req).unwrap();
        assert!(!req.headers().contains_key("authorization"));
    }

    #[test]
    fn aws_requests_fail_until_credentials_are_loaded() {
        let mut req = request("https://monitoring.ap-northeast-1.amazonaws.com/v1/metrics");
        assert!(client(None).sign(&mut req).is_err());
    }
}

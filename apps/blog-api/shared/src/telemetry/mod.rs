//! OpenTelemetry SDK の初期化とライフサイクル管理。
//!
//! Lambda から CloudWatch の OTLP エンドポイントへ、Collector を挟まずに OTLP/HTTP で送る。
//! traces は X-Ray (`https://xray.<region>.amazonaws.com/v1/traces`、Transaction Search)、
//! metrics は CloudWatch の OTel Metrics (`https://monitoring.<region>.amazonaws.com/v1/metrics`、
//! PromQL で読む)。どちらも SigV4 の署名が要るので、exporter には [`sigv4::SigV4HttpClient`] を渡す。
//!
//! - 送り先は `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` / `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`
//!   (無ければ `OTEL_EXPORTER_OTLP_ENDPOINT` に `/v1/traces` / `/v1/metrics` を付ける)。
//!   どちらも無ければ完全に無効化する (ローカル開発を壊さない)
//! - 署名の認証情報は起動後に tokio 側で取得して [`Telemetry::credentials`] に入れる
//! - trace ID は X-Ray 互換の ID generator で作る
//! - metrics は PromQL の `rate()` / `histogram_quantile()` 前提の cumulative
//!   temporality (SDK デフォルト) で送る
//! - Lambda は同一ラベルのサンドボックスが並行に存在し得るため、
//!   `service.instance.id` でプロセスごとに系列を分離する (これが無いと複数
//!   プロセスの cumulative 値が混ざって rate() が壊れる)
//! - Lambda は invoke 間で freeze されるため、batch processor / periodic reader の
//!   バックグラウンド export だけに頼らず、リクエスト処理後に `flush()` を呼んで
//!   ベストエフォートで送り切る

pub mod sigv4;

use std::sync::{Arc, OnceLock, RwLock};
use std::time::Duration;

use opentelemetry::{KeyValue, global};
use opentelemetry_aws::trace::XrayIdGenerator;
use opentelemetry_otlp::{Protocol, WithExportConfig, WithHttpConfig};
use opentelemetry_sdk::Resource;
use opentelemetry_sdk::metrics::{PeriodicReader, SdkMeterProvider};
use opentelemetry_sdk::trace::{SdkTracer, SdkTracerProvider};

static PROVIDERS: OnceLock<(SdkTracerProvider, SdkMeterProvider)> = OnceLock::new();

/// tracing-opentelemetry layer に渡す tracer と、署名に使う認証情報の置き場。
pub struct Telemetry {
    pub tracer: SdkTracer,
    /// 起動後に AWS の認証情報を入れる。入るまでの AWS 宛ての送信は失敗する
    pub credentials: sigv4::CredentialsSlot,
}

fn env_endpoint(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// signal ごとの送り先。signal 専用の変数が無ければ共通の変数にパスを付ける。
fn signal_endpoint(signal_var: &str, path: &str) -> Option<String> {
    env_endpoint(signal_var).or_else(|| {
        env_endpoint("OTEL_EXPORTER_OTLP_ENDPOINT")
            .map(|base| format!("{}{path}", base.trim_end_matches('/')))
    })
}

/// OTel SDK を初期化する。送り先が無ければ `None`。
///
/// OTLP/HTTP exporter (reqwest blocking client) の生成は async runtime 上で行うと
/// panic する既知の問題があるため、tokio runtime 起動 **前** に呼ぶこと。
pub fn init_telemetry() -> Option<Telemetry> {
    let traces_endpoint = signal_endpoint("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "/v1/traces")?;
    let metrics_endpoint = signal_endpoint("OTEL_EXPORTER_OTLP_METRICS_ENDPOINT", "/v1/metrics")?;

    let credentials: sigv4::CredentialsSlot = Arc::new(RwLock::new(None));
    let http_client = match reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
    {
        Ok(client) => sigv4::SigV4HttpClient::new(client, credentials.clone()),
        Err(e) => {
            eprintln!("telemetry: failed to build HTTP client: {e}");
            return None;
        }
    };

    let service_name =
        std::env::var("OTEL_SERVICE_NAME").unwrap_or_else(|_| "blog-api".to_string());
    let resource = Resource::builder()
        .with_service_name(service_name)
        .with_attribute(KeyValue::new(
            "service.instance.id",
            uuid::Uuid::new_v4().to_string(),
        ))
        .build();

    let span_exporter = match opentelemetry_otlp::SpanExporter::builder()
        .with_http()
        .with_protocol(Protocol::HttpBinary)
        .with_endpoint(traces_endpoint)
        .with_http_client(http_client.clone())
        .build()
    {
        Ok(exporter) => exporter,
        Err(e) => {
            eprintln!("telemetry: failed to build OTLP span exporter: {e}");
            return None;
        }
    };

    // temporality はデフォルトの cumulative。CloudWatch OTel Metrics を PromQL
    // (rate / histogram_quantile) で読む前提のため Prometheus 同様 cumulative が正。
    let metric_exporter = match opentelemetry_otlp::MetricExporter::builder()
        .with_http()
        .with_protocol(Protocol::HttpBinary)
        .with_endpoint(metrics_endpoint)
        .with_http_client(http_client)
        .build()
    {
        Ok(exporter) => exporter,
        Err(e) => {
            eprintln!("telemetry: failed to build OTLP metric exporter: {e}");
            return None;
        }
    };

    let tracer_provider = SdkTracerProvider::builder()
        .with_batch_exporter(span_exporter)
        .with_id_generator(XrayIdGenerator::default())
        .with_resource(resource.clone())
        .build();

    let meter_provider = SdkMeterProvider::builder()
        .with_reader(
            PeriodicReader::builder(metric_exporter)
                .with_interval(Duration::from_secs(60))
                .build(),
        )
        .with_resource(resource)
        .build();

    use opentelemetry::trace::TracerProvider as _;
    let tracer = tracer_provider.tracer("blog-api");

    global::set_meter_provider(meter_provider.clone());
    let _ = PROVIDERS.set((tracer_provider, meter_provider));

    Some(Telemetry {
        tracer,
        credentials,
    })
}

/// 溜まっている traces / metrics をベストエフォートで export する。
///
/// force_flush は同期ブロックするため、リクエストのレイテンシに乗せないよう
/// 別スレッドで実行する。Lambda が直後に freeze された場合は次の invoke 中に
/// 送信が完了する。
pub fn flush() {
    let Some((tracer_provider, meter_provider)) = PROVIDERS.get() else {
        return;
    };
    let tracer_provider = tracer_provider.clone();
    let meter_provider = meter_provider.clone();
    std::thread::spawn(move || {
        let _ = tracer_provider.force_flush();
        let _ = meter_provider.force_flush();
    });
}

/// プロセス終了前の明示 shutdown (ローカル実行向け。Lambda では呼ばれない)。
pub fn shutdown() {
    if let Some((tracer_provider, meter_provider)) = PROVIDERS.get() {
        let _ = tracer_provider.shutdown();
        let _ = meter_provider.shutdown();
    }
}

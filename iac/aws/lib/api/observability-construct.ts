import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import { Construct } from 'constructs';

// blog-api と公開サイトのダッシュボード。2 種類のデータで組む。
//
// 1. blog-api の OTel メトリクス。blog-api が CloudWatch の OTLP エンドポイントへ SigV4 で
//    直接送り (apps/blog-api/shared/src/telemetry)、CloudWatch OTel Metrics に格納されて
//    PromQL で参照する。
// 2. Lambda の標準メトリクスとアプリのログ (app.request)。Web Function (Next.js、blog-api の
//    公開 API と Webhook の受け口) のメトリクスは AWS/Lambda/Web にあり、リクエスト数、
//    ステータスの区分、同時リクエスト数は出るが、レイテンシは出ないので、アプリがリクエストごとに
//    1 行出す app.request の durationMs を Logs Insights で集計する。Event Function
//    (Webhook の同期処理) は通常の Lambda なので AWS/Lambda。
//
// OTel メトリクスの PromQL 上の見え方は次のとおり。
//
// PromQL 上の見え方 (dev 環境の実データで確認済み):
// - ドット入りメトリクス名は {"db.query.duration", ...} の引用構文で参照
// - OTLP histogram は _bucket 系列に分解されず native histogram として格納される。
//   histogram_quantile(0.95, sum(rate({...}[15m]))) の形で直接クエリする
//   (`sum by (le)` や `_bucket` サフィックスは不要)
// - resource 属性は "@resource.service.name" 等のラベルとして付与される
//
// 注意: cumulative temporality のため、1 サンプルしか持たない系列 (一度だけ
// invoke されて消えた Lambda インスタンス等) は rate() に反映されない。
// リクエスト単位の悉皆データは X-Ray のトレース (Transaction Search) か app.request のログで確認する。

interface PromqlQuery {
  id: string;
  query: string;
  label?: string;
}

// CDK L2 (GraphWidget) は Classic メトリクス専用のため、dashboard body の
// `type: chart` ウィジェット (PromQL 対応) を直接出力する薄いラッパー。
class PromqlChartWidget extends cloudwatch.ConcreteWidget {
  private readonly title: string;
  private readonly queries: PromqlQuery[];

  constructor(props: { title: string; queries: PromqlQuery[]; width?: number; height?: number }) {
    super(props.width ?? 8, props.height ?? 6);
    this.title = props.title;
    this.queries = props.queries;
  }

  toJson(): Record<string, unknown>[] {
    return [
      {
        type: 'chart',
        x: this.x,
        y: this.y,
        width: this.width,
        height: this.height,
        properties: {
          view: 'line',
          title: this.title,
          region: cdk.Aws.REGION,
          data: {
            queries: this.queries.map((q) => ({
              id: q.id,
              type: 'cloudwatch-metrics',
              language: 'PromQL',
              query: q.query,
              ...(q.label ? { label: q.label } : {}),
            })),
          },
          // ドキュメント上は省略可だが、無いとコンソールのレンダラーが
          // style.markOptions 参照で落ちて "Something went wrong" になる
          // (2026-07 時点の実測)。明示的にデフォルト相当を指定する。
          plotOptions: {
            legend: { position: 'bottom', show: true },
            style: {
              lineOptions: {
                width: 2,
                pattern: 'solid',
                spline: false,
                filled: false,
                stacked: false,
              },
              markOptions: { enabled: false },
            },
          },
        },
      },
    ];
  }
}

const serviceMatcher = (serviceName: string): string => `"@resource.service.name"="${serviceName}"`;

// histogram の p50/p95/p99。rate window は SELECT 1 プローブ間隔 (5 分) でも
// 2 サンプル以上入るよう 15m にしている。
const latencyQuantiles = (metricName: string, serviceName: string): PromqlQuery[] =>
  [
    { quantile: '0.5', label: 'p50' },
    { quantile: '0.95', label: 'p95' },
    { quantile: '0.99', label: 'p99' },
  ].map(({ quantile, label }) => ({
    id: label,
    label,
    query: `histogram_quantile(${quantile}, sum(rate({"${metricName}", ${serviceMatcher(serviceName)}}[15m])))`,
  }));

const counterIncrease = (id: string, metricName: string, serviceName: string): PromqlQuery => ({
  id,
  label: `${metricName} (15m)`,
  query: `sum(increase({"${metricName}", ${serviceMatcher(serviceName)}}[15m]))`,
});

const PERIOD = cdk.Duration.minutes(15);

// Web Function は既定のエンドポイント (prod) でリクエストを受ける
const WEB_ENDPOINT = 'prod';

const webMetric = (
  functionName: string,
  metricName: string,
  statistic: string,
  label: string,
  withEndpoint: boolean,
): cloudwatch.Metric =>
  new cloudwatch.Metric({
    namespace: 'AWS/Lambda/Web',
    metricName,
    dimensionsMap: {
      FunctionName: functionName,
      ...(withEndpoint ? { EndpointName: WEB_ENDPOINT } : {}),
    },
    statistic,
    label,
    period: PERIOD,
  });

const eventMetric = (
  functionName: string,
  metricName: string,
  statistic: string,
  label: string,
): cloudwatch.Metric =>
  new cloudwatch.Metric({
    namespace: 'AWS/Lambda',
    metricName,
    dimensionsMap: { FunctionName: functionName },
    statistic,
    label,
    period: PERIOD,
  });

// Web Function 1 つぶんの行: リクエストとエラー、レイテンシ (ログ)、同時リクエスト数
const webFunctionRow = (title: string, functionName: string): cloudwatch.IWidget[] => [
  new cloudwatch.GraphWidget({
    title: `${title}: requests (15m)`,
    left: [
      webMetric(functionName, 'ExecutedRequests', 'Sum', 'requests', true),
      webMetric(functionName, 'HTTPResponseStatusClass4XX', 'Sum', '4xx', true),
      webMetric(functionName, 'HTTPResponseStatusClass5XX', 'Sum', '5xx', true),
    ],
    width: 8,
  }),
  new cloudwatch.LogQueryWidget({
    title: `${title}: latency (app.request, ms)`,
    logGroupNames: [`/aws/lambda-web/${functionName}`],
    queryLines: [
      'filter type = "app.request"',
      'stats pct(durationMs, 50) as p50, pct(durationMs, 95) as p95, pct(durationMs, 99) as p99 by bin(15m)',
    ],
    view: cloudwatch.LogQueryVisualizationType.LINE,
    width: 8,
  }),
  new cloudwatch.GraphWidget({
    title: `${title}: concurrency`,
    left: [
      webMetric(
        functionName,
        'EnvironmentConcurrentRequests',
        'Maximum',
        'concurrent requests',
        false,
      ),
    ],
    width: 8,
  }),
];

// OTel のグラフの読み方:
// - db.healthcheck.duration (SELECT 1) が遅い -> 経路 (接続、IAM トークン、TLS) 側
// - SELECT 1 が速く db.query.duration だけ遅い -> SQL / DSQL 側か結果転送
//
// SELECT 1 ベースラインは EventBridge API Destination が /health/db を定期的に
// 叩いて供給する。間隔が短いと実行環境が常時 warm に保たれて cold start が
// 観測できなくなる。Lambda Web Functions の実行環境は最後のリクエストから
// 5〜7 分ほどで消える (2026-10-23 の dev の実測) ため、5 分毎だと常に 1 台残り、
// メモリ (2 GB 固定、実行環境がある間ずっと課金) が月 $22 ほどかかる。
// 間隔はそれより長くし、cold start 込みの実態が見えるようにする。
export class ObservabilityConstruct extends Construct {
  constructor(
    scope: Construct,
    id: string,
    props: {
      physicalPrefix: string;
      /** blog-api のベース URL (CloudFront の /api) */
      apiBaseUrl: string;
      /** blog-api の OTel の service.name */
      lambdaServiceName: string;
      /** /health/db を叩く間隔 (分)。未指定なら定期供給を作らない */
      healthcheckProbeIntervalMinutes?: number;
    },
  ) {
    super(scope, id);

    // ---- db.healthcheck.duration の定期供給 (SELECT 1) ----
    // /health/db は公開エンドポイントのため認証は不要だが、EventBridge Connection
    // は auth 設定が必須なのでダミーヘッダーを渡す。
    if (props.healthcheckProbeIntervalMinutes !== undefined) {
      const healthcheckConnection = new events.Connection(this, 'HealthcheckConnection', {
        authorization: events.Authorization.apiKey(
          'x-healthcheck-probe',
          cdk.SecretValue.unsafePlainText('scheduled-baseline-probe'),
        ),
        description: 'Dummy auth header for public /health/db probe',
      });

      const healthcheckDestination = new events.ApiDestination(this, 'HealthcheckDestination', {
        connection: healthcheckConnection,
        endpoint: `${props.apiBaseUrl}/health/db`,
        httpMethod: events.HttpMethod.GET,
        rateLimitPerSecond: 1,
        description: 'Periodic SELECT 1 baseline probe (db.healthcheck.duration)',
      });

      new events.Rule(this, 'HealthcheckRule', {
        ruleName: `${props.physicalPrefix}-db-healthcheck-probe`,
        schedule: events.Schedule.rate(cdk.Duration.minutes(props.healthcheckProbeIntervalMinutes)),
        targets: [
          new targets.ApiDestination(healthcheckDestination, {
            retryAttempts: 0,
            maxEventAge: cdk.Duration.minutes(1),
          }),
        ],
      });
    }

    // ---- CloudWatch Dashboard (PromQL / OTel Metrics) ----
    const dashboard = new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: `${props.physicalPrefix}-observability`,
    });

    dashboard.addWidgets(
      new PromqlChartWidget({
        title: 'Lambda request latency',
        queries: latencyQuantiles('app.request.duration', props.lambdaServiceName),
      }),
      new PromqlChartWidget({
        title: 'DB client latency',
        queries: latencyQuantiles('db.query.duration', props.lambdaServiceName),
      }),
      new PromqlChartWidget({
        title: 'DB baseline latency (SELECT 1)',
        queries: latencyQuantiles('db.healthcheck.duration', props.lambdaServiceName),
      }),
    );

    dashboard.addWidgets(
      new PromqlChartWidget({
        title: 'DB connection latency',
        queries: latencyQuantiles('db.connection.duration', props.lambdaServiceName),
      }),
      new PromqlChartWidget({
        title: 'Lambda cold starts / DB errors',
        queries: [
          counterIncrease('coldstarts', 'lambda.cold_start.count', props.lambdaServiceName),
          counterIncrease('dberrors', 'db.query.error.count', props.lambdaServiceName),
        ],
      }),
    );

    // ---- Lambda の標準メトリクスと app.request のログ ----
    const blogApiWeb = `${props.physicalPrefix}-blog-api-web`;
    const blogApiEvent = `${props.physicalPrefix}-blog-api`;
    const web = `${props.physicalPrefix}-web`;

    dashboard.addWidgets(...webFunctionRow('blog-api', blogApiWeb));
    dashboard.addWidgets(...webFunctionRow('web (Next.js)', web));

    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'blog-api event function: invocations (15m)',
        left: [
          eventMetric(blogApiEvent, 'Invocations', 'Sum', 'invocations'),
          eventMetric(blogApiEvent, 'Errors', 'Sum', 'errors'),
          eventMetric(blogApiEvent, 'Throttles', 'Sum', 'throttles'),
          eventMetric(blogApiEvent, 'AsyncEventsDropped', 'Sum', 'async events dropped'),
        ],
        width: 8,
      }),
      new cloudwatch.GraphWidget({
        title: 'blog-api event function: duration (ms)',
        left: [
          eventMetric(blogApiEvent, 'Duration', 'p50', 'p50'),
          eventMetric(blogApiEvent, 'Duration', 'p95', 'p95'),
          eventMetric(blogApiEvent, 'Duration', 'Maximum', 'max'),
        ],
        width: 8,
      }),
      new cloudwatch.LogQueryWidget({
        title: 'web (Next.js) cold starts (app.request, 1h)',
        logGroupNames: [`/aws/lambda-web/${web}`],
        queryLines: [
          'filter type = "app.request"',
          'stats sum(coldStart) as coldStarts by bin(1h)',
        ],
        view: cloudwatch.LogQueryVisualizationType.BAR,
        width: 8,
      }),
    );
  }
}

import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import { Construct } from 'constructs';

// Lambda の標準メトリクスとアプリのログ (app.request) で組むダッシュボード。
//
// - Web Function (Next.js、blog-api の公開 API と Webhook の受け口) のメトリクスは
//   AWS/Lambda/Web にある。リクエスト数、ステータスの区分、同時リクエスト数は出るが、
//   レイテンシは出ないので、アプリがリクエストごとに 1 行出す app.request の durationMs を
//   Logs Insights で集計する
// - Event Function (Webhook の同期処理) は通常の Lambda なので AWS/Lambda
// - cold start は app.request の coldStart で数える (apps/blog-api/api/src/request_start.rs)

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

/**
 * blog-api と公開サイトのダッシュボードと、/health/db の定期プローブ。
 */
export class ObservabilityConstruct extends Construct {
  constructor(
    scope: Construct,
    id: string,
    props: {
      physicalPrefix: string;
      /** blog-api のベース URL (CloudFront の /api) */
      apiBaseUrl: string;
      /** /health/db を叩く間隔 (分)。未指定なら定期プローブを作らない */
      healthcheckProbeIntervalMinutes?: number;
    },
  ) {
    super(scope, id);

    // ---- /health/db の定期プローブ (SELECT 1) ----
    // DB まで届くかを定期的に確かめる。間隔が短いと実行環境が常に残って cold start が
    // 見えなくなる。Lambda Web Functions の実行環境は最後のリクエストから 5〜7 分ほどで
    // 消える (2026-10-23 の dev の実測) ため、5 分毎だと常に 1 台残り、メモリ (2 GB
    // 固定、実行環境がある間ずっと課金) が月 $22 ほどかかる。間隔はそれより長くする。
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
        description: 'Periodic /health/db probe (SELECT 1)',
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

    // ---- CloudWatch Dashboard ----
    const blogApiWeb = `${props.physicalPrefix}-blog-api-web`;
    const blogApiEvent = `${props.physicalPrefix}-blog-api`;
    const web = `${props.physicalPrefix}-web`;

    const dashboard = new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: `${props.physicalPrefix}-observability`,
    });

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
        title: 'cold starts (app.request, 1h)',
        logGroupNames: [`/aws/lambda-web/${blogApiWeb}`, `/aws/lambda-web/${web}`],
        queryLines: [
          'filter type = "app.request"',
          'stats sum(coldStart) as coldStarts by @log, bin(1h)',
        ],
        view: cloudwatch.LogQueryVisualizationType.BAR,
        width: 8,
      }),
    );
  }
}

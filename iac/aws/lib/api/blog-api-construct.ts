import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import type * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { lookupSecureString } from '../ssm-secure.js';
import { WebFunction } from '../web-function.js';
import { blogApiEventFunctionCode, blogApiWebFunctionCode } from '../web-function-package.js';

// blog-api は同じ Rust のコードを 2 つの関数で動かす。
// - Web Function: HTTP をすべて受ける (CloudFront の /api/* から OAC 経由)。GitHub webhook は
//   署名を検証したら Event Function へ Event invoke して即座に 200 を返す
// - Event Function: Event invoke のペイロードを LWA が POST /events へ転送し、webhook の実処理
//   (全記事スキャン) を行う。Web Functions は HTTP しか受けられないため残す
// DB は Aurora DSQL。公開エンドポイントへ IAM 認証 (dsql:DbConnect) で繋ぐので、どちらの関数も VPC に入れない
export class BlogAPIConstruct extends Construct {
  public readonly webFunction: WebFunction;
  /** Event Function の実行ロール。webhook の実処理 (記事と画像の同期) はこのロールで動く */
  public readonly eventFunctionRole: iam.IRole;

  constructor(
    scope: Construct,
    id: string,
    props: {
      physicalPrefix: string;
      webFunctionCodeBucket: s3.Bucket;
      /** Web Function の endpoint が使える実行環境の上限 */
      webFunctionMaxEnvironments: number;
      dsql: {
        clusterEndpoint: string;
        clusterArn: string;
        /**
         * 接続に使う DB ロール。ロールと権限、IAM ロールとの対応付け (AWS IAM GRANT) は
         * main スタックの DsqlAccessConstruct が持つ。ここではクラスタへの dsql:DbConnect だけを許可する
         */
        dbRole: string;
      };
      blogApiEnv: {
        githubAppId: string;
        githubAppSecretPemKeyName: string;
        githubWebhookSecretKeyName: string;
        cloudinaryCloudName: string;
        cloudinaryApiKey: string;
        cloudinaryApiSecretKeyName: string;
      };
      /** 記事リポジトリの中で記事を読むディレクトリ。webhook は直下の .md だけを読む */
      articlesDir: string;
      /** 記事の画像の同期。webhook が記事より先に、リポジトリの画像をバケットに揃える */
      articleImages: {
        bucket: s3.IBucket;
        /** 記事リポジトリの中で画像を置くディレクトリ */
        dir: string;
        /** 公開サイトの distribution ID を入れた SSM パラメータ。差し替えた画像のキャッシュを消すときに読む */
        distributionIdParameterName: string;
      };
      /**
       * materials の同期（/admin の materials の画面）。webhook が記事リポジトリの materials を
       * このバケットの materials/ に揃える。admin を有効にしたステージだけ
       */
      materials?: {
        bucket: s3.IBucket;
        /** 記事リポジトリの中で materials を置くディレクトリ */
        dir: string;
      };
      observability: {
        // OTel resource の service.name。ObservabilityConstruct の dashboard
        // dimension と一致させるため main-stack 側で一元的に決める。
        otelServiceName: string;
      };
      /**
       * /api/admin/* の署名付き Cookie を確かめ直す公開鍵 (PEM)。無ければ admin の API は 503 を返す
       * (CloudFront の key group が先に確かめるが、blog-api だけでも閉じるようにする)
       */
      adminCookiePublicKey?: string;
    },
  ) {
    super(scope, id);

    const lookup = (id: string, parameterName: string) =>
      lookupSecureString(this, id, parameterName);

    const ghAppSecretPem = lookup('GhAppSecretLookup', props.blogApiEnv.githubAppSecretPemKeyName);
    const ghWebhookSecret = lookup(
      'GhWebhookSecretLookup',
      props.blogApiEnv.githubWebhookSecretKeyName,
    );
    const cloudinaryApiSecret = lookup(
      'CloudinaryApiSecretLookup',
      props.blogApiEnv.cloudinaryApiSecretKeyName,
    );

    // 2 つの関数で共通のアプリ設定
    const apiEnvironment: Record<string, string> = {
      DSQL_CLUSTER_ENDPOINT: props.dsql.clusterEndpoint,
      DSQL_DB_USER: props.dsql.dbRole,
      // OTel は Collector を挟まず CloudWatch の OTLP エンドポイントへ SigV4 で送る
      // (traces は X-Ray の Transaction Search、metrics は CloudWatch OTel Metrics)
      OTEL_SERVICE_NAME: props.observability.otelServiceName,
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `https://xray.${cdk.Aws.REGION}.amazonaws.com/v1/traces`,
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `https://monitoring.${cdk.Aws.REGION}.amazonaws.com/v1/metrics`,
      GH_APP_ID: props.blogApiEnv.githubAppId,
      GH_APP_SECRET_PEM: ghAppSecretPem,
      GH_WEBHOOK_SECRET: ghWebhookSecret,
      ARTICLES_DIR: props.articlesDir,
      CLOUDINARY_CLOUD_NAME: props.blogApiEnv.cloudinaryCloudName,
      CLOUDINARY_API_KEY: props.blogApiEnv.cloudinaryApiKey,
      CLOUDINARY_API_SECRET: cloudinaryApiSecret,
    };

    // ---- Event Function (webhook の実処理) ----
    const eventFunction = new lambda.DockerImageFunction(this, 'WebApiLambda', {
      functionName: `${props.physicalPrefix}-blog-api`,
      code: blogApiEventFunctionCode(this),
      memorySize: 1024,
      timeout: cdk.Duration.seconds(15 * 60),
      architecture: lambda.Architecture.ARM_64,
      loggingFormat: lambda.LoggingFormat.JSON,
      logGroup: new logs.LogGroup(this, 'BlogApiLogGroup', {
        logGroupName: `/aws/lambda/${props.physicalPrefix}-blog-api`,
        retention: logs.RetentionDays.TWO_WEEKS,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
      environment: {
        ...apiEnvironment,
        // Web Function からの Event invoke のペイロードを LWA がアプリの POST /events へ転送する
        // （デフォルト値だが挙動を明示するため宣言）
        AWS_LWA_PASS_THROUGH_PATH: '/events',
        // 記事の画像の同期は Event Function でだけ行う
        IMAGES_DIR: props.articleImages.dir,
        IMAGES_BUCKET: props.articleImages.bucket.bucketName,
        SITE_DISTRIBUTION_ID_PARAMETER: props.articleImages.distributionIdParameterName,
        // materials の同期も Event Function でだけ行う
        ...(props.materials && {
          MATERIALS_DIR: props.materials.dir,
          MATERIALS_BUCKET: props.materials.bucket.bucketName,
        }),
        // 既定の HTTP だと readiness チェックの GET / が起動直後に届き、cold start
        // (apps/blog-api/api/src/request_start.rs) として数えられる。ポートが開いたかだけを見る
        AWS_LWA_READINESS_CHECK_PROTOCOL: 'tcp',
      },
    });

    // ---- Web Function (HTTP 全般) ----
    this.webFunction = new WebFunction(this, 'WebFunction', {
      functionName: `${props.physicalPrefix}-blog-api-web`,
      codeBucket: props.webFunctionCodeBucket,
      code: blogApiWebFunctionCode(),
      timeoutSeconds: 30,
      maxEnvironments: props.webFunctionMaxEnvironments,
      environment: {
        ...apiEnvironment,
        // webhook の実処理を逃がす先
        EVENT_FUNCTION_NAME: eventFunction.functionName,
        ...(props.adminCookiePublicKey && { ADMIN_COOKIE_PUBLIC_KEY: props.adminCookiePublicKey }),
      },
    });
    eventFunction.grantInvoke(this.webFunction.role);
    this.eventFunctionRole = eventFunction.role as iam.IRole;

    // 画像 (images/) と同期の記録 (sync/) の読み書き、git から消えた画像の削除
    const imagesBucket = props.articleImages.bucket;
    eventFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
        resources: [imagesBucket.arnForObjects('images/*'), imagesBucket.arnForObjects('sync/*')],
      }),
    );
    // 無いキーの GetObject を 403 ではなく 404 (NoSuchKey) で返させる。初回は同期の記録が無い
    eventFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:ListBucket'],
        resources: [imagesBucket.bucketArn],
      }),
    );
    // materials（materials/）と同期の記録（sync/）の読み書きと削除
    if (props.materials) {
      const materialsBucket = props.materials.bucket;
      eventFunction.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
          resources: [
            materialsBucket.arnForObjects('materials/*'),
            materialsBucket.arnForObjects('sync/*'),
          ],
        }),
      );
      eventFunction.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ['s3:ListBucket'],
          resources: [materialsBucket.bucketArn],
        }),
      );
    }
    // 差し替えた画像のキャッシュを消すときに distribution ID を読む
    eventFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:GetParameter'],
        resources: [
          cdk.Stack.of(this).formatArn({
            service: 'ssm',
            resource: 'parameter',
            resourceName: props.articleImages.distributionIdParameterName.replace(/^\//, ''),
          }),
        ],
      }),
    );

    // 両方の関数が DSQL の認証トークンを作れるようにする。admin 用の dsql:DbConnectAdmin は渡さない
    const dbConnect = new iam.PolicyStatement({
      actions: ['dsql:DbConnect'],
      resources: [props.dsql.clusterArn],
    });
    eventFunction.addToRolePolicy(dbConnect);
    this.webFunction.role.addToPolicy(dbConnect);

    // OTel の送信先 (X-Ray の OTLP traces と CloudWatch の OTLP metrics)。どちらもリソースを絞れない
    const otelExport = new iam.PolicyStatement({
      actions: ['xray:PutTraceSegments', 'cloudwatch:PutMetricData'],
      resources: ['*'],
    });
    eventFunction.addToRolePolicy(otelExport);
    this.webFunction.role.addToPolicy(otelExport);
  }
}

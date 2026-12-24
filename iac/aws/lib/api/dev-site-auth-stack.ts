import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Trigger } from 'aws-cdk-lib/triggers';
import type { Construct } from 'constructs';

const prefix = '/dev/shuntaka/site-auth';
const key = 'basic-v1.json';

// main の synth 中に next build が Web 用パスワードを読むため、先に単独で deploy する。
export class DevSiteAuthStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);

    const password = { passwordLength: 40, excludePunctuation: true };
    const viewer = new secretsmanager.Secret(this, 'Viewer', {
      removalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
      secretName: prefix + '/viewer',
      generateSecretString: {
        ...password,
        secretStringTemplate: JSON.stringify({ username: 'viewer' }),
        generateStringKey: 'password',
      },
    });
    const web = new secretsmanager.Secret(this, 'Web', {
      removalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
      secretName: prefix + '/web',
      generateSecretString: password,
    });
    const mcp = new secretsmanager.Secret(this, 'Mcp', {
      removalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
      secretName: prefix + '/mcp',
      generateSecretString: password,
    });

    // CloudFront の初回インポート専用。保存するのは照合用ハッシュだけ。
    const source = new s3.Bucket(this, 'ImportBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      lifecycleRules: [{ expiration: cdk.Duration.days(1) }],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    // パスワードだけの自動更新は KVS のハッシュと不整合になる。
    for (const secret of [viewer, web, mcp]) {
      cdk.Validations.of(secret).acknowledge({
        id: 'AwsSolutions-SMG4',
        reason:
          '認証情報の更新には CloudFront のハッシュと利用側の同時切り替えが必要なため、自動ローテーションしない。',
      });
    }
    cdk.Validations.of(source).acknowledge({
      id: 'AwsSolutions-S1',
      reason:
        '初回インポート用のハッシュ1ファイルだけを保管し、1日で失効させる。専用のアクセスログバケットは設けない。',
    });
    const logGroup = new logs.LogGroup(this, 'ImportLogs', {
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const role = new iam.Role(this, 'ImportRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [logGroup.logGroupArn],
      }),
    );
    const writer = new lambda.Function(this, 'WriteImport', {
      runtime: lambda.Runtime.NODEJS_24_X,
      role,
      logGroup,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(
        fileURLToPath(new URL('./dev-site-auth-import/', import.meta.url)),
      ),
      timeout: cdk.Duration.seconds(60),
      environment: {
        VIEWER: viewer.secretArn,
        WEB: web.secretArn,
        MCP: mcp.secretArn,
        BUCKET: source.bucketName,
        KEY: key,
      },
    });
    writer.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'],
        resources: [viewer.secretArn, web.secretArn, mcp.secretArn],
      }),
    );
    writer.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:PutObject'],
        resources: [source.arnForObjects(key)],
      }),
    );

    const store = new cloudfront.KeyValueStore(this, 'Store', {
      keyValueStoreName: 'd-st-site-auth',
      source: cloudfront.ImportSource.fromBucket(source, key),
    });
    new Trigger(this, 'Initialize', {
      handler: writer,
      executeOnHandlerChange: false,
      executeBefore: [store],
    });

    new ssm.StringParameter(this, 'StoreArn', {
      parameterName: prefix + '/store-arn',
      stringValue: store.keyValueStoreArn,
    });
    new ssm.StringParameter(this, 'McpSecretArn', {
      parameterName: prefix + '/mcp-secret-arn',
      stringValue: mcp.secretArn,
    });
  }
}

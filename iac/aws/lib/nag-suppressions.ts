import type * as cdk from 'aws-cdk-lib';
import { Validations } from 'aws-cdk-lib';

interface NagAcknowledgment {
  id: string;
  reason: string;
}

// Validations.of().acknowledge() は id 中の '::' を prefix 区切りとして解釈し、
// '::' を2回以上含む id (AwsSolutions-IAM4 の Policy ARN finding 等) を
// InvalidValidationId で拒否するため、cdk-nag が読むメタデータキーへ直接記録する。
const acknowledgeRules = (stack: cdk.Stack, rules: NagAcknowledgment[]): void => {
  for (const rule of rules) {
    stack.node.addMetadata(Validations.ACKNOWLEDGED_RULES_METADATA_KEY, {
      [rule.id]: rule.reason,
    });
  }
};

export const applyDeployRoleSuppressions = (stack: cdk.Stack): void => {
  const iam4Reason =
    'TODO(別PR): デプロイロールの AWS 管理ポリシー (CloudFormationFullAccess / IAMFullAccess / S3FullAccess) を Permissions Boundary + カスタマー管理ポリシーへ置き換える。';
  const iam5Reason =
    'TODO(別PR): デプロイロールのインライン IAM ステートメントの wildcard アクション / リソースをスコープ縮小する。';
  acknowledgeRules(stack, [
    ...[
      'Policy::arn:<AWS::Partition>:iam::aws:policy/AWSCloudFormationFullAccess',
      'Policy::arn:<AWS::Partition>:iam::aws:policy/IAMFullAccess',
      'Policy::arn:<AWS::Partition>:iam::aws:policy/AmazonS3FullAccess',
    ].map((finding) => ({ id: `AwsSolutions-IAM4[${finding}]`, reason: iam4Reason })),
    ...[
      'Action::lambda:*',
      'Action::apigateway:*',
      'Action::route53:*',
      'Action::acm:*',
      'Action::logs:*',
      'Action::cloudwatch:*',
      'Action::events:*',
      'Action::cloudfront:*',
      'Action::secretsmanager:*',
      'Resource::*',
    ].map((finding) => ({ id: `AwsSolutions-IAM5[${finding}]`, reason: iam5Reason })),
  ]);
};

export const applyVirginiaCertificateSuppressions = (stack: cdk.Stack): void => {
  const customResourceLambdaReason =
    'AwsCustomResource (cross-region SSM 読み出し) が生成する CDK 管理の custom resource Lambda。実装は aws-cdk-lib 側の管理物のためポリシー / ランタイムはフレームワーク既定に従う。';
  acknowledgeRules(stack, [
    {
      id: 'AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole]',
      reason: customResourceLambdaReason,
    },
    {
      id: 'AwsSolutions-L1',
      reason: customResourceLambdaReason,
    },
  ]);
};

export const applyMainStackSuppressions = (stack: cdk.Stack): void => {
  const iam4Reason =
    'TODO(別PR): Lambda 実行ロール (Event Function / Web Function) が CDK 既定で利用する AWS 管理ポリシーをカスタマー管理ポリシーに置き換える。';
  const customResourceLambdaReason =
    'BucketDeployment / autoDeleteObjects / AwsCustomResource が生成する CDK 管理の custom resource Lambda。実装は aws-cdk-lib 側の管理物のためポリシー / ランタイムはフレームワーク既定に従う。';
  const bucketDeploymentWildcardReason =
    'BucketDeployment と autoDeleteObjects の custom resource はオブジェクトキーへ動的にアクセスするため bucket/* のワイルドカードを許容する。バケットは Web Function のコード置き場専用。';
  acknowledgeRules(stack, [
    {
      id: 'AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole]',
      reason: iam4Reason,
    },
    {
      id: 'AwsSolutions-L1',
      reason: customResourceLambdaReason,
    },
    {
      id: 'AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForBackup]',
      reason:
        'AWS Backup が DSQL のバックアップを取るための AWS 管理ポリシー (BackupPlan.addSelection の既定)。対象はバックアップの選択で 1 つのクラスタに絞っている。',
    },
    {
      id: 'AwsSolutions-IAM5[Resource::*]',
      reason:
        'blog-api が OTel を CloudWatch の OTLP エンドポイントへ送るための xray:PutTraceSegments と cloudwatch:PutMetricData。どちらもリソースレベルの制限を持たないため Resource は * になる (https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch-OTLPEndpoint.html)。',
    },
    {
      id: 'AwsSolutions-IAM5[Resource::<BlogAPIWebApiLambda34B678B7.Arn>:*]',
      reason:
        'Web Function が webhook の実処理を Event Function へ Event invoke するための grantInvoke。:* はバージョン / エイリアス修飾子で、対象の関数は Event Function 1 つに限定されている。',
    },
    ...[
      'Action::s3:Abort*',
      'Action::s3:DeleteObject*',
      'Action::s3:GetBucket*',
      'Action::s3:GetObject*',
      'Action::s3:List*',
      'Resource::<WebFunctionCodeBucket1D283E48.Arn>/*',
    ].map((finding) => ({
      id: `AwsSolutions-IAM5[${finding}]`,
      reason: bucketDeploymentWildcardReason,
    })),
    ...['images/*', 'sync/*'].map((prefix) => ({
      id: `AwsSolutions-IAM5[Resource::<ArticleImagesBucketB062CC3A.Arn>/${prefix}]`,
      reason:
        'blog-api の Event Function が記事リポジトリの画像 (images/) と同期の記録 (sync/) を読み書きする。キーは記事リポジトリのファイルのパスで決まるため、接頭辞までに絞る。',
    })),
    ...['materials/*', 'sync/*'].map((prefix) => ({
      id: `AwsSolutions-IAM5[Resource::<MaterialsBucket6AC7BAB9.Arn>/${prefix}]`,
      reason:
        'blog-api の Event Function が記事リポジトリの materials (materials/) と同期の記録 (sync/) を読み書きする。キーは記事リポジトリのファイルのパスで決まるため、接頭辞までに絞る。',
    })),
    ...['<AWS::Partition>', 'aws'].map((partition) => ({
      id: `AwsSolutions-IAM5[Resource::arn:${partition}:s3:::cdk-hnb659fds-assets-${stack.account}-${stack.region}/*]`,
      reason:
        'BucketDeployment の custom resource Lambda が CDK bootstrap の asset バケットから Web Function の zip を取得するための CDK 既定権限。',
    })),
    {
      id: 'AwsSolutions-S1',
      reason:
        '個人ブログ用途でサーバーアクセスログ用の追加バケット・コストを持たない方針。書き込み主体は、Web Function のコード置き場は BucketDeployment、記事の画像は blog-api の Event Function のみ。',
    },
    {
      id: 'AwsSolutions-CFR1',
      reason: '公開ブログのため geo restriction は設けない。',
    },
    {
      id: 'AwsSolutions-CFR2',
      reason:
        'TODO(別PR): CloudFront への WAF 導入を検討する。読み取りは public、書き込み (POST /api/webhooks/github) は blog-api 側で X-Hub-Signature-256 の HMAC を検証している。',
    },
    {
      id: 'AwsSolutions-CFR3',
      reason: '個人ブログ用途でアクセスログ用の追加バケット・コストを持たない方針。',
    },
  ]);
};

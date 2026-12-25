import * as cdk from 'aws-cdk-lib';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as xray from 'aws-cdk-lib/aws-xray';
import type { Construct } from 'constructs';

/**
 * CloudWatch Transaction Search (アカウントに 1 つ。dev / prd で共有)。
 *
 * blog-api は OTel の traces を X-Ray の OTLP エンドポイント (https://xray.<region>.amazonaws.com/v1/traces)
 * に直接送る。このエンドポイントは、X-Ray の送り先 (trace segment destination) が CloudWatch Logs の
 * ときしか受け付けない (それ以外は 400)。Transaction Search を有効にすると、span は
 * CloudWatch Logs の aws/spans に入り、そのうち indexingPercentage の割合がトレースの要約として
 * X-Ray に索引される (1% までは無料)。
 *
 * 送り先の切り替えはアカウント全体にかかる。CI のデプロイ対象には入れず、OIDC プロバイダーと同じく
 * 手で 1 回だけデプロイする。
 */
export class TransactionSearchStack extends cdk.Stack {
  constructor(
    scope: Construct,
    id: string,
    props: {
      /** トレースの要約として索引する span の割合 (%) */
      indexingPercentage: number;
    } & cdk.StackProps,
  ) {
    super(scope, id, props);

    const { account, region, partition } = cdk.Stack.of(this);

    // X-Ray が span を aws/spans (と Application Signals の /aws/application-signals/data) に書くための許可
    const policy = new logs.CfnResourcePolicy(this, 'XRaySpansPolicy', {
      policyName: 'TransactionSearchXRayAccess',
      policyDocument: JSON.stringify({
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'TransactionSearchXRayAccess',
            Effect: 'Allow',
            Principal: { Service: 'xray.amazonaws.com' },
            Action: 'logs:PutLogEvents',
            Resource: [
              `arn:${partition}:logs:${region}:${account}:log-group:aws/spans:*`,
              `arn:${partition}:logs:${region}:${account}:log-group:/aws/application-signals/data:*`,
            ],
            Condition: {
              ArnLike: { 'aws:SourceArn': `arn:${partition}:xray:${region}:${account}:*` },
              StringEquals: { 'aws:SourceAccount': account },
            },
          },
        ],
      }),
    });

    const config = new xray.CfnTransactionSearchConfig(this, 'TransactionSearchConfig', {
      indexingPercentage: props.indexingPercentage,
    });
    config.addDependency(policy);
  }
}

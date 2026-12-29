import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as cr from 'aws-cdk-lib/custom-resources';
import type { Construct } from 'constructs';

/**
 * SSM の SecureString をデプロイのときに読み、値のトークンを返す。
 * CFN は Lambda の環境変数に ssm-secure の動的参照を使えないため、AwsCustomResource
 * (deploy-time に Lambda が GetParameter する) 経由で取り出す。値はテンプレートには入らない。
 * AwsCustomResource は既定で API の応答（復号した値）をその Lambda のログに書くので、応答のログを止める
 */
export function lookupSecureString(scope: Construct, id: string, parameterName: string): string {
  const lookup = new cr.AwsCustomResource(scope, id, {
    onUpdate: {
      logging: cr.Logging.withDataHidden(),
      service: 'SSM',
      action: 'GetParameter',
      parameters: { Name: parameterName, WithDecryption: true },
      physicalResourceId: cr.PhysicalResourceId.of(parameterName),
    },
    policy: cr.AwsCustomResourcePolicy.fromStatements([
      new iam.PolicyStatement({
        actions: ['ssm:GetParameter'],
        resources: [
          `arn:aws:ssm:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:parameter${parameterName}`,
        ],
      }),
      new iam.PolicyStatement({
        actions: ['kms:Decrypt'],
        resources: [`arn:aws:kms:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:alias/aws/ssm`],
      }),
    ]),
  });
  return lookup.getResponseField('Parameter.Value');
}

import * as cdk from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as iam from 'aws-cdk-lib/aws-iam';
import type * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { lookupSecureString } from '../ssm-secure.js';
import { WebFunction } from '../web-function.js';
import { authWebFunctionCode } from '../web-function-package.js';

/** /admin のログインで使う SSM パラメータの名前。値は人が入れる（docs の /admin の文書の「人がやること」） */
export type AdminSsmParameters = {
  /** SecureString。Better Auth の署名と暗号化の鍵 */
  betterAuthSecret: string;
  /** String。GitHub OAuth App の client ID */
  githubClientId: string;
  /** SecureString。GitHub OAuth App の client secret */
  githubClientSecret: string;
  /** String。ログインを許す GitHub のユーザー ID（カンマ区切り） */
  allowedGithubIds: string;
  /** String。CloudFront の署名付き Cookie の公開鍵（PEM） */
  cdnCookiePublicKey: string;
  /** SecureString。同じく秘密鍵（PEM） */
  cdnCookiePrivateKey: string;
};

// /admin のログイン（apps/auth の Web Function）と、/api/admin/* と /materials/* を守る CloudFront の key group。
// apps/auth はログイン中のブラウザに、key group の鍵で署名した Cookie を発行する
export class AdminAuthConstruct extends Construct {
  public readonly webFunction: WebFunction;
  public readonly keyGroup: cloudfront.KeyGroup;
  /** blog-api が /api/admin/* の Cookie を確かめ直すのに使う公開鍵（PEM）のトークン */
  public readonly publicKeyPem: string;

  constructor(
    scope: Construct,
    id: string,
    props: {
      physicalPrefix: string;
      siteUrl: string;
      webFunctionCodeBucket: s3.Bucket;
      maxEnvironments: number;
      dsql: { clusterEndpoint: string; clusterArn: string; dbRole: string };
      ssmParameters: AdminSsmParameters;
    },
  ) {
    super(scope, id);
    const names = props.ssmParameters;

    // 公開鍵は秘密ではないので String に置き、CloudFormation のパラメータで読む
    this.publicKeyPem = ssm.StringParameter.valueForStringParameter(this, names.cdnCookiePublicKey);
    const publicKey = new cloudfront.PublicKey(this, 'CdnCookiePublicKey', {
      encodedKey: this.publicKeyPem,
      comment: `${props.physicalPrefix} admin signed cookies`,
    });
    this.keyGroup = new cloudfront.KeyGroup(this, 'CdnCookieKeyGroup', {
      items: [publicKey],
      comment: `${props.physicalPrefix} /api/admin/* and /materials/*`,
    });

    this.webFunction = new WebFunction(this, 'WebFunction', {
      functionName: `${props.physicalPrefix}-auth`,
      codeBucket: props.webFunctionCodeBucket,
      code: authWebFunctionCode(),
      timeoutSeconds: 30,
      maxEnvironments: props.maxEnvironments,
      environment: {
        NODE_ENV: 'production',
        SITE_URL: props.siteUrl,
        DSQL_CLUSTER_ENDPOINT: props.dsql.clusterEndpoint,
        DSQL_DB_USER: props.dsql.dbRole,
        BETTER_AUTH_SECRET: lookupSecureString(
          this,
          'BetterAuthSecretLookup',
          names.betterAuthSecret,
        ),
        GITHUB_CLIENT_ID: ssm.StringParameter.valueForStringParameter(this, names.githubClientId),
        GITHUB_CLIENT_SECRET: lookupSecureString(
          this,
          'GithubClientSecretLookup',
          names.githubClientSecret,
        ),
        ALLOWED_GITHUB_IDS: ssm.StringParameter.valueForStringParameter(
          this,
          names.allowedGithubIds,
        ),
        CDN_COOKIE_KEY_PAIR_ID: publicKey.publicKeyId,
        CDN_COOKIE_PRIVATE_KEY: lookupSecureString(
          this,
          'CdnCookiePrivateKeyLookup',
          names.cdnCookiePrivateKey,
        ),
      },
    });

    // DSQL の認証トークンを作れるようにする。auth スキーマだけを読み書きする DB ロールとの対応付けは
    // tools/dsql-cli の grant が行う（--role auth_app --schema auth）
    this.webFunction.role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['dsql:DbConnect'],
        resources: [props.dsql.clusterArn],
      }),
    );

    new cdk.CfnOutput(this, 'AuthFunctionRoleArn', {
      value: this.webFunction.role.roleArn,
      description: 'dsql-cli grant --role auth_app --schema auth --iam-role-arn <this>',
    });
  }
}

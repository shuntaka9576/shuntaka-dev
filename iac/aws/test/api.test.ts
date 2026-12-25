import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import type * as lambda from 'aws-cdk-lib/aws-lambda';
import { AwsSolutionsChecks } from 'cdk-nag';
import type { Construct } from 'constructs';
import { MainStack } from '../lib/api/main-stack.js';
import { applyMainStackSuppressions } from '../lib/nag-suppressions.js';

// DockerImageFunctionをモックしてDockerビルドをスキップ
vi.mock('aws-cdk-lib/aws-lambda', async (importOriginal) => {
  const actual = await importOriginal<typeof lambda>();
  return {
    ...actual,
    DockerImageFunction: class MockDockerImageFunction extends actual.Function {
      constructor(scope: Construct, id: string, props: lambda.DockerImageFunctionProps) {
        super(scope, id, {
          ...props,
          runtime: actual.Runtime.NODEJS_20_X,
          handler: 'index.handler',
          code: actual.Code.fromInline('exports.handler = () => {}'),
        });
      }
    },
    DockerImageCode: {
      fromImageAsset: () => actual.Code.fromInline('exports.handler = () => {}'),
    },
  };
});

// Web Function の zip 作成 (cargo zigbuild / next build) をスキップし、fixture に差し替える
const webBuildEnvs = vi.hoisted(() => [] as Record<string, string>[]);
vi.mock('../lib/web-function-package.js', async () => {
  const path = await import('node:path');
  const s3deploy = await import('aws-cdk-lib/aws-s3-deployment');
  const fixture = () =>
    s3deploy.Source.asset(path.join(import.meta.dirname, 'fixtures/web-function'));
  return {
    blogApiWebFunctionCode: fixture,
    // DockerImageFunction をモックしているので、イメージは使われない
    blogApiEventFunctionCode: () => undefined,
    webWebFunctionCode: (buildEnv: Record<string, string>) => {
      webBuildEnvs.push(buildEnv);
      return fixture();
    },
  };
});

describe('MainStack', () => {
  function makeStack(stage = 'development', fqdn = 'example.com') {
    const app = new cdk.App();
    const stack = new MainStack(app, 'TestMainStack', {
      projectName: { long: 'test-project', short: 'tp' },
      stageName: { long: stage, short: 'dev' },
      fqdn,
      domain: {
        images: 'images.example.com',
      },
      labs: {
        repoFullName: 'shuntaka9576/lab-contents-dev',
        imagesBucketName: 'tp-dev-lab-assets',
      },
      webFunction: {
        maxEnvironments: 2,
      },
      observability: {
        healthcheckProbeIntervalMinutes: 30,
      },
      web: {
        buildApiUrl: `https://${fqdn}/api`,
        googleTagManagerId: 'GTM-TEST',
      },
      ssmParameters: {
        globalDns: {
          hostedZoneId: '/test/hosted-zone-id',
        },
        virginia: {
          wildcardCertificateArn: '/test/virginia/wildcard-certificate-arn',
        },
        dsql: {
          clusterEndpoint: '/test/dsql/cluster-endpoint',
          clusterArn: '/test/dsql/cluster-arn',
        },
        proxy: {
          vpcId: '/test/tidb-proxy/vpc/id',
          privateSubnetId1: '/test/tidb-proxy/vpc/private-subnet-id-1',
          privateSubnetId2: '/test/tidb-proxy/vpc/private-subnet-id-2',
          sgId: '/test/tidb-proxy/proxy/sg-id',
        },
      },
      lambda: {
        blogApi: {
          githubAppId: '12345',
          githubAppSecretPemKeyName: '/test/gh-app-secret',
          githubWebhookSecretKeyName: '/test/gh-webhook-secret',
          cloudinaryCloudName: 'test-cloud',
          cloudinaryApiKey: 'test-api-key',
          cloudinaryApiSecretKeyName: '/test/cloudinary-secret',
        },
      },
      env: {
        account: '123456789012',
        region: 'ap-northeast-1',
      },
    });

    applyMainStackSuppressions(stack);
    // テスト用に DockerImageFunction を NODEJS_20_X の Function に差し替えているため
    // L1 (latest runtime) ルールが発火する。本番は Docker イメージなので該当しない。
    cdk.Validations.of(stack.node.findChild('BlogAPI').node.findChild('WebApiLambda')).acknowledge({
      id: 'AwsSolutions-L1',
      reason:
        'テスト用に DockerImageFunction をモックして Node.js ランタイム関数に差し替えている。本番は Docker イメージのため非該当。',
    });

    const report = new AwsSolutionsChecks(undefined, { verbose: true }).validateScope(stack);
    expect(report.violations).toEqual([]);
    return Template.fromStack(stack);
  }

  it('snapshot', () => {
    const template = makeStack();
    // NEXT_PUBLIC_* はビルド時に焼き込まれるため、next build に渡る値を確認する。未設定の ID は渡さない
    expect(webBuildEnvs).toEqual([
      {
        NEXT_PUBLIC_SITE_URL: 'https://example.com',
        API_URL: 'https://example.com/api',
        NEXT_PUBLIC_GOOGLE_TAG_MANAGER_ID: 'GTM-TEST',
      },
    ]);

    expect(template.toJSON()).toMatchSnapshot();
  });

  it('dev はキャッシュ検索前に全 behavior を保護し、API のみ書き換える', () => {
    const template = makeStack('dev', 'shuntaka.me');
    const functions = template.findResources('AWS::CloudFront::Function');
    expect(Object.keys(functions)).toHaveLength(2);
    const [dist] = Object.values(template.findResources('AWS::CloudFront::Distribution'));
    const config = dist.Properties.DistributionConfig;
    expect(config.Aliases).toEqual(['shuntaka.me']);
    expect(config.Logging).toBeUndefined();
    expect(config.CacheBehaviors.map((b: { PathPattern: string }) => b.PathPattern).sort()).toEqual(
      ['/_next/static/*', '/api/*'],
    );
    for (const behavior of [config.DefaultCacheBehavior, ...config.CacheBehaviors]) {
      const isApi = behavior.PathPattern === '/api/*';
      expect(behavior.FunctionAssociations).toHaveLength(1);
      const [association] = behavior.FunctionAssociations;
      expect(association.EventType).toBe('viewer-request');
      const fn = functions[association.FunctionARN['Fn::GetAtt'][0]].Properties;
      expect(fn.FunctionConfig.KeyValueStoreAssociations).toHaveLength(1);
      expect(fn.FunctionCode).toContain(`const api = ${isApi};`);
      expect(behavior.ResponseHeadersPolicyId).toBeDefined();
      expect(behavior.ViewerProtocolPolicy).toBe(isApi ? 'https-only' : 'redirect-to-https');
      if (isApi)
        expect(behavior.CachePolicyId).toBe(
          cdk.aws_cloudfront.CachePolicy.CACHING_DISABLED.cachePolicyId,
        );
    }
    template.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: {
        CustomHeadersConfig: {
          Items: [{ Header: 'Cache-Control', Value: 'private, no-store', Override: true }],
        },
      },
    });
    for (const origin of config.Origins) expect(origin.OriginAccessControlId).toBeDefined();
    template.resourcePropertiesCountIs(
      'AWS::Lambda::WebFunctionEndpoint',
      { AuthType: 'IamAuth' },
      2,
    );
    template.hasResourceProperties('AWS::CloudFront::OriginAccessControl', {
      OriginAccessControlConfig: { SigningBehavior: 'always-amz-auth' },
    });
    template.hasResourceProperties('AWS::Lambda::WebFunctionRevision', {
      ServiceConfig: {
        EnvironmentVariables: {
          DEV_WEB_API_PASSWORD:
            '{{resolve:secretsmanager:/dev/shuntaka/site-auth/web:SecretString}}',
        },
      },
    });
    expect(JSON.stringify(template.toJSON())).toContain('/dev/shuntaka/site-auth/store-arn');
  });

  it('prd は従来の API プレフィックス除去だけで認証を追加しない', () => {
    const template = makeStack('prd', 'shuntaka.dev');
    template.resourceCountIs('AWS::CloudFront::Function', 1);
    const json = JSON.stringify(template.toJSON());
    expect(json).toContain('StripApiPrefixFunction');
    expect(json).not.toMatch(
      /DevWebAuth|site-auth|DEV_WEB_API_PASSWORD|www-authenticate|KeyValueStoreAssociations/,
    );
    expect(() => makeStack('dev', 'shuntaka.dev')).toThrow('Unexpected dev site domain');
  });
});

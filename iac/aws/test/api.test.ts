import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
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
    authWebFunctionCode: fixture,
    // DockerImageFunction をモックしているので、イメージは使われない
    blogApiEventFunctionCode: () => undefined,
    webWebFunctionCode: (buildEnv: Record<string, string>) => {
      webBuildEnvs.push(buildEnv);
      return fixture();
    },
  };
});

describe('MainStack', () => {
  function makeStack(
    stage = 'development',
    fqdn = 'example.com',
    dsql: { backupRetentionDays?: number } = { backupRetentionDays: 35 },
    adminEnabled = false,
    context: Record<string, string> = {},
  ) {
    const app = new cdk.App({ context });
    const stack = new MainStack(app, 'TestMainStack', {
      projectName: { long: 'test-project', short: 'tp' },
      stageName: { long: stage, short: 'dev' },
      fqdn,
      webFunction: {
        maxEnvironments: 2,
      },
      observability: {
        healthcheckProbeIntervalMinutes: 30,
      },
      dsql,
      articles: {
        dir: 'shuntaka-dev/articles',
        imagesDir: 'shuntaka-dev/images',
      },
      admin: {
        enabled: adminEnabled,
        materialsDir: 'shuntaka-dev/materials',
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
        site: {
          distributionId: '/test/site/distribution-id',
        },
        admin: {
          betterAuthSecret: '/test/admin/better-auth-secret',
          githubClientId: '/test/admin/github-client-id',
          githubClientSecret: '/test/admin/github-client-secret',
          allowedGithubIds: '/test/admin/allowed-github-ids',
          cdnCookiePublicKey: '/test/admin/cdn-cookie-public-key',
          cdnCookiePrivateKey: '/test/admin/cdn-cookie-private-key',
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

  it('blog-api は VPC に入らず、DSQL へ blog_api ロールで IAM 認証して繋ぐ', () => {
    const template = makeStack();
    const json = JSON.stringify(template.toJSON());
    for (const type of [
      'AWS::EC2::SecurityGroup',
      'AWS::EC2::SecurityGroupIngress',
      'AWS::Lambda::NetworkConnector',
    ])
      template.resourceCountIs(type, 0);
    expect(json).not.toMatch(
      /tidb-proxy\.internal|HTTPS_PROXY|OTEL_EXPORTER_OTLP_ENDPOINT|DATABASE_URL|AWSLambdaVPCAccessExecutionRole/,
    );
    for (const fn of Object.values(template.findResources('AWS::Lambda::Function')))
      expect(fn.Properties.VpcConfig).toBeUndefined();
    for (const revision of Object.values(
      template.findResources('AWS::Lambda::WebFunctionRevision'),
    ))
      expect(revision.Properties.ServiceConfig.EgressNetworkConnectorArn).toBeUndefined();

    const blogApiEnv = {
      DSQL_CLUSTER_ENDPOINT: Match.anyValue(),
      DSQL_DB_USER: 'blog_api',
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: Match.anyValue(),
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: Match.anyValue(),
    };
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: { Variables: Match.objectLike(blogApiEnv) },
    });
    template.hasResourceProperties('AWS::Lambda::WebFunctionRevision', {
      ServiceConfig: { EnvironmentVariables: Match.objectLike(blogApiEnv) },
    });

    // Event Function と Web Function の実行ロールの 2 つに、クラスタへの dsql:DbConnect だけを許す。
    // admin で繋ぐ dsql:DbConnectAdmin は、DB ロールと権限を揃える custom resource の Lambda だけが持つ
    const dsqlStatements = Object.entries(template.findResources('AWS::IAM::Policy')).flatMap(
      ([id, policy]) =>
        policy.Properties.PolicyDocument.Statement.filter(
          (statement: { Action: string | string[] }) =>
            JSON.stringify(statement.Action).includes('dsql:'),
        ).map((statement: { Action: string | string[]; Resource: unknown }) => ({
          policy: id.replace(/[0-9A-F]{8}$/, ''),
          action: statement.Action,
          resource: JSON.stringify(statement.Resource),
        })),
    );
    expect(
      dsqlStatements
        .map(({ policy, action }) => [policy, action])
        .sort((a, b) => a.join(' ').localeCompare(b.join(' '))),
    ).toEqual([
      ['BlogAPIWebApiLambdaServiceRoleDefaultPolicy', 'dsql:DbConnect'],
      ['BlogAPIWebFunctionExecutionRoleDefaultPolicy', 'dsql:DbConnect'],
      ['DsqlAccessHandlerRoleDefaultPolicy', 'dsql:DbConnectAdmin'],
    ]);
    for (const { resource } of dsqlStatements) expect(resource).toContain(':cluster/');

    template.hasResource('AWS::DSQL::Cluster', {
      Properties: { DeletionProtectionEnabled: true },
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
    });
  });

  it('DSQL のバックアップは backupRetentionDays を決めたときだけ毎日取る', () => {
    const template = makeStack();
    template.hasResourceProperties('AWS::Backup::BackupPlan', {
      BackupPlan: {
        BackupPlanRule: [
          Match.objectLike({
            ScheduleExpression: 'cron(0 18 * * ? *)',
            Lifecycle: { DeleteAfterDays: 35 },
          }),
        ],
      },
    });
    const selections = Object.values(template.findResources('AWS::Backup::BackupSelection'));
    expect(selections).toHaveLength(1);
    expect(JSON.stringify(selections[0].Properties.BackupSelection.Resources)).toContain(
      ':cluster/',
    );
    template.hasResource('AWS::Backup::BackupVault', { DeletionPolicy: 'Retain' });

    const withoutBackup = makeStack('development', 'example.com', {});
    withoutBackup.resourceCountIs('AWS::Backup::BackupPlan', 0);
    withoutBackup.resourceCountIs('AWS::Backup::BackupVault', 0);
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
      ['/_next/static/*', '/api/*', '/images/*'],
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

  it('記事の画像は S3 から /images/* で配信し、Event Function だけが同期する', () => {
    const template = makeStack('prd', 'shuntaka.dev');
    const [dist] = Object.values(template.findResources('AWS::CloudFront::Distribution'));
    const config = dist.Properties.DistributionConfig;
    const images = config.CacheBehaviors.find(
      (b: { PathPattern: string }) => b.PathPattern === '/images/*',
    );
    expect(images.CachePolicyId).toBe(
      cdk.aws_cloudfront.CachePolicy.CACHING_OPTIMIZED.cachePolicyId,
    );
    expect(images.ViewerProtocolPolicy).toBe('redirect-to-https');
    expect(images.FunctionAssociations).toBeUndefined();
    const origin = config.Origins.find((o: { Id: string }) => o.Id === images.TargetOriginId);
    expect(JSON.stringify(origin.DomainName)).toContain('ArticleImagesBucket');
    expect(origin.OriginAccessControlId).toBeDefined();
    expect(origin.OriginPath ?? '').toBe('');

    // SVG を直接開いてもスクリプトを動かさない。prd は Cache-Control を上書きしない
    template.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: {
        SecurityHeadersConfig: {
          ContentSecurityPolicy: {
            ContentSecurityPolicy: Match.stringLikeRegexp("default-src 'none'.*sandbox"),
          },
          ContentTypeOptions: { Override: true },
        },
        CustomHeadersConfig: Match.absent(),
      },
    });

    template.hasResource('AWS::S3::Bucket', {
      DeletionPolicy: 'Retain',
      Properties: Match.objectLike({
        VersioningConfiguration: { Status: 'Enabled' },
        LifecycleConfiguration: {
          Rules: [
            Match.objectLike({
              NoncurrentVersionExpiration: { NoncurrentDays: 30 },
              ExpiredObjectDeleteMarker: true,
            }),
          ],
        },
      }),
    });

    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          IMAGES_DIR: 'shuntaka-dev/images',
          IMAGES_BUCKET: { Ref: Match.stringLikeRegexp('^ArticleImagesBucket') },
          SITE_DISTRIBUTION_ID_PARAMETER: '/test/site/distribution-id',
        }),
      },
    });
    // HTTP を受ける Web Function には渡さない (webhook の実処理をしない)
    for (const revision of Object.values(
      template.findResources('AWS::Lambda::WebFunctionRevision'),
    )) {
      expect(JSON.stringify(revision)).not.toContain('IMAGES_BUCKET');
    }

    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/test/site/distribution-id',
      Value: { Ref: Match.stringLikeRegexp('^SiteDistribution') },
    });
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: [
          {
            Action: 'cloudfront:CreateInvalidation',
            Effect: 'Allow',
            Resource: Match.anyValue(),
          },
        ],
      },
      Roles: [{ Ref: Match.stringLikeRegexp('^BlogAPIWebApiLambdaServiceRole') }],
    });
  });

  it('dev の画像は認証の後ろに置き、下流にキャッシュさせない', () => {
    const template = makeStack('dev', 'shuntaka.me');
    const [dist] = Object.values(template.findResources('AWS::CloudFront::Distribution'));
    const images = dist.Properties.DistributionConfig.CacheBehaviors.find(
      (b: { PathPattern: string }) => b.PathPattern === '/images/*',
    );
    expect(images.FunctionAssociations).toHaveLength(1);
    template.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: {
        SecurityHeadersConfig: Match.objectLike({ ContentTypeOptions: { Override: true } }),
        CustomHeadersConfig: {
          Items: [{ Header: 'Cache-Control', Value: 'private, no-store', Override: true }],
        },
      },
    });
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

  it('DSQL の DB ロールと権限、IAM ロールとの対応付けは custom resource が持つ', () => {
    const template = makeStack();
    const roleRef = (prefix: RegExp) => ({
      Arn: { 'Fn::GetAtt': [expect.stringMatching(prefix), 'Arn'] },
      RoleId: { 'Fn::GetAtt': [expect.stringMatching(prefix), 'RoleId'] },
    });
    const access = Object.values(template.findResources('Custom::DsqlRoleAccess'));
    expect(access.map((resource) => resource.Properties)).toEqual([
      {
        ServiceToken: { 'Fn::GetAtt': [expect.stringMatching(/^DsqlAccessHandler/), 'Arn'] },
        Version: '1',
        ClusterEndpoint: expect.anything(),
        DbRole: 'blog_api',
        Schema: 'app',
        IamRoles: [
          roleRef(/^BlogAPIWebFunctionExecutionRole/),
          roleRef(/^BlogAPIWebApiLambdaServiceRole/),
        ],
        Tables: [
          'article_sync_states',
          'articles',
          'articles_tags',
          'tag_article_counts',
          'tags',
          'users',
        ],
      },
    ]);

    // 対応付けてよいのは、このスタックが作った IAM ロールだけ
    const [handler] = Object.values(
      template.findResources('AWS::Lambda::Function', {
        Properties: { Description: Match.stringLikeRegexp('DSQL database roles') },
      }),
    );
    expect(handler.Properties.Runtime).toBe('nodejs24.x');
    expect(
      JSON.stringify(handler.Properties.Environment.Variables.ALLOWED_ROLE_ARN_PREFIX),
    ).toContain(':iam::123456789012:role/TestMainStack-');
    expect(handler.Properties.Environment.Variables.CLUSTER_ENDPOINT).toEqual(
      access[0]?.Properties.ClusterEndpoint,
    );
  });

  it('新しいステージの最初のデプロイでは、DSQL の権限の custom resource を外せる', () => {
    const template = makeStack('development', 'example.com', {}, false, { dsqlAccess: 'skip' });
    template.resourceCountIs('Custom::DsqlRoleAccess', 0);
    expect(JSON.stringify(template.toJSON())).not.toContain('dsql:DbConnectAdmin');
  });

  describe('/admin を有効にしたステージ', () => {
    const behaviors = (template: Template) => {
      const [dist] = Object.values(template.findResources('AWS::CloudFront::Distribution'));
      return dist.Properties.DistributionConfig.CacheBehaviors as {
        PathPattern: string;
        TrustedKeyGroups?: unknown[];
        AllowedMethods: string[];
        FunctionAssociations?: unknown[];
        CachePolicyId: string;
      }[];
    };

    it('/api/auth/* と /api/admin/* を /api/* より先に評価する', () => {
      const template = makeStack('prd', 'shuntaka.dev', {}, true);
      const patterns = behaviors(template).map((b) => b.PathPattern);
      expect(patterns.indexOf('/api/auth/*')).toBeLessThan(patterns.indexOf('/api/*'));
      expect(patterns.indexOf('/api/admin/*')).toBeLessThan(patterns.indexOf('/api/*'));
    });

    it('admin の API は署名付き Cookie が無ければ通さず、読むだけにする', () => {
      const template = makeStack('prd', 'shuntaka.dev', {}, true);
      const all = behaviors(template);
      const adminApi = all.find((b) => b.PathPattern === '/api/admin/*')!;
      expect(adminApi.TrustedKeyGroups).toHaveLength(1);
      expect(adminApi.AllowedMethods).toEqual(['GET', 'HEAD']);
      expect(adminApi.CachePolicyId).toBe(
        cdk.aws_cloudfront.CachePolicy.CACHING_DISABLED.cachePolicyId,
      );
      // 署名付き Cookie を求めるのは /api/admin/* と /materials/* だけ
      for (const b of all) {
        const signed =
          b.PathPattern.startsWith('/api/admin') || b.PathPattern.startsWith('/materials');
        expect(b.TrustedKeyGroups === undefined).toBe(!signed);
      }
      const auth = all.find((b) => b.PathPattern === '/api/auth/*')!;
      expect(auth.TrustedKeyGroups).toBeUndefined();
      expect(auth.CachePolicyId).toBe(
        cdk.aws_cloudfront.CachePolicy.CACHING_DISABLED.cachePolicyId,
      );
      template.resourceCountIs('AWS::CloudFront::KeyGroup', 1);
      template.resourceCountIs('AWS::CloudFront::PublicKey', 1);
    });

    it('apps/auth は auth_app ロールで DSQL に繋ぎ、秘密の値はテンプレートに入れない', () => {
      const template = makeStack('prd', 'shuntaka.dev', {}, true);
      const revisions = Object.values(template.findResources('AWS::Lambda::WebFunctionRevision'));
      const authRevision = revisions.find((r) => JSON.stringify(r).includes('BETTER_AUTH_SECRET'))!;
      const env = authRevision.Properties.ServiceConfig.EnvironmentVariables;
      expect(env.DSQL_DB_USER).toBe('auth_app');
      expect(env.SITE_URL).toBe('https://shuntaka.dev');
      expect(env.NODE_ENV).toBe('production');
      // SecureString はデプロイのときに読む (カスタムリソースの応答を参照する)
      for (const name of ['BETTER_AUTH_SECRET', 'GITHUB_CLIENT_SECRET', 'CDN_COOKIE_PRIVATE_KEY']) {
        expect(JSON.stringify(env[name])).toContain('Fn::GetAtt');
      }
      const blogApi = revisions.find((r) => JSON.stringify(r).includes('EVENT_FUNCTION_NAME'))!;
      expect(
        blogApi.Properties.ServiceConfig.EnvironmentVariables.ADMIN_COOKIE_PUBLIC_KEY,
      ).toBeDefined();
      template.resourcePropertiesCountIs(
        'AWS::Lambda::WebFunctionEndpoint',
        { AuthType: 'IamAuth' },
        3,
      );
    });

    it('materials は署名付き Cookie の後ろに置き、PDF のほかは CSP の sandbox で閉じ込める', () => {
      const template = makeStack('prd', 'shuntaka.dev', {}, true);
      const all = behaviors(template);
      const patterns = all.map((b) => b.PathPattern);
      expect(patterns.indexOf('/materials/*.pdf')).toBeLessThan(patterns.indexOf('/materials/*'));
      expect(patterns.indexOf('/materials/*.PDF')).toBeLessThan(patterns.indexOf('/materials/*'));
      const policies = template.findResources('AWS::CloudFront::ResponseHeadersPolicy');
      const csp = (pattern: string) => {
        const b = all.find((b) => b.PathPattern === pattern) as unknown as {
          ResponseHeadersPolicyId: { Ref: string };
          TrustedKeyGroups: unknown[];
        };
        expect(b.TrustedKeyGroups).toHaveLength(1);
        const config =
          policies[b.ResponseHeadersPolicyId.Ref].Properties.ResponseHeadersPolicyConfig;
        expect(config.SecurityHeadersConfig.ContentTypeOptions).toEqual({ Override: true });
        expect(config.SecurityHeadersConfig.FrameOptions).toEqual({
          FrameOption: 'SAMEORIGIN',
          Override: true,
        });
        expect(config.CustomHeadersConfig.Items).toContainEqual({
          Header: 'X-Robots-Tag',
          Value: 'noindex, nofollow',
          Override: true,
        });
        return config.SecurityHeadersConfig.ContentSecurityPolicy?.ContentSecurityPolicy as
          | string
          | undefined;
      };
      expect(csp('/materials/*')).toMatch(/^sandbox allow-scripts .*; frame-ancestors 'self'$/);
      expect(csp('/materials/*')).not.toContain('allow-same-origin');
      // PDF は sandbox を付けないが、ほかのサイトの iframe には出させない
      expect(csp('/materials/*.pdf')).toBe("frame-ancestors 'self'");
      expect(csp('/materials/*.PDF')).toBe("frame-ancestors 'self'");
      // Event Function だけが materials のバケットに書ける
      template.hasResourceProperties('AWS::Lambda::Function', {
        Environment: {
          Variables: Match.objectLike({ MATERIALS_DIR: 'shuntaka-dev/materials' }),
        },
      });
    });

    it('dev では /api/auth/*、/api/admin/*、/materials/* も Basic 認証の後ろに置く', () => {
      const template = makeStack('dev', 'shuntaka.me', {}, true);
      for (const pattern of [
        '/api/auth/*',
        '/api/admin/*',
        '/materials/*',
        '/materials/*.pdf',
        '/materials/*.PDF',
      ]) {
        const b = behaviors(template).find((b) => b.PathPattern === pattern)!;
        expect(b.FunctionAssociations).toHaveLength(1);
      }
    });

    it('SSM の秘密の値を読む custom resource は、応答をログに書かない', () => {
      const template = makeStack('prd', 'shuntaka.dev', {}, true);
      const lookups = Object.values(template.findResources('Custom::AWS')).filter((r) =>
        JSON.stringify(r.Properties).includes('WithDecryption'),
      );
      expect(lookups.length).toBeGreaterThan(0);
      for (const lookup of lookups) {
        for (const call of [lookup.Properties.Create, lookup.Properties.Update]) {
          expect(JSON.parse(call).logApiResponseData).toBe(false);
        }
      }
    });

    it('apps/auth の実行ロールを auth_app に対応付け、auth スキーマだけを読み書きさせる', () => {
      const template = makeStack('dev', 'shuntaka.me', {}, true);
      const access = Object.values(template.findResources('Custom::DsqlRoleAccess')).map(
        (resource) => resource.Properties,
      );
      expect(access.map((p) => [p.DbRole, p.Schema])).toEqual([
        ['blog_api', 'app'],
        ['auth_app', 'auth'],
      ]);
      const auth = access.find((p) => p.DbRole === 'auth_app');
      expect(auth.IamRoles).toEqual([
        {
          Arn: {
            'Fn::GetAtt': [expect.stringMatching(/^AdminAuthWebFunctionExecutionRole/), 'Arn'],
          },
          RoleId: {
            'Fn::GetAtt': [expect.stringMatching(/^AdminAuthWebFunctionExecutionRole/), 'RoleId'],
          },
        },
      ]);
      expect(auth.Tables).toEqual([
        'account',
        'passkey',
        'rateLimit',
        'session',
        'user',
        'verification',
      ]);
      // 手で GRANT するための出力は無い
      expect(Object.keys(template.toJSON().Outputs ?? {})).not.toContainEqual(
        expect.stringMatching(/AuthFunctionRoleArn/),
      );
    });

    it('無効なステージには何も足さない', () => {
      const template = makeStack('prd', 'shuntaka.dev', {}, false);
      template.resourceCountIs('AWS::CloudFront::KeyGroup', 0);
      expect(JSON.stringify(template.toJSON())).not.toContain('ADMIN_COOKIE_PUBLIC_KEY');
    });
  });
});

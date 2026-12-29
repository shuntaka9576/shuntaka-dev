import * as cdk from 'aws-cdk-lib';
import * as backup from 'aws-cdk-lib/aws-backup';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as dsql from 'aws-cdk-lib/aws-dsql';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { readCrossRegionParameter } from '../cross-region-ssm.js';
import { AdminAuthConstruct, type AdminSsmParameters } from './admin-auth-construct.js';
import { BlogAPIConstruct } from './blog-api-construct.js';
import { DsqlAccessConstruct } from './dsql-access-construct.js';
import { ObservabilityConstruct } from './observability-construct.js';
import { SiteConstruct } from './site-construct.js';

const VIRGINIA_REGION = 'us-east-1';

export class MainStack extends cdk.Stack {
  constructor(
    scope: Construct,
    id: string,
    props: {
      projectName: { long: string; short: string };
      stageName: { long: string; short: string };
      fqdn: string;
      webFunction: {
        maxEnvironments: number;
      };
      observability: {
        healthcheckProbeIntervalMinutes?: number;
      };
      dsql: {
        backupRetentionDays?: number;
      };
      articles: {
        dir: string;
        imagesDir: string;
      };
      admin: {
        enabled: boolean;
        materialsDir: string;
      };
      web: {
        buildApiUrl: string;
        googleTagManagerId?: string;
        clarityProjectId?: string;
      };
      ssmParameters: {
        globalDns: {
          hostedZoneId: string;
        };
        virginia: {
          wildcardCertificateArn: string;
        };
        dsql: {
          clusterEndpoint: string;
          clusterArn: string;
        };
        site: {
          distributionId: string;
        };
        admin: AdminSsmParameters;
      };
      lambda: {
        blogApi: {
          githubAppId: string;
          githubAppSecretPemKeyName: string;
          githubWebhookSecretKeyName: string;
          cloudinaryCloudName: string;
          cloudinaryApiKey: string;
          cloudinaryApiSecretKeyName: string;
        };
      };
    } & cdk.StackProps,
  ) {
    super(scope, id, props);

    const hostedZone = route53.HostedZone.fromHostedZoneAttributes(this, 'ImportedHostedZone', {
      hostedZoneId: ssm.StringParameter.valueForStringParameter(
        this,
        props.ssmParameters.globalDns.hostedZoneId,
      ),
      zoneName: props.fqdn,
    });

    // CloudFront 用の証明書は us-east-1 にあるため cross-region で読む。
    // apex とサブドメインで共有するワイルドカード証明書 (<fqdn> + *.<fqdn>)
    const webCertificate = acm.Certificate.fromCertificateArn(
      this,
      'ImportedWebCertificate',
      readCrossRegionParameter(this, 'WebCertificateArnLookup', {
        parameterName: props.ssmParameters.virginia.wildcardCertificateArn,
        region: VIRGINIA_REGION,
        refreshToken: props.fqdn,
      }),
    );

    // Aurora DSQL Cluster（シングルリージョン・最小構成）。blog-api の DB 本体。
    // スキーマ (app) とデータは tools/dsql-cli が入れる。スタックやクラスタの作り直しで消えないよう、
    // 削除保護を掛け、CloudFormation から外れても残す
    const physicalPrefix = `${props.stageName.short}-${props.projectName.short}`;
    const dsqlCluster = new dsql.CfnCluster(this, 'DsqlCluster', {
      deletionProtectionEnabled: true,
      tags: [
        {
          key: 'Name',
          value: `${physicalPrefix}-dsql`,
        },
      ],
    });
    dsqlCluster.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    const dsqlClusterEndpoint = cdk.Fn.join('', [
      dsqlCluster.attrIdentifier,
      '.dsql.',
      this.region,
      '.on.aws',
    ]);
    const dsqlClusterArn = cdk.Fn.join('', [
      'arn:aws:dsql:',
      this.region,
      ':',
      this.account,
      ':cluster/',
      dsqlCluster.attrIdentifier,
    ]);

    // DSQL のバックアップ。毎日 3:00 (JST) に AWS Backup で取る。戻すときは新しいクラスタに復元し、
    // SSM のエンドポイントを差し替える (docs/source/01_開発ドキュメント/04_operations.md)。
    // vault は復旧ポイントが残っていると消せないので、スタックを消しても残す
    if (props.dsql.backupRetentionDays !== undefined) {
      const backupVault = new backup.BackupVault(this, 'DsqlBackupVault', {
        backupVaultName: `${physicalPrefix}-dsql`,
        removalPolicy: cdk.RemovalPolicy.RETAIN,
      });
      const backupPlan = new backup.BackupPlan(this, 'DsqlBackupPlan', {
        backupPlanName: `${physicalPrefix}-dsql`,
        backupVault,
        backupPlanRules: [
          new backup.BackupPlanRule({
            ruleName: 'Daily',
            scheduleExpression: events.Schedule.cron({ hour: '18', minute: '0' }),
            deleteAfter: cdk.Duration.days(props.dsql.backupRetentionDays),
          }),
        ],
      });
      backupPlan.addSelection('DsqlCluster', {
        resources: [backup.BackupResource.fromArn(dsqlClusterArn)],
      });
    }

    // SSM Parameters for DSQL
    new ssm.StringParameter(this, 'DsqlClusterEndpointParam', {
      parameterName: props.ssmParameters.dsql.clusterEndpoint,
      stringValue: dsqlClusterEndpoint,
    });

    new ssm.StringParameter(this, 'DsqlClusterArnParam', {
      parameterName: props.ssmParameters.dsql.clusterArn,
      stringValue: dsqlClusterArn,
    });

    // OTel resource の service.name。Lambda env と CloudWatch dashboard の
    // dimension の両方で使うためここで一元的に決める。
    const otelServiceName = `blog-api-${props.stageName.long}`;

    // Lambda Web Functions のコード置き場。Web Functions はバージョニング有効な S3 バケットの
    // zip からしかコードを読めない。blog-api と apps/web の 2 関数で共有する
    const webFunctionCodeBucket = new s3.Bucket(this, 'WebFunctionCodeBucket', {
      versioned: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    // 記事の画像。記事リポジトリの画像を blog-api の webhook が置き、CloudFront の /images/* から配信する。
    // 正本は git にあり、バケットが空でも次の push ですべて置き直される。誤って消したときに戻せるよう
    // バージョニングを有効にし、古い版は 30 日で消す
    const articleImagesBucket = new s3.Bucket(this, 'ArticleImagesBucket', {
      versioned: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      lifecycleRules: [
        {
          noncurrentVersionExpiration: cdk.Duration.days(30),
          expiredObjectDeleteMarker: true,
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
        },
      ],
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    const siteUrl = `https://${props.fqdn}`;

    // materials（/admin で見る、記事リポジトリの資料）。webhook が置き、CloudFront の /materials/* から
    // 署名付き Cookie のあるブラウザにだけ返す。正本は git にあり、次の push で置き直せる
    const materialsBucket = props.admin.enabled
      ? new s3.Bucket(this, 'MaterialsBucket', {
          blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
          encryption: s3.BucketEncryption.S3_MANAGED,
          enforceSSL: true,
          lifecycleRules: [{ abortIncompleteMultipartUploadAfter: cdk.Duration.days(1) }],
          removalPolicy: cdk.RemovalPolicy.RETAIN,
        })
      : undefined;

    // /admin のログイン (apps/auth) と、/api/admin/* と /materials/* を守る署名付き Cookie の key group
    const adminAuth = props.admin.enabled
      ? new AdminAuthConstruct(this, 'AdminAuth', {
          physicalPrefix,
          siteUrl,
          webFunctionCodeBucket,
          maxEnvironments: props.webFunction.maxEnvironments,
          dsql: {
            clusterEndpoint: dsqlClusterEndpoint,
            clusterArn: dsqlClusterArn,
            dbRole: 'auth_app',
          },
          ssmParameters: props.ssmParameters.admin,
        })
      : undefined;

    // blog-api: Web Function (HTTP) + Event Function (webhook の実処理)
    const blogApi = new BlogAPIConstruct(this, 'BlogAPI', {
      physicalPrefix,
      webFunctionCodeBucket,
      webFunctionMaxEnvironments: props.webFunction.maxEnvironments,
      dsql: {
        clusterEndpoint: dsqlClusterEndpoint,
        clusterArn: dsqlClusterArn,
        dbRole: 'blog_api',
      },
      blogApiEnv: props.lambda.blogApi,
      articlesDir: props.articles.dir,
      articleImages: {
        bucket: articleImagesBucket,
        dir: props.articles.imagesDir,
        distributionIdParameterName: props.ssmParameters.site.distributionId,
      },
      ...(materialsBucket && {
        materials: { bucket: materialsBucket, dir: props.admin.materialsDir },
      }),
      observability: {
        otelServiceName,
      },
      adminCookiePublicKey: adminAuth?.publicKeyPem,
    });

    // DSQL の DB ロールと、スキーマと表の権限、関数の実行ロールとの対応付け。手で GRANT はしない。
    // 表を作る DDL（tools/dsql-cli の migrate）はデプロイの前に流す。表が足りなければデプロイは失敗して戻る。
    // 新しいステージの最初のデプロイだけは、クラスタがまだ無く migrate を先に流せないので、
    // -c dsqlAccess=skip で外す（migrate のあと、付けずにデプロイし直す）
    if (this.node.tryGetContext('dsqlAccess') !== 'skip') {
      new DsqlAccessConstruct(this, 'DsqlAccess', {
        clusterEndpoint: dsqlClusterEndpoint,
        clusterArn: dsqlClusterArn,
        roles: [
          { dbRole: 'blog_api', iamRoles: [blogApi.webFunction.role, blogApi.eventFunctionRole] },
          ...(adminAuth
            ? [{ dbRole: 'auth_app' as const, iamRoles: [adminAuth.webFunction.role] }]
            : []),
        ],
      });
    }
    // 公開サイト: CloudFront + apps/web の Web Function + apex の DNS
    const site = new SiteConstruct(this, 'Site', {
      physicalPrefix,
      stage: props.stageName.long,
      fqdn: props.fqdn,
      hostedZone,
      certificate: webCertificate,
      webFunctionCodeBucket,
      webFunctionMaxEnvironments: props.webFunction.maxEnvironments,
      blogApi: blogApi.webFunction,
      articleImagesBucket,
      distributionIdParameterName: props.ssmParameters.site.distributionId,
      admin: adminAuth &&
        materialsBucket && {
          auth: adminAuth.webFunction,
          keyGroup: adminAuth.keyGroup,
          materialsBucket,
        },
      buildEnv: {
        NEXT_PUBLIC_SITE_URL: siteUrl,
        API_URL: props.web.buildApiUrl,
        ...(props.web.googleTagManagerId && {
          NEXT_PUBLIC_GOOGLE_TAG_MANAGER_ID: props.web.googleTagManagerId,
        }),
        ...(props.web.clarityProjectId && {
          NEXT_PUBLIC_CLARITY_PROJECT_ID: props.web.clarityProjectId,
        }),
        ...(adminAuth && { NEXT_PUBLIC_ADMIN_ENABLED: '1' }),
      },
    });

    // 画像と materials を差し替えた blog-api が、そのパスのキャッシュを消せるようにする。Event Function の
    // 既定のポリシーに入れると、関数が distribution に依存して CloudFormation の参照が循環する
    // (distribution → blog-api の Web Function → Event Function) ため、別のポリシーにする
    new iam.Policy(this, 'ArticleImagesInvalidationPolicy', {
      roles: [blogApi.eventFunctionRole],
      statements: [
        new iam.PolicyStatement({
          actions: ['cloudfront:CreateInvalidation'],
          resources: [site.distribution.distributionArn],
        }),
      ],
    });

    // Observability: CloudWatch dashboard + SELECT 1 定期プローブ
    new ObservabilityConstruct(this, 'Observability', {
      physicalPrefix,
      apiBaseUrl: `${siteUrl}/api`,
      healthcheckProbeIntervalMinutes: props.observability.healthcheckProbeIntervalMinutes,
      lambdaServiceName: otelServiceName,
    });
  }
}

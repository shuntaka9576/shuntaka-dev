import * as cdk from 'aws-cdk-lib';
import type * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as route53Targets from 'aws-cdk-lib/aws-route53-targets';
import type * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as cr from 'aws-cdk-lib/custom-resources';
import { Construct } from 'constructs';
import { WebFunction } from '../web-function.js';
import { webWebFunctionCode } from '../web-function-package.js';
import { devSiteAuth } from './dev-site-auth.js';

// 公開サイト (apex) の CloudFront。Vercel と api.<fqdn> (API Gateway) を置き換える。
// - default        → apps/web (Next.js) の Web Function
// - /_next/static/* → 同上。ファイル名にハッシュが入った immutable なアセットなので長くキャッシュする
// - /api/*         → blog-api の Web Function。/api を外して転送する
// - /images/*      → 記事の画像の S3 バケット。キーは images/<slug>/<file> でパスと同じ
// /admin を有効にしたステージ (admin を渡したとき) は、/api/* より先に次を評価する
// - /api/auth/*    → apps/auth (Better Auth) の Web Function。/api は外さない
// - /api/admin/*   → blog-api の admin の API。CloudFront の署名付き Cookie (key group) が無ければ 403
// - /materials/*   → materials の S3 バケット（キーはパスと同じ）。同じく署名付き Cookie が要る
// 同一オリジンにまとめるため、ブラウザから API への CORS は不要
export class SiteConstruct extends Construct {
  public readonly distribution: cloudfront.Distribution;

  constructor(
    scope: Construct,
    id: string,
    props: {
      physicalPrefix: string;
      stage: string;
      fqdn: string;
      hostedZone: route53.IHostedZone;
      /** us-east-1 の apex 用証明書 */
      certificate: acm.ICertificate;
      webFunctionCodeBucket: s3.Bucket;
      /** Web Function の endpoint が使える実行環境の上限 */
      webFunctionMaxEnvironments: number;
      blogApi: WebFunction;
      /** 記事の画像 (blog-api の webhook が記事リポジトリから置く) */
      articleImagesBucket: s3.IBucket;
      /** distribution ID を書き出す SSM パラメータ。blog-api が画像のキャッシュを消すときに読む */
      distributionIdParameterName: string;
      /** next build に渡す環境変数 */
      buildEnv: Record<string, string>;
      /** /admin のログイン (apps/auth) と、署名付き Cookie を確かめる key group */
      admin?: {
        auth: WebFunction;
        keyGroup: cloudfront.IKeyGroup;
        materialsBucket: s3.IBucket;
      };
    },
  ) {
    super(scope, id);

    const siteUrl = `https://${props.fqdn}`;
    const dev = props.stage === 'dev';
    if (dev !== (props.fqdn === 'shuntaka.me')) {
      throw new Error('Unexpected dev site domain or stage');
    }
    const auth = dev ? devSiteAuth(this) : undefined;
    const webAuth = auth
      ? { functionAssociations: [auth.web], responseHeadersPolicy: auth.headers }
      : {};
    const webSecret = dev ? '/dev/shuntaka/site-auth/web' : undefined;

    const web = new WebFunction(this, 'WebFunction', {
      functionName: `${props.physicalPrefix}-web`,
      codeBucket: props.webFunctionCodeBucket,
      code: webWebFunctionCode(props.buildEnv, webSecret),
      timeoutSeconds: 30,
      maxEnvironments: props.webFunctionMaxEnvironments,
      environment: {
        // サーバー側の fetch は相対 URL を解決できないため、CloudFront 経由の API を絶対 URL で指す
        API_URL: `${siteUrl}/api`,
        // テンプレートには動的参照だけを渡す。Web 専用の読み取り用資格情報。
        ...(webSecret && {
          DEV_WEB_API_PASSWORD: new cdk.CfnDynamicReference(
            cdk.CfnDynamicReferenceService.SECRETS_MANAGER,
            `${webSecret}:SecretString`,
          ).toString(),
        }),
      },
    });

    // Web Function オリジンは always-amz-auth のみ対応。L2 の SigningBehavior には無いため L1 で作る
    const oac = new cloudfront.CfnOriginAccessControl(this, 'OriginAccessControl', {
      originAccessControlConfig: {
        name: `${props.physicalPrefix}-web-function`,
        originAccessControlOriginType: 'lambda',
        signingBehavior: 'always-amz-auth',
        signingProtocol: 'sigv4',
      },
    });

    // ページの TTL は Next.js が返す s-maxage / stale-while-revalidate に任せる。
    // App Router は同じ URL で HTML と RSC ペイロードを返し分けるので、
    // Vary に出るヘッダーをキャッシュキーに入れて混ざらないようにする
    const pageCachePolicy = new cloudfront.CachePolicy(this, 'PageCachePolicy', {
      cachePolicyName: `${props.physicalPrefix}-web-page`,
      minTtl: cdk.Duration.seconds(0),
      defaultTtl: cdk.Duration.seconds(0),
      maxTtl: cdk.Duration.days(365),
      headerBehavior: cloudfront.CacheHeaderBehavior.allowList(
        'RSC',
        'Next-Router-State-Tree',
        'Next-Router-Prefetch',
        'Next-Router-Segment-Prefetch',
      ),
      queryStringBehavior: cloudfront.CacheQueryStringBehavior.all(),
      cookieBehavior: cloudfront.CacheCookieBehavior.none(),
      enableAcceptEncodingGzip: true,
      enableAcceptEncodingBrotli: true,
    });

    // blog-api のルートは /users/... /webhooks/github など接頭辞なしのため、/api を外して転送する
    const apiViewer = auth?.api ?? {
      eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
      function: new cloudfront.Function(this, 'StripApiPrefixFunction', {
        functionName: `${props.physicalPrefix}-strip-api-prefix`,
        runtime: cloudfront.FunctionRuntime.JS_2_0,
        code: cloudfront.FunctionCode.fromInline(`
function handler(event) {
  var request = event.request;
  request.uri = request.uri.replace(/^\\/api/, '') || '/';
  return request;
}
`),
      }),
    };

    // 記事の画像。S3 のオブジェクトの Cache-Control (ブラウザ 1 時間、CloudFront 1 年) に従い、
    // 差し替えたときは blog-api がそのパスを invalidation する。
    // SVG を直接開いたときに、サイトと同じオリジンでスクリプトが動かないよう CSP で止める
    const imagesHeaders = new cloudfront.ResponseHeadersPolicy(this, 'ImagesHeaders', {
      securityHeadersBehavior: {
        contentTypeOptions: { override: true },
        contentSecurityPolicy: {
          contentSecurityPolicy:
            "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
          override: true,
        },
      },
      // dev は認証の付いたページと同じく、下流の共有キャッシュに残させない
      ...(dev && {
        customHeadersBehavior: {
          customHeaders: [{ header: 'Cache-Control', value: 'private, no-store', override: true }],
        },
      }),
    });

    const webOrigin = web.origin(oac.attrId);
    const blogApiOrigin = props.blogApi.origin(oac.attrId);

    // /admin の behavior。CloudFront は additionalBehaviors を書いた順に評価するので、/api/* より前に置く
    const admin = props.admin;

    // materials の応答ヘッダー。HTML などはサイトと同じオリジンで開くので、CSP の sandbox で別のオリジンに
    // 閉じ込める（スクリプトは動くが、サイトの Cookie や API には触れない）。frame-ancestors で
    // /admin の iframe からだけ開けるようにする。検索には載せず、ブラウザには毎回確かめさせる (CloudFront が 304 を返す)
    // PDF も frame-ancestors で、ほかのサイトの iframe には出させない（/materials の Cookie は SameSite=None）
    const materialsHeaders = (name: string, sandbox: boolean) =>
      new cloudfront.ResponseHeadersPolicy(this, name, {
        securityHeadersBehavior: {
          contentTypeOptions: { override: true },
          contentSecurityPolicy: {
            contentSecurityPolicy: sandbox
              ? "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; frame-ancestors 'self'"
              : "frame-ancestors 'self'",
            override: true,
          },
          frameOptions: { frameOption: cloudfront.HeadersFrameOption.SAMEORIGIN, override: true },
        },
        customHeadersBehavior: {
          customHeaders: [
            { header: 'X-Robots-Tag', value: 'noindex, nofollow', override: true },
            { header: 'Cache-Control', value: 'private, no-cache', override: true },
          ],
        },
      });
    const materialsBehavior = (headers: cloudfront.IResponseHeadersPolicy) =>
      admin && {
        ...(auth && { functionAssociations: [auth.web] }),
        origin: origins.S3BucketOrigin.withOriginAccessControl(admin.materialsBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
        // 署名付き Cookie の確かめはキャッシュの手前で毎回行われるので、CloudFront ではキャッシュする
        // (Cookie はキャッシュキーに入れない)。差し替えたときは blog-api がそのパスを invalidation する
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: headers,
        trustedKeyGroups: [admin.keyGroup],
      };

    const adminBehaviors: Record<string, cloudfront.BehaviorOptions> = admin
      ? {
          // ログインの要求は Cookie と本文をそのまま渡し、キャッシュしない。dev は Basic 認証の後ろに置く
          '/api/auth/*': {
            ...(auth && { functionAssociations: [auth.web], responseHeadersPolicy: auth.headers }),
            origin: admin.auth.origin(oac.attrId),
            viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
            allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
            cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
            originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          },
          // admin の API は読むだけ。署名付き Cookie を CloudFront が確かめ、blog-api も公開鍵で確かめ直す
          '/api/admin/*': {
            origin: blogApiOrigin,
            viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
            allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
            cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
            originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
            functionAssociations: [apiViewer],
            responseHeadersPolicy: auth?.headers,
            trustedKeyGroups: [admin.keyGroup],
          },
          // Chrome は sandbox の文書の PDF を開かないので、PDF だけは sandbox を付けない（スクリプトを持てない形式）。
          // パスの型は大文字と小文字を分けるので、.PDF も並べる（blog-api はどちらも application/pdf で置く）
          ...(() => {
            const pdf = materialsBehavior(materialsHeaders('MaterialsPdfHeaders', false))!;
            return { '/materials/*.pdf': pdf, '/materials/*.PDF': pdf };
          })(),
          '/materials/*': materialsBehavior(materialsHeaders('MaterialsHeaders', true))!,
        }
      : {};

    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: `${props.physicalPrefix}-web`,
      domainNames: [props.fqdn],
      certificate: props.certificate,
      // 日本のエッジを含める (PRICE_CLASS_100 は北米 / 欧州のみ)
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
      defaultBehavior: {
        ...webAuth,
        origin: webOrigin,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: pageCachePolicy,
        // Host を転送すると Web Function が自分宛てと判定できず 404 を返す
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      },
      additionalBehaviors: {
        ...adminBehaviors,
        '/_next/static/*': {
          ...webAuth,
          origin: webOrigin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        },
        '/api/*': {
          origin: blogApiOrigin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
          // GitHub webhook (POST /api/webhooks/github) を通す
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          functionAssociations: [apiViewer],
          responseHeadersPolicy: auth?.headers,
        },
        '/images/*': {
          ...(auth && { functionAssociations: [auth.web] }),
          origin: origins.S3BucketOrigin.withOriginAccessControl(props.articleImagesBucket),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
          responseHeadersPolicy: imagesHeaders,
        },
      },
    });
    this.distribution = distribution;

    new ssm.StringParameter(this, 'DistributionIdParam', {
      parameterName: props.distributionIdParameterName,
      stringValue: distribution.distributionId,
    });

    web.allowInvokeFrom(distribution);
    props.blogApi.allowInvokeFrom(distribution);
    admin?.auth.allowInvokeFrom(distribution);

    // 静的ページは s-maxage=31536000 で返るため、デプロイ後もエッジに古い内容が残る (Vercel は
    // デプロイ時にパージしていた)。endpoint が新しい revision を指した後に全体を invalidation する。
    // revision ID を物理 ID にして、apps/web の revision が変わったときだけ実行する
    const invalidation = new cr.AwsCustomResource(this, 'InvalidateOnDeploy', {
      onUpdate: {
        service: 'CloudFront',
        action: 'createInvalidation',
        parameters: {
          DistributionId: distribution.distributionId,
          InvalidationBatch: {
            CallerReference: web.revisionId,
            Paths: { Quantity: 1, Items: ['/*'] },
          },
        },
        physicalResourceId: cr.PhysicalResourceId.of(web.revisionId),
      },
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({
          actions: ['cloudfront:CreateInvalidation'],
          resources: [distribution.distributionArn],
        }),
      ]),
    });
    invalidation.node.addDependency(web.endpoint);

    new route53.ARecord(this, 'ApexAliasRecord', {
      zone: props.hostedZone,
      target: route53.RecordTarget.fromAlias(new route53Targets.CloudFrontTarget(distribution)),
    });
    new route53.AaaaRecord(this, 'ApexAliasRecordIpv6', {
      zone: props.hostedZone,
      target: route53.RecordTarget.fromAlias(new route53Targets.CloudFrontTarget(distribution)),
    });

    new cdk.CfnOutput(this, 'DistributionDomainName', {
      value: distribution.distributionDomainName,
    });
  }
}

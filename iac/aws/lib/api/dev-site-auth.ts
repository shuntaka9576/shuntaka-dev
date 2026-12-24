import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

// DevSiteAuthStack が初期化する KVS には、十分に長いランダムなパスワードを使った Basic の
// base64 部分の SHA-256 (hex) だけを保存する。関数・テンプレートに値を埋め込まない。
export function devViewerCode(api: boolean): string {
  return String.raw`
import cf from 'cloudfront';
import crypto from 'crypto';

const store = cf.kvs();
const api = ${api};

function challenge() {
  return {
    statusCode: 401,
    headers: {
      'www-authenticate': { value: 'Basic realm="shuntaka-dev"' },
      'cache-control': { value: 'private, no-store' }
    }
  };
}

function matches(digest, expected) {
  if (typeof expected !== 'string' || expected.length !== 64) return false;
  let diff = 0;
  for (let i = 0; i < 64; i++) diff |= digest.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

function articlePath(uri) {
  const base = '/api/users/shuntaka/articles';
  if (uri === base) return true;
  if (!uri.startsWith(base + '/')) return false;
  const slug = decodeURIComponent(uri.slice(base.length + 1));
  return slug !== '.' && slug !== '..' && /^[^/\\%?#\x00-\x1f\x7f]+$/.test(slug);
}

async function authorized(request, auth) {
  if (!auth || auth.multiValue || !/^Basic [A-Za-z0-9+/]+=*$/i.test(auth.value)) return false;
  const digest = crypto.createHash('sha256').update(auth.value.slice(6)).digest('hex');
  const hashes = await store.get('basic-v1', { format: 'json' });
  if (hashes.viewer === hashes.web || hashes.viewer === hashes.mcp || hashes.web === hashes.mcp) return false;
  if (matches(digest, hashes.viewer)) return true;
  if (!api || request.method !== 'GET') return false;
  const article = articlePath(request.uri);
  if (matches(digest, hashes.mcp)) return article;
  return matches(digest, hashes.web) && (article || request.uri === '/api/users/shuntaka/moments');
}

async function handler(event) {
  const request = event.request;
  const auth = request.headers.authorization;
  delete request.headers.authorization;
  // 書き換え前の完全一致のみ。本文の HMAC 検証は blog-api が必ず行う。
  const signature = request.headers['x-hub-signature-256'];
  if (api && !auth && request.method === 'POST' && request.uri === '/api/webhooks/github' &&
      Object.keys(request.querystring).length === 0 && signature && !signature.multiValue &&
      /^sha256=[a-f0-9]{64}$/.test(signature.value)) {
    request.uri = '/webhooks/github';
    return request;
  }
  try {
    if (!(await authorized(request, auth))) return challenge();
  } catch (error) {
    return challenge();
  }
  if (api) request.uri = request.uri.replace(/^\/api/, '') || '/';
  return request;
}
`;
}

export function devSiteAuth(scope: Construct) {
  const store = cloudfront.KeyValueStore.fromKeyValueStoreArn(
    scope,
    'DevAuthStore',
    ssm.StringParameter.valueForStringParameter(scope, '/dev/shuntaka/site-auth/store-arn'),
  );
  const association = (id: string, api: boolean) => ({
    eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
    function: new cloudfront.Function(scope, id, {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      keyValueStore: store,
      code: cloudfront.FunctionCode.fromInline(devViewerCode(api)),
    }),
  });
  return {
    web: association('DevWebAuth', false),
    api: association('DevApiAuth', true),
    // エッジ内のキャッシュは維持し、下流の共有キャッシュで認証を飛ばさせない。
    headers: new cloudfront.ResponseHeadersPolicy(scope, 'DevPrivateHeaders', {
      customHeadersBehavior: {
        customHeaders: [{ header: 'Cache-Control', value: 'private, no-store', override: true }],
      },
    }),
  };
}

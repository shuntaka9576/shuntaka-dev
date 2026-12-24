// cspell:ignore Googlebot
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { devViewerCode } from '../lib/api/dev-site-auth.js';

const articles = '/api/users/shuntaka/articles';
const webhook = '/api/webhooks/github';
const challenge = {
  statusCode: 401,
  headers: {
    'www-authenticate': { value: 'Basic realm="shuntaka-dev"' },
    'cache-control': { value: 'private, no-store' },
  },
};
const dummy = (role: string) => Buffer.from('fixture:' + role).toString('base64');
const digest = (role: string) => createHash('sha256').update(dummy(role)).digest('hex');
const hashes = { viewer: digest('viewer'), web: digest('web'), mcp: digest('mcp') };
type Headers = Record<string, { value: string; multiValue?: { value: string }[] }>;

function edge(api: boolean, get = async () => hashes) {
  // 配布する関数本体を実行。エッジ専用の import と KVS だけを置換する。
  const source = devViewerCode(api);
  expect(source).not.toContain('console.');
  return runInNewContext(source.replace(/^import .*;$/gm, '') + '\nhandler', {
    cf: { kvs: () => ({ get }) },
    crypto: { createHash },
  }) as (event: {
    request: { uri: string; method: string; headers: Headers; querystring: Headers };
  }) => Promise<unknown>;
}

const api = edge(true);
const web = edge(false);
function visit(
  handler: ReturnType<typeof edge>,
  uri: string,
  role?: string,
  method = 'GET',
  headers: Headers = {},
  querystring: Headers = {},
) {
  if (role) headers.authorization = { value: 'Basic ' + dummy(role) };
  return handler({ request: { uri, method, headers, querystring } });
}

describe('dev viewer request', () => {
  it('CloudFront Functions JS 2.0 で構文エラーになる catch 引数の省略を防ぐ', () => {
    // Node.js の VM は引数なしの catch も受理するため、配信するソースを確認する。
    for (const isApi of [false, true]) {
      expect(devViewerCode(isApi)).not.toMatch(/\bcatch\s*\{/);
    }
  });

  it('認証済みの直後もクローラーを含む未認証リクエストは常に 401', async () => {
    for (const path of [
      '/',
      '/robots.txt',
      '/sitemap.xml',
      '/feed',
      '/shuntaka/articles/post',
      '/_next/static/chunks/app.js',
    ]) {
      expect(await visit(web, path, 'viewer')).toMatchObject({ uri: path, headers: {} });
      for (const agent of ['Googlebot', 'Mozilla/5.0']) {
        expect(
          await visit(web, path, undefined, 'GET', { 'user-agent': { value: agent } }),
        ).toEqual(challenge);
      }
      for (const role of ['mcp', 'web', 'wrong'])
        expect(await visit(web, path, role)).toEqual(challenge);
    }
    expect(await visit(api, articles)).toEqual(challenge);
    expect(await visit(api, articles, 'wrong')).toEqual(challenge);
  });

  it('重複ヘッダー・別スキーム・ストア読み取り失敗・資格情報の使い回しは拒否', async () => {
    const value = 'Basic ' + dummy('viewer');
    for (const authorization of [
      { value, multiValue: [{ value }, { value }] },
      { value: 'Bearer ' + dummy('viewer') },
    ]) {
      expect(await visit(web, '/', undefined, 'GET', { authorization })).toEqual(challenge);
    }
    expect(
      await visit(
        edge(false, async () => {
          throw new Error('unavailable');
        }),
        '/',
        'viewer',
      ),
    ).toEqual(challenge);
    expect(
      await visit(
        edge(false, async () => ({ ...hashes, mcp: hashes.viewer })),
        '/',
        'mcp',
      ),
    ).toEqual(challenge);
  });

  it('MCP 専用の GET は既存の公開記事 API だけ。認証ヘッダーは転送しない', async () => {
    for (const suffix of ['', '/search', '/tag-facets', '/test-article']) {
      const uri = articles + suffix;
      const query = { q: { value: 'example' } };
      expect(await visit(api, uri, 'mcp', 'GET', {}, query)).toEqual({
        uri: uri.slice(4),
        method: 'GET',
        headers: {},
        querystring: query,
      });
      for (const method of ['HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
        expect(await visit(api, uri, 'mcp', method)).toEqual(challenge);
      }
    }
    const moments = '/api/users/shuntaka/moments';
    expect(await visit(api, moments, 'web')).toMatchObject({ uri: moments.slice(4), headers: {} });
    expect(await visit(api, articles, 'viewer')).toMatchObject({
      uri: articles.slice(4),
      headers: {},
    });
    for (const path of [
      moments,
      '/api/health/db',
      '/api/users/other/articles',
      '/api/events',
      webhook,
      '/api/',
      articles + '-other',
      articles + '/search/extra',
      articles + '/',
      articles + '/%2e%2e',
      articles + '/a%2Fb',
      articles + '/%252f',
      articles + '/%',
    ]) {
      expect(await visit(api, path, 'mcp')).toEqual(challenge);
    }
  });

  it('署名付き POST の正確なパスだけを署名検証用ハンドラーに渡す', async () => {
    // 形式が合っていても本文の HMAC が合わなければ Rust 側で拒否される。
    const signature = { 'x-hub-signature-256': { value: 'sha256=' + '0'.repeat(64) } };
    const post = (path: string, method = 'POST') => visit(api, path, undefined, method, signature);
    expect(await post(webhook)).toEqual({
      uri: '/webhooks/github',
      method: 'POST',
      headers: signature,
      querystring: {},
    });
    for (const method of ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'post'])
      expect(await post(webhook, method)).toEqual(challenge);
    for (const path of [
      webhook + '/',
      webhook + '/extra',
      webhook + '-test',
      '/api/webhooks/GitHub',
      '/api//webhooks/github',
      '/api/webhooks' + encodeURIComponent('/github'),
      '/api/events',
    ])
      expect(await post(path)).toEqual(challenge);
    expect(
      await visit(api, webhook, undefined, 'POST', signature, { q: { value: 'test' } }),
    ).toEqual(challenge);
    expect(await visit(web, webhook, undefined, 'POST', signature)).toEqual(challenge);
    expect(await visit(api, webhook, undefined, 'POST')).toEqual(challenge);
    expect(
      await visit(api, webhook, undefined, 'POST', { 'x-hub-signature-256': { value: 'invalid' } }),
    ).toEqual(challenge);
    expect(await visit(api, webhook, 'mcp', 'POST', { ...signature })).toEqual(challenge);
  });
});

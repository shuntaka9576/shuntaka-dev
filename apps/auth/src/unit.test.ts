import { describe, expect, test } from 'bun:test';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { clientIp, hasAllowedGithubAccount, isSameOrigin } from './app.js';
import { isAllowedGithubUser } from './auth.js';
import { clearCdnCookies, issueCdnCookies } from './cdn-cookies.js';
import { loadConfig, normalizePem, parseSiteUrl } from './config.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

/** CloudFront の base64 の変種（+ = / を - _ ~ に置き換えたもの）を戻す */
const fromCloudFrontBase64 = (value: string) =>
  Buffer.from(value.replaceAll('-', '+').replaceAll('_', '=').replaceAll('~', '/'), 'base64');

const cookieValue = (setCookies: string[], name: string, path: string) =>
  setCookies
    .find((c) => c.startsWith(`${name}=`) && c.includes(`Path=${path};`))
    ?.split(';')[0]
    ?.slice(name.length + 1);

describe('isAllowedGithubUser', () => {
  const github = (id: unknown) => ({
    method: 'oauth',
    oauth: { providerId: 'github', profile: { id } as Record<string, unknown> },
  });
  test('allows listed GitHub ids only', () => {
    expect(isAllowedGithubUser(['123'], github(123))).toBe(true);
    expect(isAllowedGithubUser(['123'], github('123'))).toBe(true);
    expect(isAllowedGithubUser(['123'], github(124))).toBe(false);
    expect(isAllowedGithubUser([], github(123))).toBe(false);
    expect(isAllowedGithubUser(['123'], github(undefined))).toBe(false);
  });
  test('rejects other providers and methods', () => {
    expect(
      isAllowedGithubUser(['123'], {
        method: 'oauth',
        oauth: { providerId: 'google', profile: { id: 123 } },
      }),
    ).toBe(false);
    expect(isAllowedGithubUser(['123'], { method: 'email-password' })).toBe(false);
  });
});

describe('clientIp', () => {
  test('prefers CloudFront-Viewer-Address and drops the port', () => {
    const forwarded = { 'x-forwarded-for': '6.6.6.6, 203.0.113.7, 130.176.0.1' };
    expect(
      clientIp(new Headers({ ...forwarded, 'cloudfront-viewer-address': '203.0.113.7:46532' })),
    ).toBe('203.0.113.7');
    expect(clientIp(new Headers({ 'cloudfront-viewer-address': '2001:db8::1:443' }))).toBe(
      '2001:db8::1',
    );
    expect(clientIp(new Headers({ 'cloudfront-viewer-address': 'nonsense' }))).toBeUndefined();
  });

  test('falls back to the last X-Forwarded-For entry', () => {
    expect(clientIp(new Headers({ 'x-forwarded-for': '6.6.6.6, 203.0.113.7' }))).toBe(
      '203.0.113.7',
    );
    expect(clientIp(new Headers({ 'x-forwarded-for': '2001:db8::1' }))).toBe('2001:db8::1');
    expect(clientIp(new Headers({ 'x-forwarded-for': 'not an ip' }))).toBeUndefined();
    expect(clientIp(new Headers())).toBeUndefined();
  });
});

describe('hasAllowedGithubAccount', () => {
  test('needs a linked GitHub account that is still on the allowlist', () => {
    const github = { providerId: 'github', accountId: '123' };
    expect(hasAllowedGithubAccount([github], ['123'])).toBe(true);
    // リストから外した利用者
    expect(hasAllowedGithubAccount([github], ['456'])).toBe(false);
    expect(hasAllowedGithubAccount([{ providerId: 'other', accountId: '123' }], ['123'])).toBe(
      false,
    );
    expect(hasAllowedGithubAccount([], ['123'])).toBe(false);
  });
});

describe('isSameOrigin', () => {
  const site = 'https://shuntaka.dev';
  test('needs the site origin and a same-origin fetch', () => {
    expect(isSameOrigin(new Headers({ origin: site, 'sec-fetch-site': 'same-origin' }), site)).toBe(
      true,
    );
    expect(isSameOrigin(new Headers({ origin: site }), site)).toBe(true);
    expect(isSameOrigin(new Headers({ origin: site, 'sec-fetch-site': 'cross-site' }), site)).toBe(
      false,
    );
    expect(isSameOrigin(new Headers({ origin: 'https://evil.example' }), site)).toBe(false);
    expect(isSameOrigin(new Headers(), site)).toBe(false);
  });
});

describe('issueCdnCookies', () => {
  const config = { keyPairId: 'K2EXAMPLE', privateKey: privatePem, ttlSeconds: 3600 };
  const now = new Date('2026-12-29T12:00:00Z');

  test('signs a policy per scope that CloudFront can verify with the public key', () => {
    const { setCookies, expiresAt } = issueCdnCookies(config, 'https://shuntaka.dev', now)!;
    expect(expiresAt.toISOString()).toBe('2026-12-29T13:00:00.000Z');
    for (const [path, resource, sameSite] of [
      ['/api/admin', 'https://shuntaka.dev/api/admin/*', 'Strict'],
      ['/materials', 'https://shuntaka.dev/materials/*', 'None'],
    ] as const) {
      const policy = fromCloudFrontBase64(cookieValue(setCookies, 'CloudFront-Policy', path)!);
      const signature = fromCloudFrontBase64(
        cookieValue(setCookies, 'CloudFront-Signature', path)!,
      );
      expect(cookieValue(setCookies, 'CloudFront-Key-Pair-Id', path)).toBe('K2EXAMPLE');
      expect(cookieValue(setCookies, 'CloudFront-Hash-Algorithm', path)).toBe('SHA256');
      const parsed = JSON.parse(policy.toString());
      expect(parsed.Statement[0].Resource).toBe(resource);
      expect(parsed.Statement[0].Condition.DateLessThan['AWS:EpochTime']).toBe(
        Math.floor(expiresAt.getTime() / 1000),
      );
      expect(createVerify('RSA-SHA256').update(policy).verify(publicKey, signature)).toBe(true);
      const attributes = setCookies.find((c) => c.includes(`Path=${path};`))!;
      expect(attributes).toContain('HttpOnly');
      expect(attributes).toContain('Secure');
      expect(attributes).toContain(`SameSite=${sameSite}`);
      expect(attributes).toContain('Max-Age=3600');
    }
  });

  test('never outlives the login session', () => {
    const sessionEnds = new Date('2026-12-29T12:10:00Z');
    const issued = issueCdnCookies(config, 'https://shuntaka.dev', now, sessionEnds)!;
    expect(issued.expiresAt.toISOString()).toBe('2026-12-29T12:10:00.000Z');
    expect(issued.setCookies.every((c) => c.includes('Max-Age=600'))).toBe(true);
    expect(issueCdnCookies(config, 'https://shuntaka.dev', now, now)).toBeUndefined();
  });

  test('uses Lax without Secure on http://localhost', () => {
    const { setCookies } = issueCdnCookies(config, 'http://localhost:43000', now)!;
    expect(setCookies.every((c) => c.includes('SameSite=Lax') && !c.includes('Secure'))).toBe(true);
  });

  test('clears every cookie of every scope', () => {
    const cleared = clearCdnCookies('https://shuntaka.dev');
    expect(cleared).toHaveLength(8);
    expect(cleared.every((c) => c.includes('Max-Age=0'))).toBe(true);
  });
});

describe('config', () => {
  const base = {
    SITE_URL: 'https://shuntaka.dev/some/path',
    BETTER_AUTH_SECRET: 'x'.repeat(32),
    GITHUB_CLIENT_ID: 'id',
    GITHUB_CLIENT_SECRET: 'secret',
    DATABASE_URL: 'postgresql://localhost/postgres',
  };
  test('reads the site origin, the allowlist and the database', () => {
    const config = loadConfig({ ...base, ALLOWED_GITHUB_IDS: '123, abc,456' });
    expect(config.siteUrl).toBe('https://shuntaka.dev');
    expect(config.allowedGithubIds).toEqual(['123', '456']);
    expect(config.database).toEqual({ kind: 'postgres', url: 'postgresql://localhost/postgres' });
    expect(config.cdn).toBeUndefined();
  });
  test('prefers DSQL when the endpoint is set', () => {
    const config = loadConfig({ ...base, DSQL_CLUSTER_ENDPOINT: 'abc.dsql.ap-northeast-1.on.aws' });
    expect(config.database).toEqual({
      kind: 'dsql',
      endpoint: 'abc.dsql.ap-northeast-1.on.aws',
      user: 'auth_app',
      region: 'ap-northeast-1',
    });
  });
  test('refuses a short secret and plain http outside localhost', () => {
    expect(() => loadConfig({ ...base, BETTER_AUTH_SECRET: 'short' })).toThrow();
    expect(() => parseSiteUrl('http://shuntaka.dev')).toThrow();
    expect(parseSiteUrl('http://localhost:43000/')).toBe('http://localhost:43000');
  });
  test('restores a PEM stored on one line', () => {
    expect(normalizePem('-----BEGIN X-----\\nabc\\n-----END X-----')).toBe(
      '-----BEGIN X-----\nabc\n-----END X-----',
    );
  });
});

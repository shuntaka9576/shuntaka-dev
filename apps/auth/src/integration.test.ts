// 実際の DB（auth スキーマ）で、セッションの確かめ、署名付き Cookie の発行、ログアウト、GitHub のログインの
// 始まりを確かめる。DB が要るので AUTH_TEST_DATABASE_URL があるときだけ走る:
//
//   AUTH_TEST_DATABASE_URL=postgresql://postgres@localhost:5432/postgres bun test src/
//
// 先に dsql-cli migrate で tools/dsql-cli/dsl/ を流しておく。作った行は最後に消す。
import { afterAll, describe, expect, test } from 'bun:test';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { createApp } from './app.js';
import { createAuth } from './auth.js';
import type { AuthConfig } from './config.js';
import { createPool } from './db.js';

const url = process.env.AUTH_TEST_DATABASE_URL;
const site = 'https://shuntaka.dev';
const secret = 's'.repeat(40);
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

describe.skipIf(!url)('apps/auth on a real database', () => {
  const config: AuthConfig = {
    siteUrl: site,
    secret,
    github: { clientId: 'test-client', clientSecret: 'test-secret' },
    allowedGithubIds: ['1'],
    database: { kind: 'postgres', url: url ?? '' },
    cdn: {
      keyPairId: 'K2TEST',
      privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      ttlSeconds: 600,
    },
  };
  const pool = createPool(config.database);
  const auth = createAuth(config, pool);
  const app = createApp({
    auth,
    siteUrl: site,
    cdn: config.cdn,
    allowedGithubIds: config.allowedGithubIds,
  });
  // 作った利用者のメール。最後にこの接頭辞の行を消す
  const run = `it-${crypto.randomUUID()}`;
  const email = `${run}@example.com`;

  afterAll(async () => {
    const { rows } = await pool.query('SELECT id FROM "user" WHERE email LIKE $1', [`${run}%`]);
    for (const { id } of rows) {
      await pool.query('DELETE FROM session WHERE "userId" = $1', [id]);
      await pool.query('DELETE FROM account WHERE "userId" = $1', [id]);
      await pool.query('DELETE FROM "user" WHERE id = $1', [id]);
    }
    await pool.query(`DELETE FROM verification WHERE "createdAt" > now() - interval '1 hour'`);
    await pool.end();
  });

  /** githubId: 紐付ける GitHub のアカウント（無ければ紐付けない） */
  async function sessionCookie(githubId?: string): Promise<string> {
    // 利用者は GitHub のログイン（許可リスト）でしか作れないので、表に直接入れる
    const userId = crypto.randomUUID();
    const address = githubId === '1' || !githubId ? email : `${run}-${githubId}@example.com`;
    await pool.query(
      `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       VALUES ($1, 'it', $2, true, now(), now())`,
      [userId, address],
    );
    if (githubId) {
      await pool.query(
        `INSERT INTO account (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
         VALUES ($1, $2, 'github', $3, now(), now())`,
        [crypto.randomUUID(), githubId, userId],
      );
    }
    const ctx = await auth.$context;
    const session = await ctx.internalAdapter.createSession(userId);
    const signature = createHmac('sha256', secret).update(session.token).digest('base64');
    return `__Host-shuntaka.session_token=${encodeURIComponent(`${session.token}.${signature}`)}`;
  }

  const call = (path: string, init: RequestInit = {}) =>
    app.request(`http://localhost${path}`, init);

  test('refuses the cdn cookies without a session or from another origin', async () => {
    const anonymous = await call('/api/auth/cdn-cookies', {
      method: 'POST',
      headers: { origin: site },
    });
    expect(anonymous.status).toBe(401);
    const crossSite = await call('/api/auth/cdn-cookies', {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
    });
    expect(crossSite.status).toBe(403);
  });

  test('a user taken off the allowlist gets no cdn cookies', async () => {
    const cookie = await sessionCookie('999');
    const refused = await call('/api/auth/cdn-cookies', {
      method: 'POST',
      headers: { cookie, origin: site, 'sec-fetch-site': 'same-origin' },
    });
    expect(refused.status).toBe(403);
    expect(refused.headers.getSetCookie()).toHaveLength(0);
  });

  test('a sign-out refused by the origin check keeps the cdn cookies', async () => {
    const cookie = await sessionCookie('2');
    const refused = await call('/api/auth/sign-out', {
      method: 'POST',
      headers: { cookie, origin: 'https://evil.example', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(refused.ok).toBe(false);
    expect(refused.headers.getSetCookie().some((c) => c.startsWith('CloudFront-'))).toBe(false);
  });

  test('a session gets the cdn cookies, and sign-out clears them', async () => {
    const cookie = await sessionCookie('1');

    const session = await call('/api/auth/get-session', { headers: { cookie } });
    expect(session.status).toBe(200);
    expect((await session.json()).user.email).toBe(email);
    expect(session.headers.get('cache-control')).toBe('no-store');

    const issued = await call('/api/auth/cdn-cookies', {
      method: 'POST',
      headers: { cookie, origin: site, 'sec-fetch-site': 'same-origin' },
    });
    expect(issued.status).toBe(200);
    const setCookies = issued.headers.getSetCookie();
    expect(setCookies).toHaveLength(8);
    expect(setCookies.filter((c) => c.includes('Path=/materials;'))).toHaveLength(4);

    const signOut = await call('/api/auth/sign-out', {
      method: 'POST',
      headers: { cookie, origin: site, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(signOut.status).toBe(200);
    const cleared = signOut.headers.getSetCookie();
    expect(cleared.some((c) => c.startsWith('__Host-shuntaka.session_token=;'))).toBe(true);
    expect(
      cleared.filter((c) => c.startsWith('CloudFront-') && c.includes('Max-Age=0')),
    ).toHaveLength(8);

    const after = await call('/api/auth/get-session', { headers: { cookie } });
    expect(await after.json()).toBeNull();
  });

  test('GitHub sign-in redirects back to the site', async () => {
    const response = await call('/api/auth/sign-in/social', {
      method: 'POST',
      headers: {
        origin: site,
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.9',
      },
      body: JSON.stringify({ provider: 'github', callbackURL: '/admin' }),
    });
    expect(response.status).toBe(200);
    const { url: authorize } = await response.json();
    const redirect = new URL(authorize).searchParams.get('redirect_uri');
    expect(redirect).toBe(`${site}/api/auth/callback/github`);
  });

  test('refuses a callback URL outside the site', async () => {
    const response = await call('/api/auth/sign-in/social', {
      method: 'POST',
      headers: { origin: site, 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'github', callbackURL: 'https://evil.example/' }),
    });
    expect(response.status).toBe(403);
  });
});

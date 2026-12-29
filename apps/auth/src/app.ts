import { Hono } from 'hono';
import { type Auth, CLIENT_IP_HEADER } from './auth.js';
import { clearCdnCookies, issueCdnCookies } from './cdn-cookies.js';
import type { CdnCookieConfig } from './config.js';

type AppDeps = {
  auth: Pick<Auth, 'handler' | 'api'>;
  siteUrl: string;
  cdn: CdnCookieConfig | undefined;
};

/**
 * CloudFront は viewer の IP を X-Forwarded-For の最後に足す。クライアントが送った値はその前に残るので、
 * 最後の 1 つだけを使う。無ければ undefined（Better Auth は IP 無しとして扱う）
 */
export function clientIp(headers: Headers): string | undefined {
  const forwarded = headers.get('x-forwarded-for');
  const last = forwarded?.split(',').at(-1)?.trim();
  return last && /^[0-9a-fA-F:.]+$/.test(last) ? last : undefined;
}

/** Better Auth に渡す前に、クライアントの IP のヘッダーを入れ直す（クライアントが送った同じ名前の値は捨てる） */
function withClientIp(request: Request): Request {
  const headers = new Headers(request.headers);
  headers.delete(CLIENT_IP_HEADER);
  const ip = clientIp(request.headers);
  if (ip) {
    headers.set(CLIENT_IP_HEADER, ip);
  }
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  return new Request(request.url, {
    method: request.method,
    headers,
    body: hasBody ? request.body : undefined,
    // Node の fetch の Request は stream の body に duplex が要る
    ...(hasBody ? { duplex: 'half' } : {}),
  } as RequestInit);
}

/** 状態を変える要求が、サイト自身のページから来たか（Better Auth の外の口で使う） */
export function isSameOrigin(headers: Headers, siteUrl: string): boolean {
  if (headers.get('origin') !== siteUrl) {
    return false;
  }
  const site = headers.get('sec-fetch-site');
  return site === null || site === 'same-origin';
}

export function createApp({ auth, siteUrl, cdn }: AppDeps): Hono {
  const app = new Hono();

  app.use('*', async (c, next) => {
    await next();
    // ログインの応答はキャッシュさせず、検索にも出さない
    c.header('Cache-Control', 'no-store');
    c.header('X-Robots-Tag', 'noindex, nofollow');
    c.header('X-Content-Type-Options', 'nosniff');
  });

  // /api/admin/* と /materials/* の署名付き Cookie を発行する。ログインしていなければ 401
  app.post('/api/auth/cdn-cookies', async (c) => {
    if (!isSameOrigin(c.req.raw.headers, siteUrl)) {
      return c.json({ error: 'forbidden' }, 403);
    }
    if (!cdn) {
      return c.json({ error: 'cdn cookies are not configured' }, 503);
    }
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) {
      return c.json({ error: 'unauthorized' }, 401);
    }
    const { setCookies, expiresAt } = issueCdnCookies(cdn, siteUrl);
    for (const cookie of setCookies) {
      c.header('Set-Cookie', cookie, { append: true });
    }
    return c.json({ expiresAt: expiresAt.toISOString() });
  });

  app.on(['GET', 'POST'], '/api/auth/*', async (c) => {
    const response = await auth.handler(withClientIp(c.req.raw));
    if (c.req.method === 'POST' && c.req.path === '/api/auth/sign-out') {
      // ログアウトで署名付き Cookie も消す（Better Auth の応答は headers を変えられないので作り直す）
      const headers = new Headers(response.headers);
      for (const cookie of clearCdnCookies(siteUrl)) {
        headers.append('Set-Cookie', cookie);
      }
      return new Response(response.body, { status: response.status, headers });
    }
    return response;
  });

  app.all('*', (c) => c.json({ error: 'not found' }, 404));

  return app;
}

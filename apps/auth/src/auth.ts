import { passkey } from '@better-auth/passkey';
import { betterAuth } from 'better-auth';
import type pg from 'pg';
import type { AuthConfig } from './config.js';

/** Hono のミドルウェアが CloudFront の付けた値から入れ直すヘッダー。クライアントが送った値は使わない */
export const CLIENT_IP_HEADER = 'x-shuntaka-client-ip';

/** 許可リストに無い GitHub のユーザーを拒むときの理由 */
export const NOT_ALLOWED = 'this account is not allowed to sign in';

const DAY = 60 * 60 * 24;

export function isAllowedGithubUser(
  allowedGithubIds: readonly string[],
  source: { method: string; oauth?: { providerId: string; profile?: Record<string, unknown> } },
): boolean {
  if (source.method !== 'oauth' || source.oauth?.providerId !== 'github') {
    return false;
  }
  const id = source.oauth.profile?.id;
  return (
    (typeof id === 'number' || typeof id === 'string') && allowedGithubIds.includes(String(id))
  );
}

/**
 * Better Auth の設定。ログインの手段はパスキー（主）と GitHub（初回の登録と回復）だけで、パスワードは持たない。
 * サインアップは GitHub の許可リストの利用者だけ。セッションは延長せず、作ってから期限で切る。
 */
export function createAuth(config: AuthConfig, pool: pg.Pool) {
  const secure = config.siteUrl.startsWith('https://');
  const rpID = new URL(config.siteUrl).hostname;
  return betterAuth({
    appName: 'shuntaka.dev',
    baseURL: config.siteUrl,
    basePath: '/api/auth',
    secret: config.secret,
    database: pool,
    trustedOrigins: [config.siteUrl],
    telemetry: { enabled: false },
    emailAndPassword: { enabled: false },
    socialProviders: {
      github: {
        clientId: config.github.clientId,
        clientSecret: config.github.clientSecret,
      },
    },
    user: {
      validateUserInfo: ({ source }) => {
        if (!isAllowedGithubUser(config.allowedGithubIds, source)) {
          return { error: NOT_ALLOWED };
        }
      },
    },
    account: {
      // GitHub のトークンは使わない（ログインの確認だけ）。残すなら暗号化する
      encryptOAuthTokens: true,
    },
    session: {
      expiresIn: 7 * DAY,
      // 使っても延長しない（絶対期限）。切れたらログインし直す
      disableSessionRefresh: true,
    },
    rateLimit: {
      enabled: true,
      // Lambda の実行環境ごとのメモリでは数えられないので DB に置く
      storage: 'database',
    },
    advanced: {
      // __Host- の Cookie にする（Secure、Path=/、Domain なし）。Better Auth の useSecureCookies は
      // 名前に __Secure- を足すので使わず、接頭辞と属性で付ける
      cookiePrefix: secure ? '__Host-shuntaka' : 'shuntaka',
      useSecureCookies: false,
      // Better Auth は NODE_ENV=test のとき既定で Origin と callbackURL の検査を飛ばす。どの環境でも検査する
      disableOriginCheck: false,
      disableCSRFCheck: false,
      defaultCookieAttributes: { secure, sameSite: 'lax', path: '/' },
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
    },
    plugins: [
      passkey({
        rpID,
        rpName: 'shuntaka.dev',
        origin: config.siteUrl,
        authenticatorSelection: {
          residentKey: 'required',
          userVerification: 'required',
        },
      }),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;

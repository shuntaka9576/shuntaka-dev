import { getSignedCookies } from '@aws-sdk/cloudfront-signer';
import type { CdnCookieConfig } from './config.js';

// /api/admin/* と /materials/* を守る CloudFront の署名付き Cookie。Better Auth のセッションを確かめてから発行する。
// CloudFront（trusted key group）が確かめ、/api/admin/* は blog-api も公開鍵で確かめ直す。
// 範囲ごとに Path を分け、その範囲だけを許すポリシーに署名する。

type Scope = {
  /** Cookie の Path */
  path: string;
  /** ポリシーの Resource（サイトのオリジンの後ろ） */
  resource: string;
  /**
   * materials は sandbox の iframe の中の要求（図など）にも Cookie が要る。sandbox の文書は opaque な
   * オリジンになり、中の要求には SameSite=None の Cookie しか付かない（2026-12-29 に headless Chrome で確かめた）。
   * admin の API は管理画面のページからしか呼ばないので Strict にする
   */
  sameSite: 'Strict' | 'None';
};

export const CDN_COOKIE_SCOPES: readonly Scope[] = [
  { path: '/api/admin', resource: '/api/admin/*', sameSite: 'Strict' },
  { path: '/materials', resource: '/materials/*', sameSite: 'None' },
];

const COOKIE_NAMES = [
  'CloudFront-Policy',
  'CloudFront-Signature',
  'CloudFront-Key-Pair-Id',
  'CloudFront-Hash-Algorithm',
] as const;

function serialize(
  name: string,
  value: string,
  scope: Scope,
  maxAge: number,
  secure: boolean,
): string {
  const parts = [`${name}=${value}`, `Path=${scope.path}`, `Max-Age=${maxAge}`, 'HttpOnly'];
  // SameSite=None は Secure が要る。http://localhost の開発では Lax にする
  if (secure) {
    parts.push('Secure', `SameSite=${scope.sameSite}`);
  } else {
    parts.push('SameSite=Lax');
  }
  return parts.join('; ');
}

/**
 * 発行する Set-Cookie の値。期限は now から ttlSeconds 後で、notAfter（ログインのセッションの期限）を超えない。
 * 期限までの秒が 1 秒未満なら undefined
 */
export function issueCdnCookies(
  config: CdnCookieConfig,
  siteUrl: string,
  now: Date = new Date(),
  notAfter?: Date,
): { setCookies: string[]; expiresAt: Date } | undefined {
  const ttlEnd = now.getTime() + config.ttlSeconds * 1000;
  const expiresAt = new Date(notAfter ? Math.min(ttlEnd, notAfter.getTime()) : ttlEnd);
  const maxAge = Math.floor((expiresAt.getTime() - now.getTime()) / 1000);
  if (maxAge < 1) {
    return undefined;
  }
  const secure = siteUrl.startsWith('https://');
  const setCookies: string[] = [];
  for (const scope of CDN_COOKIE_SCOPES) {
    const policy = JSON.stringify({
      Statement: [
        {
          Resource: `${siteUrl}${scope.resource}`,
          Condition: {
            DateLessThan: { 'AWS:EpochTime': Math.floor(expiresAt.getTime() / 1000) },
          },
        },
      ],
    });
    const cookies = getSignedCookies({
      keyPairId: config.keyPairId,
      privateKey: config.privateKey,
      policy,
      algorithm: 'SHA256',
    });
    for (const name of COOKIE_NAMES) {
      const value = cookies[name];
      if (value !== undefined) {
        setCookies.push(serialize(name, String(value), scope, maxAge, secure));
      }
    }
  }
  return { setCookies, expiresAt };
}

/** ログアウトのときに消す Set-Cookie の値 */
export function clearCdnCookies(siteUrl: string): string[] {
  const secure = siteUrl.startsWith('https://');
  return CDN_COOKIE_SCOPES.flatMap((scope) =>
    COOKIE_NAMES.map((name) => serialize(name, '', scope, 0, secure)),
  );
}

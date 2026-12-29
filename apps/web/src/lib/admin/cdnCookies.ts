/** apps/auth に CloudFront の署名付き Cookie (/api/admin/* と /materials/*) を発行させた結果 */
export type CdnCookieResult =
  | { ok: true; expiresAt: Date }
  // 401: ログインしていない。503: 署名の鍵が無い (手元で鍵を置いていないとき)。それ以外は一時的な失敗
  | { ok: false; status: number };

export async function issueCdnCookies(fetchImpl: typeof fetch = fetch): Promise<CdnCookieResult> {
  try {
    const res = await fetchImpl('/api/auth/cdn-cookies', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (!res.ok) return { ok: false, status: res.status };
    const body = (await res.json()) as { expiresAt?: string };
    const expiresAt = body.expiresAt ? new Date(body.expiresAt) : undefined;
    if (!expiresAt || Number.isNaN(expiresAt.getTime())) return { ok: false, status: 502 };
    return { ok: true, expiresAt };
  } catch {
    return { ok: false, status: 0 };
  }
}

/** Cookie を取り直すまでのミリ秒。期限の 5 分前に取り直す。残りが 10 分を切っていれば残りの半分で取り直す */
export function refreshDelayMs(expiresAt: Date, now: Date = new Date()): number {
  const left = expiresAt.getTime() - now.getTime();
  if (left <= 0) return 0;
  const margin = 5 * 60_000;
  return left > 2 * margin ? left - margin : left / 2;
}

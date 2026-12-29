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

/** 取り直しの最短の間隔。端末の時計が進んでいて期限が過ぎて見えても、取り直しを連打しない */
const MIN_REFRESH_MS = 30_000;

/**
 * Cookie を取り直すまでのミリ秒。期限の 5 分前に取り直す。残りが 10 分を切っていれば残りの半分で取り直す。
 * 30 秒より短くはしない
 */
export function refreshDelayMs(expiresAt: Date, now: Date = new Date()): number {
  const left = expiresAt.getTime() - now.getTime();
  const margin = 5 * 60_000;
  return Math.max(MIN_REFRESH_MS, left > 2 * margin ? left - margin : left / 2);
}

import { findDateModified, sameInstant } from '@/lib/admin/articles';

export type AdminFetchResult<T> = { ok: true; data: T } | { ok: false; status: number };

/**
 * /api/admin/* を読む。403 なら署名付き Cookie を取り直して 1 回だけやり直す
 * （Cookie の期限切れや、タブが裏にいた間の取り直し漏れ）
 */
export async function adminFetch<T>(
  path: string,
  refreshCdnCookies: () => Promise<boolean>,
  fetchImpl: typeof fetch = fetch,
): Promise<AdminFetchResult<T>> {
  const once = () =>
    fetchImpl(`/api/admin${path}`, { credentials: 'same-origin', cache: 'no-store' });
  try {
    let res = await once();
    if (res.status === 403 && (await refreshCdnCookies())) res = await once();
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, data: (await res.json()) as T };
  } catch {
    return { ok: false, status: 0 };
  }
}

/** 記事ページの先頭から dateModified を探すときに読む上限 */
const MAX_SCAN_BYTES = 512 * 1024;

/**
 * 記事ページに、API の updated_at の版が出ているかを確かめる。JSON-LD の dateModified を見つけたら
 * 残りは読まない。見ているのは、このブラウザが繋がる CloudFront のエッジと、そのとき当たった実行環境だけ
 */
export async function isArticlePageCurrent(
  userName: string,
  slug: string,
  updatedAt: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const res = await fetchImpl(
      `/${encodeURIComponent(userName)}/articles/${encodeURIComponent(slug)}`,
      { credentials: 'same-origin', cache: 'no-store' },
    );
    if (!res.ok || !res.body) return false;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let read = 0;
    try {
      while (read < MAX_SCAN_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        read += value.byteLength;
        text += decoder.decode(value, { stream: true });
        const found = findDateModified(text);
        if (found) return sameInstant(found, updatedAt);
      }
    } finally {
      void reader.cancel().catch(() => {});
    }
    return false;
  } catch {
    return false;
  }
}

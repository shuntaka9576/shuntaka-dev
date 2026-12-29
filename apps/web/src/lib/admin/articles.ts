// /admin の articles の画面が使う型と、状態・並べ替え・絞り込みの決まり（設計は
// docs/source/98_tasks/2026-12-29-admin-article-sync/index.md の「articles」）

export type SyncStateName = 'importing' | 'imported' | 'failed' | 'removed';
export type SyncResultName = 'created' | 'updated' | 'tags_updated' | 'unchanged';

export interface AdminSyncState {
  state: SyncStateName;
  result: SyncResultName | null;
  commitSha: string;
  receivedAt: string;
  importedAt: string | null;
  error: string | null;
}

/** GET /api/admin/articles の 1 行 */
export interface AdminArticleItem {
  slug: string;
  userName: string | null;
  title: string | null;
  status: string | null;
  publishedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  sync: AdminSyncState | null;
}

/** GET /api/admin/articles/{slug} */
export interface AdminArticleDetail {
  slug: string;
  title: string;
  description: string;
  status: string;
  contentHtml: string;
  thumbnail: string | null;
  ogpUrl: string;
  smallOgp: boolean;
  tags: string[];
  publishedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

/** 画面に出す状態（バッジ）。stalled は取り込み中のまま止まったもので、失敗として出す */
export type DisplayState =
  | 'importing'
  | 'stalled'
  | 'reflecting'
  | 'failed'
  | 'removed'
  | 'draft'
  | 'reflected';

export const STATE_LABELS: Record<DisplayState, string> = {
  importing: '取り込み中',
  stalled: '失敗（止まった）',
  reflecting: '反映中',
  failed: '失敗',
  removed: '削除',
  draft: '下書き',
  reflected: '反映済み',
};

/** 取り込みは Lambda のタイムアウト（15 分）を過ぎたら終わっていない */
export const STALL_AFTER_MS = 15 * 60_000;
/** CloudFront が古い版を返し続けるのは最長で約 1 日。過ぎた記事は確かめない */
export const REFLECTION_WINDOW_MS = 24 * 60 * 60_000;

const time = (value: string | null | undefined) => {
  if (!value) return undefined;
  const t = Date.parse(value);
  return Number.isNaN(t) ? undefined : t;
};

/**
 * 記事ページに今の版が出ているかを確かめる対象か。取り込みで新規か更新になった公開中の記事で、
 * 取り込みから 1 日以内のもの（タグだけの変更は記事ページが変わらないので確かめない）
 */
export function needsReflectionCheck(item: AdminArticleItem, now: number): boolean {
  const sync = item.sync;
  if (!sync || sync.state !== 'imported' || item.status !== 'published' || !item.updatedAt) {
    return false;
  }
  if (sync.result !== 'created' && sync.result !== 'updated') return false;
  const importedAt = time(sync.importedAt) ?? time(sync.receivedAt);
  return importedAt !== undefined && now - importedAt < REFLECTION_WINDOW_MS;
}

/**
 * 記事の状態を 1 つに決める。reflected は、記事ページで今の版を確かめられた slug の集まり
 */
export function displayState(
  item: AdminArticleItem,
  now: number,
  reflected: ReadonlySet<string>,
): DisplayState {
  const sync = item.sync;
  if (sync?.state === 'importing') {
    const received = time(sync.receivedAt);
    return received !== undefined && now - received > STALL_AFTER_MS ? 'stalled' : 'importing';
  }
  if (sync?.state === 'failed') return 'failed';
  if (sync?.state === 'removed') return 'removed';
  if (needsReflectionCheck(item, now) && !reflected.has(item.slug)) return 'reflecting';
  if (item.status !== null && item.status !== 'published') return 'draft';
  return 'reflected';
}

export type SortKey = 'updated' | 'created' | 'slug';
export const SORT_LABELS: Record<SortKey, string> = {
  updated: '更新日時',
  created: '作成日時',
  slug: 'slug',
};

/** 並べ替え。日時は新しい順で、取り込み前の新しい記事（日時が無い）は受け付けた時刻で並べる */
export function sortItems(items: readonly AdminArticleItem[], key: SortKey): AdminArticleItem[] {
  if (key === 'slug') return [...items].sort((a, b) => a.slug.localeCompare(b.slug));
  const at = (item: AdminArticleItem) =>
    (key === 'updated' ? time(item.updatedAt) : time(item.createdAt)) ??
    time(item.sync?.receivedAt) ??
    0;
  return [...items].sort((a, b) => at(b) - at(a) || a.slug.localeCompare(b.slug));
}

export type FilterKey = 'all' | 'reflecting' | 'failed' | 'removed' | 'draft';
export const FILTER_LABELS: Record<FilterKey, string> = {
  all: 'すべて',
  reflecting: '反映中',
  failed: '失敗',
  removed: '削除',
  draft: '下書き',
};

export function matchesFilter(state: DisplayState, filter: FilterKey): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'reflecting':
      return state === 'importing' || state === 'reflecting';
    case 'failed':
      return state === 'failed' || state === 'stalled';
    case 'removed':
      return state === 'removed';
    case 'draft':
      return state === 'draft';
  }
}

/** 一覧の上に出す、進行中の取り込み（「push 3f9c2e1 を取り込み中（2 本）」） */
export function activitySummary(
  items: readonly AdminArticleItem[],
  states: ReadonlyMap<string, DisplayState>,
): string[] {
  const byCommit = new Map<string, number>();
  let reflecting = 0;
  for (const item of items) {
    const state = states.get(item.slug);
    if (state === 'importing' && item.sync) {
      const sha = item.sync.commitSha.slice(0, 7);
      byCommit.set(sha, (byCommit.get(sha) ?? 0) + 1);
    } else if (state === 'reflecting') {
      reflecting += 1;
    }
  }
  const lines = [...byCommit].map(([sha, n]) => `push ${sha} を取り込み中（${n} 本）`);
  if (reflecting > 0) lines.push(`記事ページへの反映を待っています（${reflecting} 本）`);
  return lines;
}

/** 一覧を読み直す間隔。進行中のものがあれば 3 秒、無ければ 15 秒 */
export function pollIntervalMs(states: Iterable<DisplayState>): number {
  for (const state of states) {
    if (state === 'importing' || state === 'reflecting') return 3_000;
  }
  return 15_000;
}

/**
 * 記事ページの HTML（の先頭）から JSON-LD の dateModified を取り出す。見つからなければ undefined
 */
export function findDateModified(html: string): string | undefined {
  const match = /"dateModified"\s*:\s*"([^"]+)"/.exec(html);
  return match?.[1];
}

/** 記事ページの dateModified が API の updated_at と同じ時刻か */
export function sameInstant(a: string | undefined, b: string | null): boolean {
  const ta = time(a);
  const tb = time(b);
  return ta !== undefined && ta === tb;
}

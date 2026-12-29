import { describe, expect, test } from 'bun:test';
import {
  activitySummary,
  type AdminArticleItem,
  displayState,
  findDateModified,
  matchesFilter,
  pollIntervalMs,
  sameInstant,
  sortItems,
} from './articles';

const NOW = Date.parse('2026-12-29T12:00:00Z');
const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();

function item(slug: string, patch: Partial<AdminArticleItem> = {}): AdminArticleItem {
  return {
    slug,
    userName: 'shuntaka',
    title: `title of ${slug}`,
    status: 'published',
    publishedAt: minutesAgo(600),
    createdAt: minutesAgo(600),
    updatedAt: minutesAgo(60),
    sync: null,
    ...patch,
  };
}

const sync = (patch: Partial<NonNullable<AdminArticleItem['sync']>>) => ({
  state: 'imported' as const,
  result: 'unchanged' as const,
  commitSha: '3f9c2e1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  receivedAt: minutesAgo(1),
  importedAt: minutesAgo(1),
  error: null,
  ...patch,
});

describe('displayState', () => {
  const none = new Set<string>();

  test('取り込み中は 15 分を過ぎたら止まったとして出す', () => {
    expect(
      displayState(
        item('a', { sync: sync({ state: 'importing', result: null, importedAt: null }) }),
        NOW,
        none,
      ),
    ).toBe('importing');
    expect(
      displayState(
        item('a', {
          sync: sync({
            state: 'importing',
            result: null,
            receivedAt: minutesAgo(16),
            importedAt: null,
          }),
        }),
        NOW,
        none,
      ),
    ).toBe('stalled');
  });

  test('失敗と削除は記事の状態より先に出す', () => {
    expect(
      displayState(
        item('a', { status: 'draft', sync: sync({ state: 'failed', error: 'x' }) }),
        NOW,
        none,
      ),
    ).toBe('failed');
    expect(displayState(item('a', { sync: sync({ state: 'removed' }) }), NOW, none)).toBe(
      'removed',
    );
  });

  test('更新した公開中の記事は、記事ページで確かめるまで反映中', () => {
    const updated = item('a', { sync: sync({ result: 'updated' }) });
    expect(displayState(updated, NOW, none)).toBe('reflecting');
    expect(displayState(updated, NOW, new Set(['a']))).toBe('reflected');
  });

  test('タグだけの変更、1 日を過ぎた取り込み、下書きは確かめない', () => {
    expect(displayState(item('a', { sync: sync({ result: 'tags_updated' }) }), NOW, none)).toBe(
      'reflected',
    );
    expect(
      displayState(
        item('a', { sync: sync({ result: 'updated', importedAt: minutesAgo(60 * 25) }) }),
        NOW,
        none,
      ),
    ).toBe('reflected');
    expect(
      displayState(item('a', { status: 'draft', sync: sync({ result: 'updated' }) }), NOW, none),
    ).toBe('draft');
  });

  test('この仕組みより前の記事（状態の行が無い）は反映済みか下書き', () => {
    expect(displayState(item('a'), NOW, none)).toBe('reflected');
    expect(displayState(item('a', { status: 'draft' }), NOW, none)).toBe('draft');
  });
});

describe('sortItems', () => {
  const items = [
    item('b', { updatedAt: minutesAgo(10), createdAt: minutesAgo(100) }),
    item('a', { updatedAt: minutesAgo(30), createdAt: minutesAgo(50) }),
    item('new', {
      title: null,
      status: null,
      updatedAt: null,
      createdAt: null,
      sync: sync({ state: 'importing', receivedAt: minutesAgo(5) }),
    }),
  ];

  test('更新日時と作成日時は新しい順で、記事の無い行は受け付けた時刻で並ぶ', () => {
    expect(sortItems(items, 'updated').map((i) => i.slug)).toEqual(['new', 'b', 'a']);
    expect(sortItems(items, 'created').map((i) => i.slug)).toEqual(['new', 'a', 'b']);
  });

  test('slug は名前順', () => {
    expect(sortItems(items, 'slug').map((i) => i.slug)).toEqual(['a', 'b', 'new']);
  });
});

describe('matchesFilter', () => {
  test('反映中には取り込み中を、失敗には止まったものを含める', () => {
    expect(matchesFilter('importing', 'reflecting')).toBe(true);
    expect(matchesFilter('stalled', 'failed')).toBe(true);
    expect(matchesFilter('draft', 'failed')).toBe(false);
    expect(matchesFilter('reflected', 'all')).toBe(true);
  });
});

describe('activitySummary と pollIntervalMs', () => {
  test('取り込み中を push ごとにまとめ、反映待ちを数える', () => {
    const items = [
      item('a', { sync: sync({ state: 'importing' }) }),
      item('b', { sync: sync({ state: 'importing' }) }),
      item('c'),
    ];
    const states = new Map([
      ['a', 'importing' as const],
      ['b', 'importing' as const],
      ['c', 'reflecting' as const],
    ]);
    expect(activitySummary(items, states)).toEqual([
      'push 3f9c2e1 を取り込み中（2 本）',
      '記事ページへの反映を待っています（1 本）',
    ]);
    expect(pollIntervalMs(states.values())).toBe(3_000);
    expect(pollIntervalMs(['reflected', 'draft'])).toBe(15_000);
  });
});

describe('findDateModified と sameInstant', () => {
  test('JSON-LD から dateModified を取り出し、時刻として比べる', () => {
    const html =
      '<script type="application/ld+json">{"@type":"BlogPosting","dateModified":"2026-12-29T03:04:05+00:00"}</script>';
    const found = findDateModified(html);
    expect(found).toBe('2026-12-29T03:04:05+00:00');
    expect(sameInstant(found, '2026-12-29T03:04:05Z')).toBe(true);
    expect(sameInstant(found, '2026-12-29T03:04:06Z')).toBe(false);
    expect(findDateModified('<html></html>')).toBeUndefined();
  });
});

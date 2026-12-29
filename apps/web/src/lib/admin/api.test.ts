import { describe, expect, test } from 'bun:test';
import { adminFetch, isArticlePageCurrent } from './api';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('adminFetch', () => {
  test('403 なら Cookie を取り直して 1 回だけやり直す', async () => {
    const statuses = [403, 200];
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      return json(statuses.shift() ?? 500, { articles: [] });
    }) as unknown as typeof fetch;
    let refreshed = 0;
    const result = await adminFetch('/articles', async () => ++refreshed > 0, fetchImpl);
    expect(result).toEqual({ ok: true, data: { articles: [] } });
    expect(calls).toEqual(['/api/admin/articles', '/api/admin/articles']);
    expect(refreshed).toBe(1);
  });

  test('取り直せなければやり直さず、二度目の 403 も失敗として返す', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return json(403, {});
    }) as unknown as typeof fetch;
    expect(await adminFetch('/articles', async () => false, fetchImpl)).toEqual({
      ok: false,
      status: 403,
    });
    expect(calls).toBe(1);
    expect(await adminFetch('/articles', async () => true, fetchImpl)).toEqual({
      ok: false,
      status: 403,
    });
  });
});

describe('isArticlePageCurrent', () => {
  const page = (dateModified: string) =>
    (async () =>
      new Response(
        `<html><head><script type="application/ld+json">{"dateModified":"${dateModified}"}</script></head><body>${'x'.repeat(1000)}</body></html>`,
      )) as unknown as typeof fetch;

  test('dateModified が updated_at と同じ時刻なら今の版', async () => {
    expect(
      await isArticlePageCurrent(
        'shuntaka',
        'a',
        '2026-12-29T03:04:05Z',
        page('2026-12-29T03:04:05+00:00'),
      ),
    ).toBe(true);
    expect(
      await isArticlePageCurrent(
        'shuntaka',
        'a',
        '2026-12-29T03:04:05Z',
        page('2026-12-28T00:00:00+00:00'),
      ),
    ).toBe(false);
  });

  test('404 や通信の失敗は、まだ出ていないとして返す', async () => {
    const notFound = (async () => new Response('', { status: 404 })) as unknown as typeof fetch;
    expect(await isArticlePageCurrent('shuntaka', 'a', '2026-12-29T03:04:05Z', notFound)).toBe(
      false,
    );
  });
});

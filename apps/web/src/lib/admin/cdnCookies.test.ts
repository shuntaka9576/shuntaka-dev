import { describe, expect, test } from 'bun:test';
import { issueCdnCookies, refreshDelayMs } from './cdnCookies';

const respond = (status: number, body: unknown) =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe('issueCdnCookies', () => {
  test('期限を返す', async () => {
    const result = await issueCdnCookies(respond(200, { expiresAt: '2026-12-29T05:00:00.000Z' }));
    expect(result).toEqual({ ok: true, expiresAt: new Date('2026-12-29T05:00:00.000Z') });
  });

  test('POST を同一オリジンの Cookie 付きで送る', async () => {
    let init: RequestInit | undefined;
    const fetchImpl = (async (_url: string, i: RequestInit) => {
      init = i;
      return new Response('{}', { status: 401 });
    }) as unknown as typeof fetch;
    expect(await issueCdnCookies(fetchImpl)).toEqual({ ok: false, status: 401 });
    expect(init?.method).toBe('POST');
    expect(init?.credentials).toBe('same-origin');
  });

  test('期限が読めない応答と通信の失敗は失敗として返す', async () => {
    expect(await issueCdnCookies(respond(200, {}))).toEqual({ ok: false, status: 502 });
    const broken = (async () => {
      throw new TypeError('network');
    }) as unknown as typeof fetch;
    expect(await issueCdnCookies(broken)).toEqual({ ok: false, status: 0 });
  });
});

describe('refreshDelayMs', () => {
  const now = new Date('2026-12-29T00:00:00Z');
  const after = (minutes: number) => new Date(now.getTime() + minutes * 60_000);

  test('期限の 5 分前に取り直す', () => {
    expect(refreshDelayMs(after(60), now)).toBe(55 * 60_000);
  });

  test('残りが短ければ半分で取り直す', () => {
    expect(refreshDelayMs(after(8), now)).toBe(4 * 60_000);
  });

  test('期限が過ぎて見えても（端末の時計が進んでいる）、30 秒は空ける', () => {
    expect(refreshDelayMs(after(-1), now)).toBe(30_000);
    expect(refreshDelayMs(after(0.5), now)).toBe(30_000);
  });
});

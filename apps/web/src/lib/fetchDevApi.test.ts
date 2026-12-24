import { rejects } from 'node:assert/strict';
import { expect, test } from 'bun:test';
import { fetchDevApi } from './fetchDevApi';

const url = 'https://shuntaka.me/api/users/shuntaka/articles';
const dummy = 'x'.repeat(40);
const realm = 'Basic realm="shuntaka-dev"';

test('dev のビルド・サーバー取得は challenge 後だけ認証し、転送・キャッシュを禁止する', async () => {
  const calls: RequestInit[] = [];
  const send = async (_: string, init: RequestInit) => {
    calls.push(init);
    return calls.length === 1
      ? new Response(null, { status: 401, headers: { 'www-authenticate': realm } })
      : new Response(null);
  };
  expect((await fetchDevApi(url, undefined, dummy, send)).status).toBe(200);
  expect(calls).toEqual([
    { redirect: 'error', cache: 'no-store' },
    {
      redirect: 'error',
      cache: 'no-store',
      headers: { Authorization: 'Basic ' + btoa('web:' + dummy) },
    },
  ]);
});

test('他の宛先に送らず、別の challenge やリダイレクトでは再試行しない', async () => {
  let count = 0;
  const send = async () => {
    count++;
    return new Response(null, {
      status: count === 1 ? 401 : 302,
      headers: { 'www-authenticate': 'Basic realm="other"' },
    });
  };
  for (const target of [
    'https://shuntaka.dev/api/users/x',
    'https://shuntaka.me.example/api/users/x',
    url + '/../../../events',
  ]) {
    await rejects(fetchDevApi(target, undefined, dummy, send), /Unexpected/);
  }
  await fetchDevApi(url, undefined, dummy, send);
  await fetchDevApi(url, undefined, dummy, send);
  expect(count).toBe(2);
});

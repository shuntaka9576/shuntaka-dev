import { rejects } from 'node:assert/strict';
import { expect, test } from 'bun:test';
import { BlogApiClient } from './blog-api.js';

const base = 'https://shuntaka.me/api';
const dummy = 'x'.repeat(40);

function fixture(baseUrl: string, status = 401, challenge = 'Basic realm="shuntaka-dev"') {
  const calls: { url: string; init: RequestInit }[] = [];
  const client = new BlogApiClient({
    baseUrl,
    userName: 'shuntaka',
    devApiPassword: dummy,
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (new Headers(init.headers).has('authorization')) return Response.json({});
      return new Response(null, { status, headers: { 'www-authenticate': challenge } });
    }) as typeof fetch,
  });
  return { client, calls };
}

test('dev MCP は既存の 4 種の GET にだけ challenge 後に認証し、リダイレクトを拒否する', async () => {
  const { client, calls } = fixture(base);
  await client.listArticles({});
  await client.searchArticles({ query: 'example' });
  await client.listTagFacets({});
  await client.getArticle('test-post');
  expect(calls).toHaveLength(8);
  for (const [i, suffix] of ['', '/search?q=example', '/tag-facets', '/test-post'].entries()) {
    const pair = calls.slice(2 * i, 2 * i + 2);
    for (const { url, init } of pair) {
      expect(url).toBe(base + '/users/shuntaka/articles' + suffix);
      expect(init.method ?? 'GET').toBe('GET');
      expect(init.redirect).toBe('error');
    }
    expect(pair[0].init.headers).toEqual({ accept: 'application/json' });
    expect(pair[1].init.headers).toEqual({
      accept: 'application/json',
      Authorization: 'Basic ' + btoa('mcp:' + dummy),
    });
  }
  for (const slug of ['..', '../moments', '%2f', 'a/b'])
    expect(await client.getArticle(slug)).toBeNull();
  expect(calls).toHaveLength(8);
});

test('本番・別ホスト・別の challenge・リダイレクトに MCP の資格情報を送らない', async () => {
  for (const { client, calls } of [
    fixture('https://shuntaka.dev/api'),
    fixture('https://shuntaka.me.example/api'),
    fixture(base, 401, 'Bearer'),
    fixture(base, 302),
  ]) {
    await rejects(client.listArticles({}), /blog-api/);
    expect(calls).toHaveLength(1);
    expect(calls[0].init.headers).toEqual({ accept: 'application/json' });
  }
});

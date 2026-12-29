import { describe, expect, test } from 'bun:test';
import {
  ancestorDirs,
  buildTree,
  fetchMaterialsIndex,
  findFile,
  formatBytes,
  type MaterialsNode,
  materialKind,
  materialUrl,
} from './materials';

const names = (nodes: MaterialsNode[]) => nodes.map((n) => n.name);

describe('buildTree', () => {
  const tree = buildTree([
    { path: '20261201-old/notes.md', size: 10, html: '20261201-old/notes.md.html' },
    { path: '20261229-new/ja.pdf', size: 2_000_000 },
    { path: '20261229-new/figures/fig10.png', size: 3 },
    { path: '20261229-new/figures/fig2.png', size: 3 },
    { path: '20261229-new/README.md', size: 5 },
    { path: 'top.txt', size: 1 },
  ]);

  test('いちばん上は名前の逆順（新しい日付が先）', () => {
    expect(names(tree)).toEqual(['top.txt', '20261229-new', '20261201-old']);
  });

  test('下の階層はフォルダが先で、数を数として並べる', () => {
    const dir = tree[1];
    if (dir.kind !== 'dir') throw new Error('not a dir');
    expect(names(dir.children)).toEqual(['figures', 'ja.pdf', 'README.md']);
    const figures = dir.children[0];
    if (figures.kind !== 'dir') throw new Error('not a dir');
    expect(names(figures.children)).toEqual(['fig2.png', 'fig10.png']);
  });

  test('ファイルを探せて、md は HTML のパスを持つ', () => {
    expect(findFile(tree, '20261201-old/notes.md')?.html).toBe('20261201-old/notes.md.html');
    expect(findFile(tree, '20261229-new/figures/fig2.png')?.size).toBe(3);
    expect(findFile(tree, '20261229-new/missing.png')).toBeNull();
    expect(findFile(tree, '20261229-new')).toBeNull();
  });
});

test('ancestorDirs はファイルの上のフォルダを返す', () => {
  expect(ancestorDirs('a/b/c.pdf')).toEqual(['a', 'a/b']);
  expect(ancestorDirs('c.pdf')).toEqual([]);
});

test('materialKind は拡張子で出し方を決める', () => {
  expect(materialKind('a/README.MD')).toBe('markdown');
  expect(materialKind('a/page.html')).toBe('html');
  expect(materialKind('a/ja.PDF')).toBe('pdf');
  expect(materialKind('a/photo.JPEG')).toBe('image');
  expect(materialKind('a/fig.svg')).toBe('image');
  expect(materialKind('a/data.csv')).toBe('text');
  expect(materialKind('a/archive.zip')).toBe('other');
  expect(materialKind('a/Makefile')).toBe('other');
  expect(materialKind('a/.hidden')).toBe('other');
});

test('materialUrl はパスの各部分をエンコードする', () => {
  expect(materialUrl('論文/図 1.png')).toBe(
    `/materials/${encodeURIComponent('論文')}/${encodeURIComponent('図 1.png')}`,
  );
  expect(materialUrl('a/b#c?.html')).toBe('/materials/a/b%23c%3F.html');
});

test('formatBytes', () => {
  expect(formatBytes(512)).toBe('512 B');
  expect(formatBytes(1536)).toBe('1.5 KB');
  expect(formatBytes(200 * 1024)).toBe('200 KB');
  expect(formatBytes(18_802_771)).toBe('17.9 MB');
});

describe('fetchMaterialsIndex', () => {
  const index = { commit: 'abc', generatedAt: '2026-12-29T06:00:00Z', files: [], failed: [] };
  const json = (status: number, body: unknown = index) =>
    new Response(JSON.stringify(body), { status });

  test('403 なら Cookie を取り直して 1 回だけやり直す', async () => {
    const responses = [json(403), json(200)];
    let refreshed = 0;
    const result = await fetchMaterialsIndex(
      async () => {
        refreshed += 1;
        return true;
      },
      (async () => responses.shift()!) as unknown as typeof fetch,
    );
    expect(refreshed).toBe(1);
    expect(result).toEqual({ ok: true, index });
  });

  test('まだ同期されていなければ 404 を返す', async () => {
    const result = await fetchMaterialsIndex(async () => true, (async () =>
      json(404)) as unknown as typeof fetch);
    expect(result).toEqual({ ok: false, status: 404 });
  });

  test('形の違う JSON は通信の失敗として扱う', async () => {
    const result = await fetchMaterialsIndex(async () => true, (async () =>
      json(200, { nope: true })) as unknown as typeof fetch);
    expect(result).toEqual({ ok: false, status: 0 });
  });
});

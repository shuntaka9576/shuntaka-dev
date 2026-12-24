import { rejects } from 'node:assert/strict';
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import * as nextCache from 'next/cache';
import type { ArticleSummary } from '@/lib/api';
import * as cachedApi from '@/lib/cachedApi';
import { ARTICLES_PER_PAGE, SITE_URL, USER_NAME } from '@/lib/constants';
import { generateMetadata as generateArticleMetadata } from './[userName]/articles/[slug]/page';
import PostsPaginationPage, { generateMetadata } from './page/[page]/page';
import sitemap from './sitemap';

const params = (page: string) => ({ params: Promise.resolve({ page }) });
const articleUrl = (id: number) => `${SITE_URL}/${USER_NAME}/articles/post-${id}`;

function articlePage(totalCount: number, page: number, perPage: number) {
  const offset = (page - 1) * perPage;
  const length = Math.max(0, Math.min(totalCount - offset, perPage));
  const articles = Array.from({ length }, (_, index): ArticleSummary => {
    const id = String(offset + index + 1);
    return {
      articleId: id,
      title: id,
      slug: `post-${id}`,
      description: '',
      thumbnail: null,
      ogpUrl: '',
      tags: [],
      publishedAt: null,
      createdAt: null,
      updatedAt: '2026-12-20T00:00:00Z',
    };
  });
  return { articles, totalCount, page, perPage, totalPages: Math.ceil(totalCount / perPage) };
}

// blog-api は perPage=all でも最大 500 件を返し、全体の件数とページ数を別に返す。
function publishedArticles(totalCount: number) {
  return spyOn(cachedApi, 'getCachedArticles').mockImplementation(async (_, opts) =>
    articlePage(totalCount, opts?.page ?? 1, opts?.perPage === 'all' ? 500 : (opts?.perPage ?? 10)),
  );
}

beforeEach(() => {
  spyOn(nextCache, 'cacheLife').mockImplementation(() => {});
});

afterEach(() => {
  mock.restore();
});

describe('sitemap', () => {
  for (const count of [0, 500, 501, 1001]) {
    test(`公開記事 ${count} 件を先頭から末尾まで一度ずつ掲載する`, async () => {
      const fetchPage = publishedArticles(count);
      const entries = await sitemap();
      expect(entries[0].url).toBe(SITE_URL);
      expect(entries).toHaveLength(count + 1);
      expect(entries.slice(1).map((entry) => entry.url)).toEqual(
        Array.from({ length: count }, (_, i) => articleUrl(i + 1)),
      );
      expect(fetchPage).toHaveBeenCalledTimes(Math.max(1, Math.ceil(count / 500)));
    });
  }

  for (const slug of ['20260315-poem', '20250615-plum-wine']) {
    test(`501 件目の ${slug} の canonical とサイトマップの URL が一致する`, async () => {
      const last = articlePage(501, 2, 500);
      last.articles[0].slug = slug;
      spyOn(cachedApi, 'getCachedArticles')
        .mockResolvedValueOnce(articlePage(501, 1, 500))
        .mockResolvedValueOnce(last);
      spyOn(cachedApi, 'getCachedArticleBySlug').mockResolvedValueOnce({
        ...last.articles[0],
        content: '',
      });

      const metadata = await generateArticleMetadata({
        params: Promise.resolve({ userName: USER_NAME, slug }),
      });
      const expected = `${SITE_URL}/${USER_NAME}/articles/${slug}`;
      expect(metadata.alternates?.canonical).toBe(expected);
      expect(metadata.openGraph).toMatchObject({ url: expected });
      expect((await sitemap()).filter((entry) => entry.url === expected)).toHaveLength(1);
    });
  }

  test('ページ境界で同じ記事が返っても URL を重複させない', async () => {
    const first = articlePage(501, 1, 500);
    const second = articlePage(502, 2, 500);
    second.articles = [first.articles[499], second.articles[0]];
    spyOn(cachedApi, 'getCachedArticles')
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);
    const entries = await sitemap();
    expect(entries).toHaveLength(502);
    expect(entries[501].url).toBe(articleUrl(501));
  });

  test('後続ページの取得失敗時に不完全なサイトマップを返さない', async () => {
    spyOn(cachedApi, 'getCachedArticles')
      .mockResolvedValueOnce(articlePage(501, 1, 500))
      .mockRejectedValueOnce(new Error('API failure'));
    await rejects(sitemap(), /API failure/);
  });
});

describe('記事一覧のページ範囲', () => {
  test('500 件なら 50 ページまで、51 ページ目は 404', async () => {
    publishedArticles(500);
    expect((await PostsPaginationPage(params('50'))).props.page).toBe(50);
    await rejects(PostsPaginationPage(params('51')), /NEXT_HTTP_ERROR_FALLBACK;404/);
  });

  test('501 件なら 51 ページ目を表示し、自身を canonical にする', async () => {
    const fetchPage = publishedArticles(501);
    expect((await PostsPaginationPage(params('51'))).props.page).toBe(51);
    expect(fetchPage).toHaveBeenCalledWith(USER_NAME, { page: 1, perPage: ARTICLES_PER_PAGE });
    expect((await generateMetadata(params('51'))).alternates?.canonical).toBe(
      `${SITE_URL}/page/51`,
    );
    await rejects(PostsPaginationPage(params('52')), /NEXT_HTTP_ERROR_FALLBACK;404/);
  });

  test('不正なページ番号は API 取得前に 404', async () => {
    const fetchPage = publishedArticles(501);
    for (const page of ['0', '1', '02', '-2', '2.5']) {
      await rejects(PostsPaginationPage(params(page)), /NEXT_HTTP_ERROR_FALLBACK;404/);
    }
    expect(fetchPage).not.toHaveBeenCalled();
  });
});

import { describe, expect, mock, test } from 'bun:test';
import type { Article } from '@/lib/api';
import { SITE_URL } from '@/lib/constants';
import { metadata as aboutMetadata } from './about/page';
import { metadata as homeMetadata } from './page';
import { metadata as rootMetadata } from './layout';

const article: Article = {
  articleId: 'article-id',
  title: 'Test article',
  slug: 'test-article',
  content: '# Test article',
  contentHtml: '<h1>Test article</h1>',
  description: 'Test description',
  thumbnail: null,
  ogpUrl: 'https://example.com/og.png',
  tags: ['tech'],
  publishedAt: '2026-12-20T00:00:00Z',
  createdAt: '2026-12-20T00:00:00Z',
  updatedAt: '2026-12-20T00:00:00Z',
};

await mock.module('@/lib/cachedApi', () => ({
  getCachedArticleBySlug: async () => article,
  getCachedArticles: async () => ({ articles: [] }),
}));

const { generateMetadata: generateArticleMetadata } =
  await import('./[userName]/articles/[slug]/page');

describe('canonical metadata', () => {
  test('root layout は既定の canonical を宣言せず、トップページが自身を宣言する', () => {
    expect(rootMetadata.alternates).toEqual({
      types: {
        'application/rss+xml': '/feed',
      },
    });
    expect(homeMetadata.alternates).toEqual({
      canonical: `${SITE_URL}/`,
    });
  });

  test('about ページは自身を canonical とし、RSS alternate も維持する', () => {
    expect(aboutMetadata.alternates).toEqual({
      canonical: `${SITE_URL}/about`,
      types: {
        'application/rss+xml': '/feed',
      },
    });
  });

  test('記事ページは自身を canonical とし、RSS alternate も維持する', async () => {
    const canonical = `${SITE_URL}/shuntaka/articles/test-article`;
    const metadata = await generateArticleMetadata({
      params: Promise.resolve({
        userName: 'shuntaka',
        slug: 'test-article',
      }),
    });

    expect(metadata.alternates).toEqual({
      canonical,
      types: {
        'application/rss+xml': '/feed',
      },
    });
    expect(metadata.openGraph).toMatchObject({ url: canonical });
  });
});

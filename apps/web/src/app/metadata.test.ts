import { describe, expect, mock, test } from 'bun:test';
// cspell:ignore opengraph
import { resolveOpenGraph } from 'next/dist/lib/metadata/resolvers/resolve-opengraph';
import type { Article } from '@/lib/api';
import { SITE_OG_IMAGE, SITE_URL } from '@/lib/constants';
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

const getCachedArticleBySlug = mock(async (): Promise<Article | null> => article);
await mock.module('@/lib/cachedApi', () => ({
  getCachedArticleBySlug,
  getCachedArticles: async () => ({ articles: [] }),
}));

const { default: ArticlePage, generateMetadata: generateArticleMetadata } =
  await import('./[userName]/articles/[slug]/page');

describe('canonical metadata', () => {
  test('共通の og:url はトップに固定せず、各ページのパスに解決する', async () => {
    for (const path of ['/', '/about', '/page/5', '/page/8']) {
      const og = await resolveOpenGraph(
        rootMetadata.openGraph,
        rootMetadata.metadataBase instanceof URL ? rootMetadata.metadataBase : null,
        Promise.resolve(path),
        { trailingSlash: false, isStaticMetadataRouteFile: false },
        null,
      );
      expect(og?.url?.toString()).toBe(path === '/' ? SITE_URL : `${SITE_URL}${path}`);
    }
  });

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

  test('公開済みの misc 記事は自分自身を正規 URL とし、noindex を指定しない', async () => {
    getCachedArticleBySlug.mockResolvedValueOnce({ ...article, tags: ['misc/雑記'] });
    const metadata = await generateArticleMetadata({
      params: Promise.resolve({ userName: 'shuntaka', slug: article.slug }),
    });
    expect(metadata.alternates?.canonical).toBe(`${SITE_URL}/shuntaka/articles/${article.slug}`);
    expect(metadata.robots).toBeUndefined();
    expect(metadata.twitter).toMatchObject({
      card: 'summary_large_image',
      images: [article.ogpUrl],
    });
    expect(metadata.openGraph?.images).toEqual([{ url: article.ogpUrl }]);
  });

  test('記事を取得できない場合は canonical を出さず、notFound に進む', async () => {
    const props = { params: Promise.resolve({ userName: 'shuntaka', slug: 'not-published' }) };
    getCachedArticleBySlug.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    expect((await generateArticleMetadata(props)).alternates?.canonical).toBeUndefined();
    await expect(ArticlePage(props)).rejects.toThrow('NEXT_HTTP_ERROR_FALLBACK;404');
  });
});

describe('X のカードサイズ', () => {
  test('サイトの既定は大きいカード', () => {
    expect(rootMetadata.twitter).toMatchObject({ card: 'summary_large_image' });
  });

  for (const smallOgp of [false, true]) {
    for (const thumbnail of [null, '', '  ', 'https://example.com/custom.png']) {
      test(`smallOgp=${smallOgp}, thumbnail=${thumbnail}`, async () => {
        getCachedArticleBySlug.mockResolvedValueOnce({ ...article, thumbnail, smallOgp });
        const metadata = await generateArticleMetadata({
          params: Promise.resolve({ userName: 'shuntaka', slug: article.slug }),
        });
        const image = thumbnail?.trim() || (smallOgp ? SITE_OG_IMAGE : article.ogpUrl);
        expect(metadata.twitter).toMatchObject({
          card: smallOgp ? 'summary' : 'summary_large_image',
          images: [image],
        });
        expect(metadata.openGraph?.images).toEqual([{ url: image }]);
      });
    }
  }
});

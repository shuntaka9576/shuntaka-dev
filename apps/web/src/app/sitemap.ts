import type { MetadataRoute } from 'next';
import { cacheLife } from 'next/cache';
import { getCachedArticles } from '@/lib/cachedApi';
import { SITE_URL, USER_NAME } from '@/lib/constants';

function formatDate(date: Date): string {
  return date.toISOString().split('T')[0];
}

async function getSitemap(): Promise<MetadataRoute.Sitemap> {
  'use cache';
  cacheLife('sitemap');

  // perPage=all は API の 1 回の取得上限。最初の応答の総ページ数まで順に取得する。
  const first = await getCachedArticles(USER_NAME, { page: 1, perPage: 'all' });
  const articleUrls: MetadataRoute.Sitemap = [];
  const seen = new Set<string>();
  for (let page = 1; page <= first.totalPages; page++) {
    const { articles } =
      page === 1 ? first : await getCachedArticles(USER_NAME, { page, perPage: 'all' });
    for (const article of articles) {
      // 取得中に記事が公開されてページ境界がずれても、同じ URL は一度だけ載せる。
      if (seen.has(article.slug)) continue;
      seen.add(article.slug);
      articleUrls.push({
        url: `${SITE_URL}/${USER_NAME}/articles/${article.slug}`,
        lastModified: formatDate(article.updatedAt ? new Date(article.updatedAt) : new Date()),
        changeFrequency: 'yearly',
        priority: 0.5,
      });
    }
  }

  return [
    {
      url: SITE_URL,
      lastModified: formatDate(new Date()),
      changeFrequency: 'daily',
      priority: 1,
    },
    ...articleUrls,
  ];
}

export default function sitemap(): Promise<MetadataRoute.Sitemap> {
  return getSitemap();
}

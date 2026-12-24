import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { ArticleListView } from '@/components/ArticleListView';
import { getCachedArticles } from '@/lib/cachedApi';
import { ARTICLES_PER_PAGE, SITE_URL, USER_NAME } from '@/lib/constants';

interface PageProps {
  params: Promise<{ page: string }>;
}

// ページ番号の検証と範囲外判定を完了してから描画する
export const instant = false;

function parsePage(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 2 ? n : null;
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { page: rawPage } = await params;
  const page = parsePage(rawPage);
  if (page === null) return {};
  return {
    alternates: {
      canonical: `${SITE_URL}/page/${page}`,
    },
  };
}

export default async function PostsPaginationPage({ params }: PageProps) {
  const { page: rawPage } = await params;
  const page = parsePage(rawPage);
  if (page === null) notFound();

  // トップと同じキャッシュを使い、範囲外の大きなページ番号を API に渡さない。
  const { totalPages } = await getCachedArticles(USER_NAME, {
    page: 1,
    perPage: ARTICLES_PER_PAGE,
  });
  if (page > totalPages) notFound();

  return <ArticleListView page={page} baseHref="/" />;
}

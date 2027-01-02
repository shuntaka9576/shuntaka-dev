'use client';

import { useEffect, useMemo, useState } from 'react';
import { AdminYearComparison } from '@/components/admin/AdminYearComparison';
import {
  type AnalyticsArticle,
  compareYears,
  fromBlog,
  fromExternal,
  type Site,
  yearsOf,
} from '@/lib/admin/analytics';
import { externalArticles } from '@/lib/admin/externalArticles';
import { getArticles } from '@/lib/api';
import { USER_NAME } from '@/lib/constants';

type Load =
  | { status: 'loading' }
  | { status: 'ready'; articles: AnalyticsArticle[]; readAt: Date }
  | { status: 'error' };

// analytics の画面。ブログは公開の記事一覧の API を 1 回読み、Zenn、DevelopersIO、Speaker Deck は取り込み済みの記録
// （externalArticles.json）を使う。集計はブラウザでする
export function AdminAnalytics() {
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [selectedYear, setSelectedYear] = useState<number | null>(null);
  const [site, setSite] = useState<Site | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    getArticles(USER_NAME, { perPage: 'all', noCache: true, signal: controller.signal })
      .then(({ articles }) =>
        setLoad({
          status: 'ready',
          articles: [...fromBlog(articles), ...fromExternal(externalArticles.articles)],
          readAt: new Date(),
        }),
      )
      .catch(() => {
        if (!controller.signal.aborted) setLoad({ status: 'error' });
      });
    return () => controller.abort();
  }, []);

  const years = useMemo(() => (load.status === 'ready' ? yearsOf(load.articles) : []), [load]);
  // 年が明けてまだ記事が無いときに空の画面にしないよう、記事のある最新の年から出す
  const year = selectedYear ?? years[0];
  const comparison = useMemo(
    () =>
      load.status === 'ready' && year !== undefined
        ? compareYears(load.articles, year, load.readAt, site)
        : null,
    [load, year, site],
  );

  if (load.status === 'loading') return <p className="admin-muted">読み込んでいます…</p>;
  if (load.status === 'error') {
    return (
      <div className="admin-notice" data-tone="danger" role="alert">
        記事の一覧を読めませんでした。
      </div>
    );
  }
  if (!comparison) return <p className="admin-muted">記事はまだありません。</p>;
  return (
    <AdminYearComparison
      comparison={comparison}
      selectableYears={years}
      onYear={setSelectedYear}
      site={site}
      onSite={setSite}
      syncedAt={externalArticles.syncedAt}
    />
  );
}

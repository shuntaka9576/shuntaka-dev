import data from './externalArticles.json';

/** ブログの外に書いた記事とスライド。externalArticles.json は scripts/sync-external-articles.ts が書く */
export interface ExternalArticle {
  site: 'zenn' | 'devio' | 'speakerdeck';
  slug: string;
  publishedAt: string;
  /** サイトごとのタグ（Zenn の topic、DevelopersIO のタグの slug）。タグの無い Speaker Deck は空 */
  tags: string[];
  /** Speaker Deck だけ。タグの代わりに、題名からカテゴリを決める */
  title?: string;
}

export interface ExternalArticles {
  syncedAt: string;
  articles: ExternalArticle[];
}

export const externalArticles = data as ExternalArticles;

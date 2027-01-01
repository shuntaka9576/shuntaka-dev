import data from './externalArticles.json';

/** ブログの外に書いた記事。externalArticles.json は scripts/sync-external-articles.ts が書く */
export interface ExternalArticle {
  site: 'zenn' | 'devio';
  slug: string;
  publishedAt: string;
  /** サイトごとのタグ（Zenn の topic、DevelopersIO のタグの slug） */
  tags: string[];
}

export interface ExternalArticles {
  syncedAt: string;
  articles: ExternalArticle[];
}

export const externalArticles = data as ExternalArticles;

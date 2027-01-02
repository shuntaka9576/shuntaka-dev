/* cspell:ignore apprunner awsiot awslambda claudecode openaiapi cloudflarefuntions cloudflarepages cloudflareworkers githubcli githubprojects kiro raspberrypi */
// /admin の analytics の画面の集計。ブログ（tech の記事だけ）、Zenn、DevelopersIO に書いた記事と
// Speaker Deck のスライドを、// 年・サイト・カテゴリで数え、選んだ年を過去の各年と並べて比べる
import type { ExternalArticle } from '@/lib/admin/externalArticles';

export type Site = 'blog' | 'zenn' | 'devio' | 'speakerdeck';
export const SITES: readonly Site[] = ['blog', 'zenn', 'devio', 'speakerdeck'];
export const SITE_LABELS: Record<Site, string> = {
  blog: 'shuntaka.dev',
  zenn: 'Zenn',
  devio: 'DevelopersIO',
  speakerdeck: 'Speaker Deck',
};

/** 日付とカテゴリを決めた 1 本の記事 */
export interface AnalyticsArticle {
  site: Site;
  /** 公開した年（日本時間） */
  year: number;
  /** 公開した月日（日本時間、MM/DD） */
  monthDay: string;
  /** タグの無い記事は空（本数には数え、カテゴリには入らない） */
  categories: string[];
}

const dayFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Tokyo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** 日本時間の年と月日 */
function dayOf(date: Date): { year: number; monthDay: string } {
  const parts = dayFormatter.formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? '';
  return { year: Number(get('year')), monthDay: `${get('month')}/${get('day')}` };
}

const BLOG_ROOT = 'tech';

/** ブログの記事のうち tech のもの。カテゴリは tech の直下のタグ（tech/aws/lambda は aws） */
export function fromBlog(
  articles: readonly { tags: string[]; publishedAt: string | null }[],
): AnalyticsArticle[] {
  return articles.flatMap(({ tags, publishedAt }) => {
    const paths = tags.map((tag) => tag.split('/')).filter(([root]) => root === BLOG_ROOT);
    const published = publishedAt ? new Date(publishedAt) : null;
    if (paths.length === 0 || !published || Number.isNaN(published.getTime())) return [];
    const categories = [...new Set(paths.flatMap(([, category]) => category ?? []))];
    return [{ site: 'blog' as const, ...dayOf(published), categories }];
  });
}

/** AWS のサービスのうち、タグが aws- / amazon- で始まらないもの */
const AWS_TAGS = [
  'apigateway',
  'apprunner',
  'awsiot',
  'awslambda',
  'cdk',
  'dynamodb',
  'kinesis-data-streams',
  'lambda-durable-functions',
];

/** 表記の違うタグの読み替え。ここに無いタグは、そのままカテゴリにする */
const TAG_ALIASES: Record<string, string> = {
  ...Object.fromEntries(AWS_TAGS.map((tag) => [tag, 'aws'])),
  ai: 'llm',
  'generative-ai': 'llm',
  anthropic: 'claude',
  'claude-3': 'claude',
  claudecode: 'claude-code',
  chatgpt: 'openai',
  openaiapi: 'openai',
  'mcp-apps': 'mcp',
  cloudflarefuntions: 'cloudflare',
  cloudflarepages: 'cloudflare',
  cloudflareworkers: 'cloudflare',
  'github-cli': 'github',
  'github-projects': 'github',
  githubcli: 'github',
  githubprojects: 'github',
  golang: 'go',
  mac: 'macos',
  'next-js': 'next.js',
  node: 'node.js',
  'node-js': 'node.js',
  nodejs: 'node.js',
  raspberrypi: 'raspberry-pi',
};

/** Zenn と DevelopersIO のタグを、ブログのカテゴリの名前に揃える */
export function categoryOfExternalTag(tag: string): string {
  const name = tag.toLowerCase();
  if (/^(aws|amazon)(-|$)/.test(name)) return 'aws';
  return TAG_ALIASES[name] ?? name;
}

/** スライドの題名に出てくる語と、そのカテゴリ。Speaker Deck にはタグが無いので、これで決める */
const TITLE_CATEGORIES: readonly (readonly [RegExp, string])[] = [
  [/\b(AWS|Lambda|CloudFront|DynamoDB|Fargate|API Gateway)\b/, 'aws'],
  [/\b(AI|LLM)\b/, 'llm'],
  [/Auth0/, 'auth0'],
  [/\bClaude Code\b/, 'claude-code'],
  [/\bGitHub Copilot\b/, 'github-copilot'],
  [/\bGo\b/, 'go'],
  [/\bKiro\b/, 'kiro'],
  [/\bMCP\b/, 'mcp'],
  [/\bNestJS\b/, 'nestjs'],
  [/\bNext\.js\b/, 'next.js'],
  [/\bRust\b/, 'rust'],
];

/** 題名からカテゴリを決める。当てはまる語が無ければ空（本数だけに数える） */
export function categoriesOfTitle(title: string): string[] {
  return TITLE_CATEGORIES.filter(([word]) => word.test(title)).map(([, category]) => category);
}

export function fromExternal(articles: readonly ExternalArticle[]): AnalyticsArticle[] {
  return articles.map(({ site, publishedAt, tags, title }) => ({
    site,
    ...dayOf(new Date(publishedAt)),
    categories: [
      ...new Set([...tags.map(categoryOfExternalTag), ...(title ? categoriesOfTitle(title) : [])]),
    ],
  }));
}

/** 記事がある年（新しい順） */
export function yearsOf(articles: readonly AnalyticsArticle[]): number[] {
  return [...new Set(articles.map((a) => a.year))].sort((a, b) => b - a);
}

export interface CategoryRow {
  category: string;
  /** 各年の本数（YearComparison.years と同じ並び） */
  counts: number[];
  /** 選んだ年の本数 */
  count: number;
  /** 前年との差 */
  diff: number;
  /** 選んだ年に初めて書いたカテゴリか */
  isNew: boolean;
}

export interface YearComparison {
  year: number;
  /** 最初の記事の年から最後の記事の年まで（古い順。記事の無い年も入れる） */
  years: number[];
  /** 進行中の年なら、どの年もこの月日（MM/DD）までで数えている。終わった年は null */
  until: string | null;
  /** サイトごとの各年の本数（years と同じ並び） */
  totals: Record<Site, number[]>;
  rows: CategoryRow[];
}

/**
 * 選んだ年を過去の各年と比べる。site を渡すと、カテゴリはそのサイトの記事だけで数える
 * （totals は常に全サイト）
 */
export function compareYears(
  articles: readonly AnalyticsArticle[],
  year: number,
  now: Date,
  site: Site | null = null,
): YearComparison {
  const allYears = articles.map((a) => a.year);
  const firstYear = Math.min(year, ...allYears);
  const lastYear = Math.max(year, ...allYears);
  const years = Array.from({ length: lastYear - firstYear + 1 }, (_, i) => firstYear + i);
  const today = dayOf(now);
  const until = today.year === year ? today.monthDay : null;

  const counted = articles.filter((a) => until === null || a.monthDay <= until);
  const perYear = (list: readonly AnalyticsArticle[]) =>
    years.map((y) => list.filter((a) => a.year === y).length);
  const totalOf = (s: Site) => perYear(counted.filter((a) => a.site === s));

  const inSite = (a: AnalyticsArticle) => site === null || a.site === site;
  const index = years.indexOf(year);
  // 初めてかどうかは、月日で絞らない全部の記事で見る
  const before = new Set(
    articles.filter((a) => inSite(a) && a.year < year).flatMap((a) => a.categories),
  );
  const target = counted.filter(inSite);
  const rows = [...new Set(target.flatMap((a) => a.categories))].map((category): CategoryRow => {
    const counts = perYear(target.filter((a) => a.categories.includes(category)));
    const count = counts[index] ?? 0;
    return {
      category,
      counts,
      count,
      diff: count - (counts[index - 1] ?? 0),
      isNew: count > 0 && !before.has(category),
    };
  });
  const sum = (row: CategoryRow) => row.counts.reduce((a, b) => a + b, 0);
  rows.sort(
    (a, b) => b.count - a.count || sum(b) - sum(a) || a.category.localeCompare(b.category, 'ja'),
  );
  return {
    year,
    years,
    until,
    totals: {
      blog: totalOf('blog'),
      zenn: totalOf('zenn'),
      devio: totalOf('devio'),
      speakerdeck: totalOf('speakerdeck'),
    },
    rows,
  };
}

/** 差の表示。+2 / -1 / ±0 */
export function formatDiff(diff: number): string {
  if (diff === 0) return '±0';
  return diff > 0 ? `+${diff}` : String(diff);
}

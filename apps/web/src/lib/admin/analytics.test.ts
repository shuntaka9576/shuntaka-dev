/* cspell:ignore claudecode */
import { describe, expect, test } from 'bun:test';
import {
  type AnalyticsArticle,
  categoriesOfTitle,
  categoryOfExternalTag,
  compareYears,
  formatDiff,
  fromBlog,
  fromExternal,
  type Site,
  yearsOf,
} from './analytics';
import { externalArticles } from './externalArticles';

const article = (
  site: Site,
  year: number,
  monthDay: string,
  ...categories: string[]
): AnalyticsArticle => ({ site, year, monthDay, categories });
const AFTER = new Date('2027-06-01T00:00:00Z');

test('fromBlog は tech の記事だけを、直下のタグと日本時間の日付で返す', () => {
  expect(
    fromBlog([
      {
        tags: ['tech/aws/lambda', 'tech/aws/cdk', 'misc/散歩'],
        publishedAt: '2025-12-31T15:00:00Z',
      },
      { tags: ['tech'], publishedAt: '2025-05-01T00:00:00Z' },
      { tags: ['misc', 'technology/x'], publishedAt: '2025-05-01T00:00:00Z' },
      { tags: ['tech/go'], publishedAt: null },
    ]),
  ).toEqual([article('blog', 2026, '01/01', 'aws'), article('blog', 2025, '05/01')]);
});

describe('外部の記事', () => {
  test('タグをブログのカテゴリの名前に揃える', () => {
    expect(
      ['aws-lambda', 'amazon-s3', 'dynamodb', 'claudecode', 'golang', 'Rust', 'awsome'].map(
        categoryOfExternalTag,
      ),
    ).toEqual(['aws', 'aws', 'aws', 'claude-code', 'go', 'rust', 'awsome']);
  });

  test('揃えて同じになったタグは 1 回だけ数える', () => {
    expect(
      fromExternal([
        {
          site: 'devio',
          slug: 'a',
          publishedAt: '2025-04-05T03:00:00.000Z',
          tags: ['aws-lambda', 'aws-cdk', 'mcp'],
        },
      ]),
    ).toEqual([article('devio', 2025, '04/05', 'aws', 'mcp')]);
  });

  test('スライドのカテゴリは題名の語から決める', () => {
    expect(
      [
        'GoでDynamoDBのCLI(便利)を作った',
        'RustでGoogle CalendarのMCPを実装した話',
        'サーバーレスAPI(API Gateway+Lambda)とNext.jsで 個人ブログを作ろう！',
        '20190827_Auth0_Rules_使ってみた.pdf',
        'Google Meet の小技',
      ].map(categoriesOfTitle),
    ).toEqual([['aws', 'go'], ['mcp', 'rust'], ['aws', 'next.js'], ['auth0'], []]);
    expect(
      fromExternal([
        {
          site: 'speakerdeck',
          slug: 'a',
          publishedAt: '2025-04-04T00:00:00.000Z',
          tags: [],
          title: 'MCPに入門する',
        },
      ]),
    ).toEqual([article('speakerdeck', 2025, '04/04', 'mcp')]);
  });

  test('取り込んだ記録は重複がなく、どれも日付を読める', () => {
    const { articles } = externalArticles;
    expect(new Set(articles.map((a) => `${a.site}/${a.slug}`)).size).toBe(articles.length);
    expect(articles.every((a) => !Number.isNaN(Date.parse(a.publishedAt)))).toBe(true);
  });
});

describe('compareYears', () => {
  const articles = [
    article('blog', 2026, '03/01', 'rust', 'aws'),
    article('devio', 2026, '07/01', 'rust'),
    article('devio', 2025, '03/01', 'aws'),
    article('zenn', 2023, '08/01', 'aws'),
    article('zenn', 2023, '03/01'),
  ];

  test('各年を並べ、前年との差と初めてのカテゴリを出す。記事の無い年も 0 本で並べる', () => {
    const result = compareYears(articles, 2026, AFTER);
    expect(result.years).toEqual([2023, 2024, 2025, 2026]);
    expect(result.until).toBeNull();
    expect(result.totals).toEqual({
      blog: [0, 0, 0, 1],
      zenn: [2, 0, 0, 0],
      devio: [0, 0, 1, 1],
      speakerdeck: [0, 0, 0, 0],
    });
    expect(result.rows).toEqual([
      { category: 'rust', counts: [0, 0, 0, 2], count: 2, diff: 2, isNew: true },
      { category: 'aws', counts: [1, 0, 1, 1], count: 1, diff: 0, isNew: false },
    ]);
  });

  test('サイトで絞ってもカテゴリだけが変わり、年の並びとサイトごとの本数は変わらない', () => {
    const result = compareYears(articles, 2026, AFTER, 'devio');
    expect(result.years).toEqual([2023, 2024, 2025, 2026]);
    expect(result.totals.zenn).toEqual([2, 0, 0, 0]);
    expect(result.rows.map((r) => [r.category, r.count, r.diff])).toEqual([
      ['rust', 1, 1],
      ['aws', 0, -1],
    ]);
  });

  test('進行中の年は、どの年も同じ月日までで数える', () => {
    const result = compareYears(articles, 2026, new Date('2026-03-31T15:00:00Z'));
    expect(result.until).toBe('04/01');
    expect(result.totals).toEqual({
      blog: [0, 0, 0, 1],
      zenn: [1, 0, 0, 0],
      devio: [0, 0, 1, 0],
      speakerdeck: [0, 0, 0, 0],
    });
    // 2023/08 の aws は本数に入らないが、初めてではない
    expect(result.rows.find((r) => r.category === 'aws')).toMatchObject({
      counts: [0, 0, 1, 1],
      isNew: false,
    });
  });
});

test('yearsOf は新しい順で重複なし', () => {
  expect(yearsOf([2023, 2026, 2023].map((y) => article('zenn', y, '01/01')))).toEqual([2026, 2023]);
});

test('formatDiff', () => {
  expect([2, -1, 0].map(formatDiff)).toEqual(['+2', '-1', '±0']);
});

// cspell:ignore ai
import { createRequire } from 'node:module';
import { describe, expect, test } from 'bun:test';
import type { MetadataRoute } from 'next';
import { SITE_URL } from '@/lib/constants';
import robots from './robots';

const require = createRequire(import.meta.url);
// Next.js が /robots.txt の本文を組み立てる関数。
const { resolveRobots } =
  require('next/dist/build/webpack/loaders/metadata/resolve-route-data.js') as {
    resolveRobots: (data: MetadataRoute.Robots) => string;
  };

interface RobotsRule {
  allow?: string | string[];
  disallow?: string | string[];
}

function toArray(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

// この robots.ts で使う単純な前方一致ルールについて、最長一致（同長なら Allow）を評価する。
function isAllowed(path: string, rule: RobotsRule): boolean {
  const matches = [
    ...toArray(rule.allow).map((pattern) => ({ pattern, allowed: true })),
    ...toArray(rule.disallow).map((pattern) => ({ pattern, allowed: false })),
  ].filter(({ pattern }) => path.startsWith(pattern));

  matches.sort(
    (a, b) => b.pattern.length - a.pattern.length || Number(b.allowed) - Number(a.allowed),
  );
  return matches[0]?.allowed ?? true;
}

describe('robots', () => {
  test('検索ボット規則と AI 学習の opt-in を返す', () => {
    const result = robots();

    expect(result).toEqual({
      rules: [
        {
          userAgent: '*',
          allow: ['/', '/_next/static/'],
          disallow: ['/api/', '/_next/', '/admin', '/materials/'],
        },
        {
          userAgent: '__usage_ai-training',
          allow: '/',
        },
      ],
      sitemap: `${SITE_URL}/sitemap.xml`,
    });
  });

  test('robots.txt の本文は * グループ、学習 opt-in、Sitemap の順', () => {
    const body = resolveRobots(robots());

    expect(body).toBe(
      [
        'User-Agent: *',
        'Allow: /',
        'Allow: /_next/static/',
        'Disallow: /api/',
        'Disallow: /_next/',
        'Disallow: /admin',
        'Disallow: /materials/',
        '',
        'User-Agent: __usage_ai-training',
        'Allow: /',
        '',
        `Sitemap: ${SITE_URL}/sitemap.xml`,
      ].join('\n') + '\n',
    );
  });

  test('/_next/static/ は最長一致で許可し、その他の /_next/ は拒否する', () => {
    const result = robots();
    const rules = Array.isArray(result.rules) ? result.rules : [result.rules];
    const searchCrawlerRule = rules.find((rule) => rule.userAgent === '*');

    expect(searchCrawlerRule).toBeDefined();
    expect(isAllowed('/_next/static/chunks/app.js', searchCrawlerRule!)).toBe(true);
    expect(isAllowed('/_next/static/css/app.css', searchCrawlerRule!)).toBe(true);
    expect(
      isAllowed(`/_next/image?url=${encodeURIComponent('/image.png')}`, searchCrawlerRule!),
    ).toBe(false);
    expect(isAllowed('/_next/data/build-id/page.json', searchCrawlerRule!)).toBe(false);
    expect(isAllowed('/_next/server/app.js', searchCrawlerRule!)).toBe(false);
  });
});

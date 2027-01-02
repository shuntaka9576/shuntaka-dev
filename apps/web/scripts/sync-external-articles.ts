// Zenn と DevelopersIO に書いた記事の公開日とタグ、Speaker Deck のスライドの公開日と題名を、公開ページから読んで src/lib/admin/externalArticles.json に書く。
// /admin の analytics の画面が、ブログの記事と合わせて数えるのに使う。
// どれもブラウザからは読めない（CORS）ので、.github/workflows/sync-external-articles.yaml が週 1 回流して PR を作る。
// すぐに反映したいときは手で流してコミットする:
//   bun run sync-external-articles
// 前に読んだ記事は読み直さない。タグの付け替えも拾うときは --all を付ける（約 2 分）
import type { ExternalArticle, ExternalArticles } from '../src/lib/admin/externalArticles';

const ZENN_USER = 'shuntaka';
const DEVIO_AUTHOR = 'takahashi-shunichi';
const SPEAKERDECK_USER = 'shuntaka';
const OUTPUT = new URL('../src/lib/admin/externalArticles.json', import.meta.url);
/** DevelopersIO の robots.txt の Crawl-delay（1 秒）に合わせる */
const DELAY_MS = 1_000;

async function get(url: string): Promise<Response> {
  await Bun.sleep(DELAY_MS);
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res;
}

async function zennSlugs(): Promise<string[]> {
  const slugs: string[] = [];
  let page: number | null = 1;
  while (page !== null) {
    const res = await get(
      `https://zenn.dev/api/articles?username=${ZENN_USER}&order=latest&page=${page}`,
    );
    const body = (await res.json()) as { articles: { slug: string }[]; next_page: number | null };
    slugs.push(...body.articles.map((a) => a.slug));
    page = body.next_page;
  }
  return slugs;
}

async function zennArticle(slug: string): Promise<ExternalArticle> {
  const { article } = (await (await get(`https://zenn.dev/api/articles/${slug}`)).json()) as {
    article: { published_at: string; topics: { name: string }[] };
  };
  return {
    site: 'zenn',
    slug,
    publishedAt: new Date(article.published_at).toISOString(),
    tags: article.topics.map((t) => t.name),
  };
}

const devioAuthorUrl = (page: number) =>
  `https://dev.classmethod.jp/author/${DEVIO_AUTHOR}/${page}/`;

async function devioSlugs(): Promise<string[]> {
  const first = await (await get(devioAuthorUrl(1))).text();
  const pages = [...first.matchAll(new RegExp(`/author/${DEVIO_AUTHOR}/(\\d+)/`, 'g'))];
  const last = Math.max(1, ...pages.map((m) => Number(m[1])));
  const slugs = new Set<string>();
  for (let page = 1; page <= last; page += 1) {
    const html = page === 1 ? first : await (await get(devioAuthorUrl(page))).text();
    for (const m of html.matchAll(/href="\/articles\/([^"/]+)\/"/g)) {
      if (m[1]) slugs.add(m[1]);
    }
  }
  return [...slugs];
}

interface DevioJsonLd {
  '@type': string;
  datePublished: string;
  author: { url: string };
  about?: { url: string; additionalType?: string }[];
}

async function devioArticle(slug: string): Promise<ExternalArticle> {
  const html = await (await get(`https://dev.classmethod.jp/articles/${slug}/`)).text();
  const ld = [...html.matchAll(/<script type="application\/ld\+json"[^>]*>([^<]*)<\/script>/g)]
    .map((m) => JSON.parse(m[1] ?? '') as DevioJsonLd)
    .find((data) => data['@type'] === 'Article');
  if (!ld || !ld.author.url.includes(`/author/${DEVIO_AUTHOR}/`)) {
    throw new Error(`devio ${slug}: JSON-LD が読めないか、著者が違う`);
  }
  return {
    site: 'devio',
    slug,
    publishedAt: new Date(ld.datePublished).toISOString(),
    tags: (ld.about ?? [])
      .filter((a) => a.additionalType === 'Tag')
      .flatMap((a) => /\/tags\/([^/]+)\//.exec(a.url)?.[1] ?? []),
  };
}

// Atom フィードは robots.txt で断られているので、利用者のページを読む
async function speakerdeckSlugs(): Promise<string[]> {
  const slugs = new Set<string>();
  for (let page = 1; ; page += 1) {
    const html = await (
      await get(`https://speakerdeck.com/${SPEAKERDECK_USER}?page=${page}`)
    ).text();
    const links = html.matchAll(
      new RegExp(`class="deck-preview-link" href="/${SPEAKERDECK_USER}/([^"/]+)"`, 'g'),
    );
    for (const m of links) {
      if (m[1]) slugs.add(m[1]);
    }
    if (!html.includes(`/${SPEAKERDECK_USER}?page=${page + 1}"`)) return [...slugs];
  }
}

async function speakerdeckArticle(slug: string): Promise<ExternalArticle> {
  const html = await (await get(`https://speakerdeck.com/${SPEAKERDECK_USER}/${slug}`)).text();
  const ld = [...html.matchAll(/<script type="application\/ld\+json"[^>]*>([^<]*)<\/script>/g)]
    .map((m) => JSON.parse(m[1] ?? '') as { '@type': string; name: string; datePublished: string })
    .find((data) => data['@type'] === 'PresentationDigitalDocument');
  if (!ld) throw new Error(`speakerdeck ${slug}: JSON-LD が読めない`);
  return {
    site: 'speakerdeck',
    slug,
    // 日付だけで時刻は無い
    publishedAt: new Date(ld.datePublished).toISOString(),
    tags: [],
    title: ld.name,
  };
}

const file = Bun.file(OUTPUT);
const saved: ExternalArticle[] = (await file.exists())
  ? ((await file.json()) as ExternalArticles).articles
  : [];
const previous = process.argv.includes('--all') ? [] : saved;

async function readSite(
  site: ExternalArticle['site'],
  list: () => Promise<string[]>,
  read: (slug: string) => Promise<ExternalArticle>,
): Promise<ExternalArticle[]> {
  const slugs = await list();
  // ページの作りが変わって 1 本も読めないときに、前の記録を空で上書きしない
  if (slugs.length === 0) throw new Error(`${site}: 記事が見つからない`);
  const result: ExternalArticle[] = [];
  for (const slug of slugs) {
    result.push(previous.find((a) => a.site === site && a.slug === slug) ?? (await read(slug)));
  }
  console.log(`${site}: ${slugs.length} 本`);
  return result;
}

const articles = (
  await Promise.all([
    readSite('zenn', zennSlugs, zennArticle),
    readSite('devio', devioSlugs, devioArticle),
    readSite('speakerdeck', speakerdeckSlugs, speakerdeckArticle),
  ])
).flat();
articles.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));

// 取り込んだ日時だけが変わる差分を作らない
if (JSON.stringify(articles) === JSON.stringify(saved)) {
  console.log('変わった記事はない');
} else {
  const output: ExternalArticles = { syncedAt: new Date().toISOString(), articles };
  await Bun.write(OUTPUT, `${JSON.stringify(output, null, 2)}\n`);
}

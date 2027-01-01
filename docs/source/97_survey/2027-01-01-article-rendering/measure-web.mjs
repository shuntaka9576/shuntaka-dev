// cspell:ignore googletagmanager domcontentloaded
// Node.js + playwright-core. Run from a temporary directory as described in index.md.
import { chromium } from 'playwright-core';

const origin = 'https://shuntaka.dev';
const articles = {
  short: '/shuntaka/articles/20261123-poem',
  long: '/shuntaka/articles/20260716-selfhosted-tidb-vector-plamo-embedding-1b-hybrid-search',
};
const browser = await chromium.launch({ channel: 'chrome' });
const trials = Number(process.argv[2] ?? 10);
const round = (n) => Math.round(n * 10) / 10;
const cache = (r) => r.headers()['x-cache']?.split(' ')[0] ?? 'unknown';

async function run(id, name, mode) {
  const path = articles[name];
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const session = await page.context().newCDPSession(page);
  await session.send('Network.enable');
  await session.send('Network.setBlockedURLs', {
    urls: ['*googletagmanager.com/*', '*google-analytics.com/*', '*clarity.ms/*'],
  });
  const row = { id, name, mode, when: new Date().toISOString(), chrome: browser.version() };
  const responses = [];
  try {
    await page.addInitScript(() => {
      window.metrics = { start: 0 };
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          window.metrics.lcp = e.startTime;
          window.metrics.element = e.element?.tagName;
        }
      }).observe({ type: 'largest-contentful-paint', buffered: true });
      document.addEventListener(
        'click',
        () => {
          window.metrics.start = performance.now();
        },
        true,
      );
      const observer = new MutationObserver(() => {
        const p = document.querySelector('.article-content-wrapper .prose p');
        if (!p?.textContent.trim() || !p.getClientRects().length) return;
        observer.disconnect();
        window.metrics.dom = performance.now();
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            window.metrics.frame = performance.now();
            window.metrics.top = Math.round(p.getBoundingClientRect().top);
          }),
        );
      });
      observer.observe(document, { childList: true, subtree: true });
    });
    page.on('response', (response) => {
      const url = new URL(response.url());
      if (url.pathname !== path || !url.searchParams.has('_rsc')) return;
      responses.push(
        (async () => {
          const body = await response.body();
          const timing = response.request().timing();
          return {
            body,
            url: response.url(),
            start: timing.startTime,
            end: timing.startTime + timing.responseEnd,
            cache: cache(response),
            status: response.status(),
          };
        })().catch(() => ({ error: true })),
      );
    });
    const direct = mode === 'direct';
    const response = await page.goto(origin + (direct ? path : '/'), {
      waitUntil: 'domcontentloaded',
    });
    if (!response.ok()) throw Error(String(response.status()));
    row.documentCache = cache(response);
    row.pop = response.headers()['x-amz-cf-pop'];
    if (!direct) {
      await page.waitForLoadState('load');
      await page.waitForTimeout(600);
      const link = page.locator('a[href="' + path + '"]').first();
      await link.scrollIntoViewIfNeeded();
      if (mode === 'hover') {
        await link.hover();
        await page.waitForTimeout(500);
      }
      if (mode === 'blocked') {
        // Control: suppress the enter event before React handles it. Keep the click.
        await page.evaluate(() => {
          for (const type of ['mouseover', 'mouseenter']) {
            document.addEventListener(type, (event) => event.stopPropagation(), true);
          }
        });
      }
      await link.click();
    }
    await page.waitForFunction(() => window.metrics.frame > 0, null, { timeout: 10000 });
    if (direct) await page.waitForLoadState('load');
    await page.waitForTimeout(direct ? 1800 : 250);
    const m = await page.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      const marker = document
        .querySelector('.article-content-wrapper .prose p')
        .textContent.trim()
        .slice(0, 18);
      // CDP can expose text/x-component without a charset as Windows-1252.
      const alternate = new TextDecoder('windows-1252').decode(new TextEncoder().encode(marker));
      const resources = performance
        .getEntriesByType('resource')
        .filter((e) => e.name.includes('_rsc='))
        .map((e) => ({ url: e.name, encoded: e.encodedBodySize, decoded: e.decodedBodySize }));
      return {
        ...window.metrics,
        path: location.pathname,
        origin: performance.timeOrigin,
        marker,
        alternate,
        resources,
        ttfb: nav.responseStart,
        fcp: performance.getEntriesByName('first-contentful-paint')[0]?.startTime,
        encoded: nav.encodedBodySize,
        decoded: nav.decodedBodySize,
      };
    });
    if (m.path !== path || (!direct && !m.start) || !m.marker || (direct && !m.lcp))
      throw Error('Unexpected navigation or missing metric');
    Object.assign(row, {
      dom: round(m.dom - m.start),
      frame: round(m.frame - m.start),
      top: m.top,
    });
    if (direct)
      Object.assign(row, {
        ttfb: round(m.ttfb),
        fcp: round(m.fcp),
        lcp: round(m.lcp),
        element: m.element,
        encoded: m.encoded,
        decoded: m.decoded,
      });
    else
      row.rsc = (await Promise.all(responses)).map((r) =>
        r.error
          ? r
          : {
              start: round(r.start - m.origin - m.start),
              end: round(r.end - m.origin - m.start),
              cache: r.cache,
              encoded: m.resources.find((e) => e.url === r.url)?.encoded,
              decoded: m.resources.find((e) => e.url === r.url)?.decoded,
              status: r.status,
              marker: r.body.includes(m.marker) || r.body.includes(m.alternate),
            },
      );
    return row;
  } finally {
    await page.context().close();
  }
}

try {
  for (let i = 1; i <= trials; i++) {
    const modes = process.argv[3] === '--no-hover' ? ['blocked'] : ['direct', 'click', 'hover'];
    for (let j = 0; j < modes.length; j++) {
      for (const name of i % 2 ? ['short', 'long'] : ['long', 'short']) {
        const mode = modes[(i + j - 1) % modes.length];
        console.log(JSON.stringify(await run(i, name, mode)));
      }
    }
  }
} finally {
  await browser.close();
}

// Called by measure.rs with a disposable copy of the article.
import { chromium } from 'playwright-core';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

const [url, path] = process.argv.slice(2);
if (new URL(url).hostname !== '127.0.0.1' || basename(path) !== 'article.md')
  throw Error('Expected the local fixture');
const source = readFileSync(path, 'utf8');
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === new URL(url).origin
      ? route.continue()
      : route.abort(),
  );
  await page.goto(url);
  const view = page.frameLocator('#view');
  await view.locator('#content .link-card').nth(3).waitFor({ state: 'attached' });
  const times = [];
  for (let i = 0; i < 33; i++) {
    await page.waitForTimeout(150);
    const marker = 'revision' + String(i).padStart(3, '0');
    await page.evaluate((marker) => {
      const frame = document.querySelector('#view').contentWindow;
      const content = frame.document.getElementById('content');
      window.updated = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(Error('Update timeout')), 5000);
        const observer = new MutationObserver(() => {
          if (!content.textContent.includes(marker)) return;
          observer.disconnect();
          frame.requestAnimationFrame(() =>
            frame.requestAnimationFrame(() => {
              clearTimeout(timeout);
              resolve();
            }),
          );
        });
        observer.observe(content, { childList: true });
      });
    }, marker);
    const updated = source + '\n\n' + marker + '\n';
    const start = performance.now();
    writeFileSync(path, updated);
    await page.evaluate(() => window.updated);
    if (i >= 3) times.push(Math.round((performance.now() - start) * 100) / 100);
  }
  const sorted = [...times].sort((a, b) => a - b);
  console.log(
    JSON.stringify({ chrome: browser.version(), p50: sorted[14], p95: sorted[28], times }),
  );
} finally {
  await browser.close();
}

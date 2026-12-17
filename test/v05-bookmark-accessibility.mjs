/** Run from the repository root with TIMELINE_AXE pointing to a local axe.min.js. */
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';

const axePath = process.env.TIMELINE_AXE;
if (!axePath) throw Error('Set TIMELINE_AXE to a local axe.min.js');
const server = await createServer({
  configFile: 'test/browser/vite.config.ts',
  server: { host: '127.0.0.1', port: 0 },
});
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ channel: 'chrome' });
  const url = new URL('fixtures/consumers/bookmark/index.html', server.resolvedUrls.local[0]);
  for (const colorScheme of ['light', 'dark']) {
    for (const width of [320, 390, 640]) {
      for (const forcedColors of ['none', 'active']) {
        const page = await browser.newPage({
          colorScheme, forcedColors, reducedMotion: 'reduce',
          locale: 'ja-JP', viewport: { width, height: 950 },
        });
        try {
          await page.goto(url.href);
          const button = name => page.getByRole('button', { name, exact: true });
          const row = page.locator('[part~=comment]').first();
          await row.waitFor();
          if (width === 640) await page.addStyleTag({ content: 'body { zoom: 2 }' });
          await button('しおり').press('Enter');
          const status = page.locator('nav output');
          await status.waitFor();
          await page.addScriptTag({ path: axePath });
          const scan = async state => {
            const report = await page.evaluate(async () => {
              const { passes, violations, incomplete } = await axe.run(document, {
                runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
              });
              const nav = document.querySelector('nav');
              return {
                version: axe.version, passes: passes.length,
                violations: violations.map(v => [v.id, v.nodes.map(n => n.target)]),
                incomplete: incomplete.map(v => v.id),
                overflow: document.documentElement.scrollWidth > innerWidth || nav.scrollWidth > nav.clientWidth,
              };
            });
            console.log(JSON.stringify({ state, colorScheme, width, forcedColors, ...report }));
            assert.deepEqual(report.violations, []);
            assert.equal(report.overflow, false);
          };
          await scan('open');
          await row.getByRole('button', { name: /ここにしおり/ }).press('Enter');
          await status.getByText('保存しました').waitFor();
          await scan('save');
          await button('しおりから再開').press('Enter');
          await status.getByText('再開しました').waitFor();
          await scan('resume');
        } finally {
          await page.close();
        }
      }
    }
  }
} finally {
  await browser?.close();
  await server.close();
}

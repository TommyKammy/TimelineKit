import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import * as engines from '@playwright/test';
import { traceOutputs } from './viewer-bundles.mjs';
import { optimizeOptionalBrowser } from '../../../scripts/optimize-optional-browser.mjs';

const root = resolve(import.meta.dirname, '../../..');
const data = async file => readFile(join(root, file), 'utf8');

export async function verifyHistoryBrowser(build, temp) {
  const first = JSON.parse(await data('packages/core/fixtures/pages/first-page.json'));
  const result = await build({
    stdin: { contents: await data('fixtures/consumers/history/main.js'), resolveDir: temp },
    bundle: true, splitting: true, platform: 'browser', format: 'esm', minify: true,
    outdir: join(temp, 'mock'), write: false, metafile: true,
  });
  const outputs = result.metafile.outputs;
  const main = Object.keys(outputs).find(name => basename(name) === 'stdin.js');
  const { initial, all, modules } = traceOutputs(outputs, main);
  const summary = modules.get('@timelinekit/element/dist/history.js');
  assert(summary && !initial.has(summary), 'expected lazy history controls');
  const initialPaths = [...initial].map(path => '/' + basename(path)).sort();
  assert(initial.has(modules.get('@timelinekit/core/dist/controller/history.js')));
  assert.equal(modules.get('@timelinekit/core/dist/controller/activity-summary.js'), summary, 'expected lazy summary validator');
  for (const id of modules.keys()) assert(!id.includes('nobita'), id);
  const files = new Map();
  const sizes = { initial: 0, summary: 0, total: 0 };
  for (const path of all) {
    const source = result.outputFiles.find(file => file.path === resolve(path)).text;
    const body = await optimizeOptionalBrowser(source);
    files.set('/' + basename(path), body);
    const bytes = gzipSync(body).length;
    sizes[initial.has(path) ? 'initial' : 'summary'] += bytes;
    sizes.total += bytes;
  }
  assert(sizes.summary > 0 && sizes.summary <= 4096);
  const versions = {};
  for (const name of (process.env.TIMELINE_VIEWER_BROWSERS || 'chromium').split(',')) {
    const browser = name === 'chrome' ? await engines.chromium.launch({ channel: 'chrome' }) : await engines[name].launch();
    try {
      versions[name] = browser.version();
      for (const legacy of [true, false]) {
        const page = await browser.newPage();
        const errors = [], requests = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.route('**/*', route => {
          const path = new URL(route.request().url()).pathname;
          if (path === '/') return route.fulfill({ contentType: 'text/html',
            headers: { 'content-security-policy': "default-src 'self'; script-src 'self'; object-src 'none'; require-trusted-types-for 'script'; trusted-types 'none'" },
            body: '<!doctype html><meta charset="utf-8"><nav></nav><output></output><main></main><script type="module" src="/stdin.js"></script>' });
          requests.push(path);
          return files.has(path) ? route.fulfill({ contentType: 'application/javascript', body: files.get(path) }) : route.abort();
        });
        await page.addInitScript(() => {
          globalThis.violations = [];
          addEventListener('securitypolicyviolation', event => violations.push(event.violatedDirective));
        });
        await page.goto('https://history.test/');
        // The shell has evaluated the packed entry, but no viewer or provider
        // is bound yet. Check actual requests before and after binding.
        assert.equal(await page.locator('nav button, output section').count(), 0);
        assert.deepEqual([...requests].sort(), initialPaths);
        await page.evaluate(args => globalThis.startHistory(...args), [first, legacy]);
        const expectRows = async numbers => {
          await page.waitForFunction(expected => demo.ids().join() === expected, numbers.map(n => 'row-' + n).join(), { timeout: 5000 });
        };
        await expectRows([50, 49, 48]);
        const click = label => page.getByRole('button', { name: label, exact: true }).click({ timeout: 5000 });
        if (legacy) {
          assert.equal(await page.locator('nav button').count(), 0);
          assert.equal(await page.evaluate(async () => (await demo.view.revealEntry({ entryId: 'row-54' })).status), 'unsupported');
          assert.deepEqual(await page.evaluate(() => demo.calls), ['list']);
        } else {
          await click('この後の履歴');
          await expectRows([52, 51, 50]);
          await click('この後の履歴');
          await expectRows([54, 53, 52]);
          assert(await page.getByRole('button', { name: 'この後の履歴' }).isHidden());
          assert.deepEqual(await page.evaluate(() => demo.calls), ['list', 'around', 'newer', 'newer']);
        }
        assert.deepEqual([...requests].sort(), initialPaths);
        if (!legacy) {
          await click('最近の変更');
          await page.getByText('コメント 3', { exact: true }).waitFor({ timeout: 5000 });
          await click('7日間');
          await click('コメント 7');
          await expectRows([48]);
          assert.deepEqual(await page.evaluate(() => demo.calls), ['list', 'around', 'newer', 'newer', 24, 168, 'around']);
          await click('元の表示に戻る');
          await expectRows([54, 53, 52]);
          assert.deepEqual(await page.evaluate(() => demo.calls.slice(5)), [168, 'around', 'around']);
          // Resolve a stale result after its replacement and another after disposal.
          await page.evaluate(() => {
            const original = demo.provider.getActivitySummary;
            demo.provider.getActivitySummary = request => request.periodHours === 24
              ? new Promise(resolve => { demo.release = () => resolve(original(request)); }) : original(request);
          });
          await click('24時間');
          await click('7日間');
          await page.evaluate(() => demo.release());
          assert.equal(await page.locator('output [role=status] button').textContent(), 'コメント 7');
          await click('24時間');
          await page.evaluate(() => { demo.dispose(); demo.release(); });
          assert.equal(await page.locator('output').textContent(), '');
          assert.deepEqual(requests.sort(), [...files.keys()].sort());
        }
        assert.deepEqual(await page.evaluate(() => violations), []);
        assert.deepEqual(errors, []);
        await page.close();
      }
    } finally { await browser.close(); }
  }
  return { sizes, versions };
}

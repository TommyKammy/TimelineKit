import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { gzipSync, brotliCompressSync } from 'node:zlib';
import * as engines from '@playwright/test';
import { traceOutputs } from './viewer-bundles.mjs';
import { optimizeOptionalBrowser } from '../../../scripts/optimize-optional-browser.mjs';

export async function verifyBookmarkBrowser(build, temp) {
  const data = path => readFile(new URL('../../../' + path, import.meta.url), 'utf8');
  const first = JSON.parse(await data('packages/core/fixtures/pages/first-page.json'));
  const result = await build({
    stdin: { contents: await data('fixtures/consumers/bookmark/main.js'), resolveDir: temp },
    bundle: true, splitting: true, platform: 'browser', format: 'esm', minify: true,
    outdir: join(temp, 'bookmark'), write: false, metafile: true,
  });
  const outputs = result.metafile.outputs;
  const main = Object.keys(outputs).find(file => basename(file) === 'stdin.js');
  const { initial, all, modules, editor } = traceOutputs(outputs, main);
  assert.equal(editor.size, 0);
  for (const entry of ['element/dist/navigation', 'element/dist/bookmark', 'core/dist/controller/bookmark']) {
    const path = modules.get('@timelinekit/' + entry + '.js');
    assert(path && !initial.has(path), 'unexpected eager entry ' + entry);
  }
  const files = new Map();
  const sizes = { initial: 0, lazy: 0, lazyBr: 0 };
  for (const path of all) {
    const source = result.outputFiles.find(file => file.path === resolve(path)).text;
    const body = await optimizeOptionalBrowser(source);
    files.set('/' + basename(path), body);
    sizes[initial.has(path) ? 'initial' : 'lazy'] += gzipSync(body).length;
    if (!initial.has(path)) sizes.lazyBr += brotliCompressSync(body).length;
  }
  assert(sizes.lazy > 0 && sizes.lazy <= 4096, 'bookmark lazy gzip ' + sizes.lazy);
  for (const name of (process.env.TIMELINE_VIEWER_BROWSERS || 'chromium').split(',')) {
    const browser = name === 'chrome' ? await engines.chromium.launch({ channel: name }) : await engines[name].launch();
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      const errors = [], requests = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.route('**/*', route => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/') return route.fulfill({
          contentType: 'text/html',
          headers: { 'content-security-policy': "default-src 'self'; script-src 'self'; object-src 'none'; require-trusted-types-for 'script'; trusted-types 'none'" },
          body: '<!doctype html><meta charset="utf-8"><nav></nav><output></output><timeline-kit></timeline-kit><script type="module" src="/stdin.js"></script>',
        });
        requests.push(path);
        return files.has(path) ? route.fulfill({ contentType: 'application/javascript', body: files.get(path) }) : route.abort();
      });
      const enter = label => page.getByRole('button', { name: label, exact: true }).press('Enter');
      const calls = () => page.evaluate(() => bookmarkDemo.calls);
      for (const phase of ['legacy', 'save', 'resume']) {
        requests.length = 0;
        await page.goto('https://bookmark.test/');
        await page.evaluate(args => globalThis.startBookmark(...args), [first, phase === 'legacy']);
        await page.getByText('コメント 3', { exact: true }).waitFor();
        assert.deepEqual(await calls(), ['list']);
        assert.deepEqual([...requests].sort(), [...initial].map(path => '/' + basename(path)).sort());
        if (phase === 'legacy') {
          assert.equal(await page.locator('nav button').count(), 0);
          continue;
        }
        await enter('しおり');
        await page.getByText('しおりから再開', { exact: true }).waitFor();
        assert.deepEqual(await calls(), ['list']);
        assert.deepEqual([...requests].sort(), [...files.keys()].sort());
        if (phase === 'save') {
          await page.locator('[part~=comment]').nth(1).getByRole('button', { name: /ここにしおり/ }).press('Enter');
          await page.getByText('保存しました', { exact: true }).waitFor();
          assert.deepEqual(await calls(), ['list', 'read', 'save']);
        } else {
          await enter('しおりから再開');
          await page.locator('[part~=comment]:focus').filter({ hasText: 'コメント 2' }).waitFor();
          assert.equal(await page.locator('timeline-kit[data-resumed]').count(), 1);
          assert.deepEqual(await calls(), ['list', 'read', 'around']);
          await enter('元の表示に戻る');
          await page.getByText('コメント 3', { exact: true }).waitFor();
          await page.locator('timeline-kit:not([data-resumed])').waitFor();
          await page.getByText('しおりから再開', { exact: true }).and(page.locator(':focus')).waitFor();
          await enter('しおりを外す');
          await page.getByText('解除しました', { exact: true }).waitFor();
          await enter('しおりから再開');
          await page.getByText(/しおりはありません/).waitFor();
          assert.deepEqual(await calls(), ['list', 'read', 'around', 'around', 'clear', 'read']);
        }
      }
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  }
  return { ...sizes, initialRequests: initial.size, lazyRequests: all.size - initial.size,
    integration: await measureIntegration(build, temp) };
}

// The isolated fixture uses a test store. Also budget the actual HTTP binding
// and its transitive imports in the integration app against the same ceiling.
async function measureIntegration(build, temp) {
  const result = await build({
    entryPoints: [resolve(import.meta.dirname, '../../../apps/integration/main.ts')],
    alias: { '@timelinekit/element': join(temp, 'node_modules/@timelinekit/element/dist') },
    bundle: true, splitting: true, platform: 'browser', format: 'esm', minify: true,
    outdir: join(temp, 'bookmark-host'), write: false, metafile: true,
  });
  const outputs = result.metafile.outputs;
  const main = Object.keys(outputs).find(file => basename(file) === 'main.js');
  const { initial, all, modules } = traceOutputs(outputs, main);
  for (const entry of ['bookmark', 'navigation']) {
    const path = modules.get('@timelinekit/element/dist/' + entry + '.js');
    assert(path && !initial.has(path), 'integration eagerly includes ' + entry);
  }
  const sizes = { initial: 0, lazy: 0, initialBr: 0, lazyBr: 0,
    initialRequests: initial.size, lazyRequests: all.size - initial.size };
  for (const path of all) {
    const source = result.outputFiles.find(file => file.path === resolve(path)).text;
    const body = await optimizeOptionalBrowser(source);
    const phase = initial.has(path) ? 'initial' : 'lazy';
    sizes[phase] += gzipSync(body).length;
    sizes[phase + 'Br'] += brotliCompressSync(body).length;
  }
  assert(sizes.lazy > 0 && sizes.lazy <= 4096, 'integration bookmark lazy gzip ' + sizes.lazy);
  return sizes;
}

// Standalone Chrome + loopback HTTP + SQLite probe. Never open an existing DB.
import { strict as assert } from 'node:assert';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { createReferenceTimelineHost, createServer } from '../examples/host/src/index.ts';

const root = resolve(import.meta.dirname, '..');
const { build } = createRequire(join(process.env.NOBITA_DIR ?? resolve(root, '../Nobita'), 'packages/element/package.json'))('esbuild');
const bundle = await build({
  stdin: { resolveDir: root, contents: `
    import { createTimeline } from './packages/element/dist/index.js';
    import { mountActivitySummary } from './packages/element/dist/history.js';
    import { createHttpTimelineProvider } from './examples/host/src/http-provider.ts';
    const provider = createHttpTimelineProvider({baseUrl:location.origin,newer:true,summary:true});
    globalThis.summarize = () => mountActivitySummary(document.querySelector('button'),document.querySelector('aside'),{view,provider});
    globalThis.mount = ({scope,viewerKey}) => createTimeline(document.querySelector('main'), {
      context: {scope,viewerKey}, pageSize: 20, createSubmissionId: () => crypto.randomUUID(),
      provider
    });` },
  platform: 'browser', format: 'esm', bundle: true, write: false,
});
const tmp = await mkdtemp(join(tmpdir(), 'tk-navigation-'));
const path = join(tmp, 'bench.sqlite');
const scope = { tenantId: 'bench', subject: { type: 'ticket', id: '1' } };
const viewerKey = 'bench';
const host = createReferenceTimelineHost({ databasePath: path });
const original = StatementSync.prototype.all;
let browser, server;
try {
  const session = host.createSession({
    viewer: { tenantId: scope.tenantId, viewerKey, actor: { kind: 'user', id: viewerKey, label: 'Bench' } },
    access: { scopes: [{ subject: scope.subject, read: ['participants'], comment: ['participants'], viewResults: true }] },
  });
  const seed = host.submitComment(session, {
    scope, submissionId: 'first', audience: 'participants', body: { format: 'plain', text: '確認' },
  });
  assert.equal(seed.status, 'committed');
  const oldest = seed.receipt.entryId;
  server = await createServer({ host, port: 0 });
  browser = await chromium.launch({ channel: 'chrome' });
  const context = await browser.newContext();
  await context.addCookies([{ name: 'tk_session', value: session.token, url: server.url, httpOnly: true }]);
  // Count rows delivered by the list SELECT including its one-row lookahead.
  // This is distinct from physical reads or the cost of ACL checks.
  const rows = [], groups = [];
  let summaryQuery;
  StatementSync.prototype.all = function (...args) {
    const result = original.apply(this, args);
    if (/SELECT entry_id, position, family, event_type/.test(this.sourceSQL)) rows.push(result.length);
    if (this.sourceSQL.includes('WITH counts AS')) {
      groups.push(result.length);
      summaryQuery = {sql: this.sourceSQL, args};
    }
    return result;
  };
  let previous = 1;
  for (const count of [1000, 100000]) {
    const db = new DatabaseSync(path);
    try {
      // Duplicate a validated comment projection. Avoid timing the write path.
      db.exec('BEGIN');
      db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(CAST(? AS INTEGER)) UNION ALL SELECT i+1 FROM seq WHERE i<?)
        INSERT INTO timeline_entry(scope_key,entry_id,position,schema_version,family,event_type,recorded_at,
          audience,actor_json,summary,source_json,content_state,content_json,projection_version,created_at,updated_at)
        SELECT scope_key,'row-'||i,i,schema_version,family,event_type,recorded_at,audience,actor_json,
          summary,source_json,content_state,content_json,projection_version,created_at,updated_at
        FROM timeline_entry CROSS JOIN seq WHERE position=1`).run(previous + 1, count);
      db.prepare('UPDATE timeline_scope SET last_position=?').run(count);
      db.exec('COMMIT');
      previous = count;
    } finally {
      db.close();
    }
    const page = await context.newPage();
    await page.goto(server.url);
    await page.setContent('<button>Summary</button><aside></aside><main></main>');
    await page.addScriptTag({ type: 'module', content: bundle.outputFiles[0].text });
    await page.waitForFunction(() => globalThis.mount);
    const requests = [];
    page.on('request', r => { if (new URL(r.url()).pathname === '/api/timeline') requests.push(new URL(r.url()).searchParams.get('entryId')); });
    const latest = 'row-' + count;
    const initialMs = await page.evaluate(async opts => {
      const start = performance.now();
      globalThis.view = mount(opts);
      while (!view.findVisibleEntry(opts.latest)) {
        if (performance.now() - start > 10000) throw Error('first page not ready');
        await new Promise(requestAnimationFrame);
      }
      return Math.round(performance.now() - start);
    }, { scope, viewerKey, latest });
    for (const id of [latest, 'row-' + count / 2, oldest]) {
      requests.length = 0;
      rows.length = 0;
      const times = await page.evaluate(async id => {
        const times = [];
        for (let i = 0; i < 35; i++) {
          const start = performance.now();
          const result = await view.revealEntry({ entryId: id });
          if (result.status !== 'shown' || !view.findVisibleEntry(id)?.matches(':focus')) throw Error('focus');
          if (i >= 5) times.push(performance.now() - start);
          if ((await view.restorePosition()).status !== 'shown') throw Error('restore');
        }
        return times;
      }, id);
      assert.equal(requests.filter(key => key === latest).length, 35); // restore
      assert.equal(requests.length, id === latest ? 35 : 70);
      assert.equal(rows.length, requests.length);
      const forward = rows.filter((_, i) => requests[i] !== latest);
      assert.ok(requests.every(key => key === latest || key === id));
      assert.ok(forward.every(n => n === (id === oldest ? 1 : 21)));
      console.log(JSON.stringify({ chrome: browser.version(), count, initialMs,
        position: id === latest ? 'latest' : id === oldest ? 'oldest' : 'middle',
        p95: Number(times.sort((a,b) => a-b)[28].toFixed(1)), requests: forward.length / 35,
        listRows: forward[0] ?? 0 }));
    }
    // Measure the forward read only. Setup and return-to-origin use the
    // existing direct-navigation path, counted separately from /newer.
    const newer = [];
    page.on('request', r => {
      const url = new URL(r.url());
      if (url.pathname === '/api/timeline/newer') newer.push(url.searchParams.get('entryId'));
    });
    for (const id of [latest, 'row-' + count / 2, oldest]) {
      newer.length = rows.length = 0;
      const times = await page.evaluate(async ({ id, latest }) => {
        const times = [];
        for (let i = 0; i < 35; i++) {
          if ((await view.revealEntry({ entryId: id })).status !== 'shown') throw Error('anchor');
          const state = view.controller.getState();
          const start = performance.now();
          const result = await view.showNewer();
          if (i >= 5) times.push(performance.now() - start);
          const after = view.controller.getState();
          if (id === latest) {
            if (result.status !== 'end' || after !== state) throw Error('end must retain the range');
          } else if (result.status !== 'shown' || after.entries.length !== 20 ||
                     after.entries.at(-1).id !== id || !view.findVisibleEntry(id)?.matches(':focus')) {
            throw Error('unexpected forward range');
          }
          if ((await view.restorePosition()).status !== 'shown') throw Error('origin');
        }
        return times;
      }, {id, latest});
      // Restore opens an anchored window even when the saved position was latest.
      assert.ok(newer.every(key => key === id));
      assert.equal(newer.length, 35);
      assert.equal(rows.length, id === latest ? 70 : 105);
      const selected = rows.filter((_, i) => id === latest ? i % 2 === 0 : i % 3 === 1);
      assert.ok(selected.every(n => n === (id === latest ? 1 : 21)));
      console.log(JSON.stringify({ chrome: browser.version(), count, operation: 'showNewer',
        position: id === latest ? 'latest' : id === oldest ? 'oldest' : 'middle',
        p95: Number(times.sort((a,b) => a-b)[28].toFixed(1)), requests: newer.length / 35, listRows: selected[0] }));
    }
    let summaries = 0;
    page.on('request', r => { if (new URL(r.url()).pathname === '/api/timeline/summary') summaries++; });
    for (const hours of [24, 168]) {
      summaries = 0;
      groups.length = 0;
      requests.length = 0;
      const times = await page.evaluate(async ({count, hours}) => {
        const times = [];
        const panel = summarize();
        const loaded = () => new Promise((resolve, reject) => {
          const timeout = setTimeout(() => { observer.disconnect(); reject(Error('missing summary')); }, 5000);
          const observer = new MutationObserver(() => {
            if (document.querySelector('aside [role=status] button')?.textContent !== 'Comments ' + count) return;
            clearTimeout(timeout);
            observer.disconnect();
            resolve();
          });
          observer.observe(document.querySelector('aside'), { childList: true, subtree: true });
        });
        await loaded();
        const button = document.querySelectorAll('aside button')[hours === 24 ? 0 : 1];
        for (let i = 0; i < 35; i++) {
          const start = performance.now();
          button.click();
          await loaded();
          if (i >= 5) times.push(performance.now() - start);
        }
        panel.destroy();
        return times;
      }, {count, hours});
      assert.equal(summaries, 36); // open plus 5 warmups and 30 samples
      assert.equal(requests.length, 0);
      assert.equal(groups.length, summaries);
      assert.ok(groups.every(n => n === 1));
      // Capture the actual host statement outside the timing window. All N
      // registrations are visible and in range, including the first row.
      const explain = new DatabaseSync(path, {readOnly: true});
      let plan;
      try {
        const statement = explain.prepare('EXPLAIN QUERY PLAN ' + summaryQuery.sql);
        plan = original.apply(statement, summaryQuery.args).map(row => row.detail);
      } finally { explain.close(); }
      console.log(JSON.stringify({chrome: browser.version(), count, operation: 'summary', hours,
        matched: count, groups: groups[0], plan,
        p95: Number(times.sort((a,b) => a-b)[28].toFixed(1)), requests: summaries / 36}));
    }
    await page.close();
  }
} finally {
  StatementSync.prototype.all = original;
  await browser?.close();
  await server?.close();
  host.close();
  await rm(tmp, { recursive: true, force: true });
}

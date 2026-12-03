import { optimizeOptionalBrowser } from '../../../scripts/optimize-optional-browser.mjs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import {
  ensureSearchPartitionInTransaction,
  backfillSearchBatchInTransaction,
} from '../../../examples/host/src/search-index.ts';
import { searchIndexTerms } from '../../../packages/core/dist/v2/search/index.js';
import {
  createServer as createHttpServer,
  request as proxyRequest,
} from 'node:http';
import {
  createReferenceTimelineHost,
  createServer,
} from '../../../examples/host/src/index.ts';

const root = resolve(import.meta.dirname, '../../..');
const nobita = process.env.NOBITA_DIR || resolve(import.meta.dirname, "../../../../Nobita");
const { chromium } = createRequire(root + '/package.json')('@playwright/test');
const { build } = createRequire(nobita + '/packages/element/package.json')(
  'esbuild',
);
const temp = await mkdtemp(join(tmpdir(), 'timeline-m8-csp-'));
const scope = { tenantId: 't', subject: { type: 'ticket', id: '1' } };
const blobs = new Map();
const storage = {
  acquire(key) {
    if (blobs.has(key)) throw Error('duplicate');
    blobs.set(key, new Uint8Array());
    return {
      async writeAndSync(bytes) {
        blobs.set(key, Uint8Array.from(bytes));
      },
      async close() {},
    };
  },
  async read(key) {
    const value = blobs.get(key);
    if (!value) throw Error('missing');
    return value;
  },
  async delete(key) {
    blobs.delete(key);
  },
};
const host = createReferenceTimelineHost({
  databasePath: join(temp, 'host.sqlite'),
  attachmentStorage: storage,
  attachmentScanner: {
    async scan() {
      return 'clean';
    },
  },
});
const session = host.createSession({
  viewer: {
    tenantId: 't',
    viewerKey: 'viewer',
    actor: { kind: 'user', id: 'viewer', label: 'Viewer' },
  },
  access: {
    scopes: [
      {
        subject: scope.subject,
        read: ['participants'],
        comment: ['participants'],
        viewResults: true,
      },
    ],
  },
});
const seed = host.submitComment(session, {
  scope,
  submissionId: 'csp-root',
  audience: 'participants',
  body: {
    format: 'plain',
    text: 'CSP root <img src=x onerror=alert(1)> payload',
  },
});
if (seed.status !== 'committed') throw Error('root setup failed');
const hostile = '<img src=x onerror=alert(1)>';
host.createSession({
  viewer: {
    tenantId: 't',
    viewerKey: 'target',
    actor: { kind: 'user', id: 'target', label: 'Target' },
  },
  access: {
    scopes: [
      {
        subject: scope.subject,
        read: ['participants'],
        comment: ['participants'],
        viewResults: true,
      },
    ],
  },
});
host.provisionMentionUser({
  tenantId: 't',
  viewerKey: 'target',
  label: hostile,
  active: true,
});
const file = { name: hostile + '.txt', mimeType: 'text/plain', size: 1 };
const upload = host.createUpload(session, {
  schemaVersion: 2,
  scope,
  audience: 'participants',
  file,
});
await host.uploadBytes(
  session,
  {
    schemaVersion: 2,
    scope,
    audience: 'participants',
    uploadId: upload.uploadId,
  },
  new TextEncoder().encode('x'),
);
const annotated = {
  schemaVersion: 2,
  scope,
  audience: 'participants',
  submissionId: 'hostile-annotations',
  body: { format: 'plain', text: 'hello @' + hostile },
  attachments: [{ uploadId: upload.uploadId, ...file }],
  mentions: [
    {
      userId: 'target',
      label: hostile,
      start: 6,
      end: 7 + [...hostile].length,
    },
  ],
};
if (
  host.reserveAttachments(session, annotated).status.status !== 'pending' ||
  host.commitAttachments(session, annotated).status.status !== 'committed'
)
  throw Error('annotation setup failed');

const db = new DatabaseSync(join(temp, 'host.sqlite'));
try {
  db.exec('BEGIN IMMEDIATE');
  const key = 't\x1fticket\x1f1';
  ensureSearchPartitionInTransaction(db, key, 'participants');
  while (
    !backfillSearchBatchInTransaction(
      db,
      key,
      'participants',
      searchIndexTerms,
      128,
    ).ready
  ) {}
  db.exec('COMMIT');
} finally {
  db.close();
}

let upstream;
const accessVersion = host.attachmentCapabilities(session, scope).accessVersion;
// `'unsafe-inline'` in style-src is needed only by the pinned Nobita editor:
// `@nobita/element` src/editor.ts (Editor constructor, `document.createElement('style')`
// with its whole stylesheet, appended to the editor shadow root). Without it the
// page reports one `style-src-elem` violation per editor and the editor is unstyled.
// TimelineKit's adapter adopts constructed stylesheets instead; `assertStyleSources`
// below fails if adapter code creates any `<style>` element.
const policy =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; require-trusted-types-for 'script'; trusted-types 'none'";
let server, browser;
try {
  await writeFile(
    join(temp, 'entry.js'),
    `
    import {mountSearchView, createSearchHttpTransport} from ${JSON.stringify(root + '/adapters/nobita/dist/search.js')};
    import {mountConversationView} from ${JSON.stringify(root + '/adapters/nobita/dist/conversation.js')};
    import {createConversationHttpClient} from ${JSON.stringify(root + '/examples/host/src/conversation-http-client.ts')};
    import {createAttachmentHttpClient} from ${JSON.stringify(root + '/examples/host/src/attachments-http-client.ts')};
    import {mountEditView} from ${JSON.stringify(root + '/adapters/nobita/dist/edits.js')};
    import {createEditHttpClient} from ${JSON.stringify(root + '/examples/host/src/edits-http-client.ts')};
    const scope=${JSON.stringify(scope)}, accessVersion=${JSON.stringify(accessVersion)}, csrfToken=${JSON.stringify(session.csrfToken)};
    const transport=createConversationHttpClient({scope,accessVersion,csrfToken});
    const attachments=()=>createAttachmentHttpClient({scope,accessVersion,csrfToken});
    mountConversationView(document.querySelector('#host'),{scope,accessVersion,transport,attachments,newOperationId:()=>crypto.randomUUID()});
    mountSearchView(document.querySelector('#search'),{scope,accessVersion,transport:createSearchHttpTransport({scope,accessVersion,csrfToken}),onNavigate:()=>{}});
    globalThis.mountEdit=async(entryId)=>{const edits=createEditHttpClient({scope,accessVersion,csrfToken});mountEditView(document.querySelector('#edit'),{scope,accessVersion,projection:await edits.projection(entryId),transport:edits,attachments:attachments(),newOperationId:()=>crypto.randomUUID()});};
  `,
  );
  const bundle = await build({
    entryPoints: [join(temp, 'entry.js')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    minify: true,
    write: false,
    logLevel: 'silent',
  });
  const module = await optimizeOptionalBrowser(bundle.outputFiles[0].text);
  server = createHttpServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': policy,
        'set-cookie': `tk_session=${encodeURIComponent(session.token)}; Path=/; HttpOnly; SameSite=Strict`,
      });
      res.end(
        '<!doctype html><html><head><meta charset="utf-8"><title>Timeline security fixture</title></head><body><main id="host"></main><section id="search"></section><section id="edit"></section><script src="/monitor.js"></script><script type="module" src="/app.js"></script></body></html>',
      );
      return;
    }
    if (req.url === '/monitor.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(
        "globalThis.violations=[];addEventListener('securitypolicyviolation',e=>violations.push({directive:e.violatedDirective,source:e.sourceFile,line:e.lineNumber,column:e.columnNumber,sample:e.sample}));",
      );
      return;
    }
    if (req.url === '/app.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(module);
      return;
    }
    const target = new URL(upstream.url);
    const proxy = proxyRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (response) => {
        res.writeHead(response.statusCode ?? 500, response.headers);
        response.pipe(res);
      },
    );
    proxy.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(proxy);
  });
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  upstream = await createServer({ host, port: 0, allowedOrigins: [url] });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  const response = await page.goto(url);
  if (response.headers()['content-security-policy'] !== policy)
    throw Error('CSP not enforced');
  if (!(await page.evaluate(() => typeof globalThis.trustedTypes === 'object')))
    throw Error('Trusted Types unavailable in test browser');
  const cookie = await response.headerValue('set-cookie');
  if (!cookie?.includes('HttpOnly') || !cookie.includes('SameSite=Strict'))
    throw Error('session cookie policy missing');
  if ((await page.evaluate(() => document.cookie)).includes('tk_session='))
    throw Error('session cookie exposed to script');
  async function assertNoViolations() {
    const violations = await page.evaluate(() => globalThis.violations);
    if (errors.length || violations.length) {
      const lines = module.split('\n');
      const sites = violations.map((v) => ({
        line: v.line,
        context: lines.slice(v.line - 4, v.line + 2).join('\n'),
      }));
      throw Error(
        `Browser errors: ${JSON.stringify(errors)}; violations: ${JSON.stringify(violations)}; sites: ${JSON.stringify(sites)}`,
      );
    }
  }

  // The only `<style>` elements allowed are Nobita's own, one per editor shadow
  // root ahead of `.nb-root`. Adapter rules must arrive as adopted sheets.
  async function assertStyleSources() {
    const audit = await page.evaluate(() => {
      const roots = [document];
      for (let i = 0; i < roots.length; i++)
        for (const el of roots[i].querySelectorAll('*'))
          if (el.shadowRoot) roots.push(el.shadowRoot);
      const foreign = [];
      let editors = 0;
      for (const r of roots) {
        const styles = [...r.querySelectorAll('style')];
        const nobita =
          r instanceof ShadowRoot &&
          r.firstElementChild?.localName === 'style' &&
          r.firstElementChild.nextElementSibling?.classList.contains('nb-root');
        if (nobita) {
          editors++;
          styles.shift();
          const title = r.querySelector('.nb-title');
          if (title && getComputedStyle(title).display !== 'none')
            foreign.push('editor title visible');
        }
        for (const s of styles)
          foreign.push(s.parentNode?.nodeName + ': ' + s.textContent.slice(0, 60));
      }
      return { foreign, editors };
    });
    if (audit.foreign.length)
      throw Error(`TimelineKit created <style>: ${JSON.stringify(audit.foreign)}`);
    return audit.editors;
  }

  await page
    .getByText('CSP root <img src=x onerror=alert(1)> payload', { exact: true })
    .waitFor({ timeout: 5000 });
  await page
    .locator('.timeline-mention')
    .getByText('@' + hostile, { exact: true })
    .waitFor({ timeout: 5000 });
  await page
    .getByText(hostile + '.txt', { exact: true })
    .waitFor({ timeout: 5000 });
  if (await page.locator('#host img').count())
    throw Error('hostile body, mention or filename created an image');
  await page.getByRole('searchbox').fill('payload');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await page
    .getByText('1 results shown', { exact: true })
    .waitFor({ timeout: 5000 })
    .catch(async (error) => {
      console.error(
        'search:',
        await page.locator('#search').innerText(),
        'errors:',
        errors,
      );
      throw error;
    });
  if (
    !(await page.locator('#search').innerText()).includes(
      '<img src=x onerror=alert(1)>',
    )
  )
    throw Error('search literal missing');
  if (await page.locator('#search img').count())
    throw Error('search highlight created an image');
  await assertNoViolations();

  const rootRow = page.locator(`[data-entry-id="${seed.receipt.entryId}"]`);
  await rootRow.locator('summary').click();
  await page
    .getByRole('button', { name: 'Reply', exact: true })
    .waitFor({ timeout: 5000 });
  await assertNoViolations();
  const editor = page.locator('[contenteditable=true]').last();
  await editor.waitFor({ timeout: 5000 });
  if (!(await assertStyleSources()))
    throw Error('reply editor shadow root not found');
  await editor.click();
  await page
    .context()
    .grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url });
  const pasted = 'pasted <img src=x onerror=alert(1)> plain';
  await page.evaluate((text) => navigator.clipboard.writeText(text), pasted);
  await page.keyboard.press(
    process.platform === 'darwin' ? 'Meta+V' : 'Control+V',
  );
  const replyResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/v2/timeline/replies') &&
      response.request().method() === 'POST',
    { timeout: 5000 },
  );
  await page.getByRole('button', { name: 'Reply', exact: true }).click();
  const committedResponse = await replyResponse;
  if (committedResponse.status() !== 200)
    throw Error(`Reply HTTP ${committedResponse.status()}`);
  const committed = await committedResponse.json();
  if (
    committed.status?.status !== 'committed' ||
    !committed.status.receipt?.entryId
  )
    throw Error(`Reply not committed: ${JSON.stringify(committed)}`);
  const replyId = committed.status.receipt.entryId;
  const projection = host.editProjection(session, scope, replyId);
  if (
    projection.contentState !== 'visible' ||
    projection.body?.plainText !== pasted
  )
    throw Error('Committed reply body mismatch');
  await assertNoViolations();
  const reloadResponse = await page.reload();
  if (reloadResponse?.headers()['content-security-policy'] !== policy)
    throw Error('CSP missing after reload');
  await page
    .getByText('CSP root <img src=x onerror=alert(1)> payload', { exact: true })
    .waitFor({ timeout: 5000 });
  await rootRow.locator('summary').click();
  await rootRow
    .locator(`[data-entry-id="${replyId}"]`)
    .getByText(pasted, { exact: true })
    .waitFor({ timeout: 5000 });
  if (await page.locator('#host img, #search img').count())
    throw Error('hostile markup created an image');
  await assertNoViolations();
  await page.evaluate((id) => globalThis.mountEdit(id), replyId);
  await page
    .locator('#edit')
    .getByRole('button', { name: 'Delete', exact: true })
    .click();
  const dialog = page.locator('#edit dialog');
  await dialog.waitFor({ timeout: 5000 });
  if (
    (await dialog.evaluate((d) => getComputedStyle(d).overscrollBehaviorY)) !==
    'contain'
  )
    throw Error('delete dialog overscroll rule not adopted');
  await assertStyleSources();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden', timeout: 5000 });
  await assertNoViolations();
  console.log(
    JSON.stringify({
      csp: true,
      trustedTypes: true,
      sessionCookie: true,
      appLoaded: true,
      threadOpened: true,
      pasteAndReload: true,
      editDialogOpened: true,
      adapterStyleElements: 0,
    }),
  );
} finally {
  await browser?.close();
  if (server) await new Promise((resolveClose) => server.close(resolveClose));
  await upstream?.close();
  host.close();
  await rm(temp, { recursive: true, force: true });
}

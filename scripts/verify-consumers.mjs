#!/usr/bin/env node
/**
 * P01 / P03 distribution verification.
 *
 * Builds nothing implicitly. Run `pnpm build` first (the root
 * `verify:consumers` script does this). The script then:
 *   1. packs the two workspace packages with `pnpm pack`;
 *   2. inspects the real tarballs for files/exports/d.ts, workspace:* rewriting,
 *      source/test/fixture/secret exclusions, and publish intent;
 *   3. creates an empty consumer outside the workspace in the OS temp dir,
 *      installs only those tarballs with `--ignore-scripts --offline`, and
 *      proves module resolution stays inside that temp consumer;
 *   4. typechecks the consumer with the root TypeScript devtool, runs the Node
 *      consumer (core validate/display + controller list/submit/lookup/terminal)
 *      with no DOM globals, bundles the browser consumer, and exercises it in
 *      real Chromium (registration side effect, explicit define, ja, composer).
 *
 * The temporary directory, browser, and HTTP server (port 0) are removed in a
 * finally block. Nothing is written under the repository. No registry is
 * contacted and no package is published.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from '@playwright/test';
import { build as viteBuild } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const fixtures = path.join(root, 'fixtures', 'consumers');
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
const tempPrefix = 'timelinekit-consumers-';

const report = {
  ok: false,
  consumer: 'empty temp dir outside workspace',
  install: {
    command: [],
    commandTimeoutMs: 180_000,
    ignoreScripts: true,
    offline: true,
    overrides: {},
    reason:
      '@timelinekit/element declares the private @timelinekit/core at the packed version; ' +
      'the consumer maps that dependency to the local core tarball because neither package is published.',
  },
  tarballs: [],
  resolution: {},
  typecheck: {},
  nodeConsumer: {},
  browserConsumer: {},
  cleanup: {},
};

function fail(message) {
  throw new Error(message);
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

const COMMAND_TIMEOUT_MS = 180_000;
const CLEANUP_TIMEOUT_MS = 15_000;

function run(command, args, options = {}) {
  const timeoutMs = options.timeout ?? COMMAND_TIMEOUT_MS;
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs,
    ...options,
  });
  if (result.error) {
    const detail =
      result.error.code === 'ETIMEDOUT'
        ? `timed out after ${timeoutMs} ms`
        : result.error.message;
    fail(`${command} ${args.join(' ')}: ${detail}`);
  }
  if (result.status !== 0) {
    fail(
      `${command} ${args.join(' ')} failed (${result.status})\n` +
        `stdout:\n${result.stdout ?? ''}\nstderr:\n${result.stderr ?? ''}`,
    );
  }
  return result.stdout ?? '';
}

function safeRemoveTemp(directory) {
  const resolved = path.resolve(directory);
  const tempRoot = path.resolve(tmpdir());
  const prefix = `${tempRoot}${path.sep}`;
  assert.ok(
    resolved.startsWith(prefix),
    `refusing to remove a path outside ${tempRoot}: ${resolved}`,
  );
  assert.equal(
    path.basename(resolved).startsWith(tempPrefix),
    true,
    `refusing to remove an unexpected temp directory name: ${resolved}`,
  );
  rmSync(resolved, { recursive: true, force: true });
}

function listFiles(directory) {
  const files = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(absolute);
      } else if (entry.isFile()) {
        files.push(absolute);
      }
    }
  };
  walk(directory);
  return files.sort();
}

function assertNoSourcesOrSecrets(tarballName, extracted) {
  const files = listFiles(extracted);
  const relative = files.map((file) => path.relative(extracted, file).split(path.sep).join('/'));
  const forbiddenSegments = ['src', 'test', 'tests', 'fixtures', 'examples', 'coverage', 'node_modules', '.git', 'dsh-flash-workers'];
  const forbiddenNames = [
    /(^|\/)\.env(\.|$)/,
    /(^|\/)\.npmrc$/,
    /(^|\/)\.DS_Store$/,
    /\.(pem|key|p12|pfx|db|sqlite|sqlite3)$/i,
    /(^|\/)id_rsa/i,
    /(^|\/)credentials/i,
  ];
  const sourceFiles = [];
  const mapFiles = [];
  for (const file of relative) {
    if (file === 'package/package.json') {
      continue;
    }
    const segments = file.split('/').slice(1);
    for (const segment of segments.slice(0, -1)) {
      assert.ok(
        !forbiddenSegments.includes(segment),
        `${tarballName}: tarball contains forbidden directory segment "${segment}" in ${file}`,
      );
    }
    assert.ok(
      !forbiddenNames.some((pattern) => pattern.test(file)),
      `${tarballName}: tarball contains forbidden filename ${file}`,
    );
    if (/\.(ts|tsx|mts|cts|jsx)$/.test(file) && !/\.d\.ts$/.test(file)) {
      sourceFiles.push(file);
    }
    if (file.endsWith('.map')) {
      mapFiles.push(file);
    }
  }
  assert.deepEqual(sourceFiles, [], `${tarballName}: source files leaked into tarball`);
  assert.deepEqual(
    relative.filter((file) => /(^|\/)(secret|secrets)(\/|$)/i.test(file)),
    [],
    `${tarballName}: secret-named path leaked into tarball`,
  );

  const forbiddenContent = [
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
    /npm_[A-Za-z0-9]{36}/,
    /\/\/registry\.npmjs\.org\/:_authToken/,
    /_authToken\s*=/,
  ];
  for (const file of files) {
    const buffer = readFileSync(file);
    if (buffer.includes(0)) {
      continue;
    }
    const text = buffer.toString('utf8');
    for (const pattern of forbiddenContent) {
      assert.ok(
        !pattern.test(text),
        `${tarballName}: possible secret material in ${path.relative(extracted, file)}`,
      );
    }
  }

  let mapsWithSourcesContent = 0;
  for (const relativeFile of mapFiles) {
    const map = JSON.parse(readFileSync(path.join(extracted, relativeFile), 'utf8'));
    if (Object.prototype.hasOwnProperty.call(map, 'sourcesContent')) {
      mapsWithSourcesContent += 1;
    }
  }
  assert.equal(
    mapsWithSourcesContent,
    0,
    `${tarballName}: source maps must not inline sourcesContent`,
  );

  return {
    fileCount: relative.length,
    mapFiles: mapFiles.length,
    sourceFiles: sourceFiles.length,
    secretsMatched: 0,
  };
}

function inspectTarball(tarball, expected) {
  const tarballBuffer = readFileSync(tarball);
  const sha = sha256(tarballBuffer);
  const tarList = run('tar', ['-tzf', tarball]).trim().split('\n').filter(Boolean);
  for (const entry of tarList) {
    assert.ok(!entry.startsWith('/'), `${expected.name}: absolute tar path ${entry}`);
    assert.ok(!entry.split('/').includes('..'), `${expected.name}: traversing tar path ${entry}`);
  }
  const extracted = path.join(path.dirname(tarball), `extracted-${expected.short}`);
  mkdirSync(extracted, { recursive: true });
  run('tar', ['-xzf', tarball, '-C', extracted]);
  const packageDir = path.join(extracted, 'package');
  const manifestPath = path.join(packageDir, 'package.json');
  assert.ok(existsSync(manifestPath), `${expected.name}: package.json missing from tarball`);
  const manifestText = readFileSync(manifestPath, 'utf8');
  const manifest = JSON.parse(manifestText);

  const licensePath = path.join(packageDir, 'LICENSE');
  assert.ok(existsSync(licensePath), `${expected.name}: LICENSE missing from tarball`);
  const licenseBuffer = readFileSync(licensePath);
  assert.ok(licenseBuffer.length > 0, `${expected.name}: LICENSE is empty`);
  const rootLicensePath = path.join(root, 'LICENSE');
  assert.ok(existsSync(rootLicensePath), 'root LICENSE is missing');
  const rootLicense = readFileSync(rootLicensePath);
  assert.ok(
    licenseBuffer.equals(rootLicense),
    `${expected.name}: LICENSE must be byte-identical to root LICENSE`,
  );

  assert.equal(manifest.name, expected.name, `${expected.name}: packed name`);
  assert.equal(manifest.version, expected.version, `${expected.name}: packed version`);
  assert.equal(manifest.private, true, `${expected.name}: must remain private`);
  assert.equal(manifest.license, 'MIT', `${expected.name}: license`);
  assert.equal(manifest.type, 'module', `${expected.name}: ESM package`);
  assert.equal(
    manifestText.includes('workspace:'),
    false,
    `${expected.name}: workspace:* must be rewritten in the packed manifest`,
  );
  assert.equal(manifest.publishConfig, undefined, `${expected.name}: no publishConfig`);
  assert.equal(
    Object.prototype.hasOwnProperty.call(manifest.scripts ?? {}, 'publish'),
    false,
    `${expected.name}: no publish script`,
  );
  assert.deepEqual(manifest.files, expected.files, `${expected.name}: files whitelist`);
  assert.deepEqual(
    Object.keys(manifest.dependencies ?? {}).filter((name) => !name.startsWith('@timelinekit/')),
    [],
    `${expected.name}: external runtime dependencies must be zero`,
  );
  assert.deepEqual(manifest.peerDependencies ?? {}, {}, `${expected.name}: no peers`);
  assert.deepEqual(manifest.optionalDependencies ?? {}, {}, `${expected.name}: no optional deps`);

  if (expected.name === '@timelinekit/element') {
    assert.deepEqual(
      manifest.dependencies,
      { '@timelinekit/core': expected.coreVersion },
      `${expected.name}: packed core dependency must use the local version`,
    );
  }

  for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
    if (subpath === './package.json') {
      continue;
    }
    const importTarget = typeof target === 'string' ? target : target.import;
    const typesTarget = typeof target === 'string' ? null : target.types;
    assert.ok(importTarget, `${expected.name} ${subpath}: import target`);
    assert.ok(
      existsSync(path.join(packageDir, importTarget)),
      `${expected.name} ${subpath}: import target not in tarball (${importTarget})`,
    );
    if (importTarget.endsWith('.json')) {
      const schema = JSON.parse(readFileSync(path.join(packageDir, importTarget), 'utf8'));
      assert.equal(
        schema.$schema,
        'https://json-schema.org/draft/2020-12/schema',
        `${expected.name} ${subpath}: JSON Schema dialect`,
      );
      continue;
    }
    assert.ok(typesTarget, `${expected.name} ${subpath}: types target`);
    const declarationPath = path.join(packageDir, typesTarget);
    assert.ok(
      existsSync(declarationPath),
      `${expected.name} ${subpath}: declaration not in tarball (${typesTarget})`,
    );
    assert.ok(
      readFileSync(declarationPath, 'utf8').trim().length > 0,
      `${expected.name} ${subpath}: declaration is empty`,
    );
  }

  const exclusion = assertNoSourcesOrSecrets(expected.name, extracted);
  return {
    name: expected.name,
    version: manifest.version,
    private: manifest.private,
    license: manifest.license,
    licenseSha256: sha256(licenseBuffer),
    fileName: path.basename(tarball),
    bytes: statSync(tarball).size,
    sha256: sha,
    fileCount: tarList.length,
    exclusions: exclusion,
    workspaceRewriting: {
      checked: true,
      elementCoreDependency: expected.name === '@timelinekit/element'
        ? manifest.dependencies['@timelinekit/core']
        : null,
    },
    publish: 'not published to npm; no registry query; private/MIT retained',
    exportTargets: Object.keys(manifest.exports ?? {}),
  };
}

function writeConsumerManifest(consumerDir, tarballs) {
  const dependency = (file) =>
    `file:${path.relative(consumerDir, file).split(path.sep).join('/')}`;
  const core = dependency(tarballs.core);
  const element = dependency(tarballs.element);
  const manifest = {
    name: 'timelinekit-empty-consumer',
    version: '0.0.0',
    private: true,
    type: 'module',
    description: 'Empty consumer installed only from TimelineKit tarballs',
    dependencies: {
      '@timelinekit/core': core,
      '@timelinekit/element': element,
    },
    pnpm: {
      overrides: {
        '@timelinekit/core': core,
      },
    },
  };
  writeFileSync(
    path.join(consumerDir, 'package.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return { core, element };
}

function assertInsideConsumer(resolvedPath, consumerDir, label) {
  const resolved = realpathSync(resolvedPath);
  const consumer = realpathSync(consumerDir);
  assert.ok(
    resolved.startsWith(`${consumer}${path.sep}`),
    `${label} resolved outside the empty consumer: ${resolved}`,
  );
  assert.equal(
    resolved.startsWith(`${realpathSync(root)}${path.sep}packages${path.sep}`),
    false,
    `${label} resolved to workspace package sources: ${resolved}`,
  );
  return resolved;
}

function buildBrowserApp(consumerDir) {
  return viteBuild({
    root: consumerDir,
    configFile: false,
    publicDir: false,
    logLevel: 'error',
    base: './',
    build: {
      outDir: 'dist-browser',
      emptyOutDir: true,
      target: 'es2022',
      minify: 'oxc',
      sourcemap: false,
      reportCompressedSize: false,
      rollupOptions: {
        input: path.join(consumerDir, 'index.html'),
      },
    },
  });
}

function contentType(file) {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  if (file.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (file.endsWith('.css')) return 'text/css; charset=utf-8';
  if (file.endsWith('.json')) return 'application/json; charset=utf-8';
  if (file.endsWith('.map')) return 'application/json; charset=utf-8';
  return 'application/octet-stream';
}

function startStaticServer(directory) {
  const rootDir = path.resolve(directory);
  const sockets = new Set();
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/favicon.ico') {
      response.writeHead(204);
      response.end();
      return;
    }
    const relative = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
    const file = path.resolve(rootDir, `.${relative}`);
    if (!file.startsWith(`${rootDir}${path.sep}`) || !existsSync(file) || !statSync(file).isFile()) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('not found');
      return;
    }
    response.writeHead(200, {
      'content-type': contentType(file),
      'cache-control': 'no-store',
    });
    response.end(readFileSync(file));
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return {
    server,
    sockets,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const address = server.address();
          if (address === null || typeof address === 'string') {
            reject(new Error('static server did not expose a port'));
            return;
          }
          resolve(`http://127.0.0.1:${address.port}`);
        });
      }),
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) {
          socket.destroy();
        }
        server.close(() => resolve());
      }),
  };
}

/**
 * Bounded close so one stuck resource cannot skip the resources acquired after it.
 * The deadline only stops waiting; it does not kill a hung browser or engine.
 */
async function closeOwnedResource(label, close) {
  let timer = null;
  try {
    await Promise.race([
      Promise.resolve().then(close),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} exceeded its ${CLEANUP_TIMEOUT_MS} ms cleanup deadline`));
        }, CLEANUP_TIMEOUT_MS);
      }),
    ]);
    return null;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

async function runBrowserConsumer(consumerDir) {
  const staticServer = startStaticServer(path.join(consumerDir, 'dist-browser'));
  const consoleErrors = [];
  const pageErrors = [];
  const requestUrls = [];
  let baseUrl = null;
  let browser = null;
  let context = null;
  let page = null;
  let primaryError = null;
  try {
    baseUrl = await staticServer.listen();
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext({
      timezoneId: 'Asia/Tokyo',
      locale: 'ja-JP',
      viewport: { width: 960, height: 900 },
    });
    page = await context.newPage();
    page.on('console', (message) => {
      if (message.type() === 'error') {
        consoleErrors.push(message.text());
      }
    });
    page.on('pageerror', (error) => pageErrors.push(error.message));
    page.on('request', (request) => requestUrls.push(request.url()));
    await page.goto(baseUrl, { waitUntil: 'load' });
    await page.waitForFunction(
      () => {
        const value = window.__TK_CONSUMER_RESULT__;
        return value !== undefined && (value.ok === true || typeof value.error === 'string');
      },
      undefined,
      { timeout: 20_000 },
    );
    const result = await page.evaluate(() => window.__TK_CONSUMER_RESULT__);
    const origin = new URL(baseUrl).origin;
    const externalRequests = requestUrls.filter((url) => {
      if (url.startsWith('data:') || url.startsWith('blob:') || url === 'about:blank') {
        return false;
      }
      return new URL(url).origin !== origin;
    });
    assert.deepEqual(pageErrors, [], `browser page errors: ${pageErrors.join('; ')}`);
    assert.deepEqual(consoleErrors, [], `browser console errors: ${consoleErrors.join('; ')}`);
    assert.deepEqual(externalRequests, [], `external browser requests: ${externalRequests.join(', ')}`);
    assert.ok(result, 'browser consumer result missing');
    assert.equal(result.ok, true, `browser consumer failed: ${result.error ?? 'unknown'}\n${result.stack ?? ''}`);
    assert.equal(result.tagBeforeDefine, null, 'plain element import registered an element');
    assert.equal(result.tagAfterDefine, 'timeline-kit', 'explicit define did not register timeline-kit');
    assert.ok(result.tagAfterDefine, 'timeline-kit was not registered');
    assert.equal(result.functionalComposerVisible, true, 'standard composer was not visible');
    assert.equal(result.submittedText, '配布consumerから標準composerで投稿', 'composer text mismatch');
    assert.equal(result.submittedTextVisible, true, 'committed entry was not refreshed into the view');
    assert.equal(result.japaneseLabelVisible, true, 'Japanese dictionary was not applied');
    assert.equal(result.customElementRendered, true, 'custom element did not render');
    assert.equal(result.instanceDestroyed, true, 'createTimeline destroy did not remove the mount');
    return {
      chromium: browser.version(),
      baseUrl,
      pageErrors,
      consoleErrors,
      externalRequests,
      requestCount: requestUrls.length,
      result,
      sameOriginOnly: true,
    };
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    const cleanupErrors = [];
    if (page !== null) {
      const error = await closeOwnedResource('page.close', () => page.close());
      if (error !== null) {
        cleanupErrors.push(error);
      }
    }
    if (context !== null) {
      const error = await closeOwnedResource('context.close', () => context.close());
      if (error !== null) {
        cleanupErrors.push(error);
      }
    }
    if (browser !== null) {
      const error = await closeOwnedResource('browser.close', () => browser.close());
      if (error !== null) {
        cleanupErrors.push(error);
      }
    }
    const serverError = await closeOwnedResource('staticServer.close', () => staticServer.close());
    if (serverError !== null) {
      cleanupErrors.push(serverError);
    }
    if (cleanupErrors.length > 0) {
      if (primaryError === null) {
        throw cleanupErrors[0];
      }
      process.stderr.write(
        `browser consumer cleanup failed after the primary error: ${cleanupErrors
          .map((error) => error.message)
          .join('; ')}\n`,
      );
    }
  }
}

const tempDir = mkdtempSync(path.join(tmpdir(), tempPrefix));
let cleanupDone = false;
try {
  assert.ok(existsSync(path.join(root, 'packages/core/dist/index.js')), 'run pnpm build before verify:consumers');
  assert.ok(existsSync(path.join(root, 'packages/element/dist/index.js')), 'run pnpm build before verify:consumers');

  const vendorDir = path.join(tempDir, 'vendor');
  const consumerDir = path.join(tempDir, 'consumer');
  mkdirSync(vendorDir, { recursive: true });
  mkdirSync(consumerDir, { recursive: true });

  run(pnpm, ['pack', '--pack-destination', vendorDir], { cwd: path.join(root, 'packages/core') });
  run(pnpm, ['pack', '--pack-destination', vendorDir], { cwd: path.join(root, 'packages/element') });
  const tgzFiles = readdirSync(vendorDir).filter((name) => name.endsWith('.tgz')).sort();
  assert.equal(tgzFiles.length, 2, 'expected exactly two packed tarballs');
  const coreTarball = path.join(vendorDir, tgzFiles.find((name) => name.includes('core')) ?? '');
  const elementTarball = path.join(vendorDir, tgzFiles.find((name) => name.includes('element')) ?? '');
  assert.ok(existsSync(coreTarball), 'core tarball missing');
  assert.ok(existsSync(elementTarball), 'element tarball missing');
  const coreManifest = JSON.parse(
    run('tar', ['-xOzf', coreTarball, 'package/package.json']),
  );
  const elementManifest = JSON.parse(
    run('tar', ['-xOzf', elementTarball, 'package/package.json']),
  );
  assert.equal(coreManifest.version, elementManifest.dependencies['@timelinekit/core']);

  report.tarballs = [
    inspectTarball(coreTarball, {
      name: '@timelinekit/core',
      short: 'core',
      version: coreManifest.version,
      files: ['dist', 'schema'],
      coreVersion: coreManifest.version,
    }),
    inspectTarball(elementTarball, {
      name: '@timelinekit/element',
      short: 'element',
      version: elementManifest.version,
      files: ['dist'],
      coreVersion: coreManifest.version,
    }),
  ];

  const overrides = writeConsumerManifest(consumerDir, {
    core: coreTarball,
    element: elementTarball,
  });
  report.install.overrides = overrides;

  cpSync(path.join(fixtures, 'node-consumer', 'src'), path.join(consumerDir, 'src', 'node'), {
    recursive: true,
  });
  cpSync(path.join(fixtures, 'browser-consumer', 'src'), path.join(consumerDir, 'src', 'browser'), {
    recursive: true,
  });
  for (const fileName of ['a-core.ts', 'b-controller.ts', 'c-element.ts']) {
    cpSync(path.join(fixtures, 'bundle', fileName), path.join(consumerDir, 'src', `bundle-${fileName}`));
  }
  cpSync(
    path.join(fixtures, 'browser-consumer', 'tsconfig.json'),
    path.join(consumerDir, 'tsconfig.json'),
  );
  const browserHtml = readFileSync(
    path.join(fixtures, 'browser-consumer', 'index.html'),
    'utf8',
  ).replace('/src/consumer.ts', '/src/browser/consumer.ts');
  writeFileSync(path.join(consumerDir, 'index.html'), browserHtml);

  const installArgs = ['install', '--ignore-scripts', '--offline', '--reporter=silent'];
  report.install.command = [pnpm, ...installArgs];
  run(pnpm, installArgs, { cwd: consumerDir });
  assert.ok(existsSync(path.join(consumerDir, 'pnpm-lock.yaml')), 'consumer lockfile missing');

  const resolution = {
    '@timelinekit/core/package.json': assertInsideConsumer(
      path.join(consumerDir, 'node_modules', '@timelinekit', 'core', 'package.json'),
      consumerDir,
      '@timelinekit/core',
    ),
    '@timelinekit/element/package.json': assertInsideConsumer(
      path.join(consumerDir, 'node_modules', '@timelinekit', 'element', 'package.json'),
      consumerDir,
      '@timelinekit/element',
    ),
    coreVersion: JSON.parse(
      readFileSync(path.join(consumerDir, 'node_modules', '@timelinekit', 'core', 'package.json'), 'utf8'),
    ).version,
    elementVersion: JSON.parse(
      readFileSync(path.join(consumerDir, 'node_modules', '@timelinekit', 'element', 'package.json'), 'utf8'),
    ).version,
    workspaceSourceNotUsed: true,
  };
  assert.equal(resolution.coreVersion, coreManifest.version);
  assert.equal(resolution.elementVersion, elementManifest.version);
  // A correct top-level version can still mask a stale nested core after
  // replacing tarballs. Resolve from the installed element's physical path.
  const fromElement = createRequire(resolution['@timelinekit/element/package.json']);
  const nestedCore = fromElement.resolve('@timelinekit/core/package.json');
  assert.equal(
    assertInsideConsumer(nestedCore, consumerDir, 'element -> core'),
    resolution['@timelinekit/core/package.json'],
    'the host and element must use the same installed core',
  );
  report.resolution = resolution;

  const tscPath = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  assert.ok(existsSync(tscPath), 'root TypeScript devtool is missing');
  const typecheck = run(process.execPath, [tscPath, '-p', 'tsconfig.json', '--noEmit'], {
    cwd: consumerDir,
  });
  report.typecheck = {
    command: ['node', 'node_modules/typescript/bin/tsc', '-p', 'tsconfig.json', '--noEmit'],
    tool: 'root TypeScript devtool, tarball type resolution inside the consumer',
    stdout: typecheck.trim(),
    passed: true,
  };

  const nodeTsconfig = {
    extends: './tsconfig.json',
    compilerOptions: {
      noEmit: false,
      outDir: 'dist-node',
      rootDir: 'src/node',
      declaration: false,
      declarationMap: false,
      sourceMap: false,
    },
    include: ['src/node/**/*.ts'],
  };
  writeFileSync(
    path.join(consumerDir, 'tsconfig.node.json'),
    `${JSON.stringify(nodeTsconfig, null, 2)}\n`,
  );
  run(process.execPath, [tscPath, '-p', 'tsconfig.node.json'], { cwd: consumerDir });
  const nodeStdout = run(process.execPath, ['dist-node/consumer.js'], { cwd: consumerDir });
  const nodeResult = JSON.parse(nodeStdout.trim());
  assert.equal(nodeResult.ok, true);
  assert.equal(nodeResult.validatedV2, true, 'packed v2 error must validate');
  assert.equal(nodeResult.validatedSearch, true, 'packed search query must match');
  assert.equal(nodeResult.validatedConversation, true, 'packed conversation command must validate');
  assert.equal(nodeResult.submitCalls, 1);
  assert.equal(nodeResult.statusCalls, 1);
  assert.equal(nodeResult.terminal, 'committed');
  assert.equal(nodeResult.domGlobals.window, 'absent');
  assert.equal(nodeResult.domGlobals.document, 'absent');
  report.nodeConsumer = {
    command: ['node', 'dist-node/consumer.js'],
    result: nodeResult,
    domRequired: false,
  };

  await buildBrowserApp(consumerDir);
  const browserResult = await runBrowserConsumer(consumerDir);
  report.browserConsumer = browserResult;

  report.ok = true;
} finally {
  try {
    safeRemoveTemp(tempDir);
    cleanupDone = true;
    report.cleanup = {
      tempDirectoryRemoved: true,
      tempDirectory: tempDir,
      guarantee:
        'normal completion and caught exceptions only (finally); SIGKILL, host crash or OS restart are not covered',
    };
  } catch (error) {
    report.cleanup = {
      tempDirectoryRemoved: false,
      tempDirectory: tempDir,
      error: error instanceof Error ? error.message : String(error),
    };
    throw error;
  }
}

assert.equal(cleanupDone, true);
console.log(JSON.stringify(report, null, 2));

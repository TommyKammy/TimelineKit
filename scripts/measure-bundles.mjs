#!/usr/bin/env node
/**
 * P02 / T4 bundle-size measurement.
 *
 * Three real-runtime fixtures are built from an empty consumer that installs
 * the packed tarballs only:
 *   A: pure core (validateTimelineEntry + toEntryDisplayView)
 *   B: A + headless controller (list + submit + status lookup)
 *   C: standard element + plain composer + optional ja dictionary + CSS
 *
 * Every fixture uses the same Vite/Rolldown production build, ESM output,
 * `minify: 'oxc'`, `target: 'es2022'`, and no source map. The measured
 * "combined" value concatenates the emitted JS and CSS buffers before one
 * gzip/Brotli compression, so B/C are cumulative totals rather than sums of
 * independently compressed chunks. Budgets are compared with the total gzip
 * bytes of each fixture.
 *
 * Usage:
 *   node scripts/measure-bundles.mjs --write   # write docs/measurements/bundle.{json,md}
 *   node scripts/measure-bundles.mjs --check   # rebuild and compare with the committed record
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
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';

import { build as viteBuild } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const fixturesDir = path.join(root, 'fixtures', 'consumers');
const docsDir = path.join(root, 'docs', 'measurements');
const jsonPath = path.join(docsDir, 'bundle.json');
const markdownPath = path.join(docsDir, 'bundle.md');
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
const tempPrefix = 'timelinekit-bundles-';
const mode = process.argv.includes('--check')
  ? 'check'
  : process.argv.includes('--write')
    ? 'write'
    : null;
if (mode === null) {
  throw new Error('pass --write or --check');
}

const BUDGETS = Object.freeze({
  a: 10 * 1024,
  b: 20 * 1024,
  c: 45 * 1024,
});

const FIXTURES = Object.freeze([
  {
    id: 'a',
    name: 'core',
    source: 'bundle/a-core.ts',
    entry: 'a-core.ts',
    label: 'A pure core',
    uses: ['validateTimelineEntry', 'toEntryDisplayView', 'createTextPreview'],
    includes: ['@timelinekit/core'],
  },
  {
    id: 'b',
    name: 'controller',
    source: 'bundle/b-controller.ts',
    entry: 'b-controller.ts',
    label: 'B core + controller',
    uses: [
      'validateTimelineEntry',
      'toEntryDisplayView',
      'createTimelineController',
      'list',
      'submit',
      'resolveSubmission',
    ],
    includes: ['@timelinekit/core', '@timelinekit/core/controller'],
  },
  {
    id: 'c',
    name: 'element',
    source: 'bundle/c-element.ts',
    entry: 'c-element.ts',
    label: 'C element + plain composer',
    uses: [
      'createTimeline',
      '@timelinekit/element/define',
      'plain composer',
      'ja dictionary',
      'standard CSS',
    ],
    includes: [
      '@timelinekit/core',
      '@timelinekit/core/controller',
      '@timelinekit/element',
      '@timelinekit/element/define',
      '@timelinekit/element/locales/ja',
    ],
  },
]);

const COMPRESSION = Object.freeze({
  gzip: { level: 9, library: 'node:zlib.gzipSync' },
  brotli: {
    quality: zlibConstants.BROTLI_MAX_QUALITY,
    mode: 'text',
    library: 'node:zlib.brotliCompressSync',
  },
});

function fail(message) {
  throw new Error(message);
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

const COMMAND_TIMEOUT_MS = 180_000;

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
  assert.ok(
    resolved.startsWith(`${tempRoot}${path.sep}`),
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

function dependencyPath(consumerDir, tarball) {
  return `file:${path.relative(consumerDir, tarball).split(path.sep).join('/')}`;
}

function createEmptyConsumer(tempDir) {
  const vendorDir = path.join(tempDir, 'vendor');
  const consumerDir = path.join(tempDir, 'consumer');
  mkdirSync(vendorDir, { recursive: true });
  mkdirSync(consumerDir, { recursive: true });
  run(pnpm, ['pack', '--pack-destination', vendorDir], {
    cwd: path.join(root, 'packages/core'),
  });
  run(pnpm, ['pack', '--pack-destination', vendorDir], {
    cwd: path.join(root, 'packages/element'),
  });
  const tgzFiles = readdirSync(vendorDir).filter((name) => name.endsWith('.tgz'));
  const coreTarball = tgzFiles.find((name) => name.includes('core'));
  const elementTarball = tgzFiles.find((name) => name.includes('element'));
  assert.ok(coreTarball, 'core tarball missing');
  assert.ok(elementTarball, 'element tarball missing');
  const corePath = path.join(vendorDir, coreTarball);
  const elementPath = path.join(vendorDir, elementTarball);
  const core = dependencyPath(consumerDir, corePath);
  const element = dependencyPath(consumerDir, elementPath);
  const manifest = {
    name: 'timelinekit-measure-consumer',
    version: '0.0.0',
    private: true,
    type: 'module',
    dependencies: {
      '@timelinekit/core': core,
      '@timelinekit/element': element,
    },
    pnpm: { overrides: { '@timelinekit/core': core } },
  };
  writeFileSync(
    path.join(consumerDir, 'package.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  run(pnpm, ['install', '--ignore-scripts', '--offline', '--reporter=silent'], {
    cwd: consumerDir,
  });
  for (const fixture of FIXTURES) {
    const destination = path.join(consumerDir, 'src', fixture.entry);
    mkdirSync(path.dirname(destination), { recursive: true });
    cpSync(path.join(fixturesDir, fixture.source), destination);
  }
  return { consumerDir, corePath, elementPath };
}

function readPackageJson(consumerDir, name) {
  return JSON.parse(
    readFileSync(
      path.join(consumerDir, 'node_modules', '@timelinekit', name, 'package.json'),
      'utf8',
    ),
  );
}

function analyzeOutput(outDir) {
  const files = listFiles(outDir);
  const jsFiles = files.filter((file) => file.endsWith('.js'));
  const cssFiles = files.filter((file) => file.endsWith('.css'));
  const otherFiles = files.filter(
    (file) => !file.endsWith('.js') && !file.endsWith('.css'),
  );
  const read = (file) => readFileSync(file);
  const jsBuffer = Buffer.concat(jsFiles.map(read));
  const cssBuffer = Buffer.concat(cssFiles.map(read));
  const combinedBuffer = Buffer.concat([jsBuffer, cssBuffer]);
  const external = new Set();
  const requireCalls = [];
  for (const file of jsFiles) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(
      /(?:^|[;}\s])(?:import|export)\s+(?:[^'"\n]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    )) {
      const specifier = match[1];
      if (specifier && !specifier.startsWith('.') && !specifier.startsWith('/')) {
        external.add(specifier);
      }
    }
    for (const match of source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]/g)) {
      const specifier = match[1];
      if (specifier && !specifier.startsWith('.') && !specifier.startsWith('/')) {
        external.add(specifier);
      }
    }
    if (/\brequire\s*\(/.test(source)) {
      requireCalls.push(path.relative(outDir, file));
    }
  }
  const compress = (buffer) => ({
    rawBytes: buffer.length,
    gzipBytes: gzipSync(buffer, { level: COMPRESSION.gzip.level }).length,
    brotliBytes: brotliCompressSync(buffer, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: COMPRESSION.brotli.quality,
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: buffer.length,
      },
    }).length,
  });
  const jsText = jsFiles.map((file) => readFileSync(file, 'utf8')).join('\n');
  const embeddedEvidence = {
    standardCssInJs:
      /container-type:\s*inline-size\b/.test(jsText) &&
      jsText.includes('--timeline-background'),
    inlineArrowGlyph: jsText.includes('\u2192'),
    externalUrlLiterals: [
      ...new Set([...jsText.matchAll(/https?:\/\/[^\s'"`)]+/g)].map((match) => match[0])),
    ].sort(),
  };
  const artifacts = files.map((file) => {
    const buffer = readFileSync(file);
    const relative = path.relative(outDir, file).split(path.sep).join('/');
    return {
      path: relative,
      bytes: buffer.length,
      sha256: sha256(buffer),
      gzipBytes: gzipSync(buffer, { level: COMPRESSION.gzip.level }).length,
      brotliBytes: brotliCompressSync(buffer, {
        params: {
          [zlibConstants.BROTLI_PARAM_QUALITY]: COMPRESSION.brotli.quality,
          [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
          [zlibConstants.BROTLI_PARAM_SIZE_HINT]: buffer.length,
        },
      }).length,
    };
  });
  const artifactSetSha256 = sha256(
    Buffer.concat(
      artifacts.flatMap((artifact) => [
        Buffer.from(`${artifact.path}\0${artifact.bytes}\0`, 'utf8'),
        Buffer.from(artifact.sha256, 'hex'),
      ]),
    ),
  );
  return {
    js: compress(jsBuffer),
    css: cssFiles.length === 0
      ? { present: false, rawBytes: 0, gzipBytes: 0, brotliBytes: 0 }
      : { present: true, ...compress(cssBuffer) },
    combined: compress(combinedBuffer),
    artifactSha256: sha256(combinedBuffer),
    artifactSetSha256,
    artifacts,
    jsFiles: jsFiles.map((file) => path.relative(outDir, file).split(path.sep).join('/')),
    cssFiles: cssFiles.map((file) => path.relative(outDir, file).split(path.sep).join('/')),
    otherFiles: otherFiles.map((file) => path.relative(outDir, file).split(path.sep).join('/')),
    externalRuntimeImports: [...external].sort(),
    requireCalls,
    embeddedEvidence,
  };
}

async function buildFixture(consumerDir, fixture) {
  const outDir = path.join(consumerDir, 'out', fixture.id);
  await viteBuild({
    root: consumerDir,
    configFile: false,
    publicDir: false,
    logLevel: 'error',
    build: {
      outDir,
      emptyOutDir: true,
      target: 'es2022',
      minify: 'oxc',
      sourcemap: false,
      cssCodeSplit: false,
      reportCompressedSize: false,
      lib: {
        entry: path.join(consumerDir, 'src', fixture.entry),
        formats: ['es'],
        fileName: () => 'bundle.js',
      },
      rolldownOptions: {
        output: {
          comments: false,
        },
      },
    },
  });
  // Rolldown's default build debug comments embed the absolute temporary
  // consumer path (the minifier keeps these `// <module id>` lines). They are
  // not runtime code; removing them after the build makes the measured bytes
  // and SHA-256 stable across runs and machines. No other emitted byte changes.
  for (const file of listFiles(outDir).filter((entry) => entry.endsWith('.js'))) {
    const code = readFileSync(file, 'utf8');
    const normalized = code.replace(
      /^\/\/ .*(?:\/node_modules\/|\/consumer\/src\/).*\n/gm,
      '',
    );
    if (normalized !== code) {
      writeFileSync(file, normalized);
    }
  }
  return outDir;
}

function versionOf(packageName) {
  try {
    return JSON.parse(
      readFileSync(path.join(root, 'node_modules', packageName, 'package.json'), 'utf8'),
    ).version;
  } catch {
    // pnpm keeps transitive tools such as Rolldown below node_modules/.pnpm.
  }
  try {
    const pnpmStore = path.join(root, 'node_modules', '.pnpm');
    const prefix = `${packageName}@`;
    const entry = readdirSync(pnpmStore).find((name) => name.startsWith(prefix));
    if (entry !== undefined) {
      const version = entry.slice(prefix.length).split('_')[0];
      const manifest = path.join(pnpmStore, entry, 'node_modules', packageName, 'package.json');
      if (existsSync(manifest)) {
        return JSON.parse(readFileSync(manifest, 'utf8')).version;
      }
      return version;
    }
  } catch {
    // Fall through to unknown.
  }
  return 'unknown';
}

function formatBytes(bytes) {
  const kib = bytes / 1024;
  return `${bytes} B (${kib.toFixed(2)} KiB)`;
}

function renderMarkdown(record) {
  const lines = [];
  lines.push('# TimelineKit bundle measurements (T4 / P02)');
  lines.push('');
  lines.push(
    'Generated by `node scripts/measure-bundles.mjs --write` from an empty consumer outside the workspace. ' +
      'Installed runtime resolution is the two packed tarballs only; JavaScript and CSS are bundled by the root Vite devtool.',
  );
  lines.push('');
  lines.push('## Toolchain and fixed conditions');
  lines.push('');
  lines.push('| Item | Value |');
  lines.push('| --- | --- |');
  lines.push(`| Measured at | ${record.measuredAt} |`);
  lines.push(`| Node | ${record.toolchain.node} |`);
  lines.push(`| zlib build | ${record.toolchain.zlib} |`);
  lines.push(`| Brotli build | ${record.toolchain.brotli} |`);
  lines.push(`| pnpm | ${record.toolchain.pnpm} |`);
  lines.push(`| Vite (bundler) | ${record.toolchain.vite} |`);
  lines.push(`| Rolldown | ${record.toolchain.rolldown} |`);
  lines.push(`| TypeScript (consumer typecheck) | ${record.toolchain.typescript} |`);
  lines.push(`| Output format | ${record.conditions.format} |`);
  lines.push(`| Browser target | ${record.conditions.target} |`);
  lines.push(`| Minify | ${record.conditions.minify} |`);
  lines.push(`| Output comments | ${record.conditions.comments} |`);
  lines.push(`| Build debug comments | ${record.conditions.debugComments} |`);
  lines.push(`| Source map | ${record.conditions.sourcemap} |`);
  lines.push(`| Mode | ${record.conditions.mode} |`);
  lines.push(`| CSS code split | ${record.conditions.cssCodeSplit} |`);
  lines.push(`| Included | ${record.conditions.included.join('; ')} |`);
  lines.push(`| Excluded | ${record.conditions.excluded.join('; ')} |`);
  lines.push(`| gzip | ${COMPRESSION.gzip.library}, level ${COMPRESSION.gzip.level} |`);
  lines.push(
    `| Brotli | ${COMPRESSION.brotli.library}, quality ${COMPRESSION.brotli.quality}, text mode |`,
  );
  lines.push('');
  lines.push('## Results');
  lines.push('');
  lines.push(
    '`combined` concatenates every emitted JS and CSS buffer and compresses the result once. ' +
      'B includes A, and C includes core, controller and the standard CSS because the element imports them. ' +
      'Budgets are compared against each fixture\'s own combined gzip total, not a sum of separate gzip values.',
  );
  lines.push('');
  lines.push(
    '| Fixture | JS raw | JS gzip | JS Brotli | CSS raw | CSS gzip | CSS Brotli | Combined raw | Combined gzip | Combined Brotli | Budget (gzip) | Delta | Result |',
  );
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const fixture of record.fixtures) {
    const s = fixture.sizes;
    lines.push(
      `| ${fixture.label} | ${formatBytes(s.js.rawBytes)} | ${formatBytes(s.js.gzipBytes)} | ${formatBytes(s.js.brotliBytes)} | ` +
        `${formatBytes(s.css.rawBytes)} | ${formatBytes(s.css.gzipBytes)} | ${formatBytes(s.css.brotliBytes)} | ` +
        `${formatBytes(s.combined.rawBytes)} | ${formatBytes(s.combined.gzipBytes)} | ${formatBytes(s.combined.brotliBytes)} | ` +
        `${formatBytes(fixture.budgetBytes)} | ${fixture.withinBudget ? `${formatBytes(fixture.budgetBytes - s.combined.gzipBytes)} under` : `${formatBytes(s.combined.gzipBytes - fixture.budgetBytes)} over`} | ` +
        `${fixture.withinBudget ? 'PASS' : 'OVER'} |`,
    );
  }
  lines.push('');
  lines.push('## Fixture evidence');
  lines.push('');
  for (const fixture of record.fixtures) {
    lines.push(`### ${fixture.label}`);
    lines.push('');
    lines.push(`- Source: \`fixtures/consumers/${fixture.source}\``);
    lines.push(`- Runtime includes: ${fixture.includes.map((item) => `\`${item}\``).join(', ')}`);
    lines.push(`- Uses: ${fixture.uses.join(', ')}`);
    lines.push(`- External runtime imports: ${fixture.sizes.externalRuntimeImports.length === 0 ? '0' : fixture.sizes.externalRuntimeImports.join(', ')}`);
    lines.push(`- Standard CSS embedded in JS: ${fixture.sizes.embeddedEvidence.standardCssInJs ? 'yes' : 'no'}`);
    lines.push(`- Inline arrow glyph present: ${fixture.sizes.embeddedEvidence.inlineArrowGlyph ? 'yes' : 'no'}`);
    lines.push(`- Combined artifact SHA-256: \`${fixture.sizes.artifactSha256}\``);
    lines.push(`- Artifact-set SHA-256: \`${fixture.sizes.artifactSetSha256}\``);
    lines.push('- Emitted artifacts:');
    for (const artifact of fixture.sizes.artifacts) {
      lines.push(
        `  - \`${artifact.path}\`: ${artifact.bytes} B, gzip ${artifact.gzipBytes} B, Brotli ${artifact.brotliBytes} B, SHA-256 \`${artifact.sha256}\``,
      );
    }
    lines.push('');
  }
  lines.push('## CSS and icons');
  lines.push('');
  const cssIndependent = record.fixtures.every((fixture) => fixture.sizes.css.present === false);
  if (cssIndependent) {
    lines.push(
      'The standard element ships its CSS as a JavaScript string (`TIMELINE_CSS`) that is written into the shadow root at runtime. ' +
        'Therefore the independent CSS asset count is **0** for every fixture; the CSS bytes are included in the JavaScript artifact and in the combined value. ' +
        'There is no separate icon font, SVG asset, image, or external URL; the only standard glyph is the inline text arrow in the view code.',
    );
  } else {
    lines.push('At least one fixture emitted an independent CSS asset; see the per-artifact rows above.');
  }
  lines.push('');
  lines.push('## Reproduction');
  lines.push('');
  lines.push('```sh');
  lines.push('pnpm build');
  lines.push('pnpm measure:bundles   # rewrites this file and bundle.json');
  lines.push('pnpm verify:bundles    # rebuilds and checks the committed numbers and digests');
  lines.push('```');
  lines.push('');
  lines.push(
    '`verify:bundles` reports a mismatch instead of silently accepting a different Vite/Rolldown output. ' +
      'No runtime dependency is added by the measurement; Vite, Rolldown and TypeScript are root devtools.',
  );
  lines.push('');
  lines.push(
    'Spawned pack/install/version commands use a 180,000 ms per-command timeout; this is not an overall run deadline. ' +
      'The temporary consumer is removed in a finally block for normal completion and caught exceptions. ' +
      'SIGKILL, host crash, OS restart or forced termination can leave a temp directory or process behind; cleanup is not guaranteed in those cases.',
  );
  return `${lines.join('\n')}\n`;
}

function buildRecord(consumerDir) {
  return (async () => {
    const record = {
      schemaVersion: 2,
      phase: 'T4-P02',
      measuredAt: new Date().toISOString(),
      command: 'pnpm measure:bundles',
      toolchain: {
        node: process.version,
        zlib: process.versions.zlib,
        brotli: process.versions.brotli,
        pnpm: run(pnpm, ['--version']).trim(),
        vite: versionOf('vite'),
        rolldown: versionOf('rolldown'),
        typescript: versionOf('typescript'),
        playwright: versionOf('@playwright/test'),
      },
      conditions: {
        bundler: 'Vite build library mode',
        format: 'esm',
        target: 'es2022',
        minify: 'oxc',
        comments: 'none',
        debugComments: 'absolute temporary module-id comments removed after build; runtime bytes unchanged',
        sourcemap: false,
        mode: 'production',
        cssCodeSplit: false,
        emptyOutDir: true,
        reportCompressedSize: false,
        commandTimeoutMs: 180_000,
        external: [],
        included: [
          'runtime code actually referenced by each fixture',
          'standard element CSS (shipped as a JavaScript string)',
          'standard inline arrow glyph',
          'optional ja dictionary for fixture C',
        ],
        excluded: [
          'source maps',
          'demo application',
          'Nobita / Draflow',
          'tests, fixtures and type-only imports',
          'external fonts, images, icon fonts and URLs',
        ],
        compression: COMPRESSION,
      },
      dependencyModel: {
        consumer: 'empty temp directory outside the workspace',
        install: 'pnpm install --ignore-scripts --offline',
        runtimeResolution: 'packed @timelinekit/core and @timelinekit/element tarballs only',
        coreOverrideReason:
          'Both packages remain private/unpublished, so the element tarball declares @timelinekit/core at the packed version and the consumer maps it to the local core tarball with pnpm.overrides.',
        externalRuntimeDependencies: [],
      },
      budgetBasis:
        'Combined gzip bytes of every emitted JS and CSS artifact per fixture; B/C are cumulative runtime totals, not sums of separately compressed files.',
      budgets: {
        aGzipBytes: BUDGETS.a,
        bGzipBytes: BUDGETS.b,
        cGzipBytes: BUDGETS.c,
      },
      fixtures: [],
    };
    for (const fixture of FIXTURES) {
      const outDir = await buildFixture(consumerDir, fixture);
      const sizes = analyzeOutput(outDir);
      assert.deepEqual(
        sizes.externalRuntimeImports,
        [],
        `${fixture.label}: bundle has external runtime imports`,
      );
      assert.deepEqual(
        sizes.requireCalls,
        [],
        `${fixture.label}: bundle contains require() calls`,
      );
      assert.deepEqual(
        sizes.otherFiles,
        [],
        `${fixture.label}: unexpected non-JS/CSS assets: ${sizes.otherFiles.join(', ')}`,
      );
      assert.ok(sizes.jsFiles.length > 0, `${fixture.label}: no JavaScript artifact`);
      assert.equal(
        sizes.embeddedEvidence.standardCssInJs,
        fixture.id === 'c',
        `${fixture.label}: standard CSS embedding evidence mismatch`,
      );
      assert.equal(
        sizes.embeddedEvidence.inlineArrowGlyph,
        fixture.id === 'c',
        `${fixture.label}: inline arrow evidence mismatch`,
      );
      assert.deepEqual(
        sizes.embeddedEvidence.externalUrlLiterals,
        [],
        `${fixture.label}: external URL literals in bundle`,
      );
      const budgetBytes = BUDGETS[fixture.id];
      record.fixtures.push({
        id: fixture.id,
        name: fixture.name,
        label: fixture.label,
        source: fixture.source,
        includes: fixture.includes,
        uses: fixture.uses,
        budgetBytes,
        withinBudget: sizes.combined.gzipBytes <= budgetBytes,
        sizes,
      });
    }
    const coreManifest = readPackageJson(consumerDir, 'core');
    const elementManifest = readPackageJson(consumerDir, 'element');
    record.dependencyModel.installedVersions = {
      core: coreManifest.version,
      element: elementManifest.version,
    };
    record.dependencyModel.runtimeDependencies = {
      core: Object.keys(coreManifest.dependencies ?? {}),
      element: Object.keys(elementManifest.dependencies ?? {}),
    };
    return record;
  })();
}

function documentedNumber(value) {
  return new Intl.NumberFormat('en-US').format(value);
}

function assertDocumentedBundleNumbers(record) {
  const files = {
    'README.md': readFileSync(path.join(root, 'README.md'), 'utf8'),
    'docs/release-notes-v0.1.md': readFileSync(
      path.join(root, 'docs', 'release-notes-v0.1.md'),
      'utf8',
    ),
    'docs/distribution-guide.md': readFileSync(
      path.join(root, 'docs', 'distribution-guide.md'),
      'utf8',
    ),
  };
  for (const fixture of record.fixtures) {
    const gzip = documentedNumber(fixture.sizes.combined.gzipBytes);
    const budget = fixture.budgetBytes / 1024;
    const delta = documentedNumber(fixture.budgetBytes - fixture.sizes.combined.gzipBytes);
    const rows = [
      [
        'README.md',
        `| ${fixture.label} | ${gzip} B | ${budget} KiB | PASS (${delta} B under) |`,
      ],
      [
        'docs/release-notes-v0.1.md',
        `| ${fixture.label} | ${gzip} B | ${budget} KiB | ${delta} B under |`,
      ],
      [
        'docs/distribution-guide.md',
        `| ${fixture.label.replace('plain composer', 'composer')} |`,
      ],
    ];
    for (const [file, expected] of rows) {
      assert.ok(
        files[file].includes(expected),
        `${file}: documented bundle row is stale for ${fixture.label}; expected: ${expected}`,
      );
    }
    assert.ok(
      files['docs/distribution-guide.md'].includes(`| ${gzip} B | ${budget} KiB |`),
      `docs/distribution-guide.md: bundle numbers are stale for ${fixture.label}`,
    );
  }
}

function comparable(record) {
  return {
    schemaVersion: record.schemaVersion,
    toolchain: record.toolchain,
    conditions: record.conditions,
    budgetBasis: record.budgetBasis,
    budgets: record.budgets,
    fixtures: record.fixtures.map((fixture) => ({
      id: fixture.id,
      name: fixture.name,
      budgetBytes: fixture.budgetBytes,
      withinBudget: fixture.withinBudget,
      sizes: fixture.sizes,
    })),
  };
}

const tempDir = mkdtempSync(path.join(tmpdir(), tempPrefix));
try {
  assert.ok(existsSync(path.join(root, 'packages/core/dist/index.js')), 'run pnpm build before measuring bundles');
  assert.ok(existsSync(path.join(root, 'packages/element/dist/index.js')), 'run pnpm build before measuring bundles');
  const { consumerDir } = createEmptyConsumer(tempDir);
  const record = await buildRecord(consumerDir);

  if (mode === 'write') {
    mkdirSync(docsDir, { recursive: true });
    writeFileSync(jsonPath, `${JSON.stringify(record, null, 2)}\n`);
    writeFileSync(markdownPath, renderMarkdown(record));
    console.log(
      `wrote ${path.relative(root, jsonPath)} and ${path.relative(root, markdownPath)}`,
    );
    for (const fixture of record.fixtures) {
      console.log(
        `${fixture.id.toUpperCase()} ${fixture.label}: combined gzip ${fixture.sizes.combined.gzipBytes} B / budget ${fixture.budgetBytes} B -> ${fixture.withinBudget ? 'PASS' : 'OVER'}`,
      );
    }
  } else {
    assert.ok(existsSync(jsonPath), `${path.relative(root, jsonPath)} is missing; run pnpm measure:bundles first`);
    const committed = JSON.parse(readFileSync(jsonPath, 'utf8'));
    const expected = comparable(committed);
    const actual = comparable(record);
    // Fail on the toolchain before the documentation rows are checked: the documented numbers are
    // only meaningful for the toolchain that produced them, and gzip/Brotli bytes come from the
    // compression build inside the Node binary, so a different build of the same Node version can
    // still produce different sizes. Reporting that first keeps the size delta from masking it.
    const toolchainKeys = [
      ...new Set([...Object.keys(expected.toolchain), ...Object.keys(actual.toolchain)]),
    ].sort();
    const toolchainDifferences = toolchainKeys.filter(
      (key) => expected.toolchain[key] !== actual.toolchain[key],
    );
    assert.deepEqual(
      toolchainDifferences,
      [],
      [
        'bundle record toolchain mismatch:',
        ...toolchainDifferences.map(
          (key) =>
            `  ${key}: record ${JSON.stringify(expected.toolchain[key])}, actual ${JSON.stringify(actual.toolchain[key])}`,
        ),
        '  gzip and Brotli bytes depend on the compression library built into or linked by the',
        '  Node binary, so the same Node version can still produce different sizes.',
        '  Measure with an official Node distribution build (nodejs.org), which is the build the',
        '  record names; migrate the record and the documented rows only through an explicit',
        '  maintainer-authorised re-measurement.',
      ].join('\n'),
    );
    assertDocumentedBundleNumbers(record);
    if (JSON.stringify(expected) !== JSON.stringify(actual)) {
      console.error('bundle measurement differs from the committed record');
      console.error('committed:', JSON.stringify(expected, null, 2));
      console.error('actual:', JSON.stringify(actual, null, 2));
      process.exitCode = 1;
    } else {
      console.log('bundle measurement matches the committed record');
      for (const fixture of actual.fixtures) {
        console.log(
          `${fixture.id.toUpperCase()} combined gzip ${fixture.sizes.combined.gzipBytes} B / budget ${fixture.budgetBytes} B -> ${fixture.withinBudget ? 'PASS' : 'OVER'}`,
        );
      }
    }
  }
} finally {
  if (process.env.TK_KEEP_MEASURE_TEMP === '1') {
    console.error(`kept measurement temp directory: ${tempDir}`);
  } else {
    safeRemoveTemp(tempDir);
  }
}

#!/usr/bin/env node
/**
 * Node.js 22 LTS consumer guard for `@timelinekit/core` and `@timelinekit/element`.
 *
 * Host applications vendor or import these two packages from Node 22 LTS
 * workspaces, while this repository's own dev tooling and reference host need
 * Node 24+. Run this after `pnpm build` on the oldest supported Node (CI runs
 * it on Node 22 LTS). It fails when:
 *
 * - the running Node is older than the declared consumer minimum;
 * - either package stops declaring `engines.node: ">=22.0.0"`;
 * - a package's compiler target / lib moves past ES2022 or loads ambient Node
 *   types (newer ES built-ins and Node-only globals would then type-check);
 * - built output imports a `node:` module or anything other than the
 *   workspace's own packages (zero third-party runtime dependencies);
 * - any Node-importable export fails to load on this Node version.
 *
 * `@timelinekit/element/define` registers a custom element and is browser-only
 * by contract; it is checked statically but not imported here.
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const CONSUMER_ENGINE = '>=22.0.0';
const CONSUMER_MIN_MAJOR = 22;
const ALLOWED_LIBS = new Set(['es2022', 'dom', 'dom.iterable']);
const BROWSER_ONLY_EXPORTS = new Set(['@timelinekit/element/define']);

const PACKAGES = [
  { dir: 'packages/core', allowedImports: [] },
  { dir: 'packages/element', allowedImports: ['@timelinekit/core'] },
];

const readJson = (relativePath) =>
  JSON.parse(readFileSync(path.join(root, relativePath), 'utf8'));

const nodeMajor = Number(process.versions.node.split('.')[0]);
assert.ok(
  nodeMajor >= CONSUMER_MIN_MAJOR,
  `Node ${process.versions.node} is older than the consumer minimum ${CONSUMER_ENGINE}`,
);

function effectiveCompilerOptions(tsconfigPath) {
  const config = readJson(tsconfigPath);
  const base = config.extends
    ? effectiveCompilerOptions(
        path.relative(
          root,
          path.resolve(path.dirname(path.join(root, tsconfigPath)), config.extends),
        ),
      )
    : {};
  return { ...base, ...(config.compilerOptions ?? {}) };
}

function* walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      yield* walk(full);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      yield full;
    }
  }
}

const SPECIFIER =
  /(?:^|[;\s])(?:import|export)\s*(?:[^'";]*?\sfrom\s*)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/gm;

let imported = 0;
for (const pkg of PACKAGES) {
  const manifest = readJson(`${pkg.dir}/package.json`);
  const name = manifest.name;

  assert.equal(
    manifest.engines?.node,
    CONSUMER_ENGINE,
    `${name} must declare engines.node "${CONSUMER_ENGINE}"`,
  );
  const runtimeDeps = Object.keys(manifest.dependencies ?? {});
  assert.deepEqual(
    runtimeDeps.filter((dep) => !pkg.allowedImports.includes(dep)),
    [],
    `${name} must not add third-party runtime dependencies`,
  );

  const options = effectiveCompilerOptions(`${pkg.dir}/tsconfig.json`);
  assert.equal(
    String(options.target).toLowerCase(),
    'es2022',
    `${name} must compile to ES2022`,
  );
  for (const lib of options.lib ?? []) {
    assert.ok(
      ALLOWED_LIBS.has(String(lib).toLowerCase()),
      `${name} tsconfig lib "${lib}" exceeds the Node 22 / ES2022 boundary`,
    );
  }
  assert.deepEqual(options.types, [], `${name} must not load ambient Node types`);

  for (const file of walk(path.join(root, pkg.dir, 'dist'))) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(SPECIFIER)) {
      const specifier = match[1] ?? match[2];
      if (specifier.startsWith('.')) {
        continue;
      }
      const allowed = pkg.allowedImports.some(
        (dep) => specifier === dep || specifier.startsWith(`${dep}/`),
      );
      assert.ok(
        allowed,
        `${path.relative(root, file)} imports "${specifier}"; consumer packages may import only ${
          pkg.allowedImports.join(', ') || 'relative modules'
        }`,
      );
    }
  }

  for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
    const specifier = subpath === '.' ? name : `${name}/${subpath.slice(2)}`;
    if (typeof target !== 'object' || typeof target.import !== 'string') {
      continue; // JSON schemas and package.json
    }
    if (BROWSER_ONLY_EXPORTS.has(specifier)) {
      continue;
    }
    const url = pathToFileURL(path.join(root, pkg.dir, target.import)).href;
    const module = await import(url);
    assert.ok(
      Object.keys(module).length > 0,
      `${specifier} loaded on Node ${process.versions.node} but exported nothing`,
    );
    imported += 1;
  }
}

console.log(
  `Node ${process.versions.node}: ${imported} consumer entry points of @timelinekit/core and @timelinekit/element load; engines ${CONSUMER_ENGINE}, ES2022 lib, no node: or third-party imports`,
);

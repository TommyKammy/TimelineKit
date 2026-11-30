import { execFile } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  databasePath,
  hostModulePath,
  makeTempDir,
  removeTempDir,
} from './fixtures/host-test-helpers.js';

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const sourceDirectory = join(root, 'examples/host/src');
const launchFixture = join(root, 'test/fixtures/host-node-launch.mjs');
const providerModulePath = join(root, 'examples/host/src/http-provider.ts');

function sourceFiles(): string[] {
  return readdirSync(sourceDirectory)
    .filter((name) => name.endsWith('.ts'))
    .map((name) => join(sourceDirectory, name));
}

function importStatements(source: string): Array<{
  statement: string;
  specifier: string;
}> {
  const statements: Array<{ statement: string; specifier: string }> = [];
  const pattern =
    /(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/gu;
  for (const match of source.matchAll(pattern)) {
    statements.push({
      statement: match[0],
      specifier: match[1]!,
    });
  }
  return statements;
}

describe('reference host: source and launch boundaries', () => {
  it('imports only node builtins, relative host modules, and type-only SDK types', () => {
    for (const file of sourceFiles()) {
      const source = readFileSync(file, 'utf8');
      for (const { statement, specifier } of importStatements(source)) {
        if (specifier.startsWith('node:')) {
          continue;
        }
        if (specifier.startsWith('./') || specifier.startsWith('../')) {
          continue;
        }
        if (specifier.startsWith('@timelinekit/')) {
          expect(
            /^import\s+type\s/u.test(statement),
            `${file}: SDK import must be type-only: ${specifier}`,
          ).toBe(true);
          continue;
        }
        throw new Error(`${file}: unexpected runtime import ${specifier}`);
      }
    }
  });

  it('keeps http-provider.ts browser-safe and independent of the server entry', () => {
    const providerSource = readFileSync(providerModulePath, 'utf8');
    const allowedRelative = new Set(['./errors.ts']);
    for (const { statement, specifier } of importStatements(providerSource)) {
      if (specifier.startsWith('node:')) {
        throw new Error(`http-provider.ts imports a Node builtin: ${specifier}`);
      }
      if (specifier.startsWith('./')) {
        if (!allowedRelative.has(specifier)) {
          throw new Error(
            `http-provider.ts must not import server modules: ${specifier}`,
          );
        }
        continue;
      }
      if (specifier.startsWith('@timelinekit/')) {
        expect(
          /^import\s+type\s/u.test(statement),
          `http-provider.ts: SDK import must be type-only: ${specifier}`,
        ).toBe(true);
        continue;
      }
      throw new Error(`http-provider.ts: unexpected import ${specifier}`);
    }
    // Its only runtime relative dependency is the fixed error vocabulary.
    const errorsSource = readFileSync(join(sourceDirectory, 'errors.ts'), 'utf8');
    for (const { specifier } of importStatements(errorsSource)) {
      expect(specifier.startsWith('node:')).toBe(false);
    }
  });

  it('keeps the G0 schema intact and adds T3 tables through an explicit migration', () => {
    const schema = readFileSync(
      join(root, 'examples/host/schema.sql'),
      'utf8',
    );
    const migration = readFileSync(
      join(root, 'examples/host/migrations/002-t3-host.sql'),
      'utf8',
    );
    expect(schema).not.toContain('timeline_acl');
    expect(schema).not.toContain('timeline_outbox');
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS timeline_acl');
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS timeline_outbox');
    expect(migration).toContain('PRAGMA user_version = 2');
  });

  it('does not leak node:sqlite / node:http into the SDK packages', () => {
    for (const packageDirectory of ['packages/core/src', 'packages/element/src']) {
      const directory = join(root, packageDirectory);
      const entries = readdirSync(directory, {
        recursive: true,
        encoding: 'utf8',
      }) as string[];
      for (const relative of entries.filter((name) => name.endsWith('.ts'))) {
        const source = readFileSync(join(directory, relative), 'utf8');
        expect(source, `${packageDirectory}/${relative}`).not.toMatch(
          /from\s+['"]node:/u,
        );
        expect(source, `${packageDirectory}/${relative}`).not.toContain(
          'node:sqlite',
        );
      }
    }
  });
});

describe('reference host: direct Node type-stripping and HTTP launch', () => {
  let directory: string;

  beforeAll(() => {
    directory = makeTempDir();
  });

  afterAll(() => {
    removeTempDir(directory);
  });

  it('loads the browser-safe provider directly under plain node', async () => {
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import(${JSON.stringify(
          pathToFileURL(providerModulePath).href,
        )}).then((m) => console.log(typeof m.createHttpTimelineProvider));`,
      ],
      { cwd: root, timeout: 20_000 },
    );
    expect(stdout.trim()).toBe('function');
  });

  it('runs the TypeScript host under plain node and performs real HTTP calls', async () => {
    const { stdout } = await execFileAsync(
      process.execPath,
      [launchFixture, hostModulePath, databasePath(directory)],
      {
        cwd: root,
        timeout: 20_000,
        env: { ...process.env },
      },
    );
    const line = stdout.trim().split(/\r?\n/u).at(-1) ?? '';
    const result = JSON.parse(line) as {
      ok: boolean;
      port: number;
      submitted: string;
      status: string;
      entries: number;
      text: string | null;
    };
    expect(result.ok).toBe(true);
    expect(result.port).not.toBe(0);
    expect(result.port).not.toBe(56022);
    expect(result.submitted).toBe('committed');
    expect(result.status).toBe('committed');
    expect(result.entries).toBe(1);
    expect(result.text).toBe('launched\nfrom node');
  }, 30_000);
});

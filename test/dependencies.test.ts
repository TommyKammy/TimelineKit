import { readFileSync, readdirSync } from 'node:fs';
import { sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = new URL('..', import.meta.url);

const readText = (relativePath: string): string =>
  readFileSync(new URL(relativePath, root), 'utf8');

const readJson = (relativePath: string): Record<string, any> =>
  JSON.parse(readText(relativePath)) as Record<string, any>;

function sourceFiles(relativeDir: string): string[] {
  return (
    readdirSync(new URL(relativeDir, root), {
      recursive: true,
      encoding: 'utf8',
    }) as string[]
  )
    .filter((path) => path.endsWith('.ts'))
    .map((path) => `${relativeDir}${path.split(sep).join('/')}`)
    .sort();
}

/** Removes comments while preserving string literals (needed for import specifiers). */
function stripComments(source: string): string {
  let output = '';
  let state: 'code' | 'line' | 'block' | 'single' | 'double' | 'template' = 'code';

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];

    switch (state) {
      case 'code':
        if (char === '/' && next === '/') {
          state = 'line';
          index += 1;
          output += ' ';
        } else if (char === '/' && next === '*') {
          state = 'block';
          index += 1;
          output += ' ';
        } else if (char === "'") {
          state = 'single';
          output += char;
        } else if (char === '"') {
          state = 'double';
          output += char;
        } else if (char === '`') {
          state = 'template';
          output += char;
        } else {
          output += char;
        }
        break;
      case 'line':
        if (char === '\n') {
          state = 'code';
          output += '\n';
        }
        break;
      case 'block':
        if (char === '*' && next === '/') {
          state = 'code';
          index += 1;
          output += ' ';
        }
        break;
      case 'single':
      case 'double':
        output += char;
        if (char === '\\') {
          output += next ?? '';
          index += 1;
        } else if (
          (state === 'single' && char === "'") ||
          (state === 'double' && char === '"')
        ) {
          state = 'code';
        }
        break;
      case 'template':
        output += char;
        if (char === '\\') {
          output += next ?? '';
          index += 1;
        } else if (char === '`') {
          state = 'code';
        }
        break;
    }
  }

  return output;
}

/** Removes comments and string/template contents to scan identifiers only. */
function stripCommentsAndStrings(source: string): string {
  let output = '';
  let state: 'code' | 'line' | 'block' | 'single' | 'double' | 'template' = 'code';

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];

    switch (state) {
      case 'code':
        if (char === '/' && next === '/') {
          state = 'line';
          index += 1;
        } else if (char === '/' && next === '*') {
          state = 'block';
          index += 1;
        } else if (char === "'") {
          state = 'single';
          output += ' ';
        } else if (char === '"') {
          state = 'double';
          output += ' ';
        } else if (char === '`') {
          state = 'template';
          output += ' ';
        } else {
          output += char;
        }
        break;
      case 'line':
        if (char === '\n') {
          state = 'code';
          output += '\n';
        }
        break;
      case 'block':
        if (char === '*' && next === '/') {
          state = 'code';
          index += 1;
        }
        break;
      case 'single':
      case 'double':
        if (char === '\\') {
          index += 1;
        } else if (
          (state === 'single' && char === "'") ||
          (state === 'double' && char === '"')
        ) {
          state = 'code';
        }
        break;
      case 'template':
        if (char === '\\') {
          index += 1;
        } else if (char === '`') {
          state = 'code';
        }
        break;
    }
  }

  return output;
}

function importSpecifiers(source: string): string[] {
  const withoutComments = stripComments(source);
  const fromSpecifiers = [...withoutComments.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)]
    .map((match) => match[1] ?? '');
  const sideEffectSpecifiers = [
    ...withoutComments.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm),
  ].map((match) => match[1] ?? '');
  return [...new Set([...fromSpecifiers, ...sideEffectSpecifiers])];
}

const corePureFiles = sourceFiles('packages/core/src/').filter(
  (path) => !path.startsWith('packages/core/src/controller/'),
);
const coreControllerFiles = sourceFiles('packages/core/src/controller/');
const elementFiles = sourceFiles('packages/element/src/');

const FORBIDDEN_PURE_CORE = [
  [/\bdocument\b/, 'DOM document'],
  [/\bwindow\b/, 'DOM window'],
  [/\bHTMLElement\b/, 'HTMLElement'],
  [/\bcustomElements\b/, 'customElements'],
  [/\bfetch\s*\(/, 'fetch'],
  [/\bXMLHttpRequest\b/, 'XMLHttpRequest'],
  [/\blocalStorage\b/, 'localStorage'],
  [/\bindexedDB\b/, 'indexedDB'],
  [/\bDate\.now\b/, 'Date.now'],
  [/\bnew\s+Date\b/, 'new Date'],
  [/\bMath\.random\b/, 'Math.random'],
  [/\bperformance\.now\b/, 'performance.now'],
  [/\bcrypto\b/, 'crypto'],
  [/\bsetTimeout\b/, 'setTimeout'],
  [/\bsetInterval\b/, 'setInterval'],
  [/\bAbortController\b/, 'AbortController'],
  [/\bAbortSignal\b/, 'AbortSignal'],
  [/\bprocess\b/, 'Node process'],
  [/\bBuffer\b/, 'Node Buffer'],
  [/\brequire\s*\(/, 'require'],
  [/\bimport\s*\(/, 'dynamic import'],
  [/\bglobalThis\b/, 'globalThis'],
  [/\bnode:/, 'node: builtin'],
] as const;

const FORBIDDEN_CONTROLLER = [
  [/\bdocument\b/, 'DOM document'],
  [/\bwindow\b/, 'DOM window'],
  [/\bHTMLElement\b/, 'HTMLElement'],
  [/\bcustomElements\b/, 'customElements'],
  [/\bfetch\s*\(/, 'fetch'],
  [/\blocalStorage\b/, 'localStorage'],
  [/\bindexedDB\b/, 'indexedDB'],
  [/\bnode:/, 'node: builtin'],
] as const;

describe('dependency direction', () => {
  it('finds the pure, controller, and element sources', () => {
    expect(corePureFiles.length).toBeGreaterThan(0);
    expect(coreControllerFiles.length).toBeGreaterThan(0);
    expect(elementFiles.length).toBeGreaterThan(0);
  });

  it('keeps pure core free of controller, element, and external imports', () => {
    for (const file of corePureFiles) {
      for (const specifier of importSpecifiers(readText(file))) {
        expect(
          specifier.startsWith('.'),
          `${file}: pure core must only import relative modules, found ${specifier}`,
        ).toBe(true);
        expect(specifier, `${file}: pure core must not import controller`).not.toContain(
          'controller',
        );
      }
    }
  });

  it('keeps controller free of element and external imports', () => {
    for (const file of coreControllerFiles) {
      for (const specifier of importSpecifiers(readText(file))) {
        expect(
          specifier.startsWith('.'),
          `${file}: controller must only import relative core modules, found ${specifier}`,
        ).toBe(true);
        expect(specifier).not.toContain('@timelinekit/element');
      }
    }
  });

  it('lets element depend only on core public entries', () => {
    for (const file of elementFiles) {
      for (const specifier of importSpecifiers(readText(file))) {
        const allowed =
          specifier.startsWith('.') ||
          specifier === '@timelinekit/core' ||
          specifier === '@timelinekit/core/controller' ||
          (file === 'packages/element/src/bookmark.ts' && specifier === '@timelinekit/core/controller/bookmark') ||
          specifier === '@timelinekit/core/controller/history' ||
          specifier === '@timelinekit/core/controller/activity-summary';
        expect(
          allowed,
          `${file}: element import outside the allowed boundary: ${specifier}`,
        ).toBe(true);
      }
    }
  });

  it('keeps pure core free of DOM, I/O, clock, and randomness', () => {
    for (const file of corePureFiles) {
      const code = stripCommentsAndStrings(readText(file));
      for (const [pattern, label] of FORBIDDEN_PURE_CORE) {
        expect(pattern.test(code), `${file}: forbidden ${label}`).toBe(false);
      }
    }
  });

  it('keeps controller free of DOM APIs', () => {
    for (const file of coreControllerFiles) {
      const code = stripCommentsAndStrings(readText(file));
      for (const [pattern, label] of FORBIDDEN_CONTROLLER) {
        expect(pattern.test(code), `${file}: forbidden ${label}`).toBe(false);
      }
    }
  });
});

describe('package metadata', () => {
  const corePackage = readJson('packages/core/package.json');
  const elementPackage = readJson('packages/element/package.json');
  const rootPackage = readJson('package.json');

  it('is ESM-only with explicit exports', () => {
    expect(corePackage.type).toBe('module');
    expect(elementPackage.type).toBe('module');
    expect(rootPackage.type).toBe('module');

    expect(Object.keys(corePackage.exports).sort()).toEqual(
      [
        '.',
        './controller',
        './controller/bookmark',
        './controller/history',
        './controller/activity-summary',
        './v2',
        './v2/rich',
        './v2/attachments',
        './v2/edits',
        './v2/sync',
        './v2/search',
        './v2/conversation',
        './schema/v2.schema.json',
        './schema/v2-rich.schema.json',
        './schema/v2-attachments.schema.json',
        './schema/v2-edits.schema.json',
        './schema/v2-sync.schema.json',
        './schema/v2-search.schema.json',
        './schema/v2-conversation.schema.json',
        './package.json',
        './schema/entry.schema.json',
        './schema/page.schema.json',
        './schema/submission-status.schema.json',
      ].sort(),
    );
    expect(Object.keys(elementPackage.exports).sort()).toEqual(
      ['.', './define', './history', './navigation', './bookmark', './locales/ja', './package.json'].sort(),
    );
    expect(corePackage.exports['.'].import).toBe('./dist/index.js');
    expect(corePackage.exports['.'].types).toBe('./dist/index.d.ts');
    expect(corePackage.exports['./controller'].import).toBe(
      './dist/controller/index.js',
    );
    expect(elementPackage.exports['.'].import).toBe('./dist/index.js');
    expect(elementPackage.exports['./define'].import).toBe('./dist/define.js');
    expect(elementPackage.exports['./locales/ja'].import).toBe(
      './dist/locales/ja.js',
    );
  });

  it('has no external runtime dependencies', () => {
    expect(corePackage.dependencies ?? {}).toEqual({});
    expect(corePackage.peerDependencies ?? {}).toEqual({});
    expect(corePackage.optionalDependencies ?? {}).toEqual({});

    expect(Object.keys(elementPackage.dependencies ?? {})).toEqual([
      '@timelinekit/core',
    ]);
    expect(elementPackage.dependencies['@timelinekit/core']).toBe('workspace:*');
    expect(elementPackage.peerDependencies ?? {}).toEqual({});
    expect(elementPackage.optionalDependencies ?? {}).toEqual({});
  });

  it('isolates the only element side effect and stays private until release', () => {
    expect(corePackage.sideEffects).toBe(false);
    expect(elementPackage.sideEffects).toEqual(['./dist/define.js']);
    expect(corePackage.private).toBe(true);
    expect(elementPackage.private).toBe(true);
  });

  it('ships schemas and declarations in the published file set', () => {
    expect(corePackage.files).toContain('schema');
    expect(corePackage.files).toContain('dist');
    expect(elementPackage.files).toContain('dist');
  });
});

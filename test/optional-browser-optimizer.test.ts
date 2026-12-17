import {
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { runInNewContext } from 'node:vm';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const cli = fileURLToPath(
  new URL('../scripts/optimize-optional-browser.mjs', import.meta.url),
);
const fixture = () =>
  mkdtempSync(join(tmpdir(), 'timeline-optional-optimize-'));

describe('static stylesheet compression', () => {
  it('restores repeated and overlapping text, escapes and existing markers exactly', async () => {
    const { stylesheetExpression } = await import(
      new URL('../scripts/optional-browser-css.mjs', import.meta.url).href
    );
    const css = '.nb-db-row{background:var(--nb-bg);color:var(--nb-text);content:"$&|日本語\\A "}\n'.repeat(800);
    const expression = stylesheetExpression(css);
    expect(expression.length).toBeLessThan(JSON.stringify(css).length);
    const url = 'data:text/javascript;base64,' + Buffer.from('export default ' + expression).toString('base64');
    expect((await import(/* @vite-ignore */ url)).default).toBe(css);
    const saturated = css + 'ABCDEFGHIJKLMNOPQRSTUVWXYZ_~|&$?<>';
    expect(stylesheetExpression(saturated)).toBe(JSON.stringify(saturated));
    expect(stylesheetExpression('a{}')).toBe('"a{}"');
  });
});

describe('optional browser ESM optimizer', () => {
  it('preserves exported behavior and property names in an ASCII ESM artifact', async () => {
    const dir = fixture();
    try {
      const input = join(dir, 'source.mjs');
      const output = join(dir, 'optimized.mjs');
      writeFileSync(
        input,
        `export function inspect(value) { const data = { stableProperty: value + 1, label: '日本語' }; return data; }`,
      );
      execFileSync(process.execPath, [cli, input, output]);
      expect(existsSync(output + '.gz')).toBe(false);
      expect(existsSync(output + '.br')).toBe(false);
      const source = readFileSync(output, 'utf8');
      expect(source).not.toMatch(/[^\x00-\x7f]/u);
      const result = (await import(pathToFileURL(output).href)) as {
        inspect(value: number): { stableProperty: number; label: string };
      };
      expect(result.inspect(2)).toEqual({ stableProperty: 3, label: '日本語' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('precompresses the same optimized module with both content encodings', () => {
    const dir = fixture();
    try {
      const input = join(dir, 'source.mjs');
      const output = join(dir, 'output.mjs');
      writeFileSync(input, "export const label = '日本語😀';");
      execFileSync(process.execPath, [cli, '--', '--precompress', input, output]);
      const expected = readFileSync(output);
      expect(brotliDecompressSync(readFileSync(output + '.br'))).toEqual(expected);
      const gzip = readFileSync(output + '.gz');
      expect(gunzipSync(gzip)).toEqual(expected);
      expect(gzip).toEqual(gzipSync(expected, { level: 9 }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('rejects aliased sidecars before modifying any of the three outputs', () => {
    const dir = fixture();
    try {
      const input = join(dir, 'source.mjs');
      const output = join(dir, 'output.mjs');
      writeFileSync(input, 'export const value = 1;');
      writeFileSync(output, 'original');
      for (const target of [input, output]) {
        linkSync(target, output + '.br');
        expect(spawnSync(process.execPath, [cli, '--precompress', input, output]).status).toBe(1);
        expect(readFileSync(input, 'utf8')).toBe('export const value = 1;');
        expect(readFileSync(output, 'utf8')).toBe('original');
        expect(existsSync(output + '.gz')).toBe(false);
        rmSync(output + '.br');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('rejects missing paths, the same file and invalid ESM without overwriting', () => {
    const dir = fixture();
    try {
      const input = join(dir, 'source.mjs');
      const output = join(dir, 'output.mjs');
      const alias = join(dir, 'source-link.mjs');
      writeFileSync(input, 'export const value = 1;');
      symlinkSync(input, alias);
      writeFileSync(output, 'existing output');
      for (const args of [[], [input, input], [input, alias]]) {
        const result = spawnSync(process.execPath, [cli, ...args], {
          encoding: 'utf8',
        });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          'Optional browser optimization failed:',
        );
      }
      expect(readFileSync(input, 'utf8')).toBe('export const value = 1;');
      writeFileSync(input, 'export const = ;');
      const failed = spawnSync(process.execPath, [cli, input, output], {
        encoding: 'utf8',
      });
      expect(failed.status).toBe(1);
      expect(failed.stderr).toMatch(
        /Optional browser optimization failed: .+/u,
      );
      expect(readFileSync(output, 'utf8')).toBe('existing output');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('static property sharing', () => {
  const optimizer = () => import(new URL('../scripts/optimize-optional-browser.mjs', import.meta.url).href);

  it('keeps the original gzip fallback and preserves mixed key access across candidates', async () => {
    const { optimizeOptionalBrowser, minifyWithTerser } = await optimizer();
    const keys = Array.from({ length: 36 }, (_, i) => 'flag' + i);
    const reads = [...keys, ...keys.slice().reverse()].map(key =>
      '{' + key + ':aa?.' + key + '??ab.defaultValue,veryLongFallbackProperty:ab.defaultValue}');
    const source = 'export function flags(aa,ab){return [' + reads.join(',') + ']}';
    const code = await optimizeOptionalBrowser(source);
    expect(gzipSync(code).length).toBeLessThanOrEqual(gzipSync(await minifyWithTerser(source)).length);
    const url = 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
    const { flags } = await import(/* @vite-ignore */ url);
    expect(flags({ flag12: 0 }, { defaultValue: 3 })).toEqual(
      [...keys, ...keys.slice().reverse()].map(key => ({
        [key]: key === 'flag12' ? 0 : 3, veryLongFallbackProperty: 3,
      })),
    );
  });

  it('preserves medium-size modules across first- and last-use orderings', async () => {
    const { optimizeOptionalBrowser, minifyWithTerser, sharePropertyKeys } = await optimizer();
    const keys = Array.from({ length: 80 }, (_, i) => 'navigationState' + i);
    const order = [...keys, ...keys.slice().reverse(), ...keys.slice(12), ...keys];
    const source = 'export function read(aa,ab){return [' + order.map((key, i) =>
      '{' + key + ':aa?.' + key + '??ab.navigationFallback,entryLabel:`' + key +
      '`,navigationRecord:`' + 'x'.repeat(66) + i + '`}').join(',') + ']}';
    const input = await minifyWithTerser(source);
    expect(input.length).toBeGreaterThan(32768);
    const output = await optimizeOptionalBrowser(source, { entryWithoutImporters: true });
    const load = async (code: string) => import(/* @vite-ignore */ 'data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
    const actual = (await load(output)).read({ navigationState19: false }, { navigationFallback: 3 });
    expect(actual).toEqual(order.map((key, i) => ({
      [key]: key === 'navigationState19' ? false : 3, entryLabel: key, navigationRecord: 'x'.repeat(66) + i,
    })));
    expect(gzipSync(output).length).toBeLessThanOrEqual(gzipSync(input).length);
    expect(sharePropertyKeys(input, {}, 40)).not.toBe(input);
  });

  it('preserves null, undefined and public fields in a split viewer entry', async () => {
    const { optimizeOptionalBrowser, minifyWithTerser } = await optimizer();
    const rows = Array.from({ length: 900 }, (_, i) =>
      '{bookmarkRevision:input.bookmarkRevision,missing:null,empty:void 0,index:' + i + '}');
    const source = 'export function view(input){return [' + rows.join(',') + ']}';
    const input = await minifyWithTerser(source);
    expect(input.length).toBeGreaterThan(32768);
    expect(input.length).toBeLessThan(262144);
    const output = await optimizeOptionalBrowser(source, { entryWithoutImporters: true });
    expect(gzipSync(output).length).toBeLessThanOrEqual(gzipSync(input).length);
    const url = 'data:text/javascript;base64,' + Buffer.from(output).toString('base64');
    const { view } = await import(/* @vite-ignore */ url);
    expect(view({ bookmarkRevision: 7 })).toStrictEqual(rows.map((_, index) => ({
      bookmarkRevision: 7, missing: null, empty: undefined, index,
    })));
  });

  it('preserves distant and clustered keys across multiple compression windows', async () => {
    const { optimizeOptionalBrowser, minifyWithTerser } = await optimizer();
    const rows = Array.from({ length: 12 }, (_, index) =>
      '{sharedPosition:input.sharedPosition,local' + index + ':input.local' + index +
      '??null,payload:"' + 'x'.repeat(24576) + index + '"}');
    const source = 'export function positions(input){return [' + rows.join(',') + ']}';
    const input = await minifyWithTerser(source);
    expect(input.length).toBeGreaterThan(262144);
    const output = await optimizeOptionalBrowser(source);
    expect(gzipSync(output).length).toBeLessThanOrEqual(gzipSync(input).length);
    const url = 'data:text/javascript;base64,' + Buffer.from(output).toString('base64');
    const { positions } = await import(/* @vite-ignore */ url);
    expect(positions({ sharedPosition: 5, local3: 0 })).toEqual(rows.map((_, index) => ({
      sharedPosition: 5, ['local' + index]: index === 3 ? 0 : null, payload: 'x'.repeat(24576) + index,
    })));
  });

  it('groups hoisted declarations without moving calls or changing function references', async () => {
    const { optimizeOptionalBrowser } = await optimizer();
    // Put related functions farther apart than a 32 KiB DEFLATE window.
    // Each call uses the function before its declaration and passes it on.
    const terms = Array.from({ length: 48 }, (_, j) => 'value+' + j);
    const rows = Array.from({ length: 9 }, (_, i) => {
      const payload = String.fromCharCode(65 + i).repeat(35000);
      return `record(fn${i},fn${i}(${i}),"${payload}");function fn${i}(value){return [${terms}]}`;
    });
    const source = rows.join('');
    const baseline = await optimizeOptionalBrowser(source, { entryWithoutImporters: true });
    const optimized = await optimizeOptionalBrowser(source);
    expect(optimized.length).toBeGreaterThan(262144);
    expect(gzipSync(optimized).length).toBeLessThan(gzipSync(baseline).length);
    const calls: number[] = [];
    runInNewContext(optimized, {
      record(fn: (n: number) => number[], values: number[], payload: string) {
        const i = calls.length;
        expect(payload).toBe(String.fromCharCode(65 + i).repeat(35000));
        expect(values).toEqual(terms.map((_, j) => i + j));
        expect(fn(i + 1)).toEqual(terms.map((_, j) => i + j + 1));
        calls.push(values[0]!);
      },
    });
    expect(calls).toEqual(rows.map((_, i) => i));
  });

  it('can omit marginal aliases without changing the public object keys', async () => {
    const { sharePropertyKeys } = await optimizer();
    const source = 'export const rows=[' + '{frequentProperty:1,rareProperty:2},'.repeat(6) + '];';
    const dense = sharePropertyKeys(source, {}, 30);
    const sparse = sharePropertyKeys(source, {}, 60);
    expect(dense).not.toContain('rareProperty:2');
    expect(sparse).toContain('rareProperty:2');
    expect(sparse).not.toContain('frequentProperty:1');
    for (const code of [dense, sparse]) {
      const { rows } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
      expect(rows).toEqual(Array(6).fill({ frequentProperty: 1, rareProperty: 2 }));
    }
  });

  it('preserves public keys after allocating aliases with local bindings', async () => {
    const { optimizeOptionalBrowser } = await optimizer();
    const fields = Array.from({length: 50}, (_, i) => 'activitySummaryBinding' + i);
    const source = 'export function summary(aa){return [' + fields.map(key =>
      '{' + key + ':aa?.' + key + '??aa.defaultValue,' + ' tag:"' + key + '"}').join(',') + ']}';
    const code = await optimizeOptionalBrowser(source);
    const url = 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
    const { summary } = await import(/* @vite-ignore */ url);
    const input = { defaultValue: 'unset', activitySummaryBinding7: 42 };
    expect(summary(input)).toEqual(fields.map(key => ({ [key]: key === 'activitySummaryBinding7' ? 42 : 'unset', tag: key })));
  });

  it('shares literal null and void 0 without rewriting property keys, delete or side effects', async () => {
    const { sharePropertyKeys } = await optimizer();
    const source = [
      'export function run(aa){let n=0;const obj={null:1,VOID:2};class A{null(){return 3}}',
      'const data=[', 'null,void 0,'.repeat(50), '];',
      'return [aa,obj.null,obj.VOID,new A().null(),delete null,delete void 0,void n++,n,data]}',
    ].join('');
    const code = sharePropertyKeys(source, { primitives: true });
    expect(code.length).toBeLessThan(source.length);
    const url = 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
    const { run } = await import(/* @vite-ignore */ url);
    expect(run(42)).toEqual([42, 1, 2, 3, true, true, undefined, 1,
      Array.from({ length: 100 }, (_, i) => i % 2 ? undefined : null)]);
  });

  it('keeps receivers, property spelling, optional chains and shadowed locals intact', async () => {
    const { sharePropertyKeys } = await optimizer();
    const source = [
      'export function run(aa,x){',
      'const ab={veryLongPropertyName:aa,methodWithLongName(){return this.veryLongPropertyName}};',
      'ab.veryLongPropertyName++;'.repeat(20),
      'return [Object.keys(ab),x?.veryLongPropertyName,ab["veryLongPropertyName"],',
      'ab.methodWithLongName()+'.repeat(20), '0]}',
    ].join('');
    const code = sharePropertyKeys(source);
    expect(code.length).toBeLessThan(source.length);
    const url = 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
    const { run } = await import(/* @vite-ignore */ url);
    expect(run(1, null)).toEqual([['veryLongPropertyName', 'methodWithLongName'], undefined, 21, 420]);
    expect(run(2, { veryLongPropertyName: 99 })[1]).toBe(99);
  });

  it('shares data keys and constant strings without changing special properties or tagged templates', async () => {
    const { sharePropertyKeys } = await optimizer();
    const source = [
      'const sample={value:42}, sharedLongName=7;',
      'const list=[', '{sharedLongName:1,__proto__:sample},'.repeat(12), '];',
      'const labels=[', '`sharedLongName`,`__proto__`,'.repeat(12), '];',
      'const tagged=parts=>parts.raw[0];',
      'export function run(aa){const {sharedLongName:alias}=list[0];return`sharedLongName`in list[0]?',
      '[labels[0],list[1].value,{sharedLongName},tagged`sharedLongName`,alias,',
      '`sharedLongName${aa}`,list[0]?.sharedLongName]:null}',
      'export const load=()=>import(`sharedLongName`);',
    ].join('');
    const code = sharePropertyKeys(source);
    expect(code).toContain('import(`sharedLongName`)');
    expect(code).not.toContain('sharedLongName:1');
    const url = 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
    const { run } = await import(/* @vite-ignore */ url);
    expect(run(3)).toEqual(['sharedLongName', 42, { sharedLongName: 7 }, 'sharedLongName', 1, 'sharedLongName3', 1]);
  });

  it('skips modules with static dependencies or observable lexical bindings', async () => {
    const { sharePropertyKeys } = await optimizer();
    const accesses = 'a.repeatedProperty();'.repeat(30);
    const entry = 'import { a } from "./dependency.js";' + accesses;
    const optimized = sharePropertyKeys(entry, { entryWithoutImporters: true });
    expect(optimized).toContain('from "./dependency.js"');
    expect(optimized.length).toBeLessThan(entry.length);
    for (const prefix of ['import "./other.js";', 'export * from "./other.js";', 'eval("aa");']) {
      expect(sharePropertyKeys(prefix + accesses)).toBe(prefix + accesses);
    }
  });
});

import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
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

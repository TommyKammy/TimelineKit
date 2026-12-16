/** Minify a bundled optional-browser ESM artifact without unsafe transforms. */
import { readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { minify } from 'terser';

export async function optimizeOptionalBrowser(source) {
  if (typeof source !== 'string' || source.trim().length === 0) {
    throw new TypeError('Input must be non-empty JavaScript source');
  }
  const result = await minify(source, {
    module: true,
    // Keep esbuild's control flow and shared functions. Rewriting them grows the
    // gzip payload of the packed editor with the reference history bindings.
    compress: { sequences: false, inline: false, comparisons: false, if_return: false, reduce_funcs: false },
    mangle: true,
    format: { ascii_only: true },
  });
  if (typeof result.code !== 'string')
    throw new Error('Terser produced no output');
  return result.code;
}

async function run(argv) {
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  if (args.length !== 2 || args.some((arg) => !arg)) {
    throw new Error('Usage: pnpm build:optional-browser -- <input> <output>');
  }
  const [input, output] = args.map((arg) => resolve(arg));
  const inputStat = await stat(input);
  if (!inputStat.isFile()) throw new Error('Input must be a regular file');
  let outputStat;
  try {
    outputStat = await stat(output);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (
    input === output ||
    (outputStat &&
      (!outputStat.isFile() ||
        (inputStat.dev === outputStat.dev &&
          inputStat.ino === outputStat.ino) ||
        (await realpath(input)) === (await realpath(output))))
  ) {
    throw new Error('Output must be a different regular file path');
  }
  const bytes = await readFile(input);
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const optimized = await optimizeOptionalBrowser(source);
  await writeFile(output, optimized, 'utf8');
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  run(process.argv.slice(2)).catch((error) => {
    console.error(`Optional browser optimization failed: ${error.message}`);
    process.exitCode = 1;
  });
}

/** Minify a bundled optional-browser ESM artifact without unsafe transforms. */
import { lstat, readFile, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { minify } from 'terser';
import { minifySync } from 'rolldown/experimental';
import { parseAst } from 'rolldown/parseAst';

export async function minifyWithTerser(source) {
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

// In self-contained ESM bundles only, share long property names as string
// constants. obj.field becomes obj[key] with key === "field". No key is
// renamed. Avoid cyclic imports (bindings might be used before initialization)
// and eval (which can observe new bindings). Input is already minified ASCII.
export function sharePropertyKeys(code) {
  if (code.startsWith('#!') || /[^\x00-\x7f]/.test(code)) return code;
  const program = parseAst(code);
  if (program.body.some(node => node.type === 'ImportDeclaration' || node.source)) return code;
  const used = new Set(['do', 'if', 'in']);
  const accesses = new Map();
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Identifier') used.add(node.name);
    if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') {
      const { name, start, end } = node.property;
      if (name.length > 4 && code[start - 1] === '.' && code.slice(start, end) === name) {
        if (!accesses.has(name)) accesses.set(name, []);
        // Preserve the optional chain operator in obj?.[key].
        accesses.get(name).push([node.optional ? start : start - 1, end]);
      }
    }
    for (const child of Object.values(node)) visit(child);
  }
  visit(program);
  if (used.has('eval')) return code;

  // Estimate raw savings after paying for the declaration and brackets.
  const declarations = [], edits = [];
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ$_0123456789';
  let i = 0;
  // Sort by spelling to group common prefixes in the compressed dictionary.
  for (const key of [...accesses.keys()].sort()) {
    const refs = accesses.get(key);
    if ((key.length - 3) * (refs.length - 1) <= 80) continue;
    let id;
    do {
      if (i >= 26 * alphabet.length) return code;
      id = alphabet[Math.floor(i / alphabet.length)] + alphabet[i % alphabet.length];
      i++;
    } while (used.has(id));
    declarations.push(id + '=' + JSON.stringify(key));
    for (const [start, end] of refs) edits.push({ start, end, id });
  }
  if (!edits.length) return code;
  let result = 'const ' + declarations.join(',') + ';', offset = 0;
  for (const { start, end, id } of edits.sort((a, b) => a.start - b.start)) {
    result += code.slice(offset, start) + '[' + id + ']';
    offset = end;
  }
  return result + code.slice(offset);
}

export async function optimizeOptionalBrowser(source) {
  const code = await minifyWithTerser(source);
  // Oxc can further simplify the bundled editor. Keep the smaller gzip
  // representation per file, with public keys and chunk URLs untouched.
  const compact = minifySync('bundle.mjs', code, {
    module: true,
    compress: { target: 'es2022' },
    codegen: { asciiOnly: true },
  }).code;
  const size = gzipSync(code).length, compactSize = gzipSync(compact).length;
  const best = compactSize < size ? compact : code;
  const shared = sharePropertyKeys(best);
  return shared !== best && gzipSync(shared).length < Math.min(size, compactSize) ? shared : best;
}

// Generate both representations from the exact bytes used for the identity response.
export function precompressBrowserAsset(code) {
  return {
    gzip: gzipSync(code, { level: constants.Z_BEST_COMPRESSION }),
    br: brotliCompressSync(code),
  };
}

async function run(argv) {
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  const precompress = args[0] === '--precompress';
  if (precompress) args.shift();
  if (args.length !== 2 || args.some((arg) => !arg)) {
    throw new Error('Usage: pnpm build:optional-browser -- [--precompress] <input> <output>');
  }
  const [input, output] = args.map((arg) => resolve(arg));
  const inputStat = await stat(input);
  if (!inputStat.isFile()) throw new Error('Input must be a regular file');
  const targets = precompress ? [output, output + '.gz', output + '.br'] : [output];
  // Check the whole set before writing, including aliases between existing sidecars.
  const seen = [inputStat];
  for (const path of targets) {
    const entry = await lstat(path).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!entry) continue;
    const file = entry.isSymbolicLink() ? await stat(path) : entry;
    if (!file.isFile() || seen.some((s) => file.dev === s.dev && file.ino === s.ino))
      throw new Error('Output must be a different regular file path');
    seen.push(file);
  }
  const bytes = await readFile(input);
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const optimized = await optimizeOptionalBrowser(source);
  const encoded = precompress && precompressBrowserAsset(optimized);
  await writeFile(output, optimized, 'utf8');
  if (encoded) {
    await writeFile(output + '.gz', encoded.gzip);
    await writeFile(output + '.br', encoded.br);
  }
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

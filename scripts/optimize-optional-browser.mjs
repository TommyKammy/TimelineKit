/** Minify a bundled optional-browser ESM artifact without unsafe transforms. */
import { lstat, readFile, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants, deflateRawSync, gzipSync } from 'node:zlib';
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

// For self-contained bundles or a verified entry with no importers, share long keys as string
// constants. obj.field becomes obj[key] with key === "field". No key is
// renamed. Avoid cyclic imports (bindings might be used before initialization)
// and eval (which can observe new bindings). Input is already minified ASCII.
// Objects keep primitive aliases distinct from property names and string literals.
const nullValue = { expression: 'null' };
const undefinedValue = { expression: 'void 0' };
function indexPropertyKeys(code, { entryWithoutImporters = false } = {}) {
  if (code.startsWith('#!') || /[^\x00-\x7f]/.test(code)) return;
  const program = parseAst(code);
  if (!entryWithoutImporters && program.body.some(node => node.type === 'ImportDeclaration' || node.source)) return;
  const used = new Set(['do', 'if', 'in']);
  const accesses = new Map();
  function record(key, start, end, literal = false) {
    // Plain ASCII. Do not decode escapes or rewrite quoted directives.
    if (typeof key === 'string' && !/^[a-zA-Z0-9$-][\w .:/-]{3,90}$/.test(key)) return;
    if (!accesses.has(key)) accesses.set(key, []);
    accesses.get(key).push({ start, end, literal });
  }
  function visit(node, parent) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, parent);
      return;
    }
    if (node.type === 'Identifier') used.add(node.name);
    // Only exact constant expressions, never a key, a delete operand or
    // an arbitrary void expression (its argument may have side effects).
    if (parent?.key !== node && parent?.operator !== 'delete') {
      if (node.type === 'Literal' && node.value === null && code.slice(node.start, node.end) === 'null')
        record(nullValue, node.start, node.end, true);
      if (node.type === 'UnaryExpression' && node.operator === 'void' && code.slice(node.start, node.end) === 'void 0')
        record(undefinedValue, node.start, node.end, true);
    }
    if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') {
      const { name, start, end } = node.property;
      if (code[start - 1] === '.' && code.slice(start, end) === name) {
        record(name, node.optional ? start : start - 1, end);
      }
    } else if (node.type === 'Property' &&
        (parent.type === 'ObjectExpression' || parent.type === 'ObjectPattern') &&
        node.kind === 'init' && !node.method && !node.shorthand && !node.computed &&
        node.key.type === 'Identifier' && node.key.name !== '__proto__') {
      record(node.key.name, node.key.start, node.key.end);
    } else if (node.type === 'TemplateLiteral' && !node.expressions.length &&
        parent.type !== 'TaggedTemplateExpression' && parent.type !== 'ImportExpression') {
      record(code.slice(node.start + 1, node.end - 1), node.start, node.end, true);
    }
    for (const child of Object.values(node)) visit(child, node);
  }
  visit(program);
  if (!used.has('eval')) return { accesses, used };
}

export function sharePropertyKeys(code, options, minSavings = 30) {
  return renderKeys(code, indexPropertyKeys(code, options), minSavings, 0, false, options?.primitives);
}

function renderKeys(code, index, minSavings, spread = 0, lastUse = false, primitives = false) {
  if (!index) return code;
  const { accesses, used } = index;
  const declarations = [], edits = [];
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ$_0123456789';
  let i = 0;
  // Cache both orderings for this parsed module. Rendering never mutates them.
  const ordered = lastUse
    ? index.last ??= [...accesses].sort((a, b) => a[1].at(-1).start - b[1].at(-1).start)
    : index.first ??= [...accesses].sort((a, b) => a[1][0].start - b[1][0].start);
  for (const [key, refs] of ordered) {
    // Discount clustered references. On ASCII input their span is in bytes.
    const span = refs.at(-1).end - refs[0].start;
    if (key.expression && !primitives) continue;
    const length = key.expression?.length ?? key.length;
    const weight = spread ? (length - 2) * Math.min(1, span / spread) : length - 3;
    if (weight * (refs.length - 1) <= minSavings) continue;
    let id;
    do {
      if (i >= 26 * alphabet.length) return code;
      id = alphabet[Math.floor(i / alphabet.length)] + alphabet[i % alphabet.length];
      i++;
    } while (used.has(id));
    declarations.push(id + '=' + (key.expression ?? JSON.stringify(key)));
    for (const ref of refs) edits.push({ ...ref, id });
  }
  if (!edits.length) return code;
  let result = 'const ' + declarations.join(',') + ';';
  let offset = 0;
  for (const { start, end, id, literal } of edits.sort((a, b) => a.start - b.start)) {
    result += code.slice(offset, start);
    if (literal) {
      // Keep adjacent tokens separate, e.g. return`value` and `value`in obj.
      if (/[$\w]/.test(code.charAt(start - 1))) result += ' ';
      result += id;
      if (/[$\w\\]/.test(code.charAt(end))) result += ' ';
    } else {
      result += '[' + id + ']';
    }
    offset = end;
  }
  return result + code.slice(offset);
}

// A module's top-level function declarations are initialized before evaluation.
// Group them near each other so similar code can share a DEFLATE window.
// Keep every executable statement in order, including all initializers.
function groupFunctions(code, body, span) {
  let output = '', start = 0, end = 0, functions = '', statements = '';
  function flush() {
    const original = code.slice(start, end);
    let best = original;
    if (functions && statements) {
      const dictionary = Buffer.from(output.slice(-32768));
      const size = text => deflateRawSync(text, { dictionary }).length;
      let bytes = size(best);
      for (const candidate of [functions + statements, statements + functions]) {
        if (candidate === original) continue;
        const length = size(candidate);
        if (length < bytes) {
          best = candidate;
          bytes = length;
        }
      }
    }
    output += best;
    start = end;
    functions = statements = '';
  }
  let boundary = span;
  for (const node of body) {
    // Only reorder compact ASCII output with unambiguous statement
    // boundaries. Preserve directives, comments and module edges verbatim.
    if (node.start !== end) return code;
    if (node.start >= boundary) {
      flush();
      boundary = (Math.floor(node.start / span) + 1) * span;
    }
    const text = code.slice(node.start, node.end);
    if (node.type === 'FunctionDeclaration') functions += text;
    else if (text.endsWith(';') && (node.type === 'VariableDeclaration' ||
      (node.type === 'ExpressionStatement' && node.expression.type !== 'Literal'))) statements += text;
    else return code;
    end = node.end;
  }
  flush();
  return output + code.slice(end);
}

export async function optimizeOptionalBrowser(source, options) {
  const code = await minifyWithTerser(source);
  // Oxc can further simplify the bundled editor. Keep the smaller gzip
  // representation per file, with public keys and chunk URLs untouched.
  const compactBundle = input => minifySync('bundle.mjs', input, {
    module: true,
    compress: { target: 'es2022' },
    codegen: { asciiOnly: true },
  }).code;
  const compact = compactBundle(code);
  const size = gzipSync(code).length, compactSize = gzipSync(compact).length;
  const best = compactSize < size ? compact : code;
  // Parse once and retain every previous candidate. Medium-size viewer
  // chunks benefit from a middle threshold and dense last-use ordering.
  // On large self-contained modules also try sharing null and undefined.
  // Mangle only in that pass so compression cannot inline the constants.
  let output = best, bytes = Math.min(size, compactSize);
  const index = indexPropertyKeys(best, options);
  if (!index) return best;
  const seen = new Set([best]);
  const halfWindow = 16384;
  const candidates = [[30], [60], [21, halfWindow], [45, halfWindow, true]];
  if (best.length > 262144 && !options?.entryWithoutImporters) {
    // In a monolith, prefer aliases reused across multiple DEFLATE windows.
    candidates.push([21, halfWindow, false, true], [18, halfWindow, false, true],
      [18, 65536, false, true], [14, 131072, false, true]);
  }
  if (best.length >= 32768 && best.length <= 262144) {
    // Split viewer chunks also reuse primitive values. Try both a single
    // DEFLATE window (last use) and two windows (first use).
    candidates.push([40], [30, 0, true], [40, 32768, true, true], [50, 65536, false, true]);
    if (options?.entryWithoutImporters) candidates.push([40, 0, true]);
  }
  for (const args of candidates) {
    const shared = renderKeys(best, index, ...args);
    if (seen.has(shared)) continue;
    seen.add(shared);
    const smaller = args[3] ? minifySync('bundle.mjs', shared, {
      module: true, compress: false, mangle: true, codegen: { asciiOnly: true },
    }).code : compactBundle(shared);
    for (const candidate of [shared, smaller]) {
      const length = gzipSync(candidate).length;
      if (length < bytes) {
        output = candidate;
        bytes = length;
      }
    }
  }
  if (output.length > 262144 && !options?.entryWithoutImporters) {
    // Dictionary estimates only rank local choices. Keep the existing
    // artifact unless the complete file actually shrinks.
    const original = output;
    const { body } = parseAst(original);
    for (const span of [40960, 81920]) {
      const grouped = groupFunctions(original, body, span);
      if (grouped === original) continue;
      const length = gzipSync(grouped).length;
      if (length < bytes) {
        output = grouped;
        bytes = length;
      }
    }
  }
  return output;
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

import { readFile, writeFile } from 'node:fs/promises';
import { transform } from 'lightningcss';

// The CSS is embedded in JS, so CSS minifiers in consuming builds never see it.
const path = new URL('../packages/element/dist/styles.js', import.meta.url);
const source = await readFile(path, 'utf8');
const template = /^export const TIMELINE_CSS = `([^`\\]*)`;/m;
const css = source.match(template)?.[1];
if (!css || css.includes('${')) throw Error('Expected a static element stylesheet');
const { code, warnings } = transform({
  filename: 'styles.css', code: Buffer.from(css), minify: true,
});
if (warnings.length) throw Error(warnings[0].message);
const minified = code.toString();
if (/[`\\]|\$\{/.test(minified)) throw Error('Unsafe CSS template');
await writeFile(path, source.replace(template, () => `export const TIMELINE_CSS = \`${minified}\`;`));

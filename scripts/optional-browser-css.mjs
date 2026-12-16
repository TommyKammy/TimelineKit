import { readFile } from 'node:fs/promises';

// Use otherwise unused ASCII characters for repeated tokens in a large
// static sheet. This is text substitution only, independent of CSS semantics.
export function stylesheetExpression(css) {
  const literal = JSON.stringify(css);
  if (css.length < 32768) return literal;
  const markers = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ_~|&$?<>'].filter(c => !css.includes(c)).join('');
  if (!markers) return literal;
  const counts = new Map();
  for (const [token] of css.matchAll(/\.[a-z]+-(?:\w+-)*|var\(--[\w-]+\)|[a-z-]+[:(]?/g)) {
    if (token.length > 3) counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  const score = ([token, count]) => (token.length - 1) * (count - 1);
  const tokens = [...counts].filter(item => score(item) > 100)
    .sort((a, b) => score(b) - score(a)).slice(0, markers.length).map(([token]) => token);
  // No marker occurs in the input or any token. One replace pass restores
  // the exact string, even for overlapping tokens or CSS string contents.
  const packed = tokens.reduce((text, token, i) => text.replaceAll(token, markers[i]), css);
  const table = Object.fromEntries(tokens.map((token, i) => [markers[i], token]));
  const expression = `(dict => ${JSON.stringify(packed)}.replace(/[${markers}]/g, c => dict[c]))(${JSON.stringify(table)})`;
  return expression.length < literal.length ? expression : literal;
}

/** esbuild plugin for the two packed static style modules. Preserve all surrounding JS. */
export const optionalBrowserCss = {
  name: 'timelinekit-static-css',
  setup(build) {
    build.onLoad({ filter: /[\\/]@(?:timelinekit|nobita)[\\/]element[\\/]dist[\\/]styles\.js$/ }, async ({ path }) => {
      const name = path.includes('@nobita') ? 'styles' : 'TIMELINE_CSS';
      const source = await readFile(path, 'utf8');
      // Only accept the current plain templates, without escapes or interpolation.
      const match = /^export const (TIMELINE_CSS|styles) = (?:\/\* css \*\/ )?`([^`\\]*)`;/m.exec(source);
      if (match?.[1] !== name || match[2].includes('${')) {
        throw Error(`Expected static ${name} stylesheet in ${path}`);
      }
      const { code, warnings } = await build.esbuild.transform(match[2], {
        loader: 'css', minifyWhitespace: true, minifySyntax: true,
      });
      if (warnings.length) throw Error(warnings[0].text);
      return { contents: source.replace(match[0], () => `export const ${name} = ${stylesheetExpression(code)};`) };
    });
  },
};

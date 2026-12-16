import { readFile } from 'node:fs/promises';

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
      return { contents: source.replace(match[0], () => `export const ${name} = ${JSON.stringify(code)};`) };
    });
  },
};

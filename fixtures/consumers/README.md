# Consumer fixtures

Minimal fixtures copied into a temporary, empty consumer outside the workspace by the verification scripts. They contain no `package.json`: `scripts/verify-consumers.mjs` and `scripts/measure-bundles.mjs` generate one with `file:` dependencies on real `pnpm pack` tarballs and a local `pnpm.overrides` entry for the unpublished `@timelinekit/core`.

- `node-consumer/` (P01): public `@timelinekit/core` and `@timelinekit/core/controller` only, no DOM. Exercises validation, display projection, list, submit, same-ID status lookup, and terminal state.
- `browser-consumer/` (P03): public `@timelinekit/element`, `/define`, `/locales/ja`, and core types. Checks for no registration side effect before an explicit `/define` import, then uses `createTimeline`, the plain composer, and `<timeline-kit>` in real Chromium.
- `history/` (v0.4 M0–M1) uses the optional history entry points with fixed data. Run `pnpm exec vite --config test/browser/vite.config.ts` and open [the mock](http://127.0.0.1:4173/fixtures/consumers/history/index.html). The packed check uses the same JavaScript with real tarballs and tracks initial and lazy requests.
- `bundle/` (P02): three runtime fixtures (core; core + controller; element + composer + CSS + ja) built with the same production options in the same tarball consumer.

Runtime and type resolution stay inside the temporary directory and the packed tarballs. The repository only supplies devtools, and no fixture imports `dist` or source paths.

Run them through `pnpm verify:consumers` (P01/P03) and `pnpm verify:bundles` (P02, compares recorded artifacts). See [docs/distribution-guide.md](../../docs/distribution-guide.md) (Japanese).

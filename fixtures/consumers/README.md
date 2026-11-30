# Consumer fixtures

These fixtures are copied into a temporary, empty consumer outside the
workspace by the verification scripts. They intentionally do **not** contain a
`package.json`: `scripts/verify-consumers.mjs` and
`scripts/measure-bundles.mjs` generate one with `file:` dependencies on the real
`pnpm pack` tarballs, plus a local `pnpm.overrides` entry for the unpublished
`@timelinekit/core`.

- `node-consumer/`: P01. Public `@timelinekit/core` and
  `@timelinekit/core/controller` only; no DOM. Exercises validation, display
  projection, list, submit, same-ID status lookup, and terminal state.
- `browser-consumer/`: P03. Public `@timelinekit/element`, `/define`,
  `/locales/ja`, and `@timelinekit/core` types. Checks no registration side
  effect before an explicit `/define` import, then uses `createTimeline`, the
  plain composer, and `<timeline-kit>` in real Chromium.
- `bundle/`: P02. Three runtime-using fixtures (core; core + controller;
  element + composer + CSS + ja) measured with the same production build
  options. They are copied into the same tarball consumer and built there.

Runtime and type resolution for the consumer stays inside the temporary
directory and the packed tarballs; the root repository only supplies devtools
(TypeScript, Vite, Playwright). No fixture imports `dist` or source paths.

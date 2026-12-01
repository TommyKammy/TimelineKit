# Demo

A thin, read-only demo that renders one synthetic incident with both `<timeline-kit>` and `createTimeline`. It is a UI preview, not a persistence or authorization host.

## Run

From the repository root:

```sh
pnpm install
pnpm build
pnpm exec vite --config test/browser/vite.config.ts
# http://127.0.0.1:4173/apps/demo/index.html
```

`pnpm test:browser` starts and stops its own server on the same port, so do not run both at once.

## What it shows

- Light, dark, and auto themes; Japanese and English UI.
- The function API in a separate instance (`en-US`, UTC).
- Date groups, exact timestamps, internal notes, before/after changes, restricted rows, and an unknown event type.

## Limits

- Read-only: the demo provider implements `list` only and advertises no comment capabilities, so no composer is shown. Posting is implemented in the SDK and demonstrated in the [integration example](../integration/README.md).
- The provider is in-memory and does not persist data, authorize viewers, or issue secure cursors.
- The demo is for visual checks; it is not a performance, bundle-size, or WCAG conformance test.

See the [public contracts](../../docs/contracts.md) and the [T2 migration note](../../docs/migrations/T2-embedding-ui.md) (Japanese).

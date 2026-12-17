# TimelineKit

TimelineKit renders the conversation and activity history of a business record — comments, field changes, and activities — as an embeddable timeline. It is a small TypeScript SDK with two runtime packages: a headless core and a Web Component UI.

The host owns authentication, authorization, persistence, and paging cursors. TimelineKit renders the authorized projections it is given; the included Node/SQLite reference host is an evaluation example, not production infrastructure.

> Both packages are private and MIT licensed. Download the [v0.5.0 release archives](https://github.com/TommyKammy/TimelineKit/releases/tag/v0.5.0) or build them with `pnpm pack`. TimelineKit is not published to npm.

[v0.5.0 release notes](docs/release-notes-v0.5.0.md) · [Migration from v0.4.0](docs/migrations/v0.5.0.md) · [Verification report](docs/measurements/v0.5-m5-4.md) (Japanese)

## Packages

- `@timelinekit/core` — JSON DTO types, limits, validators, display helpers, JSON Schema, plus the headless controller and submission state machine (`@timelinekit/core/controller`).
- `@timelinekit/element` — `<timeline-kit>`, `createTimeline`, standard renderers, plain composer, themes, and ja/en dictionaries.

## Features

- Headless controller with explicit refresh, opaque-cursor paging, filtering, retention limits, and a same-ID submission state machine.
- Embeddable UI with read-only views, native controls, a native-textarea composer, and custom renderers.
- Typed contracts with Draft 2020-12 JSON Schema and no third-party runtime dependencies.

## Requirements

- Workspace development, tests, and the reference host: Node.js **>= 24** (verified on 26.13.0 and 24.22.2; macOS arm64).
- Consumer packages `@timelinekit/core` and `@timelinekit/element`: Node.js **>= 22** (`engines.node >=22.0.0`), checked in CI on Node 22 LTS by building both packages, loading every Node-importable entry, and running their unit tests.
- pnpm **10.34.9** (pinned in `packageManager`).

`core` and `core/controller` run in Node and browsers. `element` renders in browsers only; Node may import its side-effect-free entries (for example while bundling or vendoring), but rendering there is not supported. The element works under a strict Content Security Policy such as `default-src 'self'` without `'unsafe-inline'`: its styles are adopted as a constructed stylesheet, never injected as a `<style>` element.

## Quickstart

```sh
git clone https://github.com/TommyKammy/TimelineKit.git
cd TimelineKit
pnpm install
pnpm build
pnpm demo:integration
# http://127.0.0.1:4183/apps/integration/?env=dev
```

The integration example uses a temporary SQLite database and a loopback-only demo login. `pnpm test:integration` starts its own web server on the same strict port **4183**, so the demo and the integration tests cannot run at the same time.

## Usage

```ts
import { createTimelineController } from '@timelinekit/core/controller';

const controller = createTimelineController({
  provider: hostProvider, // implements list(); add submit methods to enable posting
  context: { scope: hostScope, viewerKey: hostSessionKey },
  createSubmissionId: () => crypto.randomUUID(),
  pageSize: 50,
});

controller.subscribe((state) => render(state));
await controller.refresh(); // construction performs no I/O
await controller.loadMore();
controller.destroy();
```

To show host actions such as Edit / Delete on authorized comments, pass `entryActions`. TimelineKit renders and styles the buttons inside its shadow root next to the standard comment body; it never calls the resolver for readonly timelines or deleted / redacted entries:

```ts
const timeline = document.querySelector('timeline-kit')!;
timeline.entryActions = (entry) =>
  entry.family === 'comment' && hostCanEdit(entry)
    ? [
        { id: 'edit', label: 'Edit', onSelect: ({ entryId }) => openEditDialog(entryId) },
        { id: 'delete', label: 'Delete', onSelect: ({ entryId }) => confirmDelete(entryId) },
      ]
    : null;
```

`hostProvider`, `hostScope`, `hostSessionKey`, `render`, `hostCanEdit`, `openEditDialog`, and `confirmDelete` are supplied by your host. See the [provider implementation guide](docs/provider-implementation-guide.md) and the [memory provider example](examples/memory-provider/README.md) for a non-persistent demo. For the Web Component, import `@timelinekit/element/define` once to register `<timeline-kit>`.

In v0.2.1, both the element and the handle returned by `createTimeline` expose
`findVisibleEntry(entryId)`. This returns the mounted row for an authorized,
visible entry, or `null` for missing, unloaded, deleted or redacted entries.
It does not fetch data. Look up the row again after a refresh or scope change.
See the [v0.2.1 release notes](docs/release-notes-v0.2.1.md).

Version 0.3.0 adds `revealEntry({ entryId, parentEntryId?, projectionVersion? })`
and `restorePosition()` to both standard APIs and the conversation view. Unloaded
v1 targets require the optional `provider.listAround`. See the [M2 navigation guide and measurements](docs/measurements/v0.3-m2.md).

Pass `createEntryUrl` to enable link copying for host-approved entries, including in readonly views.
Use `mountSearchView` with `navigation` to step through results and restore focus to the selected hit.
The [M3 integration and size report](docs/measurements/v0.3-m3.md) includes the reference host's history adapter.

Version 0.4.0 adds [forward history](docs/measurements/v0.4-m2.md) and
[recent changes](docs/measurements/v0.4-m3.md). Opt in after checking host support.
The optional panel loads counts for the last 24 hours or 7 days and rechecks access
when opening the earliest entry in each category.

When a host tab switch starts a new navigation sequence, call
`resetNavigation()` on the standard element or `createTimeline` instance
before applying the new filter. This cancels pending navigation and forgets
the previous return point. Closing or disabling the summary alone should
preserve that point. Both history APIs recognize `FORBIDDEN` and
`UNAUTHENTICATED` as access loss. See the [M5-1 verification report](docs/measurements/v0.4-m5-1.md).

Version 0.5.0 adds [personal bookmarks and shared navigation](docs/embedding-guide.md).
Use `@timelinekit/element/navigation` to share a return point across panels.
The optional `@timelinekit/element/bookmark` controls use a host-provided
`BookmarkStore` from `@timelinekit/core/controller/bookmark`. The host checks
access again when resuming. The standard timeline needs no new storage.

### Embedding in a task pane

See the [task pane embedding guide](docs/embedding-guide.md) and the
[tested Web Component example](examples/task-pane/discussion-mode.ts).
When a summary jump changes tabs, preserve the focused row across dictionary
updates. Skip display updates when returning to the same mode.

Use `density: 'compact'` and `controls: { filter: false, refresh: false, details: false }`
when the host supplies these controls. A trusted host can bind mentions in
`onComposerMount({ textarea, container, signal })` and release them on abort.
Check both `hasDraft` and `frozen` from `getDraftState()` before closing the pane.
See the [M4 Prood integration and measurements](docs/measurements/v0.3-m4.md) and the [subsequent regression fixes and sizes](docs/measurements/v0.3-review-fixes.md). The [M5-1 size comparison](docs/measurements/v0.3-m5-1.md) covers optional precompression and browser checks. The [M5-2 measurements](docs/measurements/v0.3-m5-2.md) compare the lightweight Nobita editor with the standard entry and describe the new source pin. See the [M5-3 fixes and size comparison](docs/measurements/v0.3-m5-3.md) for navigation recovery, draft preservation and further bundle optimization. The [M5-4 verification report](docs/measurements/v0.3-m5-4.md) covers sustained use, offline recovery, access loss, Japanese input and VoiceOver.

## Development

```sh
pnpm typecheck
pnpm test
pnpm verify      # build + typecheck + unit tests + Node smoke + package boundaries
pnpm test:bookmarks # SQLite bookmark storage scenarios (add --postgres for local Docker)
pnpm verify:t4   # verify + tarball consumers + bundle check + integration tests
```

`pnpm test:browser` needs Playwright engines (`pnpm exec playwright install`) and owns port `127.0.0.1:4173`. `pnpm verify:consumers` installs only packed tarballs into an empty, offline consumer.

See the [CI guide](docs/ci.md) for GitHub Actions jobs and local reproduction.

## Bundle sizes

Cumulative production fixture totals (combined gzip of emitted JS/CSS), not installed tarball size. See [bundle measurements](docs/measurements/bundle.md) for reproduction conditions and artifact hashes:

| Fixture | Combined gzip | Budget | Result |
|---|---:|---:|---|
| A pure core | 6,141 B | 10 KiB | PASS (4,099 B under) |
| B core + controller | 16,621 B | 20 KiB | PASS (3,859 B under) |
| C element + plain composer | 40,009 B | 45 KiB | PASS (6,071 B under) |

`pnpm verify:bundles` compares gzip and Brotli bytes, so it needs the official nodejs.org Node 26.13.0 build; the measurement files record the zlib and Brotli versions it requires.

## Documentation (Japanese)

- [v0.5 development plan](docs/v0.5-development-plan.md) · [M0 storage](docs/measurements/v0.5-m0.md) · [M1 bundles and browser tests](docs/measurements/v0.5-m1.md) · [M2 host navigation](docs/measurements/v0.5-m2.md) · [M3 personal bookmarks](docs/measurements/v0.5-m3.md) · [M3-1 return to latest](docs/measurements/v0.5-m3-1.md)
- [v0.4 plan](docs/v0.4-development-plan.md) · [v0.3 plan](docs/v0.3-development-plan.md)
- [Public contracts](docs/contracts.md), [integration guide](docs/integration-guide.md), [reference host](docs/reference-host.md)
- [Distribution](docs/distribution-guide.md), [compatibility](docs/compatibility.md), [release notes](docs/release-notes-v0.1.md)
- [Acceptance tracking](docs/acceptance-tracking.md), [implementation progress](docs/progress.md)
- [v0.2 integration guide](docs/v0.2-integration.md), [milestone acceptance](docs/v0.2-acceptance-tracking.md), [M0 contract review](docs/v0.2-m0-contract-review.md)

## License

MIT. See [LICENSE](LICENSE).

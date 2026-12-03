# TimelineKit

TimelineKit renders the conversation and activity history of a business record — comments, field changes, and activities — as an embeddable timeline. It is a small TypeScript SDK with two runtime packages: a headless core and a Web Component UI.

The host owns authentication, authorization, persistence, and paging cursors. TimelineKit renders the authorized projections it is given; the included Node/SQLite reference host is an evaluation example, not production infrastructure.

> **npm status:** not published. Both packages are `private: true`, version `0.0.0`, MIT, and are consumed from this repository or from local `pnpm pack` tarballs. Source: [github.com/TommyKammy/TimelineKit](https://github.com/TommyKammy/TimelineKit).

## Packages

- `@timelinekit/core` — JSON DTO types, limits, validators, display helpers, JSON Schema, plus the headless controller and submission state machine (`@timelinekit/core/controller`).
- `@timelinekit/element` — `<timeline-kit>`, `createTimeline`, standard renderers, plain composer, themes, and ja/en dictionaries.

## Features

- Headless controller with explicit refresh, opaque-cursor paging, filtering, retention limits, and a same-ID submission state machine.
- Embeddable UI with read-only views, native controls, a native-textarea composer, and custom renderers.
- Typed contracts with Draft 2020-12 JSON Schema and no third-party runtime dependencies.

## Requirements

- Node.js **>= 24** (verified on 26.13.0 and 24.22.2; macOS arm64).
- pnpm **10.34.9** (pinned in `packageManager`).

`core` and `core/controller` run in Node and browsers. `element` is browser-only and is not supported for Node import.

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

`hostProvider`, `hostScope`, `hostSessionKey`, and `render` are supplied by your host. See the [provider implementation guide](docs/provider-implementation-guide.md) and the [memory provider example](examples/memory-provider/README.md) for a non-persistent demo. For the Web Component, import `@timelinekit/element/define` once to register `<timeline-kit>`.

## Development

```sh
pnpm typecheck
pnpm test
pnpm verify      # build + typecheck + unit tests + Node smoke + package boundaries
pnpm verify:t4   # verify + tarball consumers + bundle check + integration tests
```

`pnpm test:browser` needs Playwright engines (`pnpm exec playwright install`) and owns port `127.0.0.1:4173`. `pnpm verify:consumers` installs only packed tarballs into an empty, offline consumer.

See the [CI guide](docs/ci.md) for GitHub Actions jobs and local reproduction.

## Bundle sizes

Cumulative production fixture totals (combined gzip of emitted JS/CSS), not installed tarball size. See [bundle measurements](docs/measurements/bundle.md) for reproduction conditions and artifact hashes:

| Fixture | Combined gzip | Budget | Result |
|---|---:|---:|---|
| A pure core | 6,135 B | 10 KiB | PASS (4,105 B under) |
| B core + controller | 15,604 B | 20 KiB | PASS (4,876 B under) |
| C element + plain composer | 35,379 B | 45 KiB | PASS (10,701 B under) |

`pnpm verify:bundles` compares gzip and Brotli bytes, so it needs the official nodejs.org Node 26.13.0 build; the measurement files record the zlib and Brotli versions it requires.

## Documentation (Japanese)

- [Public contracts](docs/contracts.md), [integration guide](docs/integration-guide.md), [reference host](docs/reference-host.md)
- [Distribution](docs/distribution-guide.md), [compatibility](docs/compatibility.md), [release notes](docs/release-notes-v0.1.md)
- [Acceptance tracking](docs/acceptance-tracking.md), [implementation progress](docs/progress.md)
- [v0.2 integration guide](docs/v0.2-integration.md), [milestone acceptance](docs/v0.2-acceptance-tracking.md), [M0 contract review](docs/v0.2-m0-contract-review.md)

## License

MIT. See [LICENSE](LICENSE).

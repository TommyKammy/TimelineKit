# Memory provider example

A read-only `TimelineProvider` backed by an in-process array. It is intended for demos and tests of `createTimelineController`, not for production use.

From the repository root:

```ts
import { createTimelineController } from '@timelinekit/core/controller';
import { createMemoryTimelineProvider } from './examples/memory-provider/index.ts';

const provider = createMemoryTimelineProvider({
  entries: authorizedProjections, // already authorized and validated by the caller
});

const controller = createTimelineController({
  provider,
  context: { scope, viewerKey: hostSessionKey },
  createSubmissionId: () => crypto.randomUUID(),
});

await controller.refresh();
```

## What it does not provide

- **Persistence:** all data is lost when the process exits.
- **Authorization:** entries are not filtered by `viewerKey`. Viewer-level ACLs belong to the host database or API.
- **Secure cursors:** cursors are in-memory offsets with no binding, TTL, tamper detection, or scan budget. Use opaque server-side cursors in production.
- **Posting:** only `list` is implemented, so the standard composer stays disabled. Use the [reference host](../host/README.md) for submit and status flows.
- **Acceptance evidence:** tests using this provider do not establish tenant isolation, atomic commits, or failure recovery.

See [docs/contracts.md](../../docs/contracts.md) and [docs/acceptance-tracking.md](../../docs/acceptance-tracking.md) (Japanese).

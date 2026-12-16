# Reference persistent host

A reference host built only on Node's built-in `node:sqlite` (`DatabaseSync`). It has no external runtime dependencies and runs its TypeScript sources directly with Node type stripping.

It is an evaluation implementation. Authentication, production authorization policy, availability, auditing, retention, and multi-process operation remain the adopter's responsibility.

- Public entry: [src/index.ts](src/index.ts)
- DDL: [schema.sql](schema.sql)
- T3 migration: [migrations/002-t3-host.sql](migrations/002-t3-host.sql)
- M1 migration: [migrations/003-v02-m1.sql](migrations/003-v02-m1.sql)
- M2 migration: [migrations/004-v02-rich.sql](migrations/004-v02-rich.sql)
- M3 migrations: [attachments](migrations/005-v02-attachments.sql) and [mentions](migrations/006-v02-mentions.sql)
- M4 migration: [edits](migrations/007-v02-edits.sql)
- M5 migration: [sync](migrations/008-v02-sync.sql)
- M6 migration: [search](migrations/009-v02-search.sql)
- Design and limits (Japanese): [../../docs/reference-host.md](../../docs/reference-host.md)

## Usage

```ts
// Run from the repository root; ./timeline.db is created here and gitignored.
import {
  createHttpTimelineProvider,
  createReferenceTimelineHost,
  createServer,
} from './examples/host/src/index.ts';

const host = createReferenceTimelineHost({ databasePath: './timeline.db' });
const session = host.createSession({
  viewer: {
    tenantId: 'tenant_a',
    viewerKey: 'user_1',
    actor: { kind: 'user', id: 'user_1', label: 'Agent A' },
  },
  access: {
    scopes: [
      {
        subject: { type: 'incident', id: 'INC-1' },
        read: ['participants'],
        comment: ['participants'],
        viewResults: true,
      },
    ],
  },
});

const server = await createServer({ host, port: 0 });
const httpProvider = createHttpTimelineProvider({
  baseUrl: server.url,
  sessionToken: session.token,
  csrfToken: session.csrfToken,
});

// Use session.provider in-process, or httpProvider from another Node client.
await server.close();
host.close();
```

## Browser use

Import **only** `src/http-provider.ts` in a browser. `src/index.ts` imports `node:sqlite` and `node:http` and is Node-only.

```ts
import { createHttpTimelineProvider } from './examples/host/src/http-provider.ts';

const provider = createHttpTimelineProvider({
  baseUrl: location.origin,
  csrfToken: hostCsrfToken,
  // No sessionToken: the browser sends the HttpOnly cookie with credentials:'include'.
});
```

The browser relies on a host-managed HttpOnly session cookie and a CSRF token. Timeline mutations require that cookie, an exact `Origin` match, and `x-timeline-csrf`. The reference host is same-origin only and returns no CORS headers. A complete example is [browser-client.ts](browser-client.ts).

Node and service clients pass `sessionToken` explicitly. When deployed behind TLS termination, set `cookieSecure: true`.

## Explicit v2 routes

For package selection, an authenticated opt-in example, lifecycle rules and current release gates, see the [v0.2 integration guide](../../docs/v0.2-integration.md).

The v2 reference routes are separate from the v1 provider and use the same authenticated session cookie. Build core before calling v2 command or result paths (`pnpm --filter @timelinekit/core build`); the host loads its compiled v2 validators lazily. V1 direct-Node use does not require this build. Trusted source-level tests may inject the real validators via `v2Validators`.

- `GET /api/v2/timeline?tenantId=…&subjectType=…&subjectId=…&limit=50` lists a v2 page. Pass its `nextCursor` as `cursor` to continue the same view. Cursor expiration returns a v2 `CURSOR_EXPIRED` error.
- `POST /api/v2/timeline/operations` accepts a closed v2 edit or delete command. It requires JSON, the session cookie, an allowed exact `Origin`, and `x-timeline-csrf`. A successful result carries the operation ID, target, write revision and projection version.
- `GET /api/v2/timeline/operations/:operationId?tenantId=…&subjectType=…&subjectId=…` looks up the authenticated subject's result under current disclosure and result permissions. Retry the identical command with the same operation ID after an unknown response; do not infer that an unknown result permits a different command.

Types and validators for these envelopes are exported from `@timelinekit/core/v2`. The list has an independent cursor and authorization version; ordinary edits and visible deletion markers do not rotate that version. The reference host permits an author to edit for 24 hours and delete their own visible comment. A trusted host can explicitly grant `administerComments` on a scope to allow deletion of another author's visible comment with a reason. Display names and request headers do not grant authority. This is a reference policy, not a production identity or authorization service.

For rich input, `GET /api/v2/timeline/rich-capabilities` accepts the same scope query and reports the access version plus readable and writable codecs per audience. `POST /api/v2/timeline/rich-comments` accepts a v2 rich submission with the same cookie, origin, and CSRF requirements. `GET /api/v2/timeline/rich-submissions/:submissionId` is a scoped shared-format status lookup: it can reconcile either a plain or rich submission, subject to current disclosure permissions. Submission IDs share the v1 tenant/subject namespace; changing format under an existing ID is a conflict. The browser-safe [rich HTTP client](src/rich-http-client.ts) binds a scope and exposes `capabilities`, `submit`, and `lookup` methods. Hosts must clear editors and drafts when an access change or denial is detected; this example does not provide live revocation notifications.

### Attachments and mentions

M3 is opt-in: supply both `attachmentStorage` and `attachmentScanner` to `createReferenceTimelineHost`. The included `createPrivateFileStorage(directory)` requires a private existing POSIX directory and uses exclusive private file handles, fsync and fenced unlink. The injected scanner must inspect the exact bytes and digest it receives and stop work when its `AbortSignal` is aborted. The host rejects a scan after 30 seconds and releases its upload slot on timeout or cancellation. A result arriving after abort cannot make the upload ready. Supply a production scanner when deploying this host. A storage adapter must satisfy the documented acquisition/fencing contract. The host runs bounded cleanup at startup and every minute while open; operators own reliable process availability and production storage lifecycle.

`GET /api/v2/timeline/attachment-capabilities` reports `available` and the current access version. Availability only indicates host configuration: combine it with current per-audience `readable` and `writable` rights from rich capabilities, compare access versions, and treat authorization as server-controlled. The host rechecks permissions for every request.

`POST /api/v2/timeline/uploads` creates an upload; `PUT`, `GET` and `DELETE /api/v2/timeline/uploads/:id` transfer bytes, check state and cancel using the scope and audience query. `GET /api/v2/timeline/mention-candidates` returns eligible candidates. Provision the local mention directory only through the trusted host method `provisionMentionUser`.

Sending an annotated comment requires `POST /api/v2/timeline/attachment-reservations` and then `POST /api/v2/timeline/attachment-comments` with the same immutable submission. The first call durably records pending identity and holds verified uploads; a lost response can be retried with the same ID and exact snapshot. A pending submission can resume with the same snapshot. The 15-minute lease expires to a permanent `expired` result before releasing holds. A request that never reached the server cannot hold uploads. `GET /api/v2/timeline/attachment-submissions/:id` checks status. `GET /api/v2/timeline/attachment-projections/:entryId` reads authorized annotations, and `GET /api/v2/timeline/attachments/:id` downloads only after current access and content digest checks. Unsafe requests require same-origin and CSRF checks. Displayed file names, IDs, and earlier capabilities are not authorization credentials.

### Editing and deletion

`GET /api/v2/timeline/edit-projections/:entryId` returns the current authorized editing projection, including the monotonic `projectionVersion`, `editedAt`, current-format capability, and whether an administrator must give a deletion reason. A readback with a later projection version can contain a subsequent save. Treat the opaque `writeRevision` as an equality token. Unknown structured formats are read-only plain fallbacks. `POST /api/v2/timeline/edit-reservations` followed by `POST /api/v2/timeline/edit-commands` uses the same immutable command and operation ID; both edit and delete follow this path. The existing operation-status route is read-only. A pending command can resume with its original snapshot; its 15-minute lease expires to a spent ID before releasing upload holds. The host rechecks access and revision at commit. Deleting a comment through an edit command, the base v2 command, or the trusted `redactEntry({ mode: "deleted" })` method detaches its files and queues fenced cleanup in the same transaction. Redaction blocks file access while retaining its stored references. Recipient handoff checks that the current annotation still mentions the recipient. Reference-host audit records are pruned after 90 days without deleting operation receipts or outbox entries.

### Live synchronization

`GET /api/v2/timeline/sync-snapshot` captures a page and opaque checkpoint together. Continue paging via `GET /api/v2/timeline/sync-page` with the returned cursor; both envelopes carry authorized editing companions. Connect `GET /api/v2/timeline/sync-stream` with the last **applied** checkpoint and the same scope query. The authenticated SSE stream sends bounded `delta` events, payload-free `reset` events, and 15-second heartbeat comments. It rechecks access when publishing; it cannot retract bytes already in transit. Clients must apply a frame before adopting its `next` checkpoint, reconnect from the last applied checkpoint, and reload a snapshot on reset. Browser requests must be same-origin. The host limits streams, waits for backpressure with a deadline, and retains an identifier-only journal rather than historic bodies.

Checkpoint tokens have a rolling maximum age of 24 hours; journal retention and per-viewer/scope or global token ceilings are separate limits. Under sustained activity or multiple tabs, an older token can expire or be retired sooner, requiring a new snapshot. V2 page cursors still have their own shorter lifetime. No hidden-only activity is sent or advances a visible checkpoint.

### Search

`POST /api/v2/timeline/search` accepts a closed `SearchRequest` JSON body, authenticated same-origin cookie and CSRF token. Queries and cursors stay out of URLs and reference-host request logs. Results contain only authorized snippets and opaque continuation, never internal registration positions. A stale result series returns `restart`; an index being built or incompatible with the current runtime returns `unavailable`. A worker deadline returns HTTP 504 with the closed v2 `UNAVAILABLE` error envelope; clients may present it as a timeout. Requests are limited to one active search per viewer, five starts per second and twenty active workers per process. A disconnected request kills its read worker; slots remain occupied until the child exits.

Persistent SQLite files use a killable read-only worker; `:memory:` search is unavailable. The host performs a bounded yielding index backfill and gates a readable partition while relevant writes are dirty. The Unicode and ICU versions are part of the on-disk normalizer key, so supported Node installations with different Unicode data must not silently share a search index. Follow the [search maintenance and rebuild note](../../docs/migrations/V02-M6-search.md) when switching runtimes. The reference implementation does not index attachment bytes.

### Conversations

`GET /api/v2/timeline/conversation-snapshot`, `conversation-page`, and `conversation-stream` negotiate a main or thread surface. Thread requests include `rootId` and `audience`. A main or thread snapshot may include an authorized `anchorId` to open an older visible entry in that surface. Main-timeline anchors also accept visible activity and change entries. After authorizing the surface, an absent, hidden, deleted or mismatched target returns the same HTTP 404 response. The client reports `unavailable` and keeps the current view. A lost session or surface permission still returns HTTP 401 or 403 and clears the view. Recent page cursors can be retried within the same authorized view. Each paging series retains up to 32 cursors, subject to the existing expiry and viewer quotas. The thread has its own access version and checkpoint. Main views contain only roots and authorized reply counts; opened threads contain replies. Stream events use the same applied-checkpoint and reset rules as compact synchronization. There are at most four conversation streams per session and eight per viewer, within the shared 100-stream process limit.

`POST /api/v2/timeline/reply-reservations` and `POST /api/v2/timeline/replies` take the same frozen reply submission; `GET /api/v2/timeline/reply-submissions/:id` checks its result. Plain or rich replies without files do not require attachment storage. A deleted root retains its authorized thread but cannot accept new replies; a restricted root hides its descendants. Reply counts include visible deletion or restriction placeholders. `POST /api/v2/timeline/reaction-commands` explicitly sets or clears a reaction, with `GET /api/v2/timeline/reaction-operations/:id` for recovery. Aggregates include committed reactions on a currently disclosed target; a viewer's later access loss does not remove their earlier reaction.

`POST /api/v2/timeline/read-markers` issues an opaque viewer- and surface-bound marker, and `POST /api/v2/timeline/read-commands` advances explicit read progress monotonically. `GET /api/v2/timeline/read-operations/:id` recovers a result. Marker issuance does not mark anything read. A main-timeline command advances the positions of the audiences visible to the viewer at commit. A thread advances only its own position. Markers expire after 24 hours; the host reuses a current marker for the same target and limits outstanding markers to 1,000 per viewer and scope and 100,000 globally. Read journal events are private to their owner. All conversation GETs require same-origin browser context; writes require the authenticated session and CSRF token.

## Security and limits

- Sessions are held in memory; a restart requires re-login. ACLs, entries, submissions, and cursors remain in SQLite.
- Single process and single writer. Concurrent writers and horizontal scaling are out of scope.
- Notifications are written to `timeline_outbox` in the same transaction; there is no delivery worker or push channel.
- Redaction clears content while retaining a restricted placeholder; field-level masking and existence-hiding deletion are not implemented.
- Source events are ingested from trusted host code via `ingestSourceEvent`; there is no HTTP ingest route.
- Demo login is loopback-only and is not production authentication.
- Request and response DTOs are closed; payload `actor` fields and extra properties are rejected. `X-Actor`-style headers are never trusted for authentication.

## Tests

```sh
pnpm vitest run test/host*.test.ts test/reference-host-schema.test.ts
pnpm exec tsc -p examples/host/tsconfig.json
pnpm verify
```

## Schema

`test/reference-host-schema.test.ts` runs the G0 [schema.sql](schema.sql) unchanged. Startup upgrades supported existing databases transactionally through the T3 and v0.2 migrations to database `user_version` 11; the v1 entry wire discriminator remains 1. See the [migration and rollback note](../../docs/migrations/V02-M1-host-sqlite.md), especially the warning not to open an upgraded database with the old host binary.

The browser-bundler example `createConversationHttpClient` in `src/conversation-http-client.ts` implements the optional conversation view transport for one scope and access version. It keeps main and thread streams independent, binds each thread to the access version in its own authorized snapshot, uses the reducer's last applied checkpoint, and cancels retained readers when cleared. Supply the authenticated session's CSRF token and call `clear()` on access loss or view destruction. Reaction and read commands are atomic and idempotent; their status lookups only read. Reply submission reserves and commits the same immutable envelope, and a pending or uncertain result requires explicit continuation with that envelope. Search anchors are passed to the thread snapshot request and are reauthorized by the host. These reference endpoints require the same current authorization as every other timeline operation.

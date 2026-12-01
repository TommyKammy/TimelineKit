# Reference persistent host

A reference host built only on Node's built-in `node:sqlite` (`DatabaseSync`). It has no external runtime dependencies and runs its TypeScript sources directly with Node type stripping.

It is an evaluation implementation. Authentication, production authorization policy, availability, auditing, retention, and multi-process operation remain the adopter's responsibility.

- Public entry: [src/index.ts](src/index.ts)
- DDL: [schema.sql](schema.sql)
- T3 migration: [migrations/002-t3-host.sql](migrations/002-t3-host.sql)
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

`test/reference-host-schema.test.ts` runs the G0 [schema.sql](schema.sql) unchanged. The T3 migration adds `timeline_acl` and `timeline_outbox`, sets `user_version` to 2, and is applied at startup. The reference host expects a new database.

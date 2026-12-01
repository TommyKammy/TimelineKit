# Integration example

An end-to-end, same-origin example that connects the element and plain composer to the reference SQLite host over HTTP. It shows an ITSM incident and a purchase request, with agent and requester roles.

This is a reference implementation. It does not provide production authentication, authorization, availability, auditing, or retention.

## Run

```sh
pnpm install
pnpm build
pnpm demo:integration
# http://127.0.0.1:4183/apps/integration/?env=dev
```

Use an explicit database with `node apps/integration/server.ts --db /absolute/path/integration.db`.

## Verify

```sh
pnpm test:integration      # three engines; starts and stops its own web server
pnpm typecheck:integration
pnpm verify:integration
```

`pnpm demo:integration` and `pnpm test:integration` both bind the strict port `127.0.0.1:4183`; run them one at a time. Backend hosts and the control server use port 0 and per-run temporary state.

## Layout

```text
apps/integration/
  server.ts       dev/test server: Vite, proxy, control, cleanup
  src/env.ts      per-environment SQLite host, SSE, trusted control actions
  src/proxy.ts    same-origin /env/<id> bridge
  src/control.ts  loopback control server with bearer token
  main.ts         browser page
```

## Boundaries

- The reference host authorizes list, submit, and status lookups. Unauthorized viewers do not receive internal notes.
- Demo login is loopback-only and explicit opt-in. It is not production authentication.
- The app assumes one origin; no CORS headers are returned.
- Unsafe changes are limited to the trusted test/dev control server, which uses a separate loopback port and token.

See the [integration guide](../../docs/integration-guide.md), [provider implementation guide](../../docs/provider-implementation-guide.md), and [reference host](../../docs/reference-host.md) (Japanese).

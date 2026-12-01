# JSON Schema

Wire contracts shipped by `@timelinekit/core`. They target Draft 2020-12 and are compiled in Ajv strict mode by the repository tests.

| File | `$id` | Content |
|---|---|---|
| [entry.schema.json](entry.schema.json) | `urn:timelinekit:schema:entry:v1` | One Entry; visible and restricted variants |
| [page.schema.json](page.schema.json) | `urn:timelinekit:schema:page:v1` | One Page; up to 100 entries, opaque cursor, capabilities |
| [submission-status.schema.json](submission-status.schema.json) | `urn:timelinekit:schema:submission-status:v1` | Five submission states and receipt |

## Structure rules

- Closed objects: `additionalProperties: false` and `unevaluatedProperties: false`, so unknown properties are rejected rather than dropped.
- `family` and `content.kind` must agree for visible entries.
- Restricted entries cannot carry `content`; redacted and deleted rows keep no body text.
- Timestamps require `format: date-time` plus a strict `...Z` pattern with seconds or one to three fractional digits.
- Recursive `structured.data` values reject `__proto__`, `prototype`, and `constructor` through `propertyNames`.
- `schemaVersion` is fixed at `1`; other versions are validation errors.
- `summary` and `actor.label` are non-empty; `changes` has at least one item; `formatVersion` is a non-negative safe integer.
- `nextCursor` is `null` or a non-empty string. `maxLength: 8192` is a **character** bound, not a UTF-8 byte guarantee.
- `rejected.message` has a 1–4096 character structural bound. The 4 KiB UTF-8 limit and fixed fallback messages are applied by the runtime.

Limits mirror `LIMITS` in `@timelinekit/core` and are kept in sync by tests.

## Runtime responsibilities

The schemas describe one Entry, Page, or SubmissionStatus on the wire. They do not authorize requests, and they do not enforce UTF-8 byte limits. Those checks belong to later layers:

| Layer | Checks |
|---|---|
| `validateTimelineEntry` / `validateTimelinePage` / `validateSubmissionStatus` | UTF-8 byte limits, JSON element and nesting limits, scope and `viewId` consistency, in-page duplicate ID / `projectionVersion` canonical comparison and dedupe. The 1 MiB page limit includes duplicate rows and the envelope before dedupe. |
| Controller | Cursor repetition and lack of forward progress, session / access / list generations, cross-page series and projection integrity, retention caps, empty-page auto-follow limit. |
| Host | Authorized set (ACL in the SQL `WHERE` clause), registration order, opaque cursor creation and binding, TTL, scan budget, redaction, and internal source dedupe. |

JSON Schema `maxLength` counts characters (Unicode code points), so a non-ASCII string within the character limit can still exceed the corresponding byte limit. Runtime validators enforce the byte budget. The host owns authentication, authorization, and cursor secrecy; a valid schema payload is not an authorization decision.

## Validation

In this repository, `pnpm test` compiles every schema with Ajv in strict mode and checks the fixture manifest. Ajv and `ajv-formats` are devDependencies, not runtime dependencies.

Full contract index (Japanese): <https://github.com/TommyKammy/TimelineKit/blob/main/docs/contracts.md>

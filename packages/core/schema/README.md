# JSON Schema

Wire contracts shipped by `@timelinekit/core`. They target Draft 2020-12 and are compiled in Ajv strict mode by the repository tests.

| File | `$id` | Content |
|---|---|---|
| [entry.schema.json](entry.schema.json) | `urn:timelinekit:schema:entry:v1` | One Entry; visible and restricted variants |
| [page.schema.json](page.schema.json) | `urn:timelinekit:schema:page:v1` | One Page; up to 100 entries, opaque cursor, capabilities |
| [submission-status.schema.json](submission-status.schema.json) | `urn:timelinekit:schema:submission-status:v1` | Five submission states and receipt |
| [v2.schema.json](v2.schema.json) | `urn:timelinekit:schema:v2:m1` | M1 commands, lookup, result, request errors, and page |
| [v2-rich.schema.json](v2-rich.schema.json) | `urn:timelinekit:schema:v2:rich:m2` | Optional rich data, posting, lookup, status and capabilities |
| [v2-attachments.schema.json](v2-attachments.schema.json) | `urn:timelinekit:schema:v2:attachments:m3` | Upload, attachment and mention contracts |
| [v2-edits.schema.json](v2-edits.schema.json) | `urn:timelinekit:schema:v2:edits:m4` | Opt-in update commands and edit projections |
| [v2-sync.schema.json](v2-sync.schema.json) | `urn:timelinekit:schema:v2:sync:m5` | Fixed snapshot pages, deltas and generic resets |
| [v2-search.schema.json](v2-search.schema.json) | `urn:timelinekit:schema:v2:search:m6` | Authorized search request, results and restart states |

## Structure rules

- Closed objects: `additionalProperties: false` and `unevaluatedProperties: false`, so unknown properties are rejected rather than dropped.
- `family` and `content.kind` must agree for visible entries.
- Restricted entries cannot carry `content`; redacted and deleted rows keep no body text.
- Timestamps require `format: date-time` plus a strict `...Z` pattern with seconds or one to three fractional digits.
- Recursive `structured.data` values reject `__proto__`, `prototype`, and `constructor` through `propertyNames`.
- v1 Entry and submission DTOs require `schemaVersion: 1`; v2 envelopes require `schemaVersion: 2`.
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

The separate `@timelinekit/core/v2` entry exposes the M1 contracts and validators. M1 pages deliberately wrap existing v1 projections; richer projections, interactions and synchronization are later extensions. Write revisions, access versions and display projection versions have different purposes. Capabilities are presentation hints, never authorization. A v2 page rejects repeated entry IDs rather than applying the v1 page deduplication policy; callers should reset and refetch an inconsistent page. Its runtime validator additionally checks nested entry scope, total envelope bytes, and capability/revision consistency. Schema validation alone cannot enforce the cross-object scope relationship or byte limits.

`@timelinekit/core/v2/rich` is independent of both v1 and the M1 update-command entry. Codec `timelinekit.richtext` version 1 has paragraph and bullet-list blocks, text runs with unique bold, italic, and HTTPS link marks, and explicit breaks. `normalizeRichData` orders marks, serializes links with the standard URL algorithm, derives plain text by joining blocks, list items, and breaks with LF, and returns an immutable snapshot. It rejects credentials, raw controls, backslashes, encoded controls, malformed percent escapes and non-HTTPS links. A submitted body must already match this canonical representation and derived plain text; JSON Schema alone cannot verify canonicalization, derived text or UTF-8 limits. Data is limited to 32 KiB, plain text to 16 KiB, and the complete input snapshot to the existing 64 KiB entry ceiling; structural node and nesting budgets also apply. These are wire validations, not authorization or a replacement for a safe renderer.

Rich creation uses `submissionId` and the existing new-comment terminal status model, not M1 operation IDs. `richFingerprintInput` emits canonical scope, audience and body without the ID; the host binds it to its authenticated tenant and principal and must retain consistent identity rules across plain and rich submissions. Read/write codec capabilities are separate per audience and carry an opaque access version from the same authorized context. Unknown codec or format versions produce only a plain-text fallback through `readRichDisplay`; malformed data for the known version is rejected instead of downgraded. Dropping adapter-managed state when an access change is detected does not provide remote revocation while disconnected.

`@timelinekit/core/v2/attachments` adds separate upload and annotation DTOs without changing the rich codec. An upload progresses through `awaiting_upload`, `scanning`, and `ready` or a terminal failure/cancellation/expiry; `ready` metadata is a host assertion and remains subject to reauthorization at commit. Submissions contain upload references and minimal metadata, never bytes, base64 or URLs. A plain empty body is allowed only with at least one attachment. The runtime validates at most five files, 10 MiB each and 25 MiB total, and restricts MIME types to PDF, PNG, JPEG and plain text; the host must inspect actual bytes, storage state and scanner result, and derive or verify metadata before saving or returning it. Upload and attachment IDs are locators, never credentials; every lookup, cancellation, commit and download requires current scope and audience authorization. A separate read projection carries committed attachment IDs and text annotations; this initial projection supports plain and the known rich codec, while unknown codec fallback remains a separate M2 read path.

Mentions use stable user IDs and half-open Unicode code-point offsets into the exact canonical plain text. Ranges are sorted, non-overlapping and must equal `@` followed by the supplied label. The host rechecks the target's current scope and audience access and current directory label; a rename requires reselection rather than rewriting the submitted text or offsets. Candidate responses carry an access version and at most 20 unique IDs; equal labels are permitted. These validators cannot establish authorization: host tests must exercise access in both directions between internal and participants audiences, including lookup, submission, projection and download. The fingerprint input includes scope, audience, body, attachment references and mention annotations; the host binds it to the authenticated actor and shared submission-ID ledger.

`@timelinekit/core/v2/edits` is a separate closed M4 command and projection; it leaves M1 commands and results unchanged. A command binds operation ID, target, expected write revision and immutable audience to an edit snapshot or delete request. Edit references distinguish attachments already belonging to this entry from newly uploaded files. The host must authorize the current target, verify that retained references belong to that same entry, inspect and reserve new uploads, rederive metadata, and reject any duplicates after resolving IDs. `editFingerprintInput` excludes only the operation ID; the authenticated actor and operation ID are bound by the host ledger. It does not authorize a command.

Visible edit projections carry the current audience, write revision and nullable UTC `editedAt`; registration order and original recorded time are not changed. An enabled edit capability advertises exactly the current supported format; a disabled one advertises none. Unknown codec data is represented only by an explicit unsupported-format plain-text fallback and is never editable. Deleted and redacted projections contain no body, references, edited timestamp or write revision. Runtime validation also enforces UTF-8 limits, attachment totals, unique references, annotation positions and capability consistency that cannot all be expressed in JSON Schema. Host-side current authorization and revision checks remain mandatory.

`@timelinekit/core/v2/sync` is a transport-neutral M5 reducer. A snapshot pairs a fixed V2 page and opaque checkpoint with authorized edit-projection companions; continuation pages carry their own paired companions. Delta upserts distinguish fixed-snapshot members from new entries and may carry a matching companion. Missing or restricted companions and removes clear old metadata. Baseline order remains fixed; new entries are buffered in first-seen registration order, oldest to newest. Tokens are compared only for equality. Duplicate history stores bounded SHA-256 digests rather than old frame bodies; stale or unverifiable frames require reset. Older async responses carry a caller-owned generation and requested page cursor so they cannot advance a newer context. Access-change reset contains no private ID or count and discards all managed state. Callers must independently discard drafts, editors and upload references on revocation, and issue a new generation for each context/reset. The host is responsible for authorization, atomic snapshots, checkpoint binding, feed ordering, retention and avoiding empty progress events for invisible-only changes. M7 thread, reaction and read-state events require a separate future contract.

`@timelinekit/core/v2/search` supplies literal normalization, candidate terms, exact text matching and plain-text snippets; it does not authorize or query storage. Queries are NFKC-normalized, lowercased and split on whitespace into AND terms, with raw and normalized input limited to 80 Unicode code points and 320 UTF-8 bytes. Japanese runs require at least two code points. A mixed token containing Japanese characters followed by `approval` must occur contiguously and respect Latin word boundaries, so it does not match the same characters followed by `approvals`; it is not rewritten as two independent terms. Candidate bigrams and Latin/number/mark word runs may narrow candidates only when present; no usable terms requires a bounded host scan. Exact matching must run again against the current authorized projection, not stale index contents.

Snippets contain plain text and sorted, non-overlapping half-open Unicode code-point ranges into that text. The matcher maps normalization expansions and composed graphemes to original text; if the mapping cannot be proven, it emits no highlights. Callers render text nodes and marks rather than interpreting the text as HTML. Results disclose at most 30 authorized entries and carry their projection versions, no total counts or internal ordering positions. Opaque cursors must be bound server-side to viewer, scope, access context, normalized query and search/index series; stale data must trigger restart or temporary unavailability rather than return old snippets.

## Validation

In this repository, `pnpm test` compiles every schema with Ajv in strict mode and checks the fixture manifest. Ajv and `ajv-formats` are devDependencies, not runtime dependencies.

Full contract index (Japanese): <https://github.com/TommyKammy/TimelineKit/blob/main/docs/contracts.md>

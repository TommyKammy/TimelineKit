# Optional Nobita adapter

Install matching @timelinekit/core, @nobita/core@0.1.0, @nobita/element@0.1.0, and this package explicitly. Nobita is pinned for this integration to source commit d8ea07e97ce31a320ef426c399196e0fe53af403. For unpublished local packages, build and pack both Nobita packages from that checkout, then install those tarballs with the adapter and core tarballs. pnpm consumers need an override for @nobita/core pointing at its tarball because the element tarball declares version 0.1.0. Plain TimelineKit does not depend on Nobita.

Both composers use the public `@nobita/element/lite` factory. Use the pinned revision above even if an older checkout reports the same version. Keep the core and element tarballs together. The lite entry does not register `<nobita-editor>`. If your host also uses that tag, explicitly `import '@nobita/element'` in the feature that needs it. Loading the standard entry alongside TimelineKit can bring the table and database UI into that feature's initial bundle.

Mount into a host-owned composer slot with mountNobitaComposer(element, {onSend}). Negotiate readable/writable codecs per audience before offering rich composition. Connect onSend to a createRichSubmissionCoordinator instance whose transport binds the authenticated scope. The coordinator fixes the submission ID, audience, and immutable body across unknown/pending retries and lookups. An expired result requires manual reconciliation; it cannot be reset to start another submission. The host shows result and retry controls.

One composer and coordinator belong to one viewer, scope, audience, and access generation. On any change or access loss, synchronously call both destroy methods, remove the old UI, and create fresh instances only after authorization. Retained public handles cannot recover editor data; callbacks from outstanding requests are ignored after destruction. Previously handed-off snapshots and transport-owned data are outside this guarantee. Nobita's underlying editor is private and must not be exposed to the host.

The editor body participates in sequential keyboard focus; Tab and Shift+Tab use the browser’s normal traversal to leave it. On macOS WebKit, Alt+Tab and Alt+Shift+Tab may be needed to include buttons according to the browser keyboard-navigation preference. Nobita resolves native selections across the shadow root. TimelineKit manages Tab traversal and guards submission while the user composes text. The explicit Send button never submits on Enter and is suppressed during composition. Unsupported blocks or marks make snapshot fail; paste inserts literal plain text and drops are blocked. renderRichBody validates known AST data and constructs DOM nodes; unknown or invalid formats display plain text only. The [v0.2 acceptance record](../../docs/v0.2-acceptance-tracking.md) includes the macOS Japanese IME result and the non-blocking VoiceOver follow-up.

## Display first and load the editor on demand

The `/viewer` entry exports `mountConversationView`, `mountEditView`, the safe rich renderer and attachment rendering/download functions. It has no runtime import of Nobita. The existing `/conversation`, `/edits`, `/attachments` and root entries keep their synchronous behavior. The `/sync` display path also avoids importing the editor. Use named imports so the bundler can remove unused features.

```ts
import { mountConversationView, mountEditView, type EditorLoader } from '@timelinekit/nobita-adapter/viewer';

const loadEditor: EditorLoader = () => import('@timelinekit/nobita-adapter/attachments');
const view = mountConversationView(threadHost, { ...conversationOptions, loadEditor });
const edit = mountEditView(rowHost, { ...editOptions, loadEditor });
```

Omit `loadEditor` to suppress the editor launch controls. Other operations such as deletion, reactions and marking read remain subject to the existing capabilities. Enforce authorization in the host. Opening a thread alone does not start a deferred editor. Use the same loader function across views for one pending load and a shared successful result. A rejected promise is evicted. The host can supply its own retry or asset-version strategy if a browser caches a failed module URL. Localize the loading and failure text with `labels.editorLoading` and `labels.editorRetry`.

Keep the same lifecycle as the synchronous views. On a viewer, scope or target change destroy each handle immediately. On an access change call `updateAccessVersion` on each handle. A late load cannot mount into a destroyed or revoked view. The optional peers still need to be available at build time for this editing example.

Enable ESM code splitting and serve all generated files with the correct JS MIME type under the host CSP. Publish the nested table and database files too. Ordinary replies and edits do not request them. A single-file build can inline a dynamic import. The browser checks exercise constructed stylesheets under `style-src 'self'` with Trusted Types enforced in Chromium. For the reference packed production build, add the exported `optionalBrowserCss` plugin from `scripts/optional-browser-css.mjs` to the esbuild plugins list for both plain and full bundles. It minifies the two known static stylesheets and replaces repeated tokens in large sheets with a dictionary. The editor reconstructs the stylesheet once when its module loads. Run `pnpm build:optional-browser -- <input> <output>` for each emitted JS file, preserving relative file names between the input and output directories. The CLI uses Terser, then keeps the Oxc result when it is smaller with default gzip. For self-contained ESM it also tries sharing repeated property names as string constants and keeps the change only if gzip shrinks. Public keys stay unchanged. See the [M5-3 comparison](../../docs/measurements/v0.3-m5-3.md). See the [M5-2 comparison and migration notes](../../docs/measurements/v0.3-m5-2.md).

To generate precompressed assets, run `pnpm build:optional-browser -- --precompress <input> <output>` on each bundled JS file. This writes the optimized ESM file and its `.gz` (gzip level 9) and `.br` (Brotli) variants. Publish the matching files together from a fresh build directory. Keep import URLs unchanged and serve the JS MIME type. Choose a supported encoding from `Accept-Encoding`, set `Content-Encoding: br` or `Content-Encoding: gzip` for that representation and send `Vary: Accept-Encoding`. Keep the uncompressed file for identity requests. Disable double compression and use distinct validators for the representations. These assets trade build time and storage for smaller responses. The [M5-1 measurements](../../docs/measurements/v0.3-m5-1.md) retain the original default gzip budgets.

## Local build and checks

The adapter lives outside the workspace so a plain workspace install never resolves Nobita. With an existing clean checkout at the pinned SHA, set NOBITA_DIR to its absolute path. Build the Nobita core and element packages in that checkout, and build TimelineKit core and element. For a local source build, create ignored development links under adapters/nobita/node_modules: @nobita/core and @nobita/element point to the matching checkout packages, and @timelinekit/core points to this workspace's packages/core. Then run:

    pnpm exec tsc -p adapters/nobita/tsconfig.json
    NOBITA_DIR=/absolute/path/to/Nobita node adapters/nobita/test/packed.mjs
    NOBITA_DIR=/absolute/path/to/Nobita node adapters/nobita/test/http-browser.mjs

The packed check verifies the pinned HEAD and a clean Nobita core/element tree, rebuilds those packages, packs and installs all five packages into an isolated temporary consumer, and exercises Chromium. The HTTP check uses an isolated temporary SQLite database and loopback server, the real browser client, and an HttpOnly test session. Both checks require the pinned checkout's installed dependencies and a Playwright Chromium installation. The packed check compares a minified TimelineKit element bundle with the same bundle plus the real packed adapter, using Node's default gzip compression; it is not the canonical fixture C budget.

The managed composer exposes `updateAccessVersion` for each authorized capability refresh. Invoke it immediately with the returned version; a mismatch revokes editor and coordinator together. FORBIDDEN and UNAUTHENTICATED transport errors also revoke them. No automatic remote revocation is implied while disconnected. The managed UI accepts optional `labels` for status, lookup, and retry text. It freezes edits during pending or unknown outcomes, resets the editor and undo history after success, and retains rejected drafts for correction. Treat expired outcomes as requiring host reconciliation.

## Attachments and mentions (optional M3 entry)

Import `mountAttachmentComposer` and `mountAttachmentDownloads` from `@timelinekit/nobita-adapter/attachments`; the existing package root remains the M2-only entry. Supply a scope- and audience-bound `AttachmentComposerTransport`, authorized capability and access version. Use a fresh composer for each viewer, scope, audience, and access generation. Call `updateAccessVersion` on capability refresh and destroy both composer and download view on navigation or revocation. The host enforces authorization and validates bytes, references, and recipients at commit and download; client MIME checks and candidate lists are not authorization.

The file selector enforces five files, 10 MiB per file, and 25 MiB total. Progress uses labelled native progress elements, followed by scan status; after 20 automatic checks the user can check again. Remove aborts the browser request and asks the host to cancel any allocated upload; an aborted request alone does not prove server cancellation. Pending and unknown submissions freeze the entire draft. Retry first checks the result; if a durable reservation is pending, Continue explicitly repeats reserve and commit with the same frozen submission. Expired results require reconciliation. A successful submission clears the editor and undo history; rejection preserves the draft.

Inline @ uses Nobita's candidate picker and stores stable IDs as separately validated Unicode code-point annotations. Editing a mention removes its notification annotation if the marked text no longer matches. The labelled Mention control is an alternative keyboard-accessible picker; when labels match, it displays authorized IDs as disambiguators while inserting the original label. The pinned upstream inline popup shows duplicate labels without disambiguators. In a Playwright WebKit probe, typing @ after blurring and refocusing an editor with existing text returned authorized candidates but did not show the native popup, both with and without a conversation refresh; the labelled Mention picker remained usable and inserted the selected identity. The ordinary initial inline @ flow passed. This WebKit result is browser automation evidence. The [v0.2 acceptance record](../../docs/v0.2-acceptance-tracking.md) records the separate native Chrome IME result.

Run `node adapters/nobita/test/m3-browser.mjs` after building the adapter and its pinned dependencies. It covers the combined mock-transport flow, attachment-only send, limits, safe candidate races, same-ID continuation, and focus under progress. This check does not replace the actual HTTP integration test or a production malware scanner.

## Editing and deletion (optional M4 entry)

Import `mountEditView` from `@timelinekit/nobita-adapter/edits` and mount it inside the host-owned timeline item. Provide a validated current edit projection, a scope-bound edit transport, a matching M3 attachment transport, and an operation-ID generator. The host retains item ordering and recorded timestamps; the view shows an edited timestamp supplied by the projection. The host must refresh capabilities and call `updateAccessVersion`, then destroy and remount on viewer, scope, or access changes.

Only the exact advertised current format can be edited. Unknown formats display their plain fallback and may still be deleted if authorized. Revision conflicts preserve the frozen draft and compare it with the current body; re-edit explicitly reconciles file changes and uses the latest revision. A pending reservation requires Continue, and an unknown result is checked before any retry. Deletion uses a native confirmation dialog, prompts for a reason only when the host requires one, and clears the old body as soon as a valid commit receipt arrives. The host can supply `onRemoved` to move focus to a surviving timeline item; otherwise focus moves to the local tombstone.

`node adapters/nobita/test/m4-browser.mjs` covers the isolated UI and `TIMELINE_BROWSER=chromium|firefox|webkit node adapters/nobita/test/m4-http-browser.mjs` exercises the reference HTTP host. The packed-consumer check also bundles and runs the `/edits` entry independently of the root and `/attachments` entries. The [v0.2 acceptance record](../../docs/v0.2-acceptance-tracking.md) documents the scope of the native checks.

## Live sync (optional M5 entry)

Import `mountSyncView` from `@timelinekit/nobita-adapter/sync` and supply a same-scope `SyncTransport`. The view preserves the fixed page order, applies accepted deltas to existing rows, and keeps new entries in a separate buffer until the user selects Show new content. Its callback acknowledges only the reducer-adopted checkpoint; duplicate frames retain the current checkpoint. Transport failure has bounded reconnects and an explicit manual Refresh path.

Register host-owned editors and drafts with `registerSensitive(handle, entryId?)`. The optional entry ID binds a handle to a particular row, so a tombstone or removal destroys it. Access loss destroys all registered handles and clears the view; a gap, expired cursor, or invalid protocol frame conservatively clears them before resnapshot because continued disclosure is not yet established. The host must also destroy the whole view when viewer or scope changes. Hidden tabs cancel transport and resume from the last applied checkpoint; an interrupted snapshot is restarted when visible.

`node adapters/nobita/test/m5-browser.mjs` exercises the reducer/view lifecycle with a controlled transport. `TIMELINE_BROWSER=chromium|firefox|webkit node adapters/nobita/test/m5-http-browser.mjs` uses two browser sessions and a temporary loopback host for SSE add, edit, delete, reconnect, and access loss. These checks cover M5 baseline sync. See the [v0.2 acceptance record](../../docs/v0.2-acceptance-tracking.md) for M7 interactions and native checks.

## Authorized search (optional M6 entry)

Import `mountSearchView` and `createSearchHttpTransport` from `@timelinekit/nobita-adapter/search`. Bind them to the authenticated scope and current access version; supply the host CSRF token and either the existing `onNavigate` callback or a `navigation` handle. Search is submitted explicitly. The same-origin transport sends the query in a JSON POST body and validates bounded responses; it never places the query in a URL. Result highlights are constructed from validated code-point ranges using text nodes, and a reply hit passes both entry and parent IDs to navigation.

For v0.3, pass `navigation: view` to enable previous, next and back to results. Pass `navigation: bindEntryHistory(view)` when using the reference host's URL scheme. The host routes notification targets and the conversation's unread callback through the same handle. Pass `createEntryUrl` to the conversation view for shareable visible rows. Omit the callback or return null to suppress copying. See the [M3 example](../../docs/measurements/v0.3-m3.md) for lifecycle, authorization and URL handling.

For live integration, pass `onContentChange: change => search.invalidate(change)` to `mountSyncView` and register the search view with `sync.registerSensitive(search)`. Accepted edits, removals, and restricted states retire the search cursor, cancel pending work, and remove affected hits. An authorized reply stays searchable after its parent comment is deleted. Redaction or removal of the parent also removes its reply hits. Ordinary new entries do not invalidate an existing result series. Access loss or an unprovable reset destroys the registered view. Destroy and remount search on viewer or scope changes. The search UI caps displayed results and version fences at 500; when fences overflow, it clears the current results and requires a fresh explicit authorized search.

`node adapters/nobita/test/m6-browser.mjs`, `node adapters/nobita/test/m6-sync-browser.mjs`, and `node adapters/nobita/test/m6-transport.mjs` cover UI, live invalidation and transport behavior. `TIMELINE_BROWSER=chromium|firefox|webkit node adapters/nobita/test/m6-http-browser.mjs` uses a temporary file-backed reference host and real worker. This fixture simulates IME events. The [v0.2 acceptance record](../../docs/v0.2-acceptance-tracking.md) includes the separate native Chrome IME result and VoiceOver follow-up.


## Shared layout and display options

The sync, search and conversation views adopt one shared constructed stylesheet into their document; no `<style>` element, style attribute or Trusted Types sink is used. The views inherit the host's text colour and font and read the public `--timeline-*` variables first, so the embedding page's theme stays in effect. Long URLs, file names and Japanese text wrap within the view, and controls wrap at narrow widths and high zoom. The reply editor uses 8 px page padding, no bottom padding and a 3em end-click area, so a one-line reply leaves no blank area below the text and a click anywhere below it places the caret at the end.

`mountConversationView` accepts optional `locale` and `timeZone` for recorded times. Times show the date, seconds and zone name and keep the ISO value in `<time datetime>`; omitting both uses the browser locale and zone. Each row header shows the actor, time and an audience label (`labels.participants`, `labels.internal`). A visible comment no longer repeats its summary line; activity, change and restricted rows keep it.

The conversation view labels the first unread entry. A thread has one read position, so it also marks every later reply as unread (`labels.unreadFrom`). The main surface marks only that entry (`labels.firstUnread`), because the host keeps separate read positions for participant comments and internal notes, so newer rows may already be read. Only visible comments are marked; deleted, redacted and activity rows never are, matching the unread count. Read state still advances only when the user selects Mark through here, now shown as a quiet control. Reaction buttons with no reactions show only the emoji; their accessible names still include the count. Search results for replies start with `labels.reply`.

## Conversations (optional M7 entry)

Import `mountConversationView` and `createRetentionBudget` from `@timelinekit/nobita-adapter/conversation`. Supply a scope-bound `ConversationTransport`, current access version, unique operation IDs, and an attachment transport factory for each thread. Main and open threads have independent negotiated streams, access generations, and checkpoints. At most three threads may be open at once. A thread uses the attachment composer for replies; reaction and read controls use immutable operation IDs, explicit status lookup and continuation. Read state advances only when the user selects Mark through here.

Share one retention budget with every concurrent `mountConversationView`, `mountSyncView`, and `mountSearchView` for the same activity surface. Register search and other sensitive handles with the conversation view; pass an entry ID when a handle belongs to one item so a tombstone destroys it. Forward `onContentChange` to `search.invalidate`. Destroy the complete view on viewer or scope change and call `updateAccessVersion` when capabilities refresh. The budget counts retained item copies across leases and rejects updates atomically at 500 items or 8 MiB. If loading older entries exceeds the budget, the current page and drafts stay in place. Release another lease before retrying. Transports may implement `closeThread` to release thread checkpoints and readers on close. Retain unresolved command identities across a reopen until reconciled or access is cleared. Hidden views abort their active transport and resume from the last applied checkpoint.

`TIMELINE_BROWSER=chromium|firefox|webkit node adapters/nobita/test/m7-browser.mjs` exercises the optional UI using a controlled transport. It is not a substitute for host authorization and multi-session HTTP tests.

### Newer history (v0.4 development)

Enable `newer: true` on the reference HTTP client only for a supporting host. After direct navigation, call `view.showNewer()` for the main conversation or `view.showNewer({ parentEntryId })` for an open thread. The optional transport supplies `newer.limit` and `newer.load(surface, anchorId, checkpoint, signal)`. Each call returns `{ page: ConversationPage, hasNewer }`. Keep the stream view ID and applied checkpoint stable. The nearest newer rows precede the anchor in newest-first wire order. See the [M2 contract and tests](../../docs/measurements/v0.4-m2.md).

### Recent changes (v0.4 development)

For a host supporting newer history and summaries, set both `newer` and `summary` to true
on the conversation HTTP client. On user request, import `@timelinekit/element/history` and
call `mountActivitySummary(trigger, container, { view, transport, scope, accessVersion, locale, timeZone })`.
Use the same authenticated main scope and version as the mounted viewer.
The panel listens for changes and registers for synchronous disposal. A reply uses both
its ID and the parent ID. Viewing it through the lazy viewer keeps the editor unloaded.
See the [summary guide and measurements](../../docs/measurements/v0.4-m3.md).

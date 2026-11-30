# Migration note: T1 headless viewer（G0 → T1）

対象: G0 契約 `e85465e` から T1（SDK 単体・レビュー待ち）への差分。
v0.x の公開契約に対する**追加**が中心で、G0 の型・JSON Schema・fixture の削除・改名はありません。

## 追加した実行時 export

`@timelinekit/core`:

- `validateTimelineEntry(input, options?)`
- `validateTimelinePage(input, options?)`
- `validateSubmissionStatus(input, options?)`（T3 の Provider 応答検証の土台。投稿状態機械は未実装）
- `createTextPreview(text, maxChars?)`
- `toEntryDisplayView(entry, options?)`

`@timelinekit/core/controller`:

- `createTimelineController(options)`
- `TimelineSubmissionUnavailableError`
- `CONTROLLER_UNSUPPORTED_CODES`

既存の型エイリアス（`ValidateTimelineEntry` 等）と enum 定数は残しています。

## `TimelineControllerState.pagination` の追加フィールド

保持上限（`retentionLimit` / `maxRetainedBytes`）に達した後も同じ `viewId` / cursor 系列で古い履歴へ進めるため、次の 2 フィールドを追加しました。

| フィールド | 意味 |
|---|---|
| `displayWindow: 'latest' \| 'older'` | `latest` は最新の表示範囲、`older` は保持上限により後続ページへ置き換えた表示範囲。「最新へ」導線の判定に使う。 |
| `retentionReached: boolean` | 現在の表示範囲が保持上限（件数または byte）に達している。次の明示 `loadMore()` は同系列の次ページへ置き換える。 |

G0 の利用者は `TimelineControllerState` を受け取る実装を持たないため、既存コードの実行時挙動は変わりません。オブジェクト全体を厳密比較するテスト・consumer は更新が必要です。

## 挙動として確定した点

- `setContext` / `setFilter` / `refresh` は一覧を自動取得します（構築時は I/O しません）。
- 2 回の `refresh()` が同時に走った場合、後着を優先し、先行要求は中断・世代不一致で破棄します。要求を coalesce せず、2 要求を発行します（逆転応答の棄却を試験可能にするため）。
- `accessVersion` が変わったページは表示へ追加せず、旧内容・cursor・capabilities・未解決投稿の凍結本文を破棄し、新しい初回ページを 1 回だけ自動取得します。自動取得の応答も変化した場合は、その応答を新しい文脈の基準として採用し、無限再取得しません。
- `ACCESS_DENIED` / `SESSION_EXPIRED` は旧表示・capabilities を破棄します。`UNAVAILABLE` / `RATE_LIMITED` だけが旧表示を `stale` として保持します。
- 同じ cursor の再返却・循環は `CURSOR_REPEATED` とし、`nextCursor` を破棄して停止します。空ページは最大 3 回まで自動追跡し、その後は `autoFollowStopped` を立てます。
- Page の 1 MiB 上限は dedupe 前の sanitized original rows（重複行を含む）と page envelope の UTF-8 byte で判定します。同一行の重複で上限を回避できません。
- content は `kind` ごとに閉じたキー集合です。comment の `changes`、change の `body`、activity の `changes` は黙って捨てず `UNKNOWN_PROPERTY` にします。
- `loadMore` は単ページ構造を検証した後、`accessVersion` を `viewId` より先に比較します。両方が変わった場合は access 世代を進め、未解決投稿の detach を含む access 破棄と初回再取得を行います。
- 追加取得の cursor 集合は attempt ローカルに保持し、commit したページまでを系列へ反映します。UNAVAILABLE / RATE_LIMITED などで未採用の cursor は再試行時の `CURSOR_REPEATED` 判定に残しません。
- Provider への list 要求 limit は `min(pageSize, retentionLimit)` です。`retentionLimit < pageSize` でも正規応答を契約エラーにしません。
- `maxRetainedBytes` の supported range は `[LIMITS.pageResponseBytesMax, LIMITS.retainedDtoBytesMax]`（1 MiB〜8 MiB）です。範囲外は構築時 `TypeError` です。旧 T1 の暫定テストにあった 1 MiB 未満の値は使いません。
- 公開 validator は revoked Proxy / throwing trap など入力由来の例外を安全な `TYPE` 失敗に変換します。Controller は validator の外側でも例外を捕捉し、contract error として `loadingMore` を解除します。
- 購読 callback が状態通知の途中で `refresh` / `setContext` / `setFilter` / `loadMore` / `invalidate({reason:'access'})` / `destroy` を呼び出した場合、外側の list 操作は開始時の operation token を失い、追加の要求開始や状態 commit を行わず終了します。callback の再入で無効化済みの表示が復活しません。
- 保持上限では `loadMore()` が次ページを取得し、表示範囲をそのページへ置き換えます（`displayWindow: 'older'`）。`refresh()` で最新へ戻ります。
- ページをまたいで同じ ID の `projectionVersion` が変わった場合や同版の内容が矛盾する場合は、旧系列を表示せず新しい系列の初回ページを取得します。
- 投稿メソッド（`submit` / `resolveSubmission` / `retrySubmission`）は T1 では未提供です。Provider I/O を行わず、状態も変更せず、`TimelineSubmissionUnavailableError`（`code: 'SUBMISSION_UNAVAILABLE'`）で reject します。T3 で契約を保ったまま実装します。

## 追加した検証コード

`VALUE_MISMATCH` を `VALIDATION_ISSUE_CODES` に追加しました。`expectedViewId` / `expectedSubmissionId` の不一致に使います。既存コードの意味は変わりません。

## 追加した例

`examples/memory-provider/` はヘッドレス閲覧のデモ用 Provider です。永続性・認可・cursor 秘匿を保証せず、その旨を README に明記しています。本番ホストの代替にはなりません。

## 非互換の可能性がある利用箇所

- `pagination` を完全一致で比較するコード。
- `@timelinekit/core` の runtime export 集合を固定列挙しているコード（`scripts/check-packages.mjs` は更新済み）。
- 読み取り専用 Controller に投稿メソッドの成功を期待するコード（T1 では reject）。

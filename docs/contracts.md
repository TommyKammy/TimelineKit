# 公開契約インデックス（G0 + T1）

TimelineKit G0 で固定し、T1 で閲覧 SDK を追加した公開契約の一覧です。設計書 v0.1 の第 3〜9 章・第 12 章・第 15 章を具体化したもので、実装状況は [implementation-plan.md](implementation-plan.md) を参照してください。

## 1. パッケージとエントリ

| エントリ | 種別 | G0 の内容 | 実装フェーズ |
|---|---|---|---|
| `@timelinekit/core` | 純粋 | JSON DTO 型、`LIMITS`、enum 定数、`ValidationResult`、validator、表示変換 | 型は G0、validator / 表示変換は T1 |
| `@timelinekit/core/controller` | I/O 調整 | `TimelineProvider`、`TimelineController`、`TimelineControllerState`、`TimelineProviderError`、投稿状態 | 型は G0、閲覧 Controller は T1、投稿状態機械は T3 |
| `@timelinekit/element` | ブラウザ | `CreateTimelineOptions`、`EntryRenderer`、DOM イベント、slot/part/CSS 変数 | 型は G0、実装は T2 |
| `@timelinekit/core/schema/entry.schema.json` | JSON Schema | 1 Entry の wire 契約 | G0 |
| `@timelinekit/core/schema/page.schema.json` | JSON Schema | 1 Page の wire 契約 | G0 |
| `@timelinekit/core/schema/submission-status.schema.json` | JSON Schema | 投稿結果の wire 契約 | G0 |

G0 では `@timelinekit/element/define` と `@timelinekit/element/locales/ja` を公開しません。副作用登録と辞書キーは T2 で確定します。

### 依存方向

```text
element  ->  core/controller  ->  core
                |                  ^
                +------------------+  (型のみ)
```

- `core`（`src/controller` 以外）は相対 import だけを使い、controller・element・DOM・fetch・DB・実時刻・乱数へ依存しません。`tsconfig.pure.json` と `test/dependencies.test.ts` で検査します。
- `core/controller` は `core` の型だけを参照し、element を import しません。
- `element` は `@timelinekit/core` と `@timelinekit/core/controller` だけを参照します。
- 外部ランタイム依存は 0。`@timelinekit/core` への workspace 依存だけを許します。

## 2. JSON DTO 型（`@timelinekit/core`）

| 型 | 役割 |
|---|---|
| `JsonValue` | RFC 8259 の JSON 値。関数・DOM・Date を含めない |
| `Scope` | `tenantId` と `subject {type, id}`。値は不透明で、ホストが認可する |
| `Audience` | `participants` / `internal`。分類であり認可結果ではない |
| `EntryFamily` | `comment` / `change` / `activity` |
| `ActorView` | `kind`、開示可能な場合だけ `id`、表示用 `label` |
| `PlainBody` | `format: 'plain'` と `text` |
| `StructuredBody` | `codec`、`formatVersion`、`data`、表示用 `plainText` |
| `Body` | `PlainBody \| StructuredBody` |
| `DisplayValue` | `value` / `absent` / `redacted` の区別 |
| `ChangeView` | `fieldId`、`label`、`before`、`after` |
| `EntryBase` | 不変 ID、scope、projectionVersion、family、eventType、recordedAt、audience、actor、summary、source |
| `VisibleEntry` | `contentState: 'visible'` と `content` |
| `RestrictedEntry` | `contentState: 'redacted' \| 'deleted'`。本文・変更値を持たない |
| `TimelineEntry` | `VisibleEntry \| RestrictedEntry` |
| `TimelineFilter` | `eventTypes?: readonly string[]` |
| `Capabilities` | `commentAudiences`、`maxCommentBytes` |
| `TimelinePage` | scope、viewId、accessVersion、entries、nextCursor、capabilities |
| `SubmissionReceipt` | submissionId、scope、entryId、committedAt、projection |
| `SubmissionStatus` | committed / pending / rejected / unknown / expired |

型の実行時定数として `AUDIENCES`、`ENTRY_FAMILIES`、`ACTOR_KINDS`、`BODY_FORMATS`、`CONTENT_KINDS`、`CONTENT_STATES`、`DISPLAY_VALUE_STATES`、`SUBMISSION_PROJECTIONS`、`SUBMISSION_STATUSES`、`SUPPORTED_SCHEMA_VERSION`、`LIMITS`、`VALIDATION_ISSUE_CODES` を公開します。enum 配列と `LIMITS` は `Object.freeze` 済みで、実行時に変更できません。JSON Schema の enum・上限値はこれらの定数とテストで一致させています。

### 検証結果の契約

```ts
export type ValidationIssue = {
  path: string;              // JSON Pointer
  code: ValidationIssueCode; // 固定語彙。入力値は含めない
};

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; issues: readonly ValidationIssue[] };
```

`ValidateTimelineEntry`、`ValidateTimelinePage`、`ValidateSubmissionStatus` は関数型として契約を固定し、T1 で実装しました（status validator は T3 の土台）。実装 export は `validateTimelineEntry`、`validateTimelinePage`、`validateSubmissionStatus` です。失敗結果は入力を反射せず、raw payload・stack・本文を含めません。

T1 の validator は非破壊で、成功時に新しい deep-frozen 値を返します。getter / setter は実行せず、`__proto__` / `prototype` / `constructor`、循環、非有限数、非 JSON 値、lone surrogate、深さ 16 段、1 Entry 10,000 要素、Entry 64 KiB、Page 1 MiB、cursor 8 KiB（空文字も拒否）を検査します。revoked Proxy や throwing trap など入力の introspection が例外を投げる場合は、公開 validator が安全な `TYPE` 失敗へ変換し、入力を stringify しません。Page の 1 MiB は **dedupe 前の安全に複製した全行（重複行を含む）と page envelope** の UTF-8 byte で判定し、同一行の重複で上限を回避できません。同一ページ内の同一 ID・同一 `projectionVersion` は canonical JSON が等しい場合だけ 1 件へ統合し、矛盾は `PROJECTION_CONFLICT` にします。content は `kind` ごとの閉じた形（comment は body のみ、change は changes のみ、activity は body のみ任意）で、適用外の `body` / `changes` は `UNKNOWN_PROPERTY` にします。

表示変換として `createTextPreview`（既定 2,000 code point、surrogate pair を分割しない）と `toEntryDisplayView`（HTML 解釈なしの閉じた表示モデル）を公開します。

## 3. JSON Schema

| ファイル | `$id` | 内容 |
|---|---|---|
| [entry.schema.json](../packages/core/schema/entry.schema.json) | `urn:timelinekit:schema:entry:v1` | Entry の union、scope/actor/body/change/content、安全でないキー拒否 |
| [page.schema.json](../packages/core/schema/page.schema.json) | `urn:timelinekit:schema:page:v1` | Page、entries 最大 100、opaque cursor、capabilities |
| [submission-status.schema.json](../packages/core/schema/submission-status.schema.json) | `urn:timelinekit:schema:submission-status:v1` | 5 状態と receipt |

- Draft 2020-12。Ajv の strict mode でコンパイルできることをテストします。
- `additionalProperties: false` と `unevaluatedProperties: false` により、未知項目を黙って捨てません。
- `structured.data` の再帰 `JsonValue` では `__proto__` / `prototype` / `constructor` を `propertyNames` で拒否します。
- 日時は `format: date-time` に加えて、秒のみまたは秒＋1〜3 桁の小数を持つ `...Z` の厳格な pattern を要求します。
- `nextCursor` は `null` または空でない文字列。`maxLength: 8192` は文字数の構造上限であり、UTF-8 8 KiB の必要条件にすぎません。非 ASCII の 8192 文字は 8 KiB を超え得るため、T1 が byte 上限を検査します。
- `rejected.message` は 1〜4096 文字の構造上限です。UTF-8 4 KiB の上限、固定定型 fallback、本文 echo 禁止は T1/T3 が検査します。
- JSON Schema の外側の検査は、次の層に分けます。詳細は [packages/core/schema/README.md](../packages/core/schema/README.md)。

| 層 | 検査するもの |
|---|---|
| validator（T1） | 単一 Entry / Page の型、byte・JSON 要素数・ネスト上限、scope / expectedViewId 一致、単一ページ内の同一 ID・同一 `projectionVersion` の canonical JSON 比較と重複統合 |
| Controller（T1） | cursor の反復（前進なし）、session / access / list 世代の照合、ページをまたぐ版・系列の破壊、保持上限、空ページ自動追跡の上限 |
| ホスト | 認可済み集合の決定（ACL を WHERE へ入れる）、確定登録順、opaque cursor の生成・束縛・TTL、空ページ / 走査予算、redaction と内部 source dedup |

- 参照ホストは認可済み集合に `LIMIT` と継続判定を行い、認可前の window を走査しません。認可済み候補が 0 なら `nextCursor` は `null`。走査予算超過で継続を決められない adapter は `UNAVAILABLE` を返し、cursor を前進させません。SDK の空ページ自動追跡（最大 3 回）は、他 adapter や同時変更との競合に対する防御です。

## 4. 合成 fixture

[packages/core/fixtures/manifest.json](../packages/core/fixtures/manifest.json) が全 fixture の一覧です。

- `entries/`: plain / structured comment、internal note、change、activity、redacted、deleted、未知 eventType。
- `pages/`: 途中ページ、終端ページ、コメント不可ページ。
- `submissions/`: committed（projection ready/pending）、pending、rejected、unknown、expired。
- `invalid/schema/`: schemaVersion 不一致、family/content 不一致、未知項目、制御文字、非 UTC 日時、空 cursor、`__proto__`、redacted 行の本文残存など。
- `invalid/semantic/`: schema は通るが T1 が拒否する page（scope 不一致、同版矛盾）と、重複統合の対象。

`manifest.json` の `expect.schema` は G0 の Ajv で検証済み、`expect.semantics` と `t1Codes` は T1 validator の期待値です。`dedupe` は「同一 ID・同一 projectionVersion・同一内容の重複は 1 件に統合し、契約エラーにしない」を表します。

## 5. Controller 契約（`@timelinekit/core/controller`）

### Provider

```ts
export interface TimelineProvider {
  list(request: TimelineListRequest): Promise<TimelinePage>;
  submitComment?(request: SubmitCommentRequest): Promise<SubmissionStatus>;
  getSubmissionStatus?(
    request: GetSubmissionStatusRequest,
  ): Promise<SubmissionStatus>;
}
```

- 読み取り専用は `list` のみ。
- 投稿を提供する Provider は `submitComment` と `getSubmissionStatus` の **両方** を実装します（`CommentingTimelineProvider`）。
- `Capabilities.commentAudiences` が空、または `maxCommentBytes` が 0 の場合は投稿 UI を有効にしません。
- Provider の rejection は `TimelineProviderError` に正規化します。未知の例外は `UNAVAILABLE` と安全な定型 message にします。
- 要求エラー（`ACCESS_DENIED` 等）を論理投稿の `rejected` に変換しません。

### `TimelineProviderError`

```ts
export type TimelineProviderError = {
  name: 'TimelineProviderError';
  code: ProviderErrorCode;
  message: string;
  retryAfterMs?: number;
  diagnosticId?: string;
};
```

`ProviderErrorCode` は `ACCESS_DENIED`、`SESSION_EXPIRED`、`VIEW_CHANGED`、`CURSOR_EXPIRED`、`RATE_LIMITED`、`UNAVAILABLE`、`CONTRACT_INVALID`、`IDEMPOTENCY_CONFLICT`、`RECONCILIATION_REQUIRED` の 9 種です。`message` は UTF-8 4 KiB 以下、非信頼テキストとして text 表示し、長すぎる/不正な場合は固定の定型 fallback に置き換えます。本文・stack・raw response を echo しません。

### `TimelineControllerState`

`getState()` が返す読み取り専用 snapshot です。

| フィールド | 意味 |
|---|---|
| `context` | `{scope, viewerKey}` |
| `filter` | 現在の `TimelineFilter` |
| `phase` | `idle` / `loading` / `ready` / `error` / `destroyed` |
| `generations` | `session` / `access` / `list` の単調増加世代 |
| `entries` | 現在の表示範囲（最大 500 件） |
| `nextCursor` | opaque cursor または `null` |
| `capabilities` | 現在の UI ヒント。認可の証明ではない |
| `viewId` / `accessVersion` | ページ系列と開示文脈の版 |
| `retainedBytes` | 保持 DTO の UTF-8 合計 |
| `pagination` | `loadingMore`、`autoFollowStopped`、`displayWindow`、`retentionReached` |
| `stale` | 一時失敗時に旧表示を保持している |
| `error` | 正規化済み Provider エラー |
| `contractViolation` | `CURSOR_REPEATED`、`PAGE_SERIES_BROKEN`、`PROJECTION_CONFLICT`、`SUBMISSION_TERMINAL_REGRESSION`、`SUBMISSION_TERMINAL_CONFLICT`、`SUBMISSION_RECEIPT_INVALID` |
| `submission` | 未解決投稿 1 件の状態 |

`submission.body` は送信時に固定した `PlainBody` で、`sending` / `pending` / `unknown` の間だけ保持します。terminal、context 変更、access 無効化で破棄し、DOM イベント detail には載せません。

### Controller メソッド

`createTimelineController(options)` は T1 で読み取り専用の閲覧を実装します。契約上のメソッドは `getState`、`subscribe`、`refresh`、`loadMore`、`setContext`、`setFilter`、`submit`、`resolveSubmission`、`retrySubmission`、`invalidate`、`destroy` です。

T1 の `submit` / `resolveSubmission` / `retrySubmission` は未提供です。Provider I/O・状態変更・submissionId 採番を行わず、`TimelineSubmissionUnavailableError`（`code: 'SUBMISSION_UNAVAILABLE'`）で reject します。T3 で同じメソッド契約のまま実装します。

- 構築時に I/O を行わず、明示的な `refresh()` で最初の取得を行います。
- `loadMore` は同時 1 件。空ページの自動追跡は最大 3 回。
- Provider への list 要求 limit は `min(pageSize, retentionLimit)` です。`retentionLimit` が `pageSize` より小さくても、正規の Provider 応答を契約エラーにしません。
- `maxRetainedBytes` は `LIMITS.pageResponseBytesMax`（1 MiB）以上 `LIMITS.retainedDtoBytesMax`（8 MiB）以下です。範囲外は構築時に `TypeError` にします。
- `setContext` は scope / viewerKey の変更として session と access を進め、旧表示・下書き・cursor・凍結本文を破棄します。
- `setFilter` は list 世代だけを進め、同じ scope の未解決投稿は追跡し続けます。
- `invalidate({reason:'access'})` は開示条件の変更として旧内容を破棄し、`onSubmissionDetached` を一度だけ呼びます。`reason:'data'` は内容を保持したまま更新可能状態にします。
- `destroy()` は冪等で、購読解除・通信中断後に利用者向け通知を止めます。
- `accessVersion` 変更は旧内容・cursor・capabilities・凍結本文を破棄し、新しい初回ページを 1 回だけ自動取得します。無限再取得はしません。
- 保持上限（500 件 / 8 MiB、または options でより厳しく指定した値）に達すると、`loadMore()` は同系列の次ページへ表示範囲を置き換え、`pagination.displayWindow='older'` にします。`refresh()` で最新へ戻ります。`pagination.retentionReached` は現在の範囲が上限に達していることを示します。
- 同じ cursor の再返却・循環は `CURSOR_REPEATED`、空ページの自動追跡は最大 3 回です。一時失敗した追加取得で未採用だった cursor は系列へ永続化せず、同じ要求の再試行を循環と誤判定しません。
- `loadMore` の応答が `accessVersion` と `viewId` を同時に変えた場合は、単ページの構造検証後に access を先に比較し、access 世代を進めて旧内容を破棄したうえで初回再取得します。view だけの変更はページ系列破壊として扱います。

## 6. Element 契約（`@timelinekit/element`）

- `CreateTimelineOptions` は `context`、`provider`、同期の `createSubmissionId`、任意の filter / pageSize / retentionLimit / maxRetainedBytes / renderers / onSubmissionDetached、表示設定（dictionary、locale、timeZone、theme、readonly、onOpenEntry）を受け取ります。
- `EntryRenderer` は `eventType` ごとにホストがコードで登録します。JSON からコードを import / eval しません。
- `EntryRendererRegistry` と `TimelineDictionary` は own-property lookup のみを使います。prototype chain のキー（`constructor` 等）を renderer や文言として解決しません。
- slots は `header-extra`、`empty-state`、`composer`。
- parts は `root`、`header`、`status`、`list`、`entry`、`comment`、`activity`、`composer`、`submit-button`、`pagination`。
- CSS 変数は `--timeline-background`、`--timeline-text`、`--timeline-muted`、`--timeline-border`、`--timeline-accent`、`--timeline-internal-background`、`--timeline-font-family`、`--timeline-radius`。
- DOM イベントは `timeline-ready`、`timeline-state-change`、`timeline-entry-open`、`timeline-draft-state`、`timeline-error`。detail は scope、entryId、操作状態、診断コードに限定し、本文・変更値・下書き・raw error を含めません。

## 7. 上限値（`LIMITS`）

| 対象 | 値 |
|---|---|
| 初回ページ / 1 ページ最大 | 50 / 100 件 |
| 表示保持 | 500 件、DTO 8 MiB |
| 1 ページ応答 | 1 MiB |
| 1 Entry | 64 KiB |
| plain text 投稿 | 16 KiB（UTF-8） |
| 変更項目 | 1 Entry 50 件 |
| summary | 1 KiB |
| エラー・status message | 4 KiB（UTF-8） |
| JSON ネスト | 16 段 |
| ID / eventType / fieldId | 256 文字 |
| cursor | 8 KiB（UTF-8 byte。schema `maxLength` は文字数） |
| 並行追加取得 | 1 |
| 未解決投稿 | 1 |
| 状態照会の自動反復 | 3 回 |
| 空ページ自動追跡 | 3 回 |
| filter の eventType | 100 種（重複除去後） |
| 1 Entry の JSON 要素 | 10,000 |
| preview | 2,000 文字 |

byte 上限は validator（T1）が UTF-8 で検査します。JSON Schema の `maxLength` は文字数であり、byte 上限の代用にはしません。

## 8. バージョニング

- DTO の `schemaVersion` と npm package version は別です。G0 は schemaVersion `1` のみを受け付けます。
- 未知の schemaVersion は検証エラーとし、既知 schema 内の未知 `eventType` は `summary` による汎用表示にフォールバックします。
- 公開前の v0.x でも、公開型・JSON Schema・fixture・parts・DOM イベント・Provider 契約の破壊的変更には migration note と fixture 更新を付けます。
- 公開エントリの追加は互換性判断の対象であり、追加自体を常に破壊的変更とは扱いません。削除・改名・意味変更を破壊的変更として扱います。
- 未知項目を削って再保存する移行は行いません。ホストの元 payload はホスト側に保持し、TimelineKit の DTO は認可済み projection だけを持ちます。

## 9. T1 の成果物と、まだ実装しないもの

T1（SDK 単体・レビュー待ち）で実装したもの:

- 純粋な Entry / Page / SubmissionStatus validator と表示変換。
- Node / ブラウザ共通の Headless 閲覧 Controller（refresh、filter、loadMore、context、access、destroy、保持上限、空ページ追跡、cursor 循環検査）。
- `examples/memory-provider/` の非永続・非認可 Provider 例（デモ専用。永続性・ACL・cursor 秘匿を保証しない）。
- unit test と、build 済み ESM を Node で読み込む smoke test（`scripts/smoke-node.mjs`）。

まだ実装しないもの（G0 の記載を維持）:

Web Component、`createTimeline`、標準 renderer、composer、永続ホストのサーバー、投稿の状態機械・冪等処理、ITSM 縦断例、配布 consumer、bundle サイズ測定。UI は T2、投稿と永続ホストは T3、統合は T4 で扱います。

## 10. T1 の migration note

- [T1 headless viewer（G0 → T1）](migrations/T1-headless-viewer.md)

## 11. 関連 ADR

- [ADR-01 製品境界と依存](adr/ADR-01-product-boundary-and-dependencies.md)
- [ADR-02 イベントと projection](adr/ADR-02-events-and-projections.md)
- [ADR-03 ページングと cursor](adr/ADR-03-paging-and-cursors.md)
- [ADR-04 コメント確定の identity](adr/ADR-04-comment-commit-identity.md)
- [ADR-05 UI 拡張](adr/ADR-05-ui-extension.md)
- [ADR-06 配布と上限](adr/ADR-06-distribution-and-limits.md)

# 公開契約インデックス（G0 + T1 + T2 + T3）

TimelineKit G0 で固定し、T1 で閲覧 SDK、T2 で埋め込み UI、T3 で plain 投稿と投稿状態機械を追加した公開契約の一覧です。設計書 v0.1 の第 3〜9 章・第 12 章・第 15 章を具体化したもので、実装状況は [implementation-plan.md](implementation-plan.md) を参照してください。

## 1. パッケージとエントリ

| エントリ | 種別 | G0 の内容 | 実装フェーズ |
|---|---|---|---|
| `@timelinekit/core` | 純粋 | JSON DTO 型、`LIMITS`、enum 定数、`ValidationResult`、validator、表示変換 | 型は G0、validator / 表示変換は T1 |
| `@timelinekit/core/controller` | I/O 調整 | `TimelineProvider`、`TimelineController`、`TimelineControllerState`、`TimelineProviderError`、投稿状態、任意 scheduler | 型は G0、閲覧 Controller は T1、投稿状態機械は T3 実装済み（SDK） |
| `@timelinekit/element` | ブラウザ | `createTimeline`、`<timeline-kit>`、`CreateTimelineOptions`、`EntryRenderer`、plain composer、DOM イベント、slot/part/CSS 変数 | 型は G0、閲覧 UI は T2、composer は T3 |
| `@timelinekit/element/define` | ブラウザ副作用 | `<timeline-kit>` の明示登録 | T2 |
| `@timelinekit/element/locales/ja` | 静的データ | 日本語辞書 `ja` | T2 |
| `@timelinekit/core/schema/entry.schema.json` | JSON Schema | 1 Entry の wire 契約 | G0 |
| `@timelinekit/core/schema/page.schema.json` | JSON Schema | 1 Page の wire 契約 | G0 |
| `@timelinekit/core/schema/submission-status.schema.json` | JSON Schema | 投稿結果の wire 契約 | G0 |

`@timelinekit/element` の通常 import は副作用を持ちません。`@timelinekit/element/define` の import だけが `<timeline-kit>` を 1 回登録します。element の Node import は保証対象外で、実行時確認は browser 試験で行います。

### 依存方向

```text
element  ->  core/controller  ->  core
                |                  ^
                +------------------+  (型・純粋runtime)
```

- `core`（`src/controller` 以外）は相対 import だけを使い、controller・element・DOM・fetch・DB・実時刻・乱数へ依存しません。`tsconfig.pure.json` と `test/dependencies.test.ts` で検査します。
- `core/controller` は pure core の型と純粋な runtime 関数・定数（validator、canonical JSON・freeze・UTF-8計数、`LIMITS` 等）を使用し、element を import しません。pure core は Controller を参照しません。
- `element` は `@timelinekit/core` と `@timelinekit/core/controller` だけを参照します。
- 外部ランタイム依存は 0。`@timelinekit/core` への workspace 依存だけを許します。

## 2. JSON DTO 型（`@timelinekit/core`）

| 型 | 役割 |
|---|---|
| `JsonValue` | RFC 8259 の JSON 値。関数・DOM・Date を含めない。readonly tree で、注釈後は in-place 変更しない |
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
| `VisibleEntry` | `contentState: 'visible'` と `content`。`family` と `content.kind` は相関する3分岐 |
| `RestrictedEntry` | `contentState: 'redacted' \| 'deleted'`。本文・変更値を持たない |
| `TimelineEntry` | `VisibleEntry \| RestrictedEntry` |
| `TimelineFilter` | `eventTypes?: readonly string[]` |
| `Capabilities` | `commentAudiences`、`maxCommentBytes` |
| `TimelinePage` | scope、viewId、accessVersion、entries、nextCursor、capabilities |
| `SubmissionReceipt` | submissionId、scope、entryId、committedAt、projection |
| `SubmissionStatus` | committed / pending / rejected / unknown / expired |
| `Readonly*` | `ReadonlyScope`、`ReadonlyTimelineEntry`、`ReadonlyTimelinePage`、`ReadonlySubmissionStatus` など、SDK が返す deep-read-only view。入力用の既存名は mutable のまま |

型の実行時定数として `AUDIENCES`、`ENTRY_FAMILIES`、`ACTOR_KINDS`、`BODY_FORMATS`、`CONTENT_KINDS`、`CONTENT_STATES`、`DISPLAY_VALUE_STATES`、`SUBMISSION_PROJECTIONS`、`SUBMISSION_STATUSES`、`SUPPORTED_SCHEMA_VERSION`、`LIMITS`、`VALIDATION_ISSUE_CODES` を公開します。enum 配列と `LIMITS` は `Object.freeze` 済みで、実行時に変更できません。JSON Schema の enum・上限値はこれらの定数とテストで一致させています。

### 検証結果の契約

```ts
export type ValidationIssue = {
  readonly path: string;              // JSON Pointer
  readonly code: ValidationIssueCode; // 固定語彙。入力値は含めない
};

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly ValidationIssue[] };
```

validator の成功値は `ReadonlyTimelineEntry` / `ReadonlyTimelinePage` / `ReadonlySubmissionStatus` を返します。入力 DTO の既存名（`TimelineEntry`、`TimelinePage`、`Scope`、`PlainBody` など）は mutable のままで、`validate*` は引き続き `unknown` を受け取ります。

`ValidateTimelineEntry`、`ValidateTimelinePage`、`ValidateSubmissionStatus` は関数型として契約を固定し、T1 で実装しました（status validator は T3 の土台）。実装 export は `validateTimelineEntry`、`validateTimelinePage`、`validateSubmissionStatus` です。失敗結果は入力を反射せず、raw payload・stack・本文を含めません。

T1 の validator は非破壊で、成功時に新しい deep-frozen 値を返します。`Readonly*` はこの実行時凍結を型で表したもので、TypeScript の構造的 readonly です。mutable 別名への代入を型で阻止する名目的な不変性を保証するものではありません。getter / setter は実行せず、`__proto__` / `prototype` / `constructor`、循環、非有限数、非 JSON 値、lone surrogate、深さ 16 段、1 Entry 10,000 要素、Entry 64 KiB、Page 1 MiB、cursor 8 KiB（空文字も拒否）を検査します。revoked Proxy や throwing trap など入力の introspection が例外を投げる場合は、公開 validator が安全な `TYPE` 失敗へ変換し、入力を stringify しません。Page の 1 MiB は **dedupe 前の安全に複製した全行（重複行を含む）と page envelope** の UTF-8 byte で判定し、同一行の重複で上限を回避できません。同一ページ内の同一 ID・同一 `projectionVersion` は canonical JSON が等しい場合だけ 1 件へ統合し、矛盾は `PROJECTION_CONFLICT` にします。content は `kind` ごとの閉じた形（comment は body のみ、change は changes のみ、activity は body のみ任意）で、適用外の `body` / `changes` は `UNKNOWN_PROPERTY` にします。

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
| `submission` | 未解決投稿 1 件の状態（T3 で `error`、`checking`、`autoFollowCount`、`autoFollowStopped` を追加） |

`submission.body` は送信時に固定した `PlainBody` で、`sending` / `pending` / `unknown` の間だけ保持します。terminal、context 変更、access 無効化で破棄し、DOM イベント detail には載せません。T3 の追加フィールド `submission.error` は submit / status 要求の安全な正規化 error で、list error とは独立です。`checking` は status 照会中、`autoFollowCount` / `autoFollowStopped` は注入 scheduler による自動照会の回数と停止状態です。

### Controller メソッド

`createTimelineController(options)` は T1 で読み取り専用の閲覧を実装します。契約上のメソッドは `getState`、`subscribe`、`refresh`、`loadMore`、`setContext`、`setFilter`、`submit`、`resolveSubmission`、`retrySubmission`、`invalidate`、`destroy` です。

T3 で `submit` / `resolveSubmission` / `retrySubmission` を実装しました。詳細は [T3 migration note](migrations/T3-comment-composer.md) と下記の投稿節を参照してください。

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

### 投稿状態機械（T3）

- 新規 `submit` は fail-closed です。`capabilities` 未取得、`commentAudiences` にない audience、`maxCommentBytes <= 0`、`submitComment` / `getSubmissionStatus` の片方欠落では、ID を採番せず Provider I/O を行いません。入力不正は `TypeError`、Provider 能力不足は `TimelineSubmissionUnavailableError` です。
- 1 回の送信で ID は 1 回だけ採番します。CRLF / CR を LF に正規化し、trim せず、正規化後の UTF-8 byte で上限を判定します。body と request は凍結し、Provider へ同じ text を渡します。
- `sending` / `pending` / `unknown` 中の `submit` は no-op です（新 ID・I/O なし）。`committed` / `rejected` は終端で、後着 `pending` / `unknown` / `expired` で退行しません。同一 session / access / 論理 ID の矛盾 terminal は `SUBMISSION_TERMINAL_CONFLICT` + `reconciliationRequired`、不正 receipt は `SUBMISSION_RECEIPT_INVALID` + `unknown` です。
- Provider rejection は reject ではなく state で通知します。`state.submission.error` に正規化し、未知例外は `UNAVAILABLE` の固定 message にします。`ACCESS_DENIED` / `SESSION_EXPIRED` / `VIEW_CHANGED` は terminal rejected ではなく、detach と access 世代更新へ回します。
- `resolveSubmission` は `sending` / `pending` / `unknown` の間だけ同じ ID で照会します。同時 status は 1 件で、手動照会回数に上限はありません。
- `retrySubmission` は `unknown` のときだけ動作し、照会を先に行います。照会が `unknown` を返した場合だけ、同一 ID・同一 body で再送します。`pending` は照会も再送もせず、照会失敗・terminal 結果では再送しません。新しい ID は採番しません。
- 自動照会は注入された `submissionScheduler` がある場合だけ動き、最大 3 回（`LIMITS.statusPollMax`）です。`retryAfterMs` と `submissionPollIntervalMs`（既定 2000 ms）の長い方を尊重します。controller は暗黙の clock / timer を持ちません。element はブラウザ scheduler を既定注入します。
- `setContext`、`invalidate({reason:'access'})`、`destroy`、accessVersion 変更、access 系 Provider error では、未解決投稿を中断し、`onSubmissionDetached({scope, submissionId, reason})` を一度だけ呼びます。本文は渡さず、遅着応答は generation / serial / ID で破棄します。`setFilter` / `refresh` は未解決投稿を追跡し続けます。 `SubmissionDetachedInfo.scope` は SDK が返す callback DTO として `ReadonlyScope` で、既存の外側 `readonly` も維持します。
- 外部 callback の再入（ID 生成器、購読者、detach callback、renderer / DOM event listener）で context / access / 新しい投稿が始まった場合、旧操作は新しい state・request・timer を上書き・中断しません。

## 6. Element 契約（`@timelinekit/element`、T2 / T3 実装済み）

### 6.1 エントリと接続

- `@timelinekit/element` は副作用なしです。`<timeline-kit>` を登録するのは `@timelinekit/element/define` だけです。重複 define は安全に無視します。
- `createTimeline(container, options)` は native `div` に open shadow root を作り、共有 view を mount します。`customElements` の登録・upgrade を必要とせず、戻り値は `{ controller, element, destroy() }` です。`element` は mount した `div` です。
- `createTimeline` は接続後に初回 `refresh()` を 1 回だけ行います。`destroy()` は冪等で mount node を除去します。
- `<timeline-kit>` は property で `provider`、`context`、`createSubmissionId`、`filter`、`pageSize`、`retentionLimit`、`maxRetainedBytes`、`renderers`、`dictionary`、`onOpenEntry`、`entryActions`、`onSubmissionDetached`、`submissionScheduler`、`submissionPollIntervalMs`、`locale`、`timeZone`、`theme`、`readonly` を受け取ります。`configure(config)` は同じ形で、接続後の初回 1 回だけ取得を開始します。開始後の `configure()` はエラーとし、scope / viewer 変更は `setContext()` を使います。
- 接続済みの未開始 CE へ `provider` / `context` / `createSubmissionId` を個別設定した場合、3 必須設定が揃うと microtask で一度だけ開始します。同一同期処理内の `pageSize` / `renderers` 等も初回取得へ取り込みます。接続前設定・upgrade・`configure()` の同期開始は維持します。未完了設定・切断・永久 destroy では保留開始を破棄し、古い microtask は新接続を開始しません。無効設定は従来の設定不足 shell で扱います。
- 属性は `theme`（`light` / `dark` / `auto`）、`locale`、`time-zone`、`readonly` だけです。表示属性・dictionary・renderers・entryActions の変更は再描画のみで provider を再呼び出ししません。required 設定がないときは取得を始めず、status に設定不足を表示します。
- upgrade 前に設定された property は upgrade 時に引き継ぎます。`connectedCallback` で接続世代を作り、不要な取得をしません。切断時は controller・購読・renderer・DOM イベントを止め、再接続は新しい接続世代として初回取得を 1 回行います。
- 初回取得後の `provider` / `createSubmissionId` / `pageSize` / `retentionLimit` / `maxRetainedBytes` / `onSubmissionDetached` の property 変更は error にします（再マウントが必要）。`context` と `filter` の property 代入は `setContext()` / `setFilter()` と同様に新しい取得を開始します。
- `destroy()` は冪等で、以降の DOM イベント・描画・遅着応答を止めます。`timeline-ready` の listener が同期に refresh / setContext / destroy した場合、開始側は追加の初回取得を行いません。
- 切断時は CE が旧接続の参照を先に切り離してから旧 Controller を破棄します。同期 `onSubmissionDetached` callback 内でも切断済みとして扱い、そこで設定して再 append した場合は新接続が一度だけ開始します。旧 cleanup は新接続の Controller・DOM を消しません。

#### CE の投稿用限定ハンドル

- `readonly submissionController: TimelineSubmissionHandle | null` は、その接続の Controller へ `getState` / `subscribe` / `submit` / `resolveSubmission` / `retrySubmission` の 5 操作だけを委譲する凍結 wrapper です。実 Controller の型castではなく、detachして取り出したメソッドも動きます。`destroy` / `setContext` / `refresh` 等の責務は CE に残します。認可や機密隔離の sandbox ではありません。
- 未接続・設定不足・開始前・開始失敗・切断後・永久 destroy 後は `null` です。接続内の同一 Controller では wrapper の identity が安定します。同一接続内の scope / viewer 変更では同じ handle が最新 context を読み、最新 context に投稿します。**viewer に固定した権限トークンではありません。**
- 再接続は新しい Controller / handle になります。以前の接続から保持した handle は旧 destroyed Controller のままで、新接続へ追従しません。旧 handle の投稿・照会・再送は ID 採番 / I/O を行いません。外部が保存した古い state snapshot や独自 composer の draft まで消去する保証はありません。
- `composer` slot のホスト UI はこの handle で標準と同じ投稿状態機械へ接続できます。購読した `context` / `generations` の境界でホスト自身の draft を破棄し、現在の capabilities と未解決状態から操作可能性を判断してください。handle の存在だけでは初回 capabilities の取得完了も認可も意味しません。本文を DOM イベント detail へ載せません。
- 関数 API の `TimelineInstance.controller` は従来の完全な Controller のままです。`TimelineKitElement` の required readonly member 追加により、外部の構造的 mock / 独自実装には更新が必要になる場合があります。

### 6.2 標準表示

- 日付グループは `recordedAt` を指定 `timeZone` で整形した連続 run ごとに付きます。同じ日が別の日の後ろに再登場すれば、その位置に新しい見出しを付けます。並び順は provider の返却順を尊重し、クライアントで再ソートしません。
- 正確な日時は常に可視の `<time datetime>` として表示し、hover や相対時刻だけに置きません。`occurredAt` は別行として表示します。
- コメントは読みやすい本文カード、変更は簡潔な活動行として表示します。`audience` は内部メモ・関係者向けを文字ラベルでも示します。内部メモは淡い別背景と文字ラベルを併用します。
- `DisplayValue` は `null` / 空文字 / `absent` / `redacted` を別の文字列として表示します。
- 未知の `eventType` は、既知 family でも認可済み `summary` だけの汎用行にします。raw payload を表示しません。`redacted` / `deleted` は固定の制限文言と記録日時だけを表示し、actor・summary・変更値を出しません。
- 本文は最大 2,000 code point の preview で開始し、native button で展開・折りたたみます。同じ `id` + `projectionVersion` の refresh では行 DOM を再利用するため展開状態を保ちます。structured 本文は認可済み `plainText` のみを使います。
- 種別フィルタは現在の保持範囲と選択中 filter から毎回再構築します。別 scope / access 世代でだけ見えた eventType を持ち越しません。フィルタ変更は `setFilter()` により新しい一覧世代を作ります。
- status はフィルタ・表示範囲・古い範囲・保持上限・stale・error・cursor 期限切れ・latest 導線を文字で示します。aria-live は 1 つの polite status に限定し、loading は可視表示のみで読み上げません。list は `aria-busy` で更新状態を示します。
- theme は `light` / `dark` / `auto`。`auto` は `prefers-color-scheme` に従います。reduced motion では transition を止め、forced colors では system color を使います。
- 標準 status とエラーは slot で隠せません。

### 6.3 slots / parts / CSS 変数

- slots は `header-extra`、`empty-state`、`composer`。T3 の標準 composer は Provider・capabilities・`readonly` が揃ったときだけ DOM に現れます。ホストが `composer` slot に内容を入れた場合は標準フォームを DOM から外し、標準の送信結果 notice は残します。
- parts は `root`、`header`、`status`、`list`、`entry`、`comment`、`activity`、`composer`、`submit-button`、`pagination`、`entry-actions`、`entry-action`。内部 DOM の全階層は公開しません。`entry-actions` / `entry-action` は 6.4.1 のホスト操作グループとボタンです。
- CSS 変数は `--timeline-background`、`--timeline-text`、`--timeline-muted`、`--timeline-border`、`--timeline-accent`、`--timeline-internal-background`、`--timeline-font-family`、`--timeline-radius`、`--timeline-surface`、`--timeline-on-accent`、`--timeline-control-border`。すべて `var(--timeline-*, fallback)` として読み、ホスト側の指定を上書きしません。既定フォントは system font で、外部 font / image / CDN を読みません。
- `--timeline-surface`（カード・コントロール・送信結果 notice の面）、`--timeline-on-accent`（accent 塗りの標準送信ボタン上の文字）、`--timeline-control-border`（入力欄・コントロール・エラー notice の枠）は任意です。未指定時は従来の内部 light / dark 値へ完全に fallback し、既定表示は変わりません。`--timeline-accent` を独自色にする場合は `--timeline-on-accent` も組で指定し、WCAG AA コントラストを維持してください。内部メモの面は従来どおり `--timeline-internal-background` です。
- 標準スタイルは strict CSP（`default-src 'self'`、`'unsafe-inline'` なし）で動作します。`TIMELINE_CSS` は document ごとに 1 つの constructed `CSSStyleSheet` として各 shadow root の `adoptedStyleSheets` へ追加し、`<style>` 要素・`style` 属性・Trusted Types sink を作りません。複数インスタンスは同じ sheet を共有し、切断・再接続・`destroy()` では TimelineKit 自身の sheet だけを追加・除去します（参照数管理）。ホストが同じ shadow root へ adopt した sheet は残し、標準 sheet は常に先頭へ置くため、再接続後もホスト sheet が cascade で優先されます。constructable stylesheets を持たない DOM 実装（unit test 用 DOM）だけ `<style>` へ fallback し、Chromium / Firefox / WebKit では使いません。

### 6.4 renderer

- `EntryRenderer` は `eventType` ごとにホストがコードで登録します。JSON からコードを import / eval しません。
- renderer は行の本文領域だけを担当します。actor・正確な日時・audience・詳細操作は標準 UI が保持します。`mount()` の例外はその行だけ標準表示へ fallback し、`destroy()` の例外は次の処理を止めません。
- `projectionVersion` 変更、entry 消滅、locale / timeZone / dictionary / renderers 変更、context / access 世代変更、destroy で古い renderer を `destroy()` して再 mount します。同じ `id` + `projectionVersion` の refresh では再 mount しません。
- `EntryRendererRegistry` と `TimelineDictionary` は own-property lookup のみを使います。prototype chain のキー（`constructor` 等）を renderer や文言として解決しません。
- `EntryRendererContext` は `{ locale, timeZone, readonly, onOpenEntry }` です。`readonly` は mount 時点の値で、`readonly` が変わるとホスト renderer の行だけを再 mount するため、1 回の mount 中に古くなりません。対象行は host の `destroy()` を呼ぶ前にすべて無効化するので、`destroy()` 内の同期 refresh 等で再入しても旧 `readonly` の行は残りません。標準表示だけの行は再 mount せず DOM・展開状態を保ちます。

#### 6.4.1 エントリ操作（`entryActions`）

- `entryActions(entry, { locale, timeZone })` はホストが行ごとの操作（例: 自分のコメントの編集・削除）を返す同期 resolver です。戻り値は `{ id, label, accessibleLabel?, disabled?, onSelect(input) }` の配列、または `null` / `undefined` です。
- TimelineKit は標準の本文・2,000 code point preview・展開ボタン・actor / audience / 日時 / 詳細操作をそのまま描画し、その下へ `role="group"`（`timeline.entry.actions`）の native `<button>` を自分で作ります。ボタンは `TIMELINE_CSS` で theme・focus-visible ring・最小 2rem（coarse pointer では 2.75rem）の touch target・forced colors に従います。ホストは shadow root 内へ DOM・`<style>`・inline style を入れないため strict CSP と両立します。label は text として挿入し、HTML として解釈しません。
- 既定の accessible name は `timeline.entry.actionLabel`（`{action}: {actor}, {time}`）で、同じ「編集」ボタンが並んでも区別できます。`accessibleLabel` で上書きできます。
- resolver は `contentState: 'visible'` の行だけで、かつ `readonly` でないときだけ呼びます。`deleted` / `redacted` 行と readonly 中は変更操作を表示しません。認可判断はホストの責務で、表示した操作もサーバー側で再検査してください。
- resolver は行の作成時（`id` + `projectionVersion` の変更で行は作り直されます）と、`readonly` または resolver 自体の変更時に全行で再実行します。同じ projection の refresh では再実行しません。編集・削除後はホストが API 完了後に `refresh()` し、provider が `projectionVersion` を増やすか `contentState: 'deleted'` を返すことで行が更新されます。
- `onSelect` は `{ scope, entryId, projectionVersion, actionId }` だけを受け取ります（本文や DOM は渡しません）。scope / viewer / access 世代が変わった後、`readonly` になった後、destroy 後の古いボタンからは呼びません。resolver の例外・不正な action（`id` / `label` / `onSelect` 不足、空 label、重複 `id`）はその行の該当操作だけを落とし、`onSelect` の例外や reject された Promise（async callback）も一覧・composer を止めず、未処理の rejection にもしません。

### 6.5 DOM イベント

- `timeline-ready` は接続・設定完了後に接続世代ごとに 1 回、`timeline-state-change` / `timeline-error` / `timeline-entry-open` は必要な状態変化で発火します。`bubbles: true`、`composed: true`。`timeline-ready` は開始処理中に同期発火します（個別 property の自動開始では microtask 内）。Custom Element では append 前に listener を付けてください。関数 API では container / document 側で先に listener を付けます。
- detail は `timeline-ready` / `timeline-entry-open` が scope と entryId、`timeline-state-change` が scope・load phase・submission phase、`timeline-error` が scope・code・任意の diagnosticId だけです。本文・変更値・下書き・raw error を含めません。
- `timeline-draft-state` は T3 の標準 composer で発火します。detail は `{scope, audience, hasDraft, frozen, phase}` のみで、本文・receipt・raw error を含みません。ホストの状態変更 listener が同期に access 無効化・context 変更・destroy した場合、旧状態の error を後から発火しません。

### 6.6 dictionary

- `locale` は日時整形だけを決め、UI 文言は明示した `dictionary` が決めます。既定は英語辞書で、未定義キーは英語へ fallback します。値は常に textContent で描画し、HTML として解釈しません。
- テンプレートは `{name}` の literal 置換だけを行い、式を評価しません。
- 標準キー: `timeline.label`、`timeline.refresh`、`timeline.filterLabel`、`timeline.filterAll`、`timeline.filterHint`、`timeline.loadOlder`、`timeline.latest`、`timeline.endOfHistory`、`timeline.status.{unconfigured,loading,loadingMore,refreshing,count,countOne,filtered,olderRange,retention,stale,autoFollowStopped,empty,emptyFiltered,error,contractViolation,cursorExpired}`、`timeline.entry.{recorded,occurredLabel,details,initiatedBy}`、`timeline.entry.audience.{participants,internal}`、`timeline.entry.restricted.{redacted,deleted}`、`timeline.body.{showMore,showLess}`、`timeline.change.{before,after}`、`timeline.value.{null,empty,absent,redacted}`、`timeline.empty.title`。
- T3 composer の標準キー: `timeline.composer.{audienceLabel,label,hint,placeholder,byteCount,tooLong,invalid,check,retry,posting}`、`timeline.composer.audience.{participants,internal}`、`timeline.composer.audienceStatic`、`timeline.composer.audienceHint.{participants,internal}`、`timeline.composer.submit.{participants,internal}`、`timeline.submission.{checking,sending,pending,retryAfter,pendingManual,unknown,unknownManual,reconciliation,conflict,committed,committedProjectionPending,committedFiltered,committedRefreshing,committedRefreshFailed,rejected,rejectedUnknown,rejectedEdit,expired,requestFailed}`。
- ホストは任意で `eventType.<eventType>` を辞書に入れ、フィルタや将来の表示に使えます（own property のみ）。

### 6.7 T3 の標準 composer

- 入力は native `<textarea>` と radio / button のみです。Enter は改行、送信はボタンだけです。IME composition 中に送信する shortcut はありません。
- audience 既定は `internal`（許可されていなければ許可された方）で、文字ラベルと背景でも区別します。audience 別 draft はメモリ内だけで、切替時の自動転記、`localStorage` / `sessionStorage` / IndexedDB 保存を行いません。
- `sending` / `pending` / `unknown` は editor・audience・送信を凍結します。`committed` は送信 draft だけを消し、`rejected` は送信 text を編集可能な draft に戻します（次の送信は新しい ID）。`expired` / 照合待ちは編集を凍結します。
- 状態に応じて「状態を確認」「同じコメントを再送」を出し、標準の送信結果 notice は host composer でも隠しません。result action は入力 form の外側にあり、`readonly` で入力欄を外しても未解決投稿の照会は残します（再送は `readonly` 中は出しません）。
- `retryAfterMs` がある pending / unknown では、element が手動の status action を待機時間だけ無効化し、待機を文字で示します。headless controller は注入 scheduler がなければ暗黙の clock を持たず、手動照会は即時・同時 1 件です。自動照会は `retryAfterMs` と最小 interval を守ります。
- `committed` では element が `refresh()` を 1 回だけ行い、entry を直接挿入しません。refresh 失敗、`projection: 'pending'`、filter が `comment.created` を除外している場合は、保存済みのまま別の文言で示します。

### 6.8 T3 で実装しないもの

- Nobita adapter、rich 投稿、添付、メンション（T5 / T6）。
- 送信キュー、オフライン投稿、端末再起動後の自動照会。
- bundle サイズ測定、tarball consumer、主要 3 browser の対象バージョン確定（T4）。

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

## 9. T1 / T2 / T3 の成果物と、まだ実装しないもの

T1 / T2 / T3（SDK）で実装したもの:

- 純粋な Entry / Page / SubmissionStatus validator と表示変換（T1）。
- Node / ブラウザ共通の Headless 閲覧 Controller（T1）。
- `<timeline-kit>`、`createTimeline`、標準 renderer、日時・日付グループ、テーマ、ja/en、限定 slot、renderer 拡張、破棄（T2）。
- T3 の投稿状態機械（sending / pending / unknown / committed / rejected / expired、terminal 固定、同一 ID 照会・再送、任意 scheduler による最大 3 回の自動照会、detach）。
- T3 の plain composer（audience 別 draft、IME 安全な native textarea、送信凍結、状態別 action、標準送信結果 notice）。
- `examples/memory-provider/` の非永続・非認可 Provider 例（デモ専用）。
- unit test、Node smoke、3 engine の Playwright 試験（T2 / T3）、薄い閲覧専用デモ。

まだ実装しないもの:

- 導入先の本番認証・認可・可用性の保証。参照永続ホスト（SQLite / HTTP / 認可）はT3で実装・検証済みで、[参照ホスト](reference-host.md)と[受入追跡表](acceptance-tracking.md)に証跡と限界を記録する。
- Nobita / rich 入力、添付、メンション（T5 / T6）。
- ITSM 縦断例、配布 consumer、bundle サイズ測定、主要 browser の対象バージョン確定（T4）。

## 10. Migration notes

- [T1 headless viewer（G0 → T1）](migrations/T1-headless-viewer.md)
- [T2 embedding UI（T1 → T2）](migrations/T2-embedding-ui.md)
- [T3 comment composer（T2 → T3）](migrations/T3-comment-composer.md)

## 11. 関連 ADR

- [ADR-01 製品境界と依存](adr/ADR-01-product-boundary-and-dependencies.md)
- [ADR-02 イベントと projection](adr/ADR-02-events-and-projections.md)
- [ADR-03 ページングと cursor](adr/ADR-03-paging-and-cursors.md)
- [ADR-04 コメント確定の identity](adr/ADR-04-comment-commit-identity.md)
- [ADR-05 UI 拡張](adr/ADR-05-ui-extension.md)
- [ADR-06 配布と上限](adr/ADR-06-distribution-and-limits.md)

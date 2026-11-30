# TimelineKit

業務レコードの会話と出来事を、軽量な組み込み部品として表示するためのライブラリです。設計書 v0.1（2026-11-30）の **G0（契約確定）**、**T1（Headless 閲覧）**、**T2（埋め込み UI）**、**T3（plain 投稿と投稿状態機械、SDK 側）** までを実装した状態です。参照永続ホストは別担当で進行中で、本書はホスト受入を合格と主張しません。

- 独立リポジトリ。Nobita / Draflow の内部実装に依存しません。
- 実行時パッケージは `@timelinekit/core` と `@timelinekit/element` の 2 つだけです。
- 外部ランタイム依存は 0。開発用の TypeScript / Vitest / Ajv のみを devDependencies に置きます。
- 永続参照ホストは **Node.js 組込 `node:sqlite`（`DatabaseSync`）** を 1 種類だけ選定しました。サーバー実装と受入は別担当で進行中です。

## 現在の実装範囲

| 範囲 | 状態 |
|---|---|
| G0 契約（型・JSON Schema・fixture・ADR・依存境界） | 実装済み・承認済み |
| T1 純粋 core（Entry / Page / SubmissionStatus validator、表示変換） | 実装・unit test 済み（SDK 単体） |
| T1 Headless Controller（refresh / filter / loadMore / context / access / destroy / 保持上限 / 空ページ追跡 / cursor 循環検査） | 実装・unit test / Node smoke 済み（SDK 単体） |
| T1 メモリ Provider 例 | デモ専用で実装。永続性・認可・cursor 秘匿は保証しない |
| T2 Web Component / 関数 API / 標準 renderer / 日時・テーマ・ja・en / 限定 slot / 破棄 | 実装・3 engine の browser test 済み |
| T3 plain composer / 投稿状態機械（SDK） | 実装・unit test / 3 engine の browser test 済み。参照永続ホストは別担当で進行中・未承認 |
| T4 ITSM 縦断例 / 配布 consumer / サイズ・browser 測定 | 未着手 |

**受入は部分完了です。** SDK 単体で確認できたケースだけを [docs/acceptance-tracking.md](docs/acceptance-tracking.md) で部分合格として記録し、ホストの永続化・認可・原子的確定が必要なケースは合格にしていません。メモリ Provider や UI の試験でホスト側受入を代替しません。

T3 で plain 投稿を実装しました。標準 composer は、Provider が `submitComment` と `getSubmissionStatus` の両方を実装し、`readonly` でなく、`capabilities` が受付可能な audience と正の byte 上限を返したときだけ表示されます。`submit` は capabilities 未取得では fail-closed とし、ID 採番・Provider I/O を行いません。送信 snapshot は CRLF / CR を LF に正規化し（trim しない）、同一 ID で照会・再送します。

投稿結果が不明なときは `unknown` として扱い、新規 ID を自動作成しません。`resolveSubmission` は同じ ID で照会し、`retrySubmission` は照会結果が `unknown` のときだけ同一 ID・同一本文で再送します。`committed` / `rejected` は terminal で、後着の `pending` / `unknown` で退行しません。自動 status 照会は注入 scheduler がある場合だけ最大 3 回です。詳細は [T3 migration note](docs/migrations/T3-comment-composer.md) を参照してください。

## 必要環境

- Node.js **>= 24**（G0 検証は Node v26.13.0）
- pnpm **10.34.9**（`packageManager` で固定）

`node:sqlite` を使う参照ホストは Node 24 以降を前提にします。core と controller は Node で import できることを保証し、element はブラウザ専用で Node での import を保証しません。いずれも Node 専用 API を持ちません。

## コマンド

```sh
pnpm install
pnpm build       # core -> element の順に tsc で dist を生成
pnpm typecheck   # build 後、pure core / controller / element / tests を型検査
pnpm test        # Vitest（schema・fixture・validator・controller・docs・SQLite DDL）
pnpm smoke       # build 済み ESM を Node で読み、DOM なしの閲覧を確認
pnpm test:browser # Playwright（Chromium / Firefox / WebKit）で実ブラウザを確認
pnpm verify      # build + typecheck + test + Node smoke + 配布境界チェック
```

`pnpm test:browser` はテスト所有の Vite サーバーを `127.0.0.1:4173` で起動し、終了時に停止します。既存の DSH GUI（`127.0.0.1:56022`）は使用・変更しません。初回は `pnpm exec playwright install` で engine を用意してください。

`pnpm typecheck` は element が `@timelinekit/core` の宣言ファイルを解決するため、先に build を行います。`pnpm verify` が CI 相当の一括確認です。

## 公開エントリ

| エントリ | T1 の内容 |
|---|---|
| `@timelinekit/core` | JSON DTO 型、`LIMITS`、enum 相当の定数、`ValidationResult`、`validateTimelineEntry`、`validateTimelinePage`、`validateSubmissionStatus`、`createTextPreview`、`toEntryDisplayView` |
| `@timelinekit/core/controller` | `TimelineProvider`、`TimelineController`、`TimelineControllerState`、`createTimelineController`、投稿状態機械、`TimelineSubmissionScheduler`、`TimelineProviderError`、`TimelineSubmissionUnavailableError` |
| `@timelinekit/element` | `createTimeline`、`<timeline-kit>` の型、`CreateTimelineOptions`、`EntryRenderer`、plain composer、DOM イベント detail、slot / part / CSS 変数 |
| `@timelinekit/element/define` | `<timeline-kit>` を明示的に登録する副作用モジュール |
| `@timelinekit/element/locales/ja` | 日本語辞書 `ja`（静的データのみ） |
| `@timelinekit/core/schema/*.json` | `entry` / `page` / `submission-status` の JSON Schema 2020-12 |

公開エントリの追加は互換性判断の対象であり、追加自体を常に破壊的変更とは扱いません。既存エントリの削除・改名・意味変更を破壊的変更として扱います。G0 → T1 の差分は [T1 migration note](docs/migrations/T1-headless-viewer.md)、T1 → T2 の差分は [T2 migration note](docs/migrations/T2-embedding-ui.md)、T2 → T3 の差分は [T3 migration note](docs/migrations/T3-comment-composer.md) に記録しました。

### ヘッドレス利用例

```ts
import { createTimelineController } from '@timelinekit/core/controller';

const controller = createTimelineController({
  provider: hostTimelineProvider, // list() を実装したホストの Provider
  context: { scope: hostScope, viewerKey: hostSessionKey },
  createSubmissionId: hostCreateSubmissionId,
  filter: { eventTypes: ['comment.created'] },
  pageSize: 50,
});

controller.subscribe((state) => render(state));
await controller.refresh(); // 構築時は I/O しない
await controller.loadMore();
controller.destroy();
```

メモリだけの Provider 例は [examples/memory-provider/](examples/memory-provider/README.md) にあります。永続性・マルチテナント認可・cursor の秘匿を保証しないデモです。

### 要素と関数 API の利用例

```ts
import '@timelinekit/element/define';
import { ja } from '@timelinekit/element/locales/ja';

const element = document.querySelector('timeline-kit')!;
element.configure({
  context: { scope: hostScope, viewerKey: hostSessionKey },
  provider: hostTimelineProvider,
  createSubmissionId: hostCreateSubmissionId,
  dictionary: ja,
  locale: 'ja-JP',
  timeZone: 'Asia/Tokyo',
});
```

```ts
import { createTimeline } from '@timelinekit/element';

const timeline = createTimeline(hostContainer, {
  context: { scope: hostScope, viewerKey: hostSessionKey },
  provider: hostTimelineProvider,
  createSubmissionId: hostCreateSubmissionId,
  locale: 'en',
  timeZone: 'UTC',
  dictionary: {},
});
// 接続後に refresh を 1 回だけ行う。customElements への登録は不要。
timeline.destroy();
```

- `@timelinekit/element` は副作用なしです。`<timeline-kit>` の登録は `/define` の import だけで行います。
- 関数 API は native `div` と open shadow root を使い、`customElements` の登録・upgrade を必要としません。
- 属性は表示設定だけ（`theme`、`locale`、`time-zone`、`readonly`）です。属性変更は再描画のみで再取得しません。
- `scope`、`provider`、`createSubmissionId`、`renderers`、`dictionary`、`submissionScheduler`、`submissionPollIntervalMs` は property / `configure()` で渡します。JSON 属性にしません。
- 既定 locale は `en`、timeZone は `UTC`。`locale` は日時整形だけを決め、UI 文言は明示した `dictionary` が決めます。未定義キーは英語へ fallback します。
- デモは [apps/demo](apps/demo/index.html)（`pnpm exec vite` 等で配信）です。T2 の閲覧専用デモを維持しており、投稿フォームはありません（Provider が投稿 method を持たず、capabilities も空のため、標準 composer は DOM に現れません）。

### 投稿（composer）の利用例

```ts
import { createTimeline } from '@timelinekit/element';

const timeline = createTimeline(hostContainer, {
  context: { scope: hostScope, viewerKey: hostSessionViewKey },
  provider: hostCommentingProvider, // list + submitComment + getSubmissionStatus
  createSubmissionId: () => crypto.randomUUID(),
  locale: 'ja-JP',
  timeZone: 'Asia/Tokyo',
  dictionary: ja,
  // 任意: 自動 status 照会の timing をホストが決める場合
  submissionPollIntervalMs: 5000,
});

// committed では標準 UI が 1 回だけ refresh する。entry は SDK が直接挿入しない。
// 未解決投稿をホスト側で引き継ぐ場合:
// onSubmissionDetached({ scope, submissionId, reason }) => { ... } // body なし
```

- 標準 composer は `capabilities` が揃うまで表示されません。`readonly: true`、Provider の片 method 欠落、`commentAudiences: []`、`maxCommentBytes: 0` でも表示されません。
- `submit` は同じ Controller で未解決投稿が 1 件の間は no-op です。送信をやり直す場合は、まず `resolveSubmission()`、`unknown` のときだけ `retrySubmission()` を使います。
- `timeline-draft-state` の detail は `{scope, audience, hasDraft, frozen, phase}` だけで、本文を含みません。

## 設計上の固定点

- `schemaVersion` は `1`。未知の schemaVersion は検証エラー。
- `family` と `content.kind` は一致必須（`comment` / `change` / `activity`）。
- 表示順はホストが確定した登録順の新しい順。`occurredAt` や ID でクライアントが再ソートしない。
- ページングは opaque cursor。クライアントは cursor の内部を解析・生成しない。
- `projectionVersion` は同一閲覧文脈での内容版。同一 ID・同一版で内容が異なる応答は契約違反。
- `accessVersion` は認証主体または開示条件が変わると変わる。変更時は旧表示・下書き・未解決投稿の凍結本文を破棄する。
- 投稿は `submissionId` に束縛した冪等処理。`committed` / `rejected` は終端で、後着の `pending` / `unknown` で退行しない（T3）。
- 新規投稿は capabilities で fail-closed。送信 snapshot は LF 正規化・無 trim・UTF-8 byte 上限。結果不明時は同一 ID で照会し、`retrySubmission` は照会が `unknown` のときだけ同一 ID・同一本文で再送する（T3）。
- plain composer は native textarea とボタンだけを使い、Enter は改行。audience 別 draft はメモリ内のみで、scope・viewer・access・destroy で破棄する（T3）。
- 内部メモは対象外の閲覧者へ本文・actor・時刻・存在件数を返さない。`audience` は分類であり認可の証明ではない。
- `structured` 本文は表示（`plainText` のみ）に受け入れるが、v0.1 の投稿は `PlainBody` のみ。

## リポジトリ構成

| パス | 役割 |
|---|---|
| `packages/core` | 純粋な型、上限値、validator、表示変換、JSON Schema、合成 fixture |
| `packages/core/src/controller` | Provider、閲覧 Controller、状態 snapshot、投稿状態機械、自動照会 scheduler、エラー契約 |
| `packages/element` | `<timeline-kit>`、`createTimeline`、標準 renderer、plain composer、日時、テーマ、ja/en 辞書 |
| `apps/demo` | T2 の薄いデモ（閲覧専用。Custom Element と関数 API） |
| `examples/host` | 参照永続ホストの設計・SQLite DDL・実装（別担当で進行中） |
| `examples/memory-provider` | デモ専用の非永続・非認可 Provider 例 |
| `docs` | 公開契約、ADR、段階計画、受入追跡、参照ホスト設計、migration note |
| `scripts` | 配布境界チェック、Node smoke |
| `test` | リポジトリ横断の契約テスト（依存方向、docs、SQLite DDL、メモリ Provider、独立敵対テスト） |
| `test/browser` | Playwright harness / fixture / UI・ライフサイクル・a11y・視覚・投稿 composer 試験。`independent.spec.ts` は独立担当が所有 |

`apps/demo` と `examples/*` は workspace package ではありません。空の後続パッケージ（React wrapper、storage、Draflow 専用サーバー等）は作りません。

## 参照ホスト

`node:sqlite` の `DatabaseSync` を選定し、以下を G0 で設計しました。

- `BEGIN IMMEDIATE` + scope 順序行ロックによる確定登録順の採番
- `WAL`、`busy_timeout = 5000`、`foreign_keys = ON`
- scope / viewer / filter / viewId / accessVersion / upper / last に束縛したサーバー側 cursor（TTL 15 分）
- `(tenant, actor, submissionId)` の一意制約と payload fingerprint
- 確定結果キーの自動削除なし

DDL は [examples/host/schema.sql](examples/host/schema.sql)、設計は [docs/reference-host.md](docs/reference-host.md) です。DDL はテストで Node 組込 SQLite 上に実行し、構文と制約を確認しています。

## 設計書との関係

本リポジトリの `docs/` は、設計書 v0.1 の第 3〜9 章・第 12 章・第 15 章を具体形に落としたものです。設計書本体は別管理の Obsidian vault にあり、このリポジトリには複製していません。差分と未決定事項は各 ADR、migration note、最終報告に記録します。

## ライセンス

未選定です。G0 では `UNLICENSED` とし、両パッケージを `private: true` にしています。公開・配布の判断は T4 以降で行います。

## 注意

このワークスペースには、ユーザー所有の無関係な `dsh-flash-workers/` が存在します。`.gitignore` で除外し、TimelineKit のビルド・テスト・workspace 対象には含めません。

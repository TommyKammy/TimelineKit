# TimelineKit

業務レコードの会話と出来事を、軽量な組み込み部品として表示するためのライブラリです。設計書 v0.1（2026-11-30）の **G0（契約確定）** までを実装した状態です。

- 独立リポジトリ。Nobita / Draflow の内部実装に依存しません。
- 実行時パッケージは `@timelinekit/core` と `@timelinekit/element` の 2 つだけです。
- 外部ランタイム依存は 0。開発用の TypeScript / Vitest / Ajv のみを devDependencies に置きます。
- 永続参照ホストは **Node.js 組込 `node:sqlite`（`DatabaseSync`）** を 1 種類だけ選定しました。T3 で実装します。

## G0 の範囲

G0 は「公開型・JSON Schema・合成 fixture・依存方向・ADR・段階計画」を固定する段階です。次は **まだ実装していません**。

- Entry / Page の実行時 validator（T1、TK-01）
- Headless Controller の実装（T1、TK-03/TK-04）
- Web Component、`createTimeline`、標準 renderer（T2、TK-05〜TK-08）
- plain composer、モード別下書き、投稿状態（T3、TK-09〜TK-10）
- 永続参照ホストのサーバーと投稿の冪等処理（T3、TK-11〜TK-13）
- ITSM 縦断例、配布 consumer、サイズ測定（T4、TK-14〜TK-16）

G0 では、これらが実装すべき契約を型・JSON Schema・fixture・ADR で先に固定しています。G0 のテストは「契約の整合性」を検証するものであり、第 14 章の受入ケースを合格させたという意味ではありません。受入状況は [docs/acceptance-tracking.md](docs/acceptance-tracking.md) で管理します。

## 必要環境

- Node.js **>= 24**（G0 検証は Node v26.13.0）
- pnpm **10.34.9**（`packageManager` で固定）

`node:sqlite` を使う参照ホストは Node 24 以降を前提にします。core と controller は Node で import できることを保証し、element はブラウザ専用で Node での import を保証しません。いずれも Node 専用 API を持ちません。

## コマンド

```sh
pnpm install
pnpm build       # core -> element の順に tsc で dist を生成
pnpm typecheck   # build 後、pure core / controller / element / tests を型検査
pnpm test        # Vitest（schema・fixture・型整合・依存方向・docs・SQLite DDL）
pnpm verify      # build + typecheck + test + 配布境界チェック
```

`pnpm typecheck` は element が `@timelinekit/core` の宣言ファイルを解決するため、先に build を行います。`pnpm verify` が CI 相当の一括確認です。

## リポジトリ構成

| パス | 役割 |
|---|---|
| `packages/core` | 純粋な型、上限値、検証結果契約、JSON Schema、合成 fixture |
| `packages/core/src/controller` | Provider、Controller 状態 snapshot、投稿状態、エラー契約 |
| `packages/element` | Web Component の公開境界（G0 は型と定数のみ） |
| `apps/demo` | T2/T4 で作るデモの計画（G0 ではコードを置かない） |
| `examples/host` | 参照永続ホストの設計と SQLite DDL（G0 ではサーバーを実装しない） |
| `docs` | 公開契約、ADR、段階計画、受入追跡、参照ホスト設計 |
| `test` | リポジトリ横断の契約テスト（依存方向、docs、SQLite DDL） |

`apps/demo` と `examples/host` は G0 では workspace package ではありません。空の後続パッケージ（React wrapper、storage、Draflow 専用サーバー等）は作りません。

## 公開エントリ

| エントリ | G0 の内容 |
|---|---|
| `@timelinekit/core` | JSON DTO 型、`LIMITS`、enum 相当の定数、`ValidationResult` 等の契約型 |
| `@timelinekit/core/controller` | `TimelineProvider`、`TimelineController`、`TimelineControllerState`、投稿状態、`TimelineProviderError` |
| `@timelinekit/element` | `CreateTimelineOptions`、`EntryRenderer`、DOM イベント detail、slot / part / CSS 変数 |
| `@timelinekit/core/schema/*.json` | `entry` / `page` / `submission-status` の JSON Schema 2020-12 |

`@timelinekit/element/define` と `@timelinekit/element/locales/ja` は T2 で追加します。G0 では副作用モジュールや未確定の辞書キーを公開しません。

公開エントリの追加は互換性判断の対象であり、追加自体を常に破壊的変更とは扱いません。既存エントリの削除・改名・意味変更を破壊的変更として扱います。詳細は [docs/contracts.md](docs/contracts.md) を参照してください。

## 設計上の固定点

- `schemaVersion` は `1`。未知の schemaVersion は検証エラー。
- `family` と `content.kind` は一致必須（`comment` / `change` / `activity`）。
- 表示順はホストが確定した登録順の新しい順。`occurredAt` や ID でクライアントが再ソートしない。
- ページングは opaque cursor。クライアントは cursor の内部を解析・生成しない。
- `projectionVersion` は同一閲覧文脈での内容版。同一 ID・同一版で内容が異なる応答は契約違反。
- `accessVersion` は認証主体または開示条件が変わると変わる。変更時は旧表示・下書き・未解決投稿の凍結本文を破棄する。
- 投稿は `submissionId` に束縛した冪等処理。`committed` / `rejected` は終端で、後着の `pending` / `unknown` で退行しない。
- 内部メモは対象外の閲覧者へ本文・actor・時刻・存在件数を返さない。`audience` は分類であり認可の証明ではない。
- `structured` 本文は表示（`plainText` のみ）に受け入れるが、v0.1 の投稿は `PlainBody` のみ。

## 参照ホスト

`node:sqlite` の `DatabaseSync` を選定し、以下を G0 で設計しました。

- `BEGIN IMMEDIATE` + scope 順序行ロックによる確定登録順の採番
- `WAL`、`busy_timeout = 5000`、`foreign_keys = ON`
- scope / viewer / filter / viewId / accessVersion / upper / last に束縛したサーバー側 cursor（TTL 15 分）
- `(tenant, actor, submissionId)` の一意制約と payload fingerprint
- 確定結果キーの自動削除なし

DDL は [examples/host/schema.sql](examples/host/schema.sql)、設計は [docs/reference-host.md](docs/reference-host.md) です。DDL はテストで Node 組込 SQLite 上に実行し、構文と制約を確認しています。

## 設計書との関係

本リポジトリの `docs/` は、設計書 v0.1 の第 3〜9 章・第 12 章・第 15 章を G0 の具体形に落としたものです。設計書本体は別管理の Obsidian vault にあり、このリポジトリには複製していません。差分と未決定事項は各 ADR と最終報告に記録します。

## ライセンス

未選定です。G0 では `UNLICENSED` とし、両パッケージを `private: true` にしています。公開・配布の判断は T4 以降で行います。

## 注意

このワークスペースには、ユーザー所有の無関係な `dsh-flash-workers/` が存在します。`.gitignore` で除外し、TimelineKit のビルド・テスト・workspace 対象には含めません。

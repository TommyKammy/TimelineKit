# 参照永続ホスト（G0 設計）

Node.js 組込 `node:sqlite`（`DatabaseSync`）を使う参照ホストの G0 成果物です。

- [schema.sql](schema.sql): DDL。WAL、`foreign_keys`、`busy_timeout`、scope 順序行、Entry、投稿結果、opaque cursor、内部 source dedup テーブル。
- [../../docs/reference-host.md](../../docs/reference-host.md): 採番、cursor、冪等確定、認可、redaction の設計。
- [../../docs/contracts.md](../../docs/contracts.md): Provider / Controller の公開契約。
- [../../docs/acceptance-tracking.md](../../docs/acceptance-tracking.md): ホスト側の受入ケース。

## G0 の状態

G0 では **サーバー、認証、HTTP adapter、repository を実装していません**。DDL と設計だけを置き、`test/reference-host-schema.test.ts` が次を確認します。

- `:memory:` の Node 組込 SQLite で DDL が実行できる。
- `timeline_scope`、`timeline_entry`、`timeline_source_dedup`、`timeline_submission`、`timeline_cursor` と index が作られる。
- `PRAGMA user_version = 1`、`foreign_keys = 1`。
- redacted 行に `content_json` を残す insert が CHECK 制約で拒否される。
- redaction 後も `timeline_source_dedup` の内部キーが残り、再配送が重複しない。
- `rejected` の code / message が NULL・空・空白のみの場合に CHECK 制約で拒否される。

## T3 で実装するもの

1. `TimelineProvider` の `list` / `submitComment` / `getSubmissionStatus`。
2. `BEGIN IMMEDIATE` による scope 順序行ロックと position 採番。
3. scope / viewer / filter / viewId / accessVersion / upper / last / TTL に束縛した cursor。
4. `(tenant, actor, submissionId)` の冪等確定、fingerprint、terminal 固定。
5. source event の `(scope, source, sourceEventId)` dedup。開示用 `source_json` とは別の内部テーブルに保持する。
6. 内部メモの SQL レベルでの可視制御と、伏字時の `content_json = NULL` 更新。
7. 認証済み actor の導出。クライアントの actor 指定は受け付けない。

## 前提

- Node.js >= 24。G0 の検証は Node v26.13.0。
- 単一プロセス・単一ライターの参照実装。本番の水平分割・可用性はホストの責務。
- `node:sqlite` は参照ホストだけの依存であり、`@timelinekit/core` / `@timelinekit/element` の runtime 依存ではない。
- 認証・cookie / CSRF・通知・監査は、導入先ホストの既存基盤を使う。

## 実行しないこと

G0 の DDL テストは、永続性・認可・原子的確定・障害復旧の受入ではありません。メモリ DB と DDL だけで第 14 章のホスト側ケースを完了にしません。

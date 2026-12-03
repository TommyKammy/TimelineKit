# 実装段階計画

設計書 v0.1 第 13 章の Phase を、G0 の成果と次の変更単位に落としたものです。受入ケースの追跡は [acceptance-tracking.md](acceptance-tracking.md)、公開契約は [contracts.md](contracts.md) を参照してください。

> v0.1の後続機能を具体化する新しい計画は[v0.2の受入記録](v0.2-acceptance-tracking.md)を参照してください。本書のT1〜T4の成果・T5/T6延期の記載はv0.1段階の記録として残し、v0.2の実装完了を意味しません。

## 現在の状態

| Phase | 状態 | 内容 |
|---|---|---|
| G0 契約確定 | **完了・管理者承認** | 型、JSON Schema、合成 fixture、ADR、README、テスト/ビルド基盤 |
| T1 Headless 閲覧 | **完了・管理者承認（SDK 単体）** | 純粋 core、validator、Controller、ページ系列、メモリ Provider。投稿状態機械は T3 |
| T2 埋め込み UI | **完了・管理者承認** | Web Component、関数 API、標準 renderer、日時、テーマ、ja/en、限定 slot、破棄。browser 試験済み |
| T3 コメント | **完了・管理者承認** | plain composer、モード別下書き、投稿状態機械、参照SQLite/HTTPホスト、認可・永続冪等性 |
| T4 v0.1 統合 | **完了・管理者承認（参照実装・検証範囲を明記）** | 実SQLite/HTTPのITSM・購買申請、tarball consumer、bundle/性能測定、独立browser縦断、ガイド |
| T5 任意リッチ入力 | 延期 | Nobita adapter、rich 投稿契約、本文 renderer、形式版 |
| T6 追加機能 | 延期 | 添付、メンション、同期、編集等から個別選択 |

以下の各段階の成果説明は、その段階を終了した時点の記録です。G0 は契約の整合性、T1 は SDK 単体の閲覧範囲を確認しました。永続化・認可・原子的確定は T3、実HTTPのbrowser縦断・配布・測定は T4 で追加し、現在のケース別判定と残る未検証は[受入追跡表](acceptance-tracking.md)に集約します。

## T1 の成果物（SDK 単体）

- `validateTimelineEntry` / `validateTimelinePage` / `validateSubmissionStatus` と `createTextPreview` / `toEntryDisplayView`。
- `createTimelineController`（refresh / loadMore / setContext / setFilter / invalidate / destroy、世代・保持上限・空ページ追跡・cursor 循環検査）。
- `examples/memory-provider`（デモ専用。永続性・認可・cursor 秘匿を保証しない）。
- unit test、独立敵対テスト、build 済み ESM の Node smoke（`pnpm smoke`）。
- 投稿メソッドは契約を保ったまま未提供（`SUBMISSION_UNAVAILABLE` で reject）。T3 で実装する。

## G0 の成果物

- 独立 pnpm workspace。`packages/core`、`packages/element`、`apps/demo`、`examples/host`、`docs`。
- `@timelinekit/core` と `@timelinekit/core/controller` の公開型、実行時定数、検証結果契約。
- `@timelinekit/element` の埋め込み境界、DOM イベント detail、slot / part / CSS 変数。
- Draft 2020-12 の JSON Schema 3 種と、Ajv strict mode で検証する合成 fixture。
- ADR-01〜ADR-06。
- Node 組込 `node:sqlite` を選定した参照ホスト設計と DDL。
- schema / fixture / 型整合 / 依存方向 / docs / SQLite DDL のテスト。
- `pnpm verify` による build → typecheck → test → package boundary check。

## T1 Headless 閲覧（実装内容・完了条件）

### 目的

DOM なしで、取得・フィルタ・手動更新・旧応答棄却・上限処理・ページ系列が動く状態にする。

### 実装

| Issue | 変更単位 | 内容 |
|---|---|---|
| TK-01 | 型検証 | `ValidateTimelineEntry` / `ValidateTimelinePage` / `ValidateSubmissionStatus` の実装。byte 上限、ネスト、安全でないキー、scope、同版矛盾、重複統合 |
| TK-02 | 公開 exports | `core` と `/controller` の実装 export、依存境界テストの更新 |
| TK-03 | list と cursor | `createTimelineController`、`refresh`、`loadMore`、ページ系列、同一 cursor 反復の拒否、空ページ追跡上限 |
| TK-04 | 世代と破棄 | session / access / list 世代、`setContext`、`setFilter`、`invalidate`、`destroy`、旧応答の棄却 |
| — | メモリ Provider | UI 確認用の非永続 Provider。永続性・認可の証明に使わない |

### T1 で最初に検査する契約

G0 の型は次の検査を書けるようにしてある。

1. **opaque cursor の循環**: 同じ cursor の再返却を `CURSOR_REPEATED` / `CONTRACT_INVALID` とし、追跡を停止する。cursor を解析・生成し直さない。
2. **空ページの自動追跡 3 回上限**: `pagination.autoFollowStopped` を立て、無制限要求にしない。
3. **DTO / Entry / cursor の UTF-8 上限**: `LIMITS` の byte 値で停止し、文字数と混同しない。空 cursor は schema の `minLength: 1` で拒否する。JSON Schema の `maxLength: 8192` は文字数の必要条件にすぎないため、非 ASCII の 8192 文字が 8 KiB を超える負試験を T1 で追加する。
4. **異版のページ重複**: `PAGE_SERIES_BROKEN` / `PROJECTION_CONFLICT` とし、新しい `viewId` 系列で再取得する。古い系列へ merge しない。
5. **access 応答での破棄**: `accessVersion` 変更または `invalidate({reason:'access'})` で entries / cursor / capabilities / 下書き / 凍結本文を破棄する。
6. **submit / status と一覧世代の独立**: `generations.session` / `access` は投稿と照会を守り、`generations.list` は一覧だけを進める。filter 変更で未解決投稿を捨てない。
7. **確定結果の退行・矛盾**: `committed` / `rejected` を terminal に固定し、後着 `pending` / `unknown` で戻さない。矛盾は `SUBMISSION_TERMINAL_CONFLICT`。
8. **destroy 時の detached 通知の一度性**: `onSubmissionDetached` を一度だけ呼び、destroy 完了後には呼ばない。本文を渡さない。
9. **エラー・status message の上限**: UTF-8 4 KiB を超える/不正な message は固定の定型 fallback に置き換え、本文・stack・raw response を echo しない。

### 終了条件

- Node だけで core と controller を import でき、DOM / fetch / Nobita / Draflow に依存しない。
- 合成 fixture の positive / negative がすべて期待どおり。
- 旧応答、同一 cursor、空ページ、上限、scope 変更のテストが通る。
- `docs/acceptance-tracking.md` の D01〜D10、P01 の該当行を更新できる。

## T2 埋め込み UI（実装内容・完了条件）

### 目的

ホストのレコード詳細画面へ、標準の閲覧 UI を少ない設定で埋め込める状態にする。投稿 UI は T3 に残す。

### 実装

| 変更単位 | 内容 |
|---|---|
| 関数 API | `createTimeline(container, options)`。native `div` + open shadow root で動作し、custom element の登録を要求しない。接続後に初回 refresh を 1 回 |
| Web Component | `<timeline-kit>`。`@timelinekit/element/define` の import だけで登録。通常 import は副作用なし。upgrade 前 property の引継ぎ、`configure()`、`setContext()`、`refresh()`、冪等な `destroy()` |
| 標準表示 | コメントカード、変更行、活動行、日付グループ、正確な `<time datetime>`、`occurredAt` の別表示、内部メモの文字ラベル、制限行、未知 eventType の summary fallback、2,000 code point preview の展開 |
| 状態表示 | loading / empty / filtered empty / stale / error / cursor 期限切れ / 保持上限 / 古い範囲 / latest 導線。polite status 1 つ、list の `aria-busy` |
| フィルタ | 現在の保持範囲と選択中 filter から種別 option を再構築。`setFilter()` で一覧世代を更新 |
| renderer | `EntryRenderer` の mount / destroy、行単位の例外隔離、own-property lookup、projectionVersion / locale / timeZone / dictionary / registry / 世代変更での安全な再 mount |
| テーマ・locale | light / dark / auto、system font、reduced motion、forced colors、ja/en、英語 fallback、CSS 変数、parts、限定 slot |
| ライフサイクル | 複数 instance の独立、切断 / 再接続の新接続世代、destroy 後の遅着応答・イベント停止、host 再入時の初回取得非上書き、refresh の行 DOM / focus / scroll 維持 |
| デモ・試験 | `apps/demo`（閲覧専用）、`test/browser`（Playwright / Vite）、light / dark / 320px スクリーンショット |

### 終了条件と結果

- `pnpm verify`: build / typecheck / Vitest / Node smoke / package boundary。
- `pnpm test:browser`: Playwright 3 engine。T2 実装時点で 174 test（chromium / firefox / webkit 各 58、うちスクリーンショット 2 件は chromium 以外 skip）を実行し、172 passed / 2 skipped。
- U01〜U05、P04 の browser で確認できた範囲を [受入追跡表](acceptance-tracking.md) に記録した。screen reader 実機、IME 送信、ホスト認可、bundle サイズ、tarball は未検証のまま。
- plain composer / 投稿状態機械は T3。T2 の標準 UI に入力欄・送信ボタンはない。

## T3 コメントと永続ホスト

SDK 側（`flash-t3-sdk`）で実装・検証したもの:

- plain composer、関係者向け / 内部メモのモード別下書き、送信凍結、状態別 action。
- `submissionId`、LF 正規化 snapshot、`sending` / `pending` / `unknown` / `committed` / `rejected` / `expired`。
- terminal 固定、同一 ID 照会、lookup-first の同一 ID 再送、矛盾 terminal の `SUBMISSION_TERMINAL_CONFLICT`、不正 receipt の `SUBMISSION_RECEIPT_INVALID`。
- 注入 scheduler による最大 3 回の自動照会、`retryAfterMs` と最小 interval、context / access / destroy の detach と遅着破棄。
- `timeline-draft-state`（本文なし）、committed 後の 1 回 refresh、refresh 失敗・projection pending・filter 外の保存済み表示。

参照ホスト（`flash-t3-host`、実装・検証済み）:

- `node:sqlite` 参照ホスト: `BEGIN IMMEDIATE`、WAL、busy_timeout、scope 順序行、opaque cursor、冪等結果、内部 `timeline_source_dedup`。
- commit 直後の応答喪失、別接続の並行再送、権限変更を試験。使用済みキーは無期限保持方式でredaction・再起動後の安全性を確認し、期限切れ方式を実装・検証したとは主張しない。

終了条件: C01〜C10、A01〜A08、D03〜D06、D09 の該当行を更新できる。SDK・参照ホストとも[受入追跡表](acceptance-tracking.md)を更新済み。実browser縦断、配布・計測はT4、実機の読み上げ・IMEや本番運用保証は未検証として分離する。

## T4 v0.1 統合

- ITSM チケットの縦断例（担当者画面 / 利用者画面）と、別の `subject.type` の例。
- 配布 tarball の空 consumer、型検査、通常 import、Custom Element 登録。
- 最小 consumer の bundle サイズ測定（minified / gzip / Brotli）と予算との差の記録。
- browser 試験（Chromium / Firefox / WebKit の実行版を記録。WebKit automationをSafari製品版の実機試験と混同しない）。
- Provider 実装ガイド、移行方針、リリース文書。
- 終了条件: 第 14 章の必須ケースを、SDK 単体とホスト側の区別を保って完了する。P02 / P03 / I01〜I03 を含む。

## T5 / T6（v0.1 の完成範囲外）

- T5: Nobita adapter、rich 投稿契約、安全な本文 renderer、形式版検証。plain 利用へ依存を追加しない。
- T6: 添付、メンション、リアルタイム同期、編集等から必要性の確認されたものを個別に選ぶ。

## 依存とリスク

| リスク | 対応 |
|---|---|
| JSON Schema と TypeScript 型の drift | enum / キー / 上限をテストで一致させ、schema 変更時に fixture を更新する |
| core への DOM / I/O 混入 | `tsconfig.pure.json` と依存方向テストで検査する |
| cursor からの情報漏えい | 位置入り token を使わず、サーバー側乱数参照 + 束縛 + TTL にする |
| 投稿の重複・結果不明 | submissionId + fingerprint + terminal 固定 + 同一 ID 照会 |
| 権限変更の取りこぼし | `accessVersion` と `invalidate({reason:'access'})` を契約にし、T1/T3 で試験する |
| サイズ予算の未測定 | T4 まで実測値を主張しない。測定条件と consumer を先に固定する |
| Node 組込 SQLite の API 変更 | 参照ホストだけの依存に閉じ込め、core / element へ持ち込まない |

## 検証コマンド

```sh
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm test:browser
pnpm verify
```

G0 のテストは、schema の Ajv コンパイル、fixture の正負、型と schema のキー・enum・上限の一致、依存方向、公開 exports、docs の受入 ID とリンク、SQLite DDL の実行を確認します。

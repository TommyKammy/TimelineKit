# ADR-05 UI 拡張

## 状態

採用（G0、2026-11-30）。Web Component と標準表示は T2（TK-05〜TK-08）。

## 背景

TimelineKit はホストアプリへ埋め込む部品であり、標準の表示と入力を小さく保ちながら、イベント固有の表示だけをホストが拡張できる必要がある。Nobita の rich 入力は任意の後続機能であり、初期版の前提にしない。JSON の `eventType` や URL からコードを読み込む設計は、XSS と任意コード実行の入口になる。

設計書 v0.1 第 9 章は、限定的な slots、公開 parts、CSS 変数、5 つの DOM イベント、ホスト登録 renderer を定めている。

## 決定

1. `@timelinekit/element` はブラウザ専用エントリとし、Node での import 保証は core と controller に限定する。通常 import でカスタム要素を自動登録せず、`@timelinekit/element/define` の副作用を明示する（T2 で追加）。
2. 関数 API `createTimeline(container, options)` と Custom Element `<timeline-kit>` は同じ Provider 契約と Controller を使う。`configure()` は必須設定が揃うまで取得を開始せず、接続済みなら一度だけ同期に初回取得を始める。接続済み CE の必須 property 個別設定は、設定完了後の microtask で一度だけ開始し、同一同期 block の静的 option を取り込む。保留開始は接続世代が所有し、切断・永久 destroy で取り消す。初期設定後の scope / viewer 変更は `setContext()` を使う。
3. scope、Provider、本文、credentials、renderer、`createSubmissionId` は JSON 文字列属性にしない。型付き property または `configure()` から渡す。属性は theme、locale、time-zone、readonly 等の単純な表示設定に限定する。
4. 標準表示は plain text を text node / `textContent` で描画する。`summary`、`actor.label`、field label、エラー message も同様に非信頼テキストとして扱い、HTML として解釈しない。リンクの自動変換、外部画像の自動読込、`eval`、`new Function`、JSON からの module import を行わない。
5. `EntryRenderer` は `eventType` ごとにホストがコードで登録する信頼済み拡張である。sandbox ではない。受け取るのは認可済み Entry だけで、認証トークンや DB 接続を context に渡さない。renderer の例外はその行の安全な汎用表示へフォールバックし、他の行や composer を停止させない。`EntryRendererRegistry` の lookup は own-property のみとし、prototype chain のキー（`constructor`、`__proto__` 等）を renderer として解決しない。
6. `projectionVersion` が変わった行は、古い renderer を `destroy()` して再マウントする。複雑な差分更新 API は必要になるまで追加しない。
7. slots は `header-extra`、`empty-state`、`composer` の 3 つ。カスタム composer も送信は Controller を通し、第 8 章の下書き・結果不明契約を満たす。CE には `submissionController: TimelineSubmissionHandle | null` を公開し、凍結 wrapper の `getState` / `subscribe` / `submit` / `resolveSubmission` / `retrySubmission` だけを委譲する。同一接続の context 更新には追従し、再接続には追従しない。完全な Controller を CE から公開せず、関数 API の `.controller` は維持する。標準の status とエラーを拡張 UI で見えなくしない。
8. parts は `root`、`header`、`status`、`list`、`entry`、`comment`、`activity`、`composer`、`submit-button`、`pagination`。内部 DOM の全階層は公開しない。
9. CSS 変数は `--timeline-background`、`--timeline-text`、`--timeline-muted`、`--timeline-border`、`--timeline-accent`、`--timeline-internal-background`、`--timeline-font-family`、`--timeline-radius`。フォントはシステムフォントを既定とし、外部 CDN を自動取得しない。
10. DOM イベントは `timeline-ready`、`timeline-state-change`、`timeline-entry-open`、`timeline-draft-state`、`timeline-error`。detail は scope の識別、entryId、操作状態、診断コード等の必要最小限に限定し、本文、変更値、下書き、秘密、raw error を載せない。
11. `timeline-entry-open` を受けたホストが現在の権限を確認して詳細画面へ案内する。TimelineKit は承認・再実行・外部処理の action 実行器を持たない。描画・更新・再マウントで投稿や業務処理を発火しない。
12. locale の既定は `en`、timeZone の既定は `UTC`。端末設定へ暗黙に依存せず、ホストが利用者設定を明示する。日本語辞書は T2 で追加する。`TimelineDictionary` の lookup は own-property のみとし、prototype chain のキーを文言として解決しない。未定義キーは英語へ fallback し、翻訳文字列を HTML として解釈しない。
13. 複数 instance 間で scope、cursor、下書き、辞書を共有しない。destroy は冪等で、listener・observer・遅着通知を残さない。
14. Nobita composer adapter は T5 の任意機能とする。v0.1 の投稿は `PlainBody` のみで、structured 本文は表示（`plainText`）に限定する。Nobita の JSON 型を core から import しない。
15. アクセシビリティは初期の受入条件であり、4 OSS の参照や実装だけで達成としない。標準要素、DOM 順と読み上げ順の一致、色だけに意味を担わせない表示、IME 変換中の Enter で送信しないこと等を T2 で検証する。

## 結果

- G0 の `@timelinekit/element` は型と定数だけを export し、`createTimeline` / `configure` の実装を持たない。
- `@timelinekit/element/define` と `@timelinekit/element/locales/ja` は G0 の exports に含めない。T2 で副作用と辞書キーを確定してから追加する。
- `EntryRenderer`、`TimelineDomEventDetailMap`、`TIMELINE_SLOTS`、`TIMELINE_PARTS`、`TIMELINE_CSS_VARIABLES`、`TIMELINE_DOM_EVENTS` が公開契約になる。
- DOM イベント detail の型は本文を持たない。`SubmissionState.body` を detail へコピーしない。

## 代替案

- **行全体を slot で置き換える**: 標準の status / エラー / アクセシビリティ契約が失われるため不採用。
- **JSON の eventType / URL から renderer を自動解決**: 任意コード実行の入口になるため不採用。
- **HTML 文字列を標準 renderer で受け入れる**: sanitization を自作することになり、外部依存ゼロの原則と両立しないため不採用。
- **Nobita を初期依存にする**: 導入しない利用例が成立しなくなるため不採用（T5 の任意 adapter へ延期）。

## 公開契約への影響

`CreateTimelineOptions`、`TimelineElementConfig`、`TimelineKitElement`、`TimelineInstance`、`EntryRenderer`、`TimelineDomEventDetailMap`、`TIMELINE_*` 定数に影響する。parts / slots / CSS 変数 / DOM イベント名は互換性対象であり、削除・改名は破壊的変更である。

## 追補（2026-12-03、Prood 採用準備: Issue #3 / #5 / #6）

すべて追加のみで、既存の parts / CSS 変数 / renderer 契約の削除・改名はない。

- **strict CSP（#3）**: 標準スタイルは `<style>` 要素ではなく、document ごとに 1 つの constructed `CSSStyleSheet` を shadow root の `adoptedStyleSheets` へ参照数管理で追加する。`default-src 'self'`（`'unsafe-inline'` なし）でも違反 0 で描画する。
- **ホスト操作（#5）**: `entryActions` resolver を追加する。ホストは `{ id, label, accessibleLabel?, disabled?, onSelect }` の記述子だけを返し、ボタンの DOM・スタイル・アクセシビリティは TimelineKit が作る。決定 11 の「action 実行器を持たない」は維持し、TimelineKit は押下をホストの `onSelect` へ識別情報（scope / entryId / projectionVersion / actionId）だけで渡す。`readonly` と `contentState !== 'visible'` では resolver を呼ばない。parts に `entry-actions` / `entry-action` を、`EntryRendererContext` に `readonly` を追加する。
  - 不採用: renderer に標準本文の描画 helper を渡す案（ホスト DOM が shadow root 内に入り、strict CSP 下ではスタイルを当てられない）。行全体の置換（決定 4・代替案と同じ理由）。
- **CSS 変数（#6）**: `--timeline-surface`、`--timeline-on-accent`、`--timeline-control-border` を任意変数として追加する。未指定時は従来の内部値へ fallback し、既定表示は変わらない。

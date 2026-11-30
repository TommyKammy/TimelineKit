# T2 埋め込み UI（T1 → T2）

T2 で追加・確定した公開差分です。G0 の型と T1 の SDK 契約は維持し、追加はすべて互換性判断の対象として記録します。

## 公開エントリの追加

| エントリ | 内容 |
|---|---|
| `@timelinekit/element` | `createTimeline` と `<timeline-kit>` の実装。通常 import は副作用なし |
| `@timelinekit/element/define` | `<timeline-kit>` を 1 回だけ登録する副作用モジュール |
| `@timelinekit/element/locales/ja` | 日本語辞書 `ja`（静的データ、副作用なし） |

`package.json` の `sideEffects` は `["./dist/define.js"]` とし、`define` だけを副作用モジュールとして明示しました。element の Node import は保証対象外です。ビルド成果物の確認は静的検査、実行時確認は browser 試験で行います。

## 型の変更

- `TimelineInstance.element` は `TimelineKitElement` から `HTMLElement` に変更しました。関数 API は custom element を生成せず、native `div` に open shadow root を作るためです。`controller` と `destroy()` は同じです。
- `createTimeline` は戻り値の `controller` で `setContext` / `setFilter` / `refresh` / `invalidate` / `destroy` を利用できます。element は `configure` / `setContext` / `refresh` / `destroy` と型付き property を提供します。

初期の利用は `createTimeline` だけを使う場合でも custom element の登録を要求しません。逆に `<timeline-kit>` は `/define` の import を要求し、`@timelinekit/element` の import だけでは登録されません。

## 挙動の確定

1. `createTimeline` は mount 後に初回 `refresh()` を 1 回だけ行います。`<timeline-kit>` は `configure()`（または必要な property）が揃って接続された時点で初回取得を 1 回行います。接続後の再設定は `setContext()` を使います。
2. 属性は `theme` / `locale` / `time-zone` / `readonly` に限定し、変更は再描画のみで provider を呼び直しません。`locale` は日時整形だけを決め、UI 文言は `dictionary` が決めます。既定は `en` / `UTC` です。
3. upgrade 前 property の引継ぎ、切断・再接続時の新接続世代、`destroy()` の冪等性、`timeline-ready` 時の host 再入（refresh / setContext / destroy）に対する初回取得の非上書きを実装しました。
4. 同一 `id` + `projectionVersion` の refresh は行 DOM と renderer handle を再利用します。`projectionVersion` 変更、locale / timeZone / dictionary / renderers 変更、context / access 世代変更、destroy で renderer を destroy して再 mount します。
5. `EntryRendererRegistry` と `TimelineDictionary` は own-property lookup のみです。renderer の例外は行単位で標準表示へ fallback し、destroy 例外も隔離します。
6. 本文は最大 2,000 code point の preview から開始し、native button で展開・折りたたみます。展開状態は同じ版の refresh で維持します。`structured` は `plainText` のみ表示します。
7. 日付グループは `recordedAt` を指定 `timeZone` で整形した連続 run ごとに作ります。正確な日時は可視の `<time datetime>` です。`occurredAt` は別行に表示します。
8. 未知の `eventType` は `summary` のみの汎用行、`redacted` / `deleted` は固定の制限文言と記録日時だけを表示します。
9. status は 1 つの polite live region に限定し、loading は読み上げません。list は `aria-busy` で更新状態を示します。
10. 種別フィルタは現在の保持範囲と選択中 filter から毎回作り直し、旧 scope / access 世代の eventType を持ち越しません。

## 未実装

- plain composer、下書き、送信状態、`timeline-draft-state`（T3）。標準 UI に入力欄・送信ボタンはありません。
- `composer` slot はホスト所有 UI の領域だけを提供し、TimelineKit は送信を実行しません。
- rich 入力 / 本文 renderer（T5）、bundle サイズ測定・tarball consumer・主要 browser の対象バージョン確定（T4）。

## 検証

- `pnpm verify`（build / typecheck / Vitest / Node smoke / package boundary）。
- `pnpm test:browser`（Playwright、Chromium / Firefox / WebKit）。テスト所有の Vite サーバーを `127.0.0.1:4173` で起動・終了し、既存の DSH GUI は使用しません。
- `test/browser/independent.spec.ts` は独立担当が所有し、実装担当は編集していません。
- light / dark / 320px のスクリーンショットを `test/browser/screenshots/` に生成します。画像は実行環境のフォント描画に依存します。

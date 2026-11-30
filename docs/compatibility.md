# 互換性（TimelineKit v0.1 / T4）

この文書は、リポジトリで**実際に検証した engine と範囲**を記録します。検証していない engine を「対応済み」と表現しません。数値や engine version は実行時点のもので、将来の patch を保証するものではありません。

## 1. 検証済みの実行環境

| 環境 | 検証した version | 検証内容 | 状態 |
|---|---|---|---|
| Node.js | **v26.13.0**（macOS arm64） | core / controller の tarball consumer 型検査・実行、DOM なし | 検証済み |
| pnpm | **10.34.9** | `pnpm pack`、`pnpm install --ignore-scripts --offline`、workspace 検証 | 検証済み |
| TypeScript | **7.0.2** | consumer の `tsc --noEmit`、NodeNext 解決、`.d.ts` 読み込み | 検証済み |
| Vite | **8.4.0**（Rolldown 1.3.4、minify `oxc`） | P02 の bundle 測定、P03 の browser bundle | 検証済み |
| Playwright | **1.65.1** | P03 consumer の Chromium 起動 | 検証済み |
| Chromium（Playwright） | **159.0.8154.6** | P03 consumer、T2 / T3 browser suite、T4 統合 suite（実 HTTP / 実 SQLite） | 検証済み |
| Firefox（Playwright） | **159.0** | T2 / T3 browser suite、T4 統合 suite（T4 tarball consumer では再実行していない） | 検証済み |
| WebKit（Playwright） | **27.2** | T2 / T3 browser suite、T4 統合 suite（T4 tarball consumer では再実行していない） | 検証済み |

P03 の実行結果は `Chromium 159.0.8154.6`、page error 0、console error 0、同一 origin 以外の request 0 です。T2 / T3 の 3 engine suite の証跡は [acceptance-tracking.md](acceptance-tracking.md) にあります。

### 宣言しているが未検証の範囲

- `engines.node` は `>=24.0.0` ですが、**Node 24.x / 25.x では実行していません**。検証済みは Node v26.13.0 だけです。
- Firefox / WebKit は T2 / T3 browser suite と T4 統合 suite で確認した version です。T4 の tarball consumer は Chromium のみで再実行しました。
- **Playwright の WebKit 27.2 は Safari 製品版と同一ではありません。** macOS / iOS の Safari 実機、Safari Technology Preview、モバイル browser は未検証です。
- npm / yarn / Bun による install・解決は未検証です。検証は pnpm 10.34.9 のみです。
- TypeScript 5.x / 6.x の consumer は未検証です。検証した moduleResolution は NodeNext（consumer 型検査）と Bundler（Vite bundle）です。
- Windows / Linux での実行は未検証です（検証は macOS arm64）。

## 2. パッケージ別の互換性

| entry | Node / SSR | browser | DOM | 備考 |
|---|---|---|---|---|
| `@timelinekit/core` | 可 | 可 | 不要 | 純粋。fetch / DB / 実時刻 / 乱数 / DOM に依存しない |
| `@timelinekit/core/controller` | 可 | 可 | 不要 | `AbortSignal` と Provider I/O を使う。暗黙の timer / clock を持たない |
| `@timelinekit/element` | 対象外 | 可 | 必要 | shadow DOM、`customElements`（`/define` 使用時）、`document` を使う |
| `@timelinekit/element/define` | 対象外 | 可 | 必要 | `<timeline-kit>` を 1 回だけ登録する副作用 entry |
| `@timelinekit/element/locales/ja` | 可（静的データ） | 可 | 不要 | import 自体は副作用なし |
| `@timelinekit/core/schema/*.json` | 可 | 可 | 不要 | JSON Schema 2020-12 |

### SSR の保証範囲

SSR で保証するのは **`core` と `controller` だけ**です。これらは Node で import・実行でき、DOM を要求しません。

`element` のサーバー描画は対象外です。`@timelinekit/element` は browser entry であり、Node での import を契約として保証していません。`@timelinekit/element/define` は `customElements` が無い環境で何もしない guard を持ちますが、それは SSR 描画の保証ではありません。`createTimeline` / `<timeline-kit>` は `document`・shadow DOM・custom element の実行環境を必要とします。

### モジュール形式

- ESM のみです。`package.json` は `"type": "module"`、`exports` は `types` と `import` を持ちます。`require` condition、CJS、UMD は提供しません。
- TypeScript は `module: "NodeNext"` / `moduleResolution: "NodeNext"` で検証しています。bundler 側は `moduleResolution: "Bundler"` でも解決できる構成です（Vite 8.4.0 で検証）。
- `@timelinekit/element` は `sideEffects` に `./dist/define.js` だけを宣言しています。通常 entry の import は副作用なしです。

## 3. browser 機能の前提

標準 element は、現行の evergreen browser が持つ次の機能を前提にしています。polyfill は同梱しません。

- Shadow DOM（open）、Custom Elements（`/define` を使う場合）
- CSS custom properties、`color-scheme`、`prefers-color-scheme`
- `container-type: inline-size` と container query
- `oklch()` 色関数
- `forced-colors`、`prefers-reduced-motion`
- native `<textarea>`、`<button>`、`<input type="radio">`

正確な最低 version は engine ごとに検証していません。P02 の bundle は `target: "es2022"` で、それより古い構文への transpile は行いません。したがって「es2022 と上記 CSS 機能を持つ現行 browser」が実用上の前提で、**検証済みなのは上表の version だけ**です。

## 4. 配布物の互換性

- package version と DTO の `schemaVersion` は別です。v0.1 候補は `schemaVersion: 1` のみを受け付け、package version は `0.0.0` のまま非公開です。
- 未知の `eventType` は、既知 family かつ認可済み `summary` がある場合だけ汎用行へ fallback します。未知の `schemaVersion` は検証エラーです。
- 公開 entry の削除・改名・意味変更は破壊的変更です。追加は互換性判断の対象です。v0.x でも破壊的変更には migration note と fixture 更新を付けます。
- 配布物は `private: true` / `UNLICENSED` で、npm namespace の確保・publish は行っていません。registry からの install はこの版では想定していません。

## 5. 再現コマンド

```sh
pnpm build
pnpm verify:consumers   # P01 / P03、実 Chromium 1 engine
pnpm test:browser       # T2 / T3 の 3 engine suite（既存）
pnpm verify:bundles     # P02 の記録照合
```

P03 の consumer 検証は `verify:consumers` が行い、browser は Chromium のみです。3 engine の UI suite は `test:browser` で、T2 / T3 の既存試験です。T4 の統合 app は `verify:integration`（3 engine、実 HTTP / 実 SQLite）で、管理者 final gate では 73 passed / 2 skipped でした。

## 6. 未検証・既知の制約

- Safari 製品版、iOS Safari、Android Chrome、その他モバイル browser。
- screen reader 実機での読み上げ、OS / IME 実機での変換中操作。DOM の composition event を模擬した試験だけです。
- 本番の認証・認可・可用性・監査・保持期限。参照ホストの範囲を超える保証はしません。
- 投稿結果キーの期限切れ方式。参照ホストは使用済みキーを無期限に保持します。
- element の SSR、server rendering、hydration。
- CJS / UMD、npm / yarn / Bun での install、Node 24.x / 25.x、Windows / Linux。
- 古い browser への transpile / polyfill。
- T5 の Nobita adapter、rich 投稿、添付、メンション、リアルタイム同期、編集。

未検証の範囲は [acceptance-tracking.md](acceptance-tracking.md) の状態列と合わせて読み、検証していないものを合格として扱わないでください。

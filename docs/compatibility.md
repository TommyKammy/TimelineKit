# 互換性（TimelineKit v0.1 / T4）

この文書は、リポジトリで**実際に検証した engine と範囲**を記録します。検証していない engine を「対応済み」と表現しません。数値や engine version は実行時点のもので、将来の patch を保証するものではありません。

`0701fcd07b314ffe3554900aa930467458c23712` は第2回時点のruntime sourceです。その後 C2/C4/C5/C6 の限定修正とゲートを実施し、最新結果は[第3回対応記録](review3-approved-followup.md)と[受入追跡](acceptance-tracking.md)に記録しています。最新ゲートは Node 26.13.0 / 24.22.2 の両方で verify **629 tests / 48 files**、pure、demo scoped、actual tarball consumer、3engine UI **367 passed / 2 skipped**、integration **73 passed / 2 skipped**、unexpected / flaky **0** です。T4初期`d105b3d`・第1回`02d505b`・第2回`0701fcd`は履歴であり、計測ごとのsource / dirty状態はcanonical reportを正とします。C4の型変更は[C4 migration note](migrations/C4-output-readonly.md)を参照してください。

## 1. 検証済みの実行環境

| 環境 | 検証した version | 検証内容 | 状態 |
|---|---|---|---|
| Node.js | **v26.13.0**（macOS arm64） | verify 629 / 48、pure、demo scoped、tarball型 / Node / Chromium、UI 367 passed / 2 skipped、integration 73 passed / 2 skipped | 検証済み |
| Node.js | **v24.22.2**（macOS arm64） | 同じ全体gateを直列再実行（unit / native SQLite / HTTP-child / tarball / 3engine） | 検証済み |
| pnpm | **10.34.9** | `pnpm pack`、`pnpm install --ignore-scripts --offline`、workspace 検証 | 検証済み |
| TypeScript | **7.0.2** | consumer の `tsc --noEmit`、NodeNext 解決、`.d.ts` 読み込み | 検証済み |
| Vite | **8.4.0**（Rolldown 1.3.4、minify `oxc`） | P02 の bundle 測定、P03 の browser bundle | 検証済み |
| Playwright | **1.65.1** | P03 consumer の Chromium 起動 | 検証済み |
| Chromium（Playwright） | **159.0.8154.6** | P03 consumer、T2 / T3 browser suite、T4 統合 suite（実 HTTP / 実 SQLite） | 検証済み |
| Firefox（Playwright） | **159.0** | T2 / T3 browser suite、T4 統合 suite（T4 tarball consumer では再実行していない） | 検証済み |
| WebKit（Playwright） | **27.2** | T2 / T3 browser suite、T4 統合 suite（T4 tarball consumer では再実行していない） | 検証済み |

P03 の実行結果は `Chromium 159.0.8154.6`、page error 0、console error 0、同一 origin 以外の request 0 です（外部レビュー修正後の `verify:consumers` 再実行）。T2 / T3 の 3 engine suite の証跡は [acceptance-tracking.md](acceptance-tracking.md) にあります。

MIT適用前の最新ゲートの実tarballは両Node同一で core **69,485 B**（SHA-256 `c24d16472118a542aaec1d3534ff9900df71c95f37e9781e48a86e1568c22e8e`）/ element **77,639 B**（`e2ce5b9315e66c28eca5f1f709adc854f5fcbe0e252ce128250cb608721a9b12`）。bundle gzipは **6,114 / 15,576 / 35,250 B**（予算 10/20/45 KiB、差 4,126/4,904/10,830 B）です。MIT適用後の実tarball・LICENSE本文一致の再検証は[GitHub公開メモ](github-publication.md)の別表に記録しています。

### 宣言しているが未検証の範囲

- 利用側パッケージ `@timelinekit/core` / `@timelinekit/element` の `engines.node` は `>=22.0.0` です。CI の `node22-consumers` job が Node 22.23.0 で両パッケージの build、Node から import 可能な全 entry の読み込み、Node smoke、unit test を実行します（`@timelinekit/element/define` と描画はブラウザ専用）。
- workspace ルート（開発ツール・reference host）の `engines.node` は `>=24.0.0` です。全体gateを実行したのはNode v26.13.0 / v24.22.2です。他versionの成功は推定しません。
- レビュー環境は Node 24.22.3 ですが、当方の Node 24 再実行は v24.22.2 で、24.22.3 の完全再実行ではありません。Node 25.x と 24 の全 patch も未検証です。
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
- native `<textarea>`、`<button>`、`<input type="radio">`、`<select>`
- `queueMicrotask`（CE個別property設定の開始を同一同期block後にまとめる）

正確な最低 version は engine ごとに検証していません。P02 の bundle は `target: "es2022"` で、それより古い構文への transpile は行いません。したがって「es2022 と上記 CSS 機能を持つ現行 browser」が実用上の前提で、**検証済みなのは上表の version だけ**です。

## 4. 配布物の互換性

- package version と DTO の `schemaVersion` は別です。v0.2.1 は標準 DTO の `schemaVersion: 1` と任意機能の `schemaVersion: 2` を分けて扱います。パッケージは非公開です。
- 未知の `eventType` は、既知 family かつ認可済み `summary` がある場合だけ汎用行へ fallback します。未知の `schemaVersion` は検証エラーです。
- 公開 entry の削除・改名・意味変更は破壊的変更です。追加は互換性判断の対象です。v0.x でも破壊的変更には migration note と fixture 更新を付けます。
- 参照 host の accessVersion は permission mask を束縛する `av3_` 形式です。全 ACL 失効は deny tombstone（全 permission 0）で revision を単調化し、旧 `av2_` cursor は `VIEW_CHANGED` となるため初回再取得が必要です。
- 継続 cursor は初回発行から 15 分の期限を継承し、継続発行で延長しません。旧版で既に延長された保存期限は初回時刻を復元できないため、その期限のまま維持され、追加延長はされません。
- 第2回レビューの CE 追加契約は `readonly submissionController: TimelineSubmissionHandle | null` です。既存メソッドの削除・改名はありませんが、`TimelineKitElement` を構造的に実装する外部 mock / adapter は required member の追加が必要になる場合があります。未開始 / 切断中は `null`、同一接続内では最新 context に追従し、再接続後は新 handle を取得します。関数 API の `.controller` は縮小しません。
- 接続済み CE の個別 required property 設定は、3 設定が揃った後の microtask で自動開始します。開始前に静的 option を追加するホストは、required property と同一同期 block にまとめるか `configure()` を使ってください。`await` を挟んでから `pageSize` 等を変更する従来の未開始状態には依存できません。接続前設定・upgrade・`configure()` の同期開始は維持します。
- C4 の型厳格化では、入力用の既存名（`TimelineEntry`、`TimelinePage`、`Scope`、`PlainBody` など）を mutable のまま維持し、validator / controller / display の出力と renderer へ渡す Entry に `Readonly*` を追加しました。JSON Schema、validator の受理範囲、実行時の凍結、公開 operation は変わりません。
- `Readonly*` は TypeScript の構造的 readonly です。SDK が返した view からの nested mutation は型エラーになりますが、mutable な別名へ代入すること自体を型で禁止する名目的不変性は提供しません。実行時の deepFreeze が引き続き実際の不変性を担保します。
- `JsonValue` は readonly tree です。mutable なリテラルやローカル配列は構築時に代入できますが、`JsonValue` 注釈を付けた後の in-place 変更は型上できません。必要な場合は注釈前の mutable 値で組み立てるか、新しい値を作ってください。
- Provider request の `scope` / `filter` / `body` は read-only 型になります。`signal` は生きた `AbortSignal` であり、deep-freeze / deep-readonly の対象ではありません。
- `onSubmissionDetached` の `SubmissionDetachedInfo.scope`、`onOpenEntry`、DOM event detail、renderer entry など SDK 生成の callback DTO も `ReadonlyScope` / `ReadonlyTimelineEntry` を使います。callback の外側 property の `readonly` は維持します。
- `JsonValue` 注釈後の in-place 変更、非分配 factory、`Readonly*` への移行方法は [C4 migration note](migrations/C4-output-readonly.md) を参照してください。
- 配布物は `private: true` / `MIT` で、npm namespace の確保・publish は行っていません。source の公開先はユーザー承認済みの [GitHub public repository](https://github.com/TommyKammy/TimelineKit) です。registry からの install はこの版では想定していません。現状は [github-publication.md](github-publication.md) を参照してください。

## 5. 再現コマンド

```sh
pnpm build
pnpm verify:consumers   # P01 / P03、実 Chromium 1 engine
pnpm test:browser       # T2 / T3 の 3 engine suite（既存）
pnpm verify:bundles     # P02 の記録照合
```

P03 の consumer 検証は `verify:consumers` が行い、browser は Chromium のみです。3 engineのUI suiteは`test:browser`で、最新ゲートは367 passed / 2 skippedです。T4 の統合 app は `verify:integration`（3 engine、実 HTTP / 実 SQLite）で、T4 final gate（`d105b3d`）と外部レビュー修正後の再実行はいずれも 73 passed / 2 skipped（skip は非 Chromium の撮影のみ）でした。

## 6. 未検証・既知の制約

- Safari 製品版、iOS Safari、Android Chrome、その他モバイル browser。
- screen reader 実機での読み上げ、OS / IME 実機での変換中操作。DOM の composition event を模擬した試験だけです。
- 本番の認証・認可・可用性・監査・保持期限。参照ホストの範囲を超える保証はしません。
- 投稿結果キーの期限切れ方式。参照ホストは使用済みキーを無期限に保持します。
- element の SSR、server rendering、hydration。
- CJS / UMD、npm / yarn / Bun での install、Node 25.x、Node 24 の 24.22.2 以外の patch、Windows / Linux。
- 古い browser への transpile / polyfill。
- T5 の Nobita adapter、rich 投稿、添付、メンション、リアルタイム同期、編集。
- C2: 合法な年0000/0001付近で era を省略した日時表示・dayKeyの衝突は修正済みです。BCEのera表示とdayKeyを3engineで確認しました。入力年やSchemaの受理範囲は縮小していません。
- C5: 大きな `retryAfterMs`（有限試験では `2**31` ms）で標準composerのnative timerが早期発火する問題は、logical deadlineを保持するnative分割待機で修正済みです。注入schedulerのsafe整数deadlineは短縮せず、時計/host遅延のSLAは保証しません。C5のoptions例外・getter・issue.pathの扱いは本修正とは別扱いのままです。24日間の実待機や実Safariでの検証ではありません。
- C6: 毎ページの全Setコピーはoverlay最適化で解消しましたが、cursor完全履歴はページ数とともにO(N)で残り、履歴上限・古履歴破棄は導入していません。DTOの500件 / 8 MiBはcursor履歴や全heapの上限を保証しません。heap / GC / OOMの無発生は測定・保証していません。

未検証の範囲は [acceptance-tracking.md](acceptance-tracking.md) の状態列と合わせて読み、検証していないものを合格として扱わないでください。

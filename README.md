# TimelineKit

業務レコードの会話と出来事を、軽量な組み込み部品として表示するためのライブラリです。設計書 v0.1（2026-11-30）の **G0（契約確定）**、**T1（Headless 閲覧）**、**T2（埋め込み UI）**、**T3（plain 投稿・投稿状態機械・参照永続ホスト）** と **T4（v0.1 統合）** を実装しました。第2回レビューB節12件の時点の runtime source は `0701fcd` です。その後の C2/C4/C5/C6 修正と最新ゲートは[第3回対応記録](docs/review3-approved-followup.md)と[受入追跡](docs/acceptance-tracking.md)を参照してください。C2の紀元前表示、C5の長いnative cooldown、C6の毎ページ全Set copyは修正済みで、C6のO(N)完全履歴/heap上限なしの制約は[互換性](docs/compatibility.md)に残しています。C4の型移行は[C4 migration note](docs/migrations/C4-output-readonly.md)です。参照ホストの有限試験は、本番の認証・可用性・監査・保持期限を保証しません。

- 独立リポジトリ。Nobita / Draflow の内部実装に依存しません。
- 実行時パッケージは `@timelinekit/core` と `@timelinekit/element` の 2 つだけです。
- 外部ランタイム依存は 0。TypeScript / Vitest / Ajv / Playwright / Vite 等のビルド・検証ツールは devDependencies に閉じ込めています。
- 永続参照ホストは **Node.js 組込 `node:sqlite`（`DatabaseSync`）** を 1 種類だけ選定し、T3 で実装・検証しました。参照実装の範囲を超える本番運用は導入先ホストの責任です。
- 配布物はnpm未公開です。`@timelinekit/core` / `@timelinekit/element` は `private: true` / `MIT` / version `0.0.0` のままで、npm publish・namespace 確保は行いません。source の公開先はユーザー承認済みの [GitHub public repository](https://github.com/TommyKammy/TimelineKit) です。

## 外部レビューへの対応

**第1回レビュー11件は修正済みです（当時のsource `02d505b`）。** P1 の H1 / H2（認可失効・HTTP 例外境界）は `129bb56` で先行し、残り（H3–H5、V1–V4、R1 / R2。validator・受信処理・検証 runner 等）を同じ source に含めています。旧 T4 ゲート（`d105b3d`）の成功は履歴であり、現行 source の成功を意味しません。修正後の全体 gate は、Node 26.13.0 の `pnpm verify`（512 tests / 36 files）と `typecheck:integration`、Node 24.22.2 の Vitest 全 512 tests / 36 files、`verify:consumers`（実 tarball / 実 Chromium、Node 26.13.0 のみ）、実 HTTP / 実 SQLite 統合（73 passed / 2 skipped）、性能（351/351 assertions）まで再実行して成功しています。本書の旧値を解消した後、管理者が `pnpm verify:t4` を再実行し、bundle 最終照合を含めて成功しました。修正内容・検証証跡・互換影響の限定は[レビュー対応記録](docs/review-followup.md)を参照してください。

**第2回はB節12件を修正し、C節6項目を調査・分類しました（当時のruntime `0701fcd`）。** Node 26.13.0 / 24.22.2のそれぞれで、`pnpm verify`（572 tests / 41 files）、実tarball consumer、全3engine UI（319 passed / 2 skipped）、実HTTP / SQLite統合（73 passed / 2 skipped）が成功しました。新規レビュー72 browser casesはskip / flaky 0です。CEには承認済みの5操作限定handleとrequired property個別設定のmicrotask開始を追加しました。構造的mockへのrequired member追加・静的option設定の移行注意は[第2回対応記録](docs/review2-followup.md)と[互換性](docs/compatibility.md)を参照してください。当時未修正だったC2 / C5とC6のSet copyは、その後の限定修正で更新されています。

**最新ゲート（C2/C4/C5/C6後、tarball値はMIT適用前）:** Node 26.13.0 / 24.22.2 の両方で、verify **629 tests / 48 files**、pure core、demo scoped typecheck、actual tarball consumer、3engine UI **367 passed / 2 skipped**、integration **73 passed / 2 skipped**、unexpected / flaky **0**。実tarballは両Node同一で core **69,485 B**（`c24d1647...`）/ element **77,639 B**（`e2ce5b93...`）。bundle gzipは **A 6,114 / B 15,576 / C 35,250 B**（予算 10/20/45 KiB、差 4,126/4,904/10,830 B）。C4段階commitは `b29cb27a311913b0126792256c9043090a40d6f5` です。段階commit前の文書同期後に Node 26 の `pnpm verify:t4` も全成功し、その後のclean `b29cb27`からの`pnpm measure:performance`は **351/351 assertions、errors 0** で成功しました。旧 `f624919` の351 assertion ID/recordと一致していますが、速度改善やSLAの主張ではありません。性能記録の保存commitは別途です。詳細は[第3回対応記録](docs/review3-approved-followup.md)、[受入追跡](docs/acceptance-tracking.md)、[配布ガイド](docs/distribution-guide.md)を参照してください。

MIT適用後は両Nodeで実tarball（core 70,138 B / element 78,384 B）とLICENSE本文一致を再検証しました。新SHA・条件は [GitHub公開メモ](docs/github-publication.md) に別記し、上記のtarball値はMIT適用前の履歴として残します。

## 現在の実装範囲

| 範囲 | 状態 |
|---|---|
| G0 契約（型・JSON Schema・fixture・ADR・依存境界） | 実装済み・承認済み |
| T1 純粋 core（Entry / Page / SubmissionStatus validator、表示変換） | 実装・unit test 済み（SDK 単体） |
| T1 Headless Controller（refresh / filter / loadMore / context / access / destroy / 保持上限 / 空ページ追跡 / cursor 循環検査） | 実装・unit test / Node smoke 済み（SDK 単体） |
| T1 メモリ Provider 例 | デモ専用で実装。永続性・認可・cursor 秘匿は保証しない |
| T2 Web Component / 関数 API / 標準 renderer / 日時・テーマ・ja・en / 限定 slot / 破棄 | 実装・3 engine の browser test 済み |
| T3 plain composer / 投稿状態機械（SDK） | 実装・unit test / 3 engine の browser test 済み（T3 承認済み） |
| T3 参照永続ホスト（SQLite / HTTP / 認可・冪等性） | 実装・実 DB / 別接続 worker / HTTP で 110 tests / 9 files 検証済み（T3 承認済み） |
| T4 配布 tarball consumer（P01 / P03） | 実 tarball（MIT適用前: core 69,485 B / element 77,639 B）を空 consumer へ導入し、Node 26.13.0 / 24.22.2 の両方で公開型・Node実行・Chromiumを検証済み |
| T4 bundle サイズ（P02） | A / B / C を再測定（6,114 / 15,576 / 35,250 B gzip、差 4,126 / 4,904 / 10,830 B）し、10 / 20 / 45 KiB の3予算内 |
| T4 ITSM / 第2レコード統合例 | `apps/integration` の実 HTTP / 実 SQLite 縦断。3 engine で 73 passed / 2 skipped（管理者 final gate とレビュー修正後の再検証） |
| T4 性能ベースライン | clean `b29cb27` で `pnpm measure:performance` を実行し **351/351 assertions、errors 0**。canonical report は `docs/measurements/performance-baseline.*`。旧 `f624919` のassertion ID/recordと一致するが、速度改善・SLAの主張ではない |

**受入は部分完了です。** SDK・参照ホスト・配布 consumer で確認できた範囲を [docs/acceptance-tracking.md](docs/acceptance-tracking.md) に記録し、未検証の範囲を合格にしていません。最新ゲートでは P01 / P02 / P03 と統合例 I01〜I03 を再確認しましたが、P04 の Safari 実機・IME・読み上げ等は未検証のままです。性能の個別数値は canonical report を正とし、C4段階commit後の clean 測定は 351/351 assertions・errors 0 です。メモリ Provider や UI の試験でホスト側受入を代替しません。

T3 で plain 投稿を実装しました。標準 composer は、Provider が `submitComment` と `getSubmissionStatus` の両方を実装し、`readonly` でなく、`capabilities` が受付可能な audience と正の byte 上限を返したときだけ表示されます。`submit` は capabilities 未取得では fail-closed とし、ID 採番・Provider I/O を行いません。送信 snapshot は CRLF / CR を LF に正規化し（trim しない）、同一 ID で照会・再送します。

投稿結果が不明なときは `unknown` として扱い、新規 ID を自動作成しません。`resolveSubmission` は同じ ID で照会し、`retrySubmission` は照会結果が `unknown` のときだけ同一 ID・同一本文で再送します。`committed` / `rejected` は terminal で、後着の `pending` / `unknown` で退行しません。自動 status 照会は注入 scheduler がある場合だけ最大 3 回です。詳細は [T3 migration note](docs/migrations/T3-comment-composer.md) を参照してください。

## 必要環境

- Node.js **>= 24**（v26.13.0 / v24.22.2でverify 629 tests / 48 files・tarball consumer・browser・integrationを再実行済み。25.xと24の全patch、Windows / Linuxは未検証）
- pnpm **10.34.9**（`packageManager` で固定）

`node:sqlite` を使う参照ホストは Node 24 以降を前提にします。core と controller は Node で import できることを保証し、element はブラウザ専用で Node での import を保証しません。いずれも Node 専用 API を持ちません。

## コマンド

```sh
pnpm install
pnpm build             # core -> element の順に tsc で dist を生成
pnpm typecheck         # build 後、pure core / controller / element / tests を型検査
pnpm test              # Vitest（schema・fixture・validator・controller・docs・SQLite DDL）
pnpm smoke             # build 済み ESM を Node で読み、DOM なしの閲覧を確認
pnpm test:browser      # Playwright（Chromium / Firefox / WebKit）で T2 / T3 UI を確認
pnpm verify            # build + typecheck + test + Node smoke + 配布境界チェック
```

T4 の追加コマンド:

```sh
pnpm verify:consumers    # 実 tarball を空 consumer へ導入し、型・Node・実 Chromium（P01 / P03）
pnpm measure:bundles     # build 後に P02 を測り、docs/measurements/bundle.* を再生成
pnpm verify:bundles      # 再ビルドして記録済みのサイズ・SHA-256 と照合
pnpm typecheck:integration  # T4 統合 app の型検査
pnpm test:integration    # T4 統合 app の Playwright 縦断（3 engine、実 SQLite、port 4183）
pnpm verify:integration  # typecheck:integration + test:integration
pnpm measure:performance # 実 browser の性能ベースライン（時間が長い）
pnpm verify:t4           # verify + verify:consumers + verify:bundles + verify:integration
```

`pnpm test:browser` はテスト所有の Vite サーバーを `127.0.0.1:4173` で起動し、終了時に停止します。既存の DSH GUI（`127.0.0.1:56022`）は使用・変更しません。初回は `pnpm exec playwright install` で engine を用意してください。

`pnpm demo:integration` は統合例を `http://127.0.0.1:4183/apps/integration/?env=dev` で起動します。`pnpm test:integration` の Playwright webServer も同じ port を専用起動するため、**demo と test は同時に実行できません**（strict port）。統合 app の制御 server と backend DB は port 0 / 一時ディレクトリを使います。

`pnpm typecheck` は element が `@timelinekit/core` の宣言ファイルを解決するため、先に build を行います。`pnpm verify` が SDK / 参照ホスト / 文書の CI 相当の一括確認で、`pnpm verify:t4` が配布・統合まで含む T4 ゲートです。旧 T4 final gate（`d105b3d`）では `verify` 457 tests / 29 files、bundle A 5,816 / B 14,670 / C 33,011 B gzip 一致、integration 73 passed / 2 skipped、`test:browser` 247 passed / 2 skipped、`measure:performance` 351/351 assertions が成功しました（履歴）。第1回レビュー修正時の source（`02d505b`、2026-11-30、性能測定時点で clean）では、Node 26.13.0 の `pnpm verify` が 512 tests / 36 files、Node 24.22.2 の Vitest も 512 tests / 36 files で成功し、`typecheck:integration`、`verify:consumers`（Node 26.13.0）、`test:browser`（247 passed / 2 skipped）、実 HTTP / 実 SQLite 統合（73 passed / 2 skipped）、`measure:performance`（351/351 assertions、errors 0）も再実行済みです。bundle は A 6,057 / B 14,904 / C 33,272 B gzip（3 予算内）で、文書整合後の `pnpm verify:t4` 再実行で `verify:bundles` の最終照合まで成功しました。性能測定は実行時間が長いため `verify:t4` に含めず、`pnpm measure:performance` を個別に実行します。

## 公開エントリ

| エントリ | 内容 |
|---|---|
| `@timelinekit/core` | JSON DTO 型、`LIMITS`、enum 相当の定数、`ValidationResult`、`validateTimelineEntry`、`validateTimelinePage`、`validateSubmissionStatus`、`createTextPreview`、`toEntryDisplayView` |
| `@timelinekit/core/controller` | `TimelineProvider`、`TimelineController`、`TimelineControllerState`、`createTimelineController`、投稿状態機械、`TimelineSubmissionScheduler`、`TimelineProviderError`、`TimelineSubmissionUnavailableError` |
| `@timelinekit/element` | `createTimeline`、`<timeline-kit>` の型、`TimelineSubmissionHandle` 型、`CreateTimelineOptions`、`EntryRenderer`、plain composer、DOM イベント detail、slot / part / CSS 変数 |
| `@timelinekit/element/define` | `<timeline-kit>` を明示的に登録する副作用モジュール |
| `@timelinekit/element/locales/ja` | 日本語辞書 `ja`（静的データのみ） |
| `@timelinekit/core/schema/*.json` | `entry` / `page` / `submission-status` の JSON Schema 2020-12 |

公開エントリの追加は互換性判断の対象であり、追加自体を常に破壊的変更とは扱いません。既存エントリの削除・改名・意味変更を破壊的変更として扱います。G0 → T1 の差分は [T1 migration note](docs/migrations/T1-headless-viewer.md)、T1 → T2 の差分は [T2 migration note](docs/migrations/T2-embedding-ui.md)、T2 → T3 の差分は [T3 migration note](docs/migrations/T3-comment-composer.md)、C4 の型変更は [C4 migration note](docs/migrations/C4-output-readonly.md) に記録しました。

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

## T4 の配布・計測・統合

### 配布 tarball（P01 / P03）

`pnpm verify:consumers` は workspace 外の空 consumer に `pnpm pack` の実 tarball だけを `pnpm install --ignore-scripts --offline` で導入し、次を確認します。

- `@timelinekit/core` / `@timelinekit/element` の `exports`・`files`・`.d.ts`・`private` / `MIT`・`workspace:*` の実バージョン変換。
- tarball に `src`・test・fixture・secret が混入していないこと。source map は `sourcesContent` を持ちません。
- tarball 直下の `LICENSE` が存在し、非空で、root `LICENSE` と byte 一致すること。
- consumer 内の解決先が tarball 展開先で、workspace の `packages/*/src` ではないこと。未公開 core のローカル解決だけを `pnpm.overrides` で行います。
- Node v26.13.0 / v24.22.2でcoreのvalidator / 表示変換とcontrollerのlist / submit / status lookup / terminalがDOMなしで動くこと。
- 実 Chromium 159.0.8154.6 で、通常 import の登録副作用なし、`@timelinekit/element/define` だけによる `<timeline-kit>` 登録、`ja`、`createTimeline`、標準 plain composer が動くこと。

tarballはMIT適用前の最新ゲートで core 69,485 B / element 77,639 B。Node 26.13.0 / 24.22.2 の両方で同一の実tarball SHA-256（core `c24d16472118a542aaec1d3534ff9900df71c95f37e9781e48a86e1568c22e8e` / element `e2ce5b9315e66c28eca5f1f709adc854f5fcbe0e252ce128250cb608721a9b12`）を確認しました。旧値（67,004 / 70,826 B）は 2026-11-30 時点の履歴です。手順と override の理由は [配布ガイド](docs/distribution-guide.md) に記録しています。MIT適用後の再packサイズ/SHA-256は[GitHub公開メモ](docs/github-publication.md)の別表を参照し、上記は履歴として保持します。

### bundle サイズ（P02）

同一 Vite 8.4.0 / Rolldown 1.3.4 / Oxc、ESM、`target: es2022`、source map なし、minify ありの条件で、実 runtime を使う 3 fixture を測定しました。B / C は累積で、C は element 内部の core / controller / CSS を含みます。予算比較は各 fixture の全 artifact を連結して 1 回 gzip した値です。

| Fixture | combined gzip | 予算 | 結果 |
|---|---:|---:|---|
| A pure core | 6,114 B | 10 KiB | PASS（4,126 B under） |
| B core + controller | 15,576 B | 20 KiB | PASS（4,904 B under） |
| C element + plain composer | 35,250 B | 45 KiB | PASS（10,830 B under） |

CSS は独立 asset ではなく JavaScript 文字列として同梱されるため、CSS asset は 0 で、CSS bytes は JS / combined に含まれます。3 fixture とも外部 runtime import は 0 です。artifact の SHA-256・圧縮条件・再現方法は [bundle measurements](docs/measurements/bundle.md) を参照してください。

### 統合例

`apps/integration` に、ITSM チケットの担当者 / 利用者縦断と第2の `subject.type` の例があります。実行方法・受入 spec・既知の限界は [統合ガイド](docs/integration-guide.md)、ホスト側 Provider の実装指針は [Provider 実装ガイド](docs/provider-implementation-guide.md) を参照してください。`pnpm demo:integration` は `http://127.0.0.1:4183` で起動し、`pnpm test:integration` は同じ port を専用に使う Playwright 縦断です（3 engine、実 SQLite、backend / 制御 server は port 0）。demo と test は同時実行できません。T4 final gate（`d105b3d`）と外部レビュー修正後の再実行で integration は 73 passed / 2 skipped（実 HTTP / 実 SQLite / 3 engine。skip は非 Chromium の撮影のみ）でした。詳細と既知の限界は統合ガイドを正とします。

### 性能ベースライン

`pnpm measure:performance` は実browserの50 / 100 / 500件、8MiB、長文展開、mount / destroyを測ります。Vite dev source、single machine、単一Chromium、in-memory Providerの有限試験であり、production bundleではありません。実行日時・source commit / dirty状態・assertion結果・DOM / DTO量・focus / scroll・後始末は[canonical report](docs/measurements/performance-baseline.md)を正とします。最新測定は clean `b29cb27` で **351/351 assertions、errors 0**。旧 `f624919` の351 assertion ID/recordと一致していますが、これは速度改善やP95/FPS/leak-freeの主張ではありません。第1回の`02d505b`等の数値を、別sourceの測定成功の代用にはしません。

個々の latency、heap、長 task の数値は run ごとに変動するため、この README には転記せず、canonical な [performance baseline](docs/measurements/performance-baseline.md) と raw JSON を参照してください。これは P95 / FPS / paint / INP の保証ではなく、OOM や leak の証明でもありません。永続ホスト・network・認可処理の性能も対象外です。

### 互換性と未検証範囲

検証済み engine、SSR の範囲、WebKit と Safari 実機の区別は [互換性](docs/compatibility.md) に記録しました。要点:

- Node v26.13.0 / v24.22.2でverify（最新 629 tests / 48 files）・tarball consumer・3engine UI / integrationを再実行済み。25.xと24の全patch、Windows / Linuxは未検証です。
- Playwright WebKit 27.2 は Safari 製品版ではありません。Safari 実機・iOS・Android は未検証。
- SSR の保証は `core` / `controller` のみ。element のサーバー描画は対象外。
- C2の年0000 / 0001付近の表示衝突とC5の長いnative cooldownは修正済みです。C6は毎ページの全Set copyを解消しましたが、cursor完全履歴はO(N)でheap上限を保証しません。C4の型変更は[C4 migration note](docs/migrations/C4-output-readonly.md)を参照してください。
- 実機 IME・screen reader、本番認証・保持期限方式、T5 の Nobita / rich 入力等は未検証または延期です。
- 配布物はnpm未公開で、npm publish / namespace 確保は行いません。source の公開先はユーザー承認済みの [GitHub public repository](https://github.com/TommyKammy/TimelineKit) です。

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
| `apps/integration` | T4 の ITSM / 第2レコード統合例。専用 Vite server（`127.0.0.1:4183`）と実 SQLite / HTTP host |
| `examples/host` | 参照永続ホスト（SQLite DDL・認可・HTTP・並行性）。T3 で 110 tests / 9 files 検証済み |
| `examples/memory-provider` | デモ専用の非永続・非認可 Provider 例 |
| `fixtures/consumers` | 空 consumer にコピーする P01 / P03 / P02 の最小 fixture。runtime は公開 tarball entry だけを使う |
| `docs` | 公開契約、ADR、段階計画、受入追跡、参照ホスト設計、migration note、配布・互換性・リリースノート |
| `docs/measurements` | P02 bundle の JSON / Markdown 実測記録と、性能ベースライン |
| `scripts` | 配布境界チェック、Node smoke、tarball consumer 検証、bundle 計測、性能計測 |
| `test` | リポジトリ横断の契約テスト（依存方向、docs、SQLite DDL、メモリ Provider、独立敵対テスト） |
| `test/browser` | Playwright harness / fixture / UI・ライフサイクル・a11y・視覚・投稿 composer 試験。`independent.spec.ts` は独立担当が所有 |
| `test/integration` | T4 統合例の Playwright 縦断。専用 tempdir / 実 DB / 3 engine |
| `test/performance` | T4 性能ベースラインの browser 計測 |

`apps/demo`、`apps/integration`、`examples/*` は workspace package ではありません。空の後続パッケージ（React wrapper、storage、Draflow 専用サーバー等）は作りません。

## 参照ホスト

`node:sqlite` の `DatabaseSync` を選定し、G0 で設計、T3 で実装・検証しました。

- `BEGIN IMMEDIATE` + scope 順序行ロックによる確定登録順の採番
- `WAL`、`busy_timeout = 5000`、`foreign_keys = ON`
- scope / viewer / filter / viewId / accessVersion / upper / last に束縛したサーバー側 cursor（初回発行から TTL 15 分。継続発行では延長しない）
- accessVersion は permission mask を束縛する `av3_`。全 ACL 失効は deny tombstone（全 permission 0）で revision を単調化し、旧 `av2_` cursor は `VIEW_CHANGED` となって初回再取得が必要
- 旧版で既に延長した cursor の保存期限は初回時刻を復元できないため維持されるが、追加延長はしない
- `(tenant, actor, submissionId)` の一意制約と payload fingerprint
- 確定結果キーの自動削除なし

DDL は [examples/host/schema.sql](examples/host/schema.sql)、設計と限界は [docs/reference-host.md](docs/reference-host.md)、受入証跡は [docs/acceptance-tracking.md](docs/acceptance-tracking.md) です。T3 では実ファイル SQLite・別接続 `worker_threads`・HTTP adapter を使い、110 tests / 9 files を実行しました。本番の認証・可用性・監査・保持期限、および使用済みキーの期限切れ方式（参照実装は無期限保持）は保証しません。

## 設計書との関係

本リポジトリの `docs/` は、設計書 v0.1 の第 3〜9 章・第 12 章・第 15 章を具体形に落としたものです。設計書本体は別管理の Obsidian vault にあり、このリポジトリには複製していません。差分と未決定事項は各 ADR、migration note、最終報告に記録します。

## ライセンス

MIT です。両パッケージを `private: true`、version `0.0.0` にしています。npm namespace の確保・publish は行わず、配布はローカル tarball の検証です。source の公開先はユーザー承認済みの [GitHub public repository](https://github.com/TommyKammy/TimelineKit) です。公開方針と現状は [GitHub公開メモ](docs/github-publication.md) を参照してください。

T4 の配布・互換性・リリース情報は [配布ガイド](docs/distribution-guide.md)、[互換性](docs/compatibility.md)、[v0.1 リリースノート](docs/release-notes-v0.1.md) にまとめました。

## 注意

このワークスペースには、ユーザー所有の無関係な `dsh-flash-workers/` が存在します。`.gitignore` で除外し、TimelineKit のビルド・テスト・workspace 対象には含めません。

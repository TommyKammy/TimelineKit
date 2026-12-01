# TimelineKit v0.1 リリースノート（T4 統合）

> **Superseding note（現行）:** MIT LICENSEへ移行し、sourceの公開先をユーザー承認済みのGitHub public repositoryとしました。初回push前に採取した検証記録です。本文の `UNLICENSED` / NoPush 記録は当時の履歴であり、書き換えません。現行方針は [github-publication.md](github-publication.md) を参照してください。

- 日付: 2026-11-30
- 段階: **T4 v0.1 統合（初期 `d105b3d`、第1回レビュー `02d505b`、第2回時点 `0701fcd`、C2/C4/C5/C6 後、未公開）**
- 基点: `302c293`（T3 承認済み）。第2回時点の runtime source は `0701fcd07b314ffe3554900aa930467458c23712`。その後の C2/C4/C5/C6 修正と検証は[第3回対応記録](review3-approved-followup.md)を参照してください。C4段階commitは `b29cb27a311913b0126792256c9043090a40d6f5` です。計測ごとのsource・環境はcanonical reportを正とします。
- 配布状態: **未公開**。`@timelinekit/core` / `@timelinekit/element` は `private: true`、`license: UNLICENSED`、version `0.0.0` のままで、npm namespace の確保・publish は行っていません。GitHub への push も行いません（リモート未登録）。

本書は T4 の配布・互換性・使用開始の記録です。統合 app は T4 final gate と外部レビュー修正後の再実行で 73 passed / 2 skipped（実 HTTP / 実 SQLite / 3 engine。skip は非 Chromium の撮影のみ）を確認しました。性能測定は clean `b29cb27` で再実行し、canonical report を正とします。

**当時のゲート（C2/C4/C5/C6後、履歴）:** Node 26.13.0 / 24.22.2 の両方で verify **629 tests / 48 files**、pure core、demo scoped typecheck、actual tarball consumer、3engine UI **367 passed / 2 skipped**、integration **73 passed / 2 skipped**、unexpected / flaky **0**。実tarballは両Node同一で core **69,485 B** / element **77,639 B**、bundle gzipは **6,114 / 15,576 / 35,250 B**（予算 10/20/45 KiB、差 4,126/4,904/10,830 B）。C4の型移行は[C4 migration note](migrations/C4-output-readonly.md)を参照してください。C4段階commitは `b29cb27a311913b0126792256c9043090a40d6f5` です。段階commit前の文書同期後に Node 26 の `pnpm verify:t4` も全成功し、その後のclean `b29cb27`からの`pnpm measure:performance`は **351/351 assertions、errors 0** で成功しました。旧 `f624919` の351 assertion ID/recordと一致していますが、速度改善・SLAの主張ではありません。性能記録の保存commitは別途です。

## 1. この版に含まれるもの

| 段階 | 内容 |
|---|---|
| G0 | DTO 型、JSON Schema 3 種、合成 fixture、ADR-01〜06、依存方向、公開境界 |
| T1 | 純粋 core の validator / 表示変換、headless Controller（取得・filter・ページ系列・保持上限・destroy）、メモリ Provider 例 |
| T2 | `<timeline-kit>` / `createTimeline`、標準 renderer、日時、テーマ、ja / en、限定 slot / parts / CSS 変数、破棄 |
| T3 | plain composer、audience 別 draft、投稿状態機械（sending / pending / unknown / committed / rejected / expired）、参照 SQLite / HTTP ホスト |
| T4 | 配布 tarball の空 consumer 検証、型解決、実 Chromium consumer、bundle サイズ測定、配布・互換性・リリース文書。ITSM 統合例は [統合ガイド](integration-guide.md) / [Provider 実装ガイド](provider-implementation-guide.md) で 73 passed / 2 skipped。性能ベースラインは clean `b29cb27` で **351/351 assertions、errors 0**。旧 `f624919` のassertion ID/recordと一致 |

旧 T4 final gate（`d105b3d`）では `pnpm verify:t4`（verify 457 tests / 29 files、consumers PASS、bundle A 5,816 / B 14,670 / C 33,011 B gzip 一致、integration 73 passed / 2 skipped）、`pnpm test:browser`（247 passed / 2 skipped）、`pnpm measure:performance`（351/351 assertions）、host 型検査、`git diff --check` が成功しました（履歴）。外部レビュー 11 件の修正後は source `02d505b` で、Node 26.13.0 の `pnpm verify`（512 tests / 36 files）、Node 24.22.2 の Vitest（512 tests / 36 files）、`typecheck:integration`、`verify:consumers`（Node 26.13.0 のみ）、`test:browser`（247 passed / 2 skipped）、統合（73 passed / 2 skipped）、性能（351/351 assertions、errors 0）を再実行して成功しています。bundle は A 6,057 / B 14,904 / C 33,272 B gzip（3 予算内）で、文書整合後に管理者が `pnpm verify:t4` を再実行し、bundle 記録の最終照合を含めて成功しました。

第2回レビューB節12件の修正runtimeは`0701fcd`（当時）です。Node 26.13.0 / 24.22.2の各環境でverify（572 tests / 41 files）、tarball consumer、3engine UI（319 passed / 2 skipped）、integration（73 passed / 2 skipped）が成功しました。新規レビュー72 browser casesはskip / flaky 0です。[第2回対応記録](review2-followup.md)に再現訂正・追加の再入差戻し・段階commit・未修正事項を記録しています。その後、C2/C4/C5/C6の限定修正と最新ゲートを[第3回対応記録](review3-approved-followup.md)に記録しました。

T4初期版では **公開型・API・DTO 契約を維持**しています。実装には、長文 disclosure の focus 安定化、参照 host の accessVersion（通常 append と開示変更の分離）、bounded 受信 reader と host streaming 修正（成功 wire の 1 MiB 上限は不変）など、統合で判明した修正を含みます。公開契約や機能を縮小したものではありません。追加したのは配布検証 script、consumer fixture、測定記録、文書、root の検証 command です。統合 app は `apps/integration/` の新規成果物で、既存 `apps/demo` は変更しません。

## 2. パッケージと公開 entry

| entry | 種別 | 内容 |
|---|---|---|
| `@timelinekit/core` | 純粋 | DTO 型、`LIMITS`、enum 定数、validator、表示変換 |
| `@timelinekit/core/controller` | I/O 調整 | Provider 契約、Controller、投稿状態機械、エラー契約 |
| `@timelinekit/core/schema/*.json` | JSON Schema | Entry / Page / SubmissionStatus（Draft 2020-12） |
| `@timelinekit/element` | browser | `createTimeline`、`<timeline-kit>` / `TimelineSubmissionHandle` の型、標準表示、plain composer |
| `@timelinekit/element/define` | browser 副作用 | `<timeline-kit>` の明示登録 |
| `@timelinekit/element/locales/ja` | 静的データ | 日本語辞書 `ja` |

ESM と `.d.ts` のみを配布します。`exports` にない `dist` 内部 path、`src`、`test`、`fixture` は公開契約ではありません。実行時依存は 0（element の `@timelinekit/core` を除く）です。

## 3. 配布検証（P01 / P03）

`pnpm verify:consumers` で、workspace 外の空 consumer に**実 tarball だけ**を `pnpm install --ignore-scripts --offline` で導入し、次を確認しました。

- `@timelinekit/core` と `@timelinekit/element` の tarball は `dist` / `schema` / `package.json` だけを含み、`src`・test・fixture・secret を含まない。
- element tarball の `workspace:*` は `0.0.0` に変換され、`dependencies` は `@timelinekit/core: "0.0.0"` になる。
- consumer 内の解決先は tarball 展開先で、workspace の `packages/*/src` ではない。core のローカル解決だけを `pnpm.overrides` で行う（未公開のため）。
- root TypeScript 7.0.2 で consumer を型検査でき、公開 `.d.ts` と `exports` で解決できる。
- Node v26.13.0 / v24.22.2でcoreの`validateTimelineEntry` / `toEntryDisplayView`とcontrollerのlist / submit / status lookup / terminalが**DOMなし**で動く。
- Chromium 159.0.8154.6 で、`@timelinekit/element` の通常 import は登録副作用がなく、`@timelinekit/element/define` だけが `<timeline-kit>` を登録する。
- 実 Chromium で `createTimeline` + 標準 plain composer + `ja` 辞書が動き、投稿が Provider に到達し、commit 後の refresh で表示される。Nobita / Draflow は使わない。
- page error 0、console error 0、同一 origin 以外の request 0。終了後に temp dir / server / browser を残さない。

tarballの実測（2026-11-30、第2回修正runtimeと同一の固定入力による両Nodeの`pnpm verify:consumers`実行時。以下は当時の履歴）:

| パッケージ | サイズ | SHA-256（tarball） | source / test / fixture / secret |
|---|---:|---|---|
| `@timelinekit/core@0.0.0` | 67,004 B | `4e4cd0fd522524e6dd7b1d899432c9b4fbf7d8c192290a49c9ae8ca9616f427c` | 0 |
| `@timelinekit/element@0.0.0` | 70,826 B | `3c38f7ec5d9fbebf9b45bbcfbcef8b77d7addb1a0ca54b586df198ff44a0f13b` | 0 |

tarball は pack のたびに再生成されるため、これらの SHA-256 は同一 source / 同一 pnpm 条件でのその run の記録であり、将来の pack を同一視するものではありません。Node consumerと実Chromium確認はNode v26.13.0 / v24.22.2の両方で成功しました。browser engineはChromium 159.0.8154.6のみです。

最新（C2/C4/C5/C6後、Node 26.13.0 / 24.22.2 で同一 tarball）:

| パッケージ | サイズ | SHA-256（tarball） |
|---|---:|---|
| `@timelinekit/core@0.0.0` | 69,485 B | `c24d16472118a542aaec1d3534ff9900df71c95f37e9781e48a86e1568c22e8e` |
| `@timelinekit/element@0.0.0` | 77,639 B | `e2ce5b9315e66c28eca5f1f709adc854f5fcbe0e252ce128250cb608721a9b12` |

## 4. サイズ測定（P02）

同一 Vite 8.4.0 / Rolldown 1.3.4 / Oxc、ESM、`target: es2022`、source map なし、minify ありの条件で、実 runtime を使う 3 fixture を測定しました。B / C は累積で、C は element が内部で使う core / controller / CSS を含みます。予算比較は各 fixture の全 artifact を連結して 1 回 gzip した値です。

| Fixture | combined gzip | 予算 | 差 |
|---|---:|---:|---:|
| A pure core | 6,057 B | 10 KiB | 4,183 B under（2026-11-30 時点の履歴） |
| B core + controller | 15,494 B | 20 KiB | 4,986 B under（同上） |
| C element + plain composer | 34,255 B | 45 KiB | 11,825 B under（同上） |

- CSS は独立 asset ではなく JavaScript 文字列として同梱されるため、CSS asset は 0、CSS bytes は JS / combined に含まれます。
- 3 fixture とも外部 runtime import は 0 です。
- artifact ごとの SHA-256、gzip level 9、Brotli quality 11、除外条件、再現方法は [bundle measurements](measurements/bundle.md) を参照してください。

現行（公式 Node 26.13.0 配布ビルド、C2/C4/C5/C6 後）:

| Fixture | combined gzip | 予算 | 差 |
|---|---:|---:|---:|
| A pure core | 6,135 B | 10 KiB | 4,105 B under |
| B core + controller | 15,604 B | 20 KiB | 4,876 B under |
| C element + plain composer | 35,379 B | 45 KiB | 10,701 B under |

2026-12-02 に計測基準を公式 Node 26.13.0 配布ビルド（zlib 1.3.2.1-motley-456ae73 / Brotli 1.2.0）へ移行しました。raw と Brotli は移行前と同一で、gzip だけが異なります。移行前の macOS Homebrew Node（システム zlib 1.2.12）の記録は [bundle-homebrew-node26-2026-11-30.json](measurements/bundle-homebrew-node26-2026-11-30.json) と [.md](measurements/bundle-homebrew-node26-2026-11-30.md) に履歴として保存しています。

条件・SHA・raw/Brotliは [bundle measurements](measurements/bundle.md) を正とします。

予算内であることは設計目標に対する実測であり、導入先での転送時間や実行性能を保証する SLA ではありません。

## 5. 性能ベースライン（参考）

`pnpm measure:performance`のsource runtime実測です。Vite dev server、single machine、単一Chromium、in-memory Providerで、production bundleではありません。測定日時・source / clean状態・assertions・後始末・各ケースの具体値は[canonical report](measurements/performance-baseline.md)とraw JSONを正とします。最新測定は clean `b29cb27` で **351/351 assertions、errors 0**。旧 `f624919` の351 assertion ID/recordと一致していますが、速度改善・SLA・P95/FPS/leak-freeの主張ではありません。第1回source `02d505b`の351/351 assertionsも履歴であり、現行sourceへ外挿しません。

個々の latency、heap、長 task の数値は run ごとに揺れるため、このリリースノートには転記しません。canonical な [performance baseline](measurements/performance-baseline.md) と raw JSON を参照してください。minify / gzip 済み production bundle の性能ではなく、P95 / FPS / paint / INP の保証でも、OOM / leak の証明でもありません。

## 6. G0 → T4 の移行

第2回の追加契約はCEの`readonly submissionController: TimelineSubmissionHandle | null`です。5操作の実frozen wrapperで、同一接続内では最新contextに追従し、切断後の旧handleは新接続へ追従しません。関数APIの完全Controllerは維持しますが、構造的mock / adapterにはrequired member追加が必要になる場合があります。接続済みCEのrequired property個別設定はmicrotask自動開始となるため、静的optionを同一同期blockにまとめるか`configure()`を使ってください。[公開契約](contracts.md) / [互換性](compatibility.md)を参照してください。

G0 は契約のみで、実行時の validator / Controller / UI / composer はありませんでした。T1〜T3 で公開 API が追加され、T4 はその配布形態を検証しました。既存 consumer が G0 の型だけを使っている場合、T1〜T3 の追加は additive です。削除・改名・意味変更は行っていません。

- T1: `validateTimelineEntry` / `validateTimelinePage` / `validateSubmissionStatus`、`createTextPreview`、`toEntryDisplayView`、`createTimelineController` を追加。詳細は [T1 migration note](migrations/T1-headless-viewer.md)。
- T2: `createTimeline`、`<timeline-kit>`、`@timelinekit/element/define`、`@timelinekit/element/locales/ja`、標準表示、テーマ、slot / parts / CSS 変数を追加。詳細は [T2 migration note](migrations/T2-embedding-ui.md)。
- T3: plain composer、`submit` / `resolveSubmission` / `retrySubmission`、投稿状態機械、`timeline-draft-state` を追加。詳細は [T3 migration note](migrations/T3-comment-composer.md)。
- T4: 公開型・API・DTO 契約は維持。長文 disclosure の focus 安定化、参照 host の accessVersion 分離、bounded 受信 reader / host streaming 修正（成功 wire 1 MiB 上限は不変）などの実装修正を含み、配布検証と文書を追加。
- T4 後（外部レビュー対応）: source `02d505b`。P1 の H1 / H2 は `129bb56` で先行し、残り 9 件も同じ source に含みます。公開 API / DTO / Schema / LIMITS は不変です。参照 host は accessVersion を permission mask 束縛の `av3_` に移行し、全 ACL 失効を deny tombstone で revision 単調化します。旧 `av2_` cursor は `VIEW_CHANGED` で初回再取得が必要です。継続 cursor は初回から 15 分の期限を継承して延長せず、旧版で既に延長した保存期限は初回時刻を復元できないためそのまま維持されます。詳細は [レビュー対応記録](review-followup.md)。
- C4: 公開出力の `Readonly*`、family/content 相関、`JsonValue` readonly tree を導入しました。既存の mutable 入力名と validator 受理範囲、JSON Schema、公開 operation は維持します。`JsonValue` 注釈後の in-place 変更と非分配 factory の移行が必要です。詳細は [C4 migration note](migrations/C4-output-readonly.md)。

DTO の `schemaVersion` は `1` のままです。package version は `0.0.0` で、schemaVersion とは独立です。未知の `schemaVersion` は検証エラー、既知 schema 内の未知 `eventType` は認可済み `summary` による汎用表示へ fallback します。

## 7. 使用開始

```sh
pnpm install
pnpm build
pnpm test
pnpm verify
```

配布物をローカル tarball として試す場合:

```sh
pnpm verify:consumers
pnpm measure:bundles   # build を含む
pnpm verify:bundles
```

T4 の統合・性能を含む確認:

```sh
pnpm typecheck:integration
pnpm test:integration
pnpm measure:performance
pnpm verify:t4
```

`pnpm verify:t4` は `verify` + `verify:consumers` + `verify:bundles` + `verify:integration` を実行します。性能測定は時間が長いため含めず、`pnpm measure:performance` を個別に実行します。統合例の画面は `pnpm demo:integration` で `http://127.0.0.1:4183/apps/integration/?env=dev` に起動します（`pnpm test:integration` とは同時実行不可）。

利用例:

```ts
import { createTimelineController } from '@timelinekit/core/controller';

const controller = createTimelineController({
  provider: hostProvider, // list()、投稿する場合は submitComment + getSubmissionStatus
  context: { scope: hostScope, viewerKey: hostSessionKey },
  createSubmissionId: () => crypto.randomUUID(),
});
await controller.refresh();
```

```ts
import { createTimeline } from '@timelinekit/element';
import { ja } from '@timelinekit/element/locales/ja';

const timeline = createTimeline(hostContainer, {
  provider: hostCommentingProvider,
  context: { scope: hostScope, viewerKey: hostSessionKey },
  createSubmissionId: () => crypto.randomUUID(),
  dictionary: ja,
  locale: 'ja-JP',
  timeZone: 'Asia/Tokyo',
});
```

詳細は [配布ガイド](distribution-guide.md) と [互換性](compatibility.md) を参照してください。

## 8. 既知の制約

- **実機 IME / 読み上げ**: DOM の composition event を模擬した試験と、キーボード操作の browser 試験はありますが、OS / IME 実機、screen reader 実機での読み上げは未検証です。WCAG 全体への適合を主張しません。
- **本番認証・認可**: 参照 SQLite / HTTP ホストで確認した範囲を超え、導入先の本番認証・認可・可用性・監査・保持を保証しません。TimelineKit は認可を決定せず、ホストが認可済み集合を返します。
- **保持期限方式**: 参照ホストは投稿結果の使用済みキーを無期限に保持します。`expired` / 照合要求へ切り替える期限方式は未実装です。
- **T5 延期**: Nobita adapter、rich 投稿、本文 renderer、添付、メンション、リアルタイム同期、編集は v0.1 の対象外です。plain 利用へ依存を追加していません。
- **Safari 実機 / モバイル**: Playwright WebKit 27.2 は Safari 製品版と同一ではありません。Safari 実機、iOS、Android、モバイル browser は未検証です。
- **Nodeの範囲**: `engines.node >= 24.0.0`。v26.13.0 / v24.22.2で最新verify（629 tests / 48 files）・tarball consumer・UI・integrationを再実行済み。25.xと24の全patch、レビュー環境24.22.3の完全再実行ではありません。
- **SSR**: `core` / `controller` のみ保証範囲です。element のサーバー描画・hydration は対象外です。
- **第2回調査の残余**: C2のera / day groupingとC5の長いnative cooldownは修正済みです。C5のoptions例外・getter・issue.pathは別扱いのまま、safe整数deadlineは維持し、時計/host遅延のSLAは保証しません。C6は毎ページ全Set copyを解消しましたがcursor完全履歴のO(N)コストとheap上限なしは残ります。C4の型変更は[C4 migration note](migrations/C4-output-readonly.md)を参照してください。
- **配布**: npm へ公開していません。`private: true` / `UNLICENSED` のローカル tarball 検証だけです。registry install、namespace、publish は未実施です。
- **サイズ**: 予算内の実測はありますが、導入先の network / CPU / DOM 条件での性能保証ではありません。統合・性能の数値は canonical 記録（`docs/measurements/`）を正とします。
- **受入**: P01 / P02 / P03 の配布範囲と統合例（I01〜I03）は最新ゲートでも確認済みですが、第 14 章の全ケースを合格にしたわけではありません。Safari 実機・IME・読み上げ等の未検証範囲は [acceptance-tracking.md](acceptance-tracking.md) を参照してください。

## 9. セキュリティと運用

- core / element は外部解析サービスへ自動通信しません。外部 font / image / CDN を読みません。
- 本文・ラベル・辞書・error は textContent で描画し、HTML として解釈しません。renderer はホストがコードで登録し、JSON から import / eval しません。
- 投稿は `submissionId` に束縛した冪等処理で、結果不明時は同じ ID で照会します。新 ID の自動作成や、通信失敗を保存失敗と断定する表示はしません。
- 本番では、認可済み集合の決定、cursor の束縛・TTL・秘匿、redaction、保持期限、監査、バックアップをホストが担当します。

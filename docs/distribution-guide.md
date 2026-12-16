# 配布ガイド（T4 / P01–P03）

TimelineKit v0.3.0-rc.1 の標準配布物を、**公開前のローカル tarball** として検証するためのガイドです。npm namespace の確保・publish・registry への問い合わせは行っていません。両パッケージは `private: true` / `license: MIT` / version `0.3.0-rc.1` のままで、npm へは公開していません。source の公開先はユーザー承認済みの [GitHub public repository](https://github.com/TommyKammy/TimelineKit) です。現状は [github-publication.md](github-publication.md) を参照してください。

公開契約の一覧は [contracts.md](contracts.md)、受入の追跡は [acceptance-tracking.md](acceptance-tracking.md)、サイズ実測は [bundle measurements](measurements/bundle.md) を参照してください。

[RC の再ビルドと SHA-256 照合、Prood の切戻し試験](measurements/v0.3-m5-5.md)には任意の Nobita アダプターも含む3つの配布物の作成手順を掲載しています。

## 1. 配布物

| パッケージ | 公開 entry | 内容 |
|---|---|---|
| `@timelinekit/core` | `.` | DTO 型、`LIMITS`、enum 定数、validator、表示変換 |
| `@timelinekit/core` | `./controller` | Provider 契約、headless Controller、投稿状態機械 |
| `@timelinekit/core` | `./schema/*.json` | Entry / Page / SubmissionStatus の JSON Schema 2020-12 |
| `@timelinekit/element` | `.` | `createTimeline`、`<timeline-kit>` の型、標準表示、plain composer |
| `@timelinekit/element` | `./define` | `<timeline-kit>` の明示登録（副作用はこの entry だけ） |
| `@timelinekit/element` | `./locales/ja` | 日本語辞書 `ja`（静的データ） |

`package.json` の `exports` に列挙した entry だけが公開契約です。`dist` 内部の深い import、`src`、`fixtures`、`test` は利用できません。ESM のみで、型宣言（`.d.ts`）を併置します。CJS / UMD は提供しません。

### tarball に含まれるもの（MIT適用前の記録）

`pnpm pack` の結果は次のとおりです（MIT適用前の最新ゲート。Node 26.13.0 / 24.22.2 の両consumer実行で同一 tarball を確認）。

| パッケージ | tarball | 主な内容 | `src` / test / fixture / secret |
|---|---|---|---|
| `@timelinekit/core` | `timelinekit-core-0.0.0.tgz`（69,485 B） | `dist/**`、`schema/**`、`package.json` | 含まれない |
| `@timelinekit/element` | `timelinekit-element-0.0.0.tgz`（77,639 B） | `dist/**`、`package.json` | 含まれない |

MIT適用後は `packages/core/LICENSE` / `packages/element/LICENSE`（root LICENSEとbyte一致）を各tarballに必須同梱します。両Nodeでの再pack実測は[GitHub公開メモ](github-publication.md)のMIT後の表に別記し、上表の値はMIT適用前の履歴として保持します。

MIT適用前の最新ゲートの tarball SHA-256（両Node同一）:

- core: `c24d16472118a542aaec1d3534ff9900df71c95f37e9781e48a86e1568c22e8e`
- element: `e2ce5b9315e66c28eca5f1f709adc854f5fcbe0e252ce128250cb608721a9b12`

2026-11-30 時点の旧値（core 67,004 B / element 70,826 B）はMIT適用前の履歴であり、現在の pack を同一視するものではありません。

tarball は pack のたびに再生成されるため、これらの digest は同一 source / 同一 pnpm 条件でのその run の記録であり、将来の pack を同一視するものではありません。Node consumerと実Chromium確認はNode v26.13.0 / v24.22.2の両方で成功しました。browser engineはChromium 159.0.8154.6のみです。

- `dist` には `.js`、`.d.ts`、`.js.map`、`.d.ts.map` が含まれます。source map は `sourcesContent` を持たず、元ソース本文を同梱しません。
- `files` は core が `["dist", "schema"]`、element が `["dist"]` です。
- `workspace:*` は pack 時に実バージョンへ変換されます。element tarball の `dependencies` は `"@timelinekit/core": "0.3.0-rc.1"` です。
- `private: true`、`license: "MIT"`、`publishConfig` なし、`publish` script なしを検証します。npm への publish は行いません。
- MIT適用後の実tarballは各package直下の `LICENSE` を同梱し、root本文とのbyte一致を両Nodeで確認済みです。`files` whitelistは変更していません。
- 標準 CSS は独立した `.css` asset ではなく、`TIMELINE_CSS` という JavaScript 文字列として同梱されます。外部 font / image / icon font / CDN URL はありません。
- C4 の公開型移行（`Readonly*`、family/content 相関、`JsonValue` readonly tree）は [C4 migration note](migrations/C4-output-readonly.md) を参照してください。

## 2. 空 consumer へのローカル導入（P01 / P03）

`pnpm verify:consumers` が、リポジトリ外の OS 一時ディレクトリに**空の consumer** を作り、実 tarball だけをインストールして検証します。実 Chromium を使うため、初回は `pnpm exec playwright install` で engine を用意してください。

```sh
pnpm build
pnpm verify:consumers
```

検証内容:

1. `packages/core` と `packages/element` を `pnpm pack` する。
2. tarball の `exports` / `types` / `files` / `private` / `license` / `workspace:` 変換と、`src`・test・fixture・secret の非混入を検査する。
3. `pnpm install --ignore-scripts --offline` で空 consumer に導入する。registry へは問い合わせない。
4. consumer 内の実解決先が tarball 展開先であり、workspace の `packages/*/src` ではないことを確認する。
5. root の TypeScript devtool で consumer を型検査し、Node で core の validator / 表示変換と controller の list / submit / status lookup / terminal を DOM なしで実行する。
6. Vite で browser consumer を bundle し、実 Chromium で通常 import の無副作用、`/define` の明示登録、`ja`、`createTimeline`、標準 composer、`<timeline-kit>`の表示と実posting handleのfreeze / 5操作 / receiver / 接続寿命 / refresh通知を確認する。公開d.tsのreadonly / nullable / 限定操作型も検証する。
7. 一時ディレクトリ、HTTP server（port 0）、Chromium を終了・削除する。

### 手動で同じ構成を作る場合

```sh
mkdir -p /tmp/tk-consumer/vendor
(cd packages/core && pnpm pack --pack-destination /tmp/tk-consumer/vendor)
(cd packages/element && pnpm pack --pack-destination /tmp/tk-consumer/vendor)
```

consumer の `package.json`:

```json
{
  "name": "my-host",
  "private": true,
  "type": "module",
  "dependencies": {
    "@timelinekit/core": "file:./vendor/timelinekit-core-0.3.0-rc.1.tgz",
    "@timelinekit/element": "file:./vendor/timelinekit-element-0.3.0-rc.1.tgz"
  },
  "pnpm": {
    "overrides": {
      "@timelinekit/core": "file:./vendor/timelinekit-core-0.3.0-rc.1.tgz"
    }
  }
}
```

```sh
cd /tmp/tk-consumer
pnpm install --ignore-scripts --offline
```

`pnpm.overrides` は**ローカル検証専用**です。element tarball は `@timelinekit/core` を `0.3.0-rc.1` として宣言しますが、どちらも未公開のため registry から解決できません。そのため、element が使う core を同じローカル core tarball へ向けます。両パッケージを同時に公開する通常の registry 導入では、この override は不要です。override は core の公開契約を変えず、consumer の依存解決だけをローカルに向けます。

### P01: Node（DOM 不要）

```ts
import {
  createTextPreview,
  toEntryDisplayView,
  validateTimelineEntry,
} from '@timelinekit/core';
import { createTimelineController } from '@timelinekit/core/controller';

const validated = validateTimelineEntry(entryJson);
if (!validated.ok) throw new Error('invalid entry');
const view = toEntryDisplayView(validated.value);
const preview = createTextPreview(view.text ?? '', 120);

const controller = createTimelineController({
  provider: hostProvider, // list() を実装
  context: { scope: hostScope, viewerKey: hostSessionKey },
  createSubmissionId: () => crypto.randomUUID(),
});
await controller.refresh();
```

`@timelinekit/core` と `@timelinekit/core/controller` は `window` / `document` を必要としません。`createTimelineController` は構築時に I/O せず、明示的な `refresh()` で取得します。投稿を使う Provider は `submitComment` と `getSubmissionStatus` の両方を実装します。

### P03: browser（element / define / composer）

```ts
// 通常 import は登録副作用なし
import { createTimeline } from '@timelinekit/element';
import { ja } from '@timelinekit/element/locales/ja';

const timeline = createTimeline(hostContainer, {
  provider: commentingProvider,
  context: { scope, viewerKey },
  createSubmissionId: () => crypto.randomUUID(),
  dictionary: ja,
  locale: 'ja-JP',
  timeZone: 'Asia/Tokyo',
});
```

```ts
// Custom Element を明示登録する場合だけ /define を import
import '@timelinekit/element/define';

const element = document.createElement('timeline-kit');
element.provider = commentingProvider;
element.context = { scope, viewerKey };
element.createSubmissionId = () => crypto.randomUUID();
element.dictionary = ja;
document.body.append(element);
```

- `@timelinekit/element` の import だけでは `customElements.define` は呼ばれません。登録は `@timelinekit/element/define` だけです。
- 標準 composer は Provider が `submitComment` / `getSubmissionStatus` の両方を持ち、`capabilities` が投稿可能で、`readonly` でないときだけ表示されます。
- composer は native `<textarea>` と button だけで、Enter は改行です。IME composition 中に送信しません。
- 日本語表示は `dictionary: ja` を明示した場合だけです。`locale: 'ja-JP'` は日時整形だけを変えます。

## 3. サイズ測定（P02）

```sh
pnpm measure:bundles   # build 後に docs/measurements/bundle.json と bundle.md を再生成
pnpm verify:bundles    # 再ビルドして記録済みのサイズ・SHA-256 と一致するか検査
```

同じ Vite / Rolldown / Oxc 条件、ESM、`target: es2022`、source map なしで、実 runtime を使う 3 fixture を測定します（公式 Node 26.13.0 配布ビルド、C2/C4/C5/C6 後）。

| Fixture | 実際に使う API | 実測 combined gzip | 予算 | 差 |
|---|---|---:|---:|---:|
| A pure core | `validateTimelineEntry`、`toEntryDisplayView`、`createTextPreview` | 6,135 B | 10 KiB | 4,105 B under |
| B core + controller | A + `createTimelineController` の list / submit / status lookup | 15,848 B | 20 KiB | 4,632 B under |
| C element + composer | `createTimeline`、`/define`、標準 CSS、`ja`、plain composer | 38,157 B | 45 KiB | 7,923 B under |

2026-11-30 時点の旧値（6,057 / 15,494 / 34,255 B）は履歴です。macOS の Homebrew Node（システム zlib 1.2.12）で測った 6,114 / 15,576 / 35,250 B も履歴で、[bundle-homebrew-node26-2026-11-30.json](measurements/bundle-homebrew-node26-2026-11-30.json) と [.md](measurements/bundle-homebrew-node26-2026-11-30.md) に保存しています。現行値は公式 Node 26.13.0 配布ビルド（zlib 1.3.2.1-motley-456ae73 / Brotli 1.2.0）の測定で、raw と Brotli は旧値と同一、gzip だけが異なります。その後 C は 35,379 B から 36,534 B（+1,155 B）になりました。strict CSP 用の constructed stylesheet、ホスト操作 `entryActions`、任意 CSS 変数 3 つを追加したソース変更によるもので、A / B は変わりません。

- B / C は累積です。C には element が内部で使う core / controller / CSS も含みます。
- 予算比較は、各 fixture の全 JS / CSS artifact を連結して 1 回 gzip した値で行います。別々の gzip 値の足し算ではありません。
- CSS は独立 asset 0 で、JS 文字列として JS に含まれます。標準 icon は外部 asset ではなく、view 内の文字（矢印）だけです。
- すべての fixture で外部 runtime import は 0 です。
- 詳細、artifact ごとの SHA-256、圧縮 level、除外条件は [bundle measurements](measurements/bundle.md) を参照してください。

## 4. コマンド一覧

| コマンド | 内容 | 時間 |
|---|---|---|
| `pnpm build` | core → element の順に `dist` を生成 | 短 |
| `pnpm verify` | 既存の build / typecheck / Vitest / Node smoke / package boundary | 中 |
| `pnpm verify:consumers` | build + P01 / P03 の tarball consumer 検証（実 Chromium 1 engine） | 中 |
| `pnpm measure:bundles` | build 後に P02 を測り、記録を再生成 | 中 |
| `pnpm verify:bundles` | build + P02 の再測定と記録の照合 | 中 |
| `pnpm typecheck:integration` | T4 統合 app の型検査 | 短 |
| `pnpm test:integration` | T4 統合 app の Playwright 縦断（3 engine、実 SQLite、port 4183 / backend 0） | 長 |
| `pnpm verify:integration` | `typecheck:integration` + `test:integration` | 長 |
| `pnpm measure:performance` | 実 browser の性能ベースライン（時間が長い） | 長 |
| `pnpm verify:t4` | `verify` + `verify:consumers` + `verify:bundles` + `verify:integration` | 長 |

性能測定は実行時間が長いため `verify:t4` の既定には含めません。性能の再現は `pnpm measure:performance` を個別に実行します。実行日時・source / dirty状態・各assertion・cleanupは[performance baseline](measurements/performance-baseline.md)とraw JSONに記録します（source runtime / single machine / Chromium、P95やFPSの保証ではない）。最新測定は clean `b29cb27` で **351/351 assertions、errors 0**。旧 `f624919` の351 assertion ID/recordと一致していますが、速度改善・SLAの主張ではありません。統合と性能の数値は canonical 記録を正とし、このガイドでは未確認の数値を記載しません。

## 5. 検証の境界

- P03 の実ブラウザ確認は **Chromium 159.0.8154.6**（Playwright 1.65.1）です。T2 / T3 の既存 suite は Chromium / Firefox / WebKit で実行済みですが、T4 の consumer 検証は Chromium のみです。
- Playwright の WebKit 27.2 は Safari 製品版そのものではありません。Safari 実機の未検証範囲は [compatibility.md](compatibility.md) に記録しています。
- Node **v26.13.0 / v24.22.2**のそれぞれで最新verify（629 tests / 48 files）・tarball consumer・3engine UI（367 passed / 2 skipped）・integration（73 passed / 2 skipped）を再実行しました。C4段階commit前の文書同期状態でNode 26の `pnpm verify:t4` も全成功し、その後のclean `b29cb27`からの性能測定は **351/351 assertions、errors 0** でした。`engines.node >=24.0.0`の全patch、25.x、Windows / Linuxは未検証で、24.22.3の完全再実行ではありません。
- SSR の保証範囲は `core` / `controller` のみです。element のサーバー描画は対象外です。
- consumer 検証は「公開 entry だけで動く」ことの確認であり、導入先の本番認証・認可・可用性・保持期限を保証しません。
- 統合 app と性能測定の結果は、それぞれの担当の記録を参照してください。受入表の未検証項目をこのガイドで合格にしません。

## 6. 後始末

`verify:consumers` はリポジトリ外の `mkdtemp` ディレクトリだけを使い、`finally` で削除します。HTTP server は `127.0.0.1` の port 0 に bind し、終了時に socket を destroy して close します。Chromium も `finally` で close します。workspace の `dsh-flash-workers/` は読み書き・pack 対象にしません。

`measure-bundles` も同じく一時 consumer を使い、削除します。`TK_KEEP_MEASURE_TEMP=1` を指定した場合だけ、デバッグ用にパスを stderr へ出して残します（通常の検証では未指定）。

この「後始末」は、正常終了と捕捉した例外で `finally` が実行される範囲の保証です。`SIGKILL`、プロセスの強制終了、host crash、OS 再起動では `finally` は走らず、一時ディレクトリ・HTTP listener・browser process が残る可能性があります。その場合は、自分が作った `timelinekit-consumers-*` / `timelinekit-bundles-*` の絶対パスと port を確認して手動で回収してください。spawn した `pnpm pack` / `pnpm install` / `tsc` などの各 command には 180,000 ms の有限 timeout を設定していますが、これは run 全体の deadline ではありません。

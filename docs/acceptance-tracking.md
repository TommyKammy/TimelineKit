# 受入追跡表

設計書 v0.1 第 14 章の必須ケースを、実装 Phase と契約カバレッジで追跡します。G0 は契約を固定した段階で、T1 は **SDK 単体で確認できる範囲だけ**を実装・試験しました。ホストの永続化・認可・原子的確定が必要なケースは合格にしていません。

- 状態: `未着手` / `契約固定`（G0 の型・schema はあるが試験は未） / `部分合格（SDK）` / `合格（SDK）` / `部分合格（browser）` / `合格（browser）` / `部分合格（SDK/browser）`。browser は実 engine で確認した範囲だけを指し、screen reader 実機・WCAG 全体の適合を意味しない。
- 主な検証先は設計書の区分（SDK / ホスト / browser / consumer / 統合例）に従う。
- 詳細は [contracts.md](contracts.md)、[implementation-plan.md](implementation-plan.md)、[reference-host.md](reference-host.md)、[T1 migration note](migrations/T1-headless-viewer.md) を参照。
- メモリ Provider と UI の試験だけで、権限分離・原子的確定・障害復旧の受入を完了にしない。

## 1. 認可と入力境界

| ID | 検証ケース | 期待結果 | 主な検証先 | Phase | G0 契約カバレッジ | 状態 |
|---|---|---|---|---|---|---|
| A01 | 別 tenant / subject の ID・cursor を指定 | 拒否し、他のレコードを返さない | ホスト | T1/T3 | `Scope` 型、page semantic fixture、cursor 束縛設計 | 未着手 |
| A02 | 内部メモ閲覧不可の利用者で一覧取得 | 本文、actor、日時、件数、placeholder、非公開行だけを理由とする継続が漏れない | ホスト | T3 | `RestrictedEntry`、`audience`、redacted fixture | 未着手 |
| A03 | 変更前値・項目名に機密情報を含める | 開示不可の情報を応答前に除去 | ホスト | T3 | `DisplayValue`、`ChangeView` | 未着手 |
| A04 | 操作途中で権限失効・viewer 変更 | capabilities と旧内容を破棄し、遅着応答で復活しない | SDK とホスト | T1/T3 | `accessVersion`、`generations`、`invalidate({reason:'access'})` | 部分合格（SDK） |
| A05 | 本文・ラベル・error へ HTML と危険な URL を入力 | スクリプトや非許可外部読込が実行されない | element と adapter | T2 | text-only 方針、DOM イベント detail の最小化 | 部分合格（browser） |
| A06 | event JSON へ関数相当文字列・renderer URL を注入 | import / eval されず、安全な型検証または fallback | core と element | T1/T2 | `entry.schema.json` の unknown property 拒否、`EntryRenderer` はコード登録のみ | 部分合格（SDK/browser） |
| A07 | capabilities 改変で内部メモ投稿を直接要求 | ホストが現在の権限で拒否し、投稿を作らない | ホスト | T3 | capabilities は UI ヒントという契約 | 未着手 |
| A08 | 投稿結果のキーを別主体から照会 | 保存内容・状態を無認可で開示しない | ホスト | T3 | `(tenant, actor, submissionId)` の PK 設計 | 未着手 |

## 2. データとページング

| ID | 検証ケース | 期待結果 | 主な検証先 | Phase | G0 契約カバレッジ | 状態 |
|---|---|---|---|---|---|---|
| D01 | 同時刻・limit+1 先読み・本文量上限で複数ページ取得 | 未返却行を飛ばさず、確定登録順で重複・欠落なく辿れる | SDK とホスト | T1/T3 | page schema の `maxItems`、cursor の upper/last 設計 | 部分合格（SDK） |
| D02 | 古い occurredAt のイベントが後から登録 | 旧系列へ割り込まず、新しい系列で表示 | ホスト | T3 | `viewId` / membership upper bound の契約 | 未着手 |
| D03 | 若い登録番号を確保した処理の commit を遅延 | watermark 内へ後から未観測行が出現しない | 永続ホスト | T3 | `BEGIN IMMEDIATE` + scope 順序行ロックの DDL 設計 | 未着手 |
| D04 | cursor を改変・別 filter で再利用・期限切れ・空/過大 byte | 明示的に拒否し、無制限取得へ切り替えない | ホストと SDK | T1/T3 | `CURSOR_EXPIRED`、`CURSOR_REPEATED`、cursor 束縛設計、`minLength: 1`、T1 の非 ASCII byte 負試験 | 部分合格（SDK） |
| D05 | cursor payload を利用者が解析 | 非公開の連番・件数・主体情報を読み取れない | ホスト | T3 | サーバー側乱数参照 cursor の設計 | 未着手 |
| D06 | 同じ sourceEventId を並行再配送 | 1 つの論理イベントとなる | 永続ホスト | T3 | `timeline_source_dedup` の unique key / FK。redaction 後も内部キーを保持 | 未着手 |
| D07 | 同一 entry 同版の矛盾、未知 schema、scope 不一致 | 契約エラー。raw payload を画面やログへ公開しない | core と Controller | T1 | `PROJECTION_CONFLICT`、`SCOPE_MISMATCH`、semantic fixture | 合格（SDK） |
| D08 | 正常 schema の未知 eventType | 認可済み summary による安全な表示 | element | T2 | unknown eventType fixture、`summary` 型 | 合格（browser） |
| D09 | refresh で訂正・伏字・削除を反映 | 旧内容が新一覧へ残らない。存在非公開なら行ごと消える | SDK とホスト | T1/T3 | `projectionVersion`、redacted / deleted 型 | 部分合格（SDK） |
| D10 | 500 件または保持量の上限に到達 | 保持量を抑えながら、明示操作でさらに古い履歴へ進める | Controller と element | T1/T2 | `LIMITS.retainedEntriesMax` / `retainedDtoBytesMax`、pagination | 部分合格（SDK/browser） |

## 3. 投稿と障害

| ID | 検証ケース | 期待結果 | 主な検証先 | Phase | G0 契約カバレッジ | 状態 |
|---|---|---|---|---|---|---|
| C01 | 内部から関係者向けへ入力モード変更 | 本文が自動転記されない。対象が文字で明確 | element | T2 | `Audience`、`SubmissionState.audience`、下書き分離方針 | 未着手 |
| C02 | 同じ submissionId・同じ内容を並行送信 | 1 件だけ保存され、同じ結果に収束 | 永続ホスト | T3 | `(tenant, actor, submissionId)` PK、fingerprint 設計 | 未着手 |
| C03 | 同じ ID で本文または audience を変更 | conflict。上書き・追加作成をしない | 永続ホスト | T3 | fingerprint 固定配列、`IDEMPOTENCY_CONFLICT` | 未着手 |
| C04 | commit 直後に HTTP 応答を喪失 | unknown となり、照会で元の結果を取得。新 ID へ自動変更しない | SDK と永続ホスト | T3 | `SubmissionStatus` の unknown、同一 ID 照会契約 | 未着手 |
| C05 | 送信中の Abort、不正 receipt、応答順序逆転 | unknown を照合でき、committed 後の古い pending で退行しない | Controller | T3 | terminal 固定、`SUBMISSION_TERMINAL_REGRESSION`、`reconciliationRequired` | 未着手 |
| C06 | 保存後に投稿権限だけを失う | 結果閲覧が許可されるなら元の確定結果を取得できる | ホスト | T3 | 投稿権限と結果閲覧権限の分離方針 | 未着手 |
| C07 | 処理中の再送に認証・権限エラーを返す | その要求の拒否と論理投稿の rejected を混同しない | SDK と永続ホスト | T3 | request error と terminal rejected の分離 | 未着手 |
| C08 | 使用済みキーの保持期限が過ぎる | 同じ ID を初回として再実行しない。expired または照合要求 | ホスト | T3 | `expired`、結果キー自動削除なしの設計 | 未着手 |
| C09 | 投稿成功後に一覧 refresh が失敗・遅延 | 保存済み表示を維持し、再投稿を促さない | element | T2/T3 | `receipt`、`projection: pending`、`stale` | 未着手 |
| C10 | 投稿中に filter 変更または scope 変更 | filter 変更は元投稿を追跡。scope 変更は新画面へ旧結果を反映しない | Controller | T3 | `generations.list` と `session` / `access` の独立 | 未着手 |

## 4. UI と配布

| ID | 検証ケース | 期待結果 | 主な検証先 | Phase | G0 契約カバレッジ | 状態 |
|---|---|---|---|---|---|---|
| U01 | キーボード・読み上げ・IME 変換 | 順序、対象範囲、状態が伝わり、IME で誤送信しない | browser | T2 | DOM イベント detail、text-only 方針 | 部分合格（browser） |
| U02 | 更新中に閲覧・入力 | 勝手な focus 移動や下書き消失がない | browser | T2 | 下書き分離、`timeline-state-change` 契約 | 部分合格（browser） |
| U03 | 複数 instance と別 locale / timeZone | scope、下書き、cursor、辞書が干渉しない | browser | T2 | instance 分離方針、locale / timeZone 既定 | 合格（browser） |
| U04 | register 前設定、disconnect / reconnect、destroy 反復 | 設定を引き継ぎ、listener・observer・遅着通知が残らない | browser | T2 | `configure` / `destroy` 契約、detached 一度性 | 部分合格（browser） |
| U05 | renderer 例外と未知 rich codec | その行を安全に fallback し、一覧や composer は操作可能 | element | T2/T5 | `EntryRenderer` の fallback 方針、`plainText` 表示 | 合格（browser） |
| U06 | 長文・深い JSON・過大 page・同 cursor 反復・過大 byte cursor | 上限で停止し、無限取得・過大 DOM を作らない | core と adapter | T1/T2 | `LIMITS`、`jsonDepthMax`、`CURSOR_REPEATED`、cursor byte 上限 | 部分合格（SDK） |
| P01 | 純粋 core と controller だけを Node で導入 | ブラウザ DOM や Nobita / Draflow へ依存しない | consumer | T1 | `tsconfig.pure.json`、依存方向テスト | 合格（SDK） |
| P02 | element の最小配布 fixture を bundle | 外部 runtime 依存 0。実測サイズと予算との差を記録 | consumer | T4 | サイズ予算と測定条件のみ（未測定） | 未着手 |
| P03 | tarball を空の consumer へインストール | 公開型・import・登録が動く。内部 path を必要としない | consumer | T4 | exports / files / d.ts の契約 | 未着手 |
| P04 | theme、parts、翻訳、現行主要 browser | 公開契約が一致し、基本操作が欠けない | browser | T2/T4 | `TIMELINE_*` 定数、theme / locale 契約 | 部分合格（browser） |

## 5. 連携

| ID | 検証ケース | 期待結果 | 主な検証先 | Phase | G0 契約カバレッジ | 状態 |
|---|---|---|---|---|---|---|
| I01 | Nobita・Draflow を導入せず ITSM 例を実行 | 閲覧と plain 投稿が成立する | 統合例 | T4 | core / element の外部依存 0、plain 投稿契約 | 未着手 |
| I02 | 同じ処理の承認・業務確定・外部完了を表示 | 3 つの意味を混同せず、描画で業務処理を再発火しない | ホスト例 | T4 | `family` / `eventType` の分類、renderer は action を持たない | 未着手 |
| I03 | 別の subject.type へ置き換える | core の変更なしに再利用できる | 第 2 の統合例 | T4 | `Scope.subject` は型・ID のみで業務語彙を持たない | 未着手 |

## T1 試験証跡（SDK 単体）

`pnpm verify`（build → typecheck → Vitest → Node smoke → package boundary check）で確認します。ホスト側の受入を代替するものではありません。

2026-11-30 の実行結果: **成功**（build / typecheck / Vitest 247 tests・14 files / Node smoke / package boundary check）。

| 証跡 | 対象 |
|---|---|
| `packages/core/test/validators.test.ts` | Entry/Page の closed DTO、byte・深さ・要素数、循環・accessor・禁止キー、UTC カレンダ、scope/view、cursor、dedupe/conflict、SubmissionStatus validator |
| `packages/core/test/controller.test.ts` | 構築時 I/O なし、page limit、server 順、refresh 置換、transient/access 失敗、accessVersion 回復、VIEW_CHANGED、context/filter 世代、loadMore 同時 1、cursor 循環、空ページ 3 回、保持上限の置換と最新復帰、destroy、状態の凍結・隔離、投稿未提供 |
| `packages/core/test/display.test.ts` | preview の code point 境界、表示変換、HTML を解釈しないこと、restricted 行 |
| `test/memory-provider.test.ts` | メモリ Provider 例のページング・filter・読み取り専用・入力拒否 |
| `test/t1-adversarial.test.ts` | 独立した敵対テスト（実装担当は編集しない）。SDK 単体の契約 25 件 |
| `scripts/smoke-node.mjs` | build 済み ESM を Node で import し、DOM なしで validator / 表示変換 / Controller を実行 |
| `test/dependencies.test.ts`、`tsconfig.pure.json` | pure core の DOM / I/O / 時計 / 乱数 / controller 逆 import 禁止 |

未確認の範囲（T1 時点）: 実ブラウザ、永続 SQLite ホスト、並行 HTTP、認可された集合の決定、cursor の束縛・TTL・秘匿、投稿の冪等・照会・再送（T3）。T2 で実ブラウザの一部を追加確認しましたが、A01〜A03、A07、A08、D02、D03、D05、D06、C01〜C10、P02、P03、I01〜I03 は未着手のままです。

## T2 試験証跡（実ブラウザ）

`pnpm test:browser`（Playwright / Vite、テスト所有の `127.0.0.1:4173`）で、Chromium / Firefox / WebKit を実行します。既存の DSH GUI は使用・変更しません。

2026-11-30 の実行結果: **174 tests を実行、172 passed / 2 skipped**（visual の screenshot 2 件は chromium 以外を skip）。同日の `pnpm verify` は build / typecheck / Vitest 258 tests・15 files / Node smoke / package boundary check が成功。engine は Playwright 1.65.1 の Chrome for Testing 159.0.8154.6 / Firefox 159.0 / WebKit 27.2。`test/browser/independent.spec.ts` は独立担当が所有し、実装担当は編集していません。

| 証跡 | 対象 |
|---|---|
| `test/browser/display.spec.ts` | 登録なしの関数 API、日付グループ、正確な `<time datetime>`、comment / change / activity、内部メモの文字ラベル、未知 eventType、制限行、null / empty / absent / redacted、filter、entry-open detail |
| `test/browser/lifecycle.spec.ts` | `/define` 登録、upgrade 前 property、configure 一度性、disconnect / reconnect、destroy と遅着応答、複数 instance、renderer mount 中の access 無効化 |
| `test/browser/renderer.spec.ts` | 行 content の mount、同一版 refresh の handle 再利用、projectionVersion 変更の再 mount、mount / destroy 例外隔離、own-property lookup |
| `test/browser/a11y-security.spec.ts` | untrusted text、dictionary の text 扱い、DOM イベント detail、native control / polite status、slot、dark / auto / forced colors / reduced motion、light / dark の text contrast 4.5:1、320px |
| `test/browser/pagination-status.spec.ts` | load older、保持上限と latest、stale、cursor 期限切れ、empty / filtered empty、安全な error 表示、aria-busy、focus / scroll 維持 |
| `test/browser/review.spec.ts` | 長文 preview と展開維持、theme 変更の focus / handle 維持、先頭への新日付追加時の focus、readonly 整合、ready 再入、state-change 再入、filter option の再構築 |
| `test/browser/visual.spec.ts` | デモの閲覧専用状態、light / dark / 320px スクリーンショット |
| `test/browser/screenshots/` | `demo-light.png`、`demo-dark.png`、`demo-narrow-320.png`（chromium、2026-11-30 実行） |
| `packages/element/test/display-helpers.test.ts` | 日時整形・日付 run・locale / timeZone fallback、辞書 fallback と own property、status 文言 |

未確認の範囲: screen reader 実機での読み上げ、IME 変換中の送信（composer は T3）、ホスト Provider の認可・永続化、Zoom / 200% 表示、WebKit の macOS 既定 Tab 移動（form control のみ。button は programmatic focus と Enter で確認）、bundle サイズ、tarball consumer、主要 browser の対象バージョン確定（T4）。したがって U01 / U02 / U04 / P04 は部分合格のままで、WCAG 全体への適合は主張しません。

## 更新ルール

- 実装 Phase が終わったら、該当行の「状態」を `契約固定` → `合格` / `不合格` に更新し、試験の種類（unit / integration / browser / host）と証跡を追記する。
- メモリ Provider と UI の試験だけで、権限分離・原子的確定・障害復旧の受入を完了にしない。
- ホスト側ケースは、永続参照実装または導入先ホストで通す。

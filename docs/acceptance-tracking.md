# 受入追跡表

> **Superseding note（現行）:** MIT LICENSEへ移行し、sourceの公開先をユーザー承認済みのGitHub public repositoryとしました。初回push前に採取した検証記録です。本文の `UNLICENSED` / NoPush 記録は当時の証跡であり、書き換えません。現行方針は [github-publication.md](github-publication.md) を参照してください。

設計書 v0.1 第 14 章の必須ケースを、実装 Phase と契約カバレッジで追跡します。G0 は契約を固定した段階、T1 は SDK 単体、T2 は埋め込み UI、T3 は SDK の投稿状態と参照永続ホストを実装・試験しました。T3 の参照ホストは **参照実装で確認した範囲**であり、本番の認証・可用性・監査・保持を保証するものではありません。T4では実HTTP/SQLiteのITSM・購買申請縦断、配布tarball、サイズ・性能測定まで追加し、管理者が最終ゲートを単独再実行しました。下記の合格は明記した環境・方式・有限試験の範囲であり、未検証の実機・本番運用を含めて全41ケースを一律に完了したとは主張しません。

- 状態: `未着手` / `契約固定`（G0 の型・schema はあるが試験は未） / `部分合格（SDK）` / `合格（SDK）` / `部分合格（browser）` / `合格（browser）` / `部分合格（SDK/browser）` / `部分合格（SDK/host）` / `部分合格（SDK/browser/host）` / `部分合格（host）` / `合格（host）` / `合格（SDK/host）`。host は参照永続ホストの実ファイル DB・別接続 worker・HTTP で確認した範囲を指し、導入先ホストや本番運用の保証ではない。browser は実 engine で確認した範囲だけを指し、screen reader 実機・WCAG 全体の適合を意味しない。
- 主な検証先は設計書の区分（SDK / ホスト / browser / consumer / 統合例）に従う。
- 詳細は [contracts.md](contracts.md)、[implementation-plan.md](implementation-plan.md)、[reference-host.md](reference-host.md)、[T1 migration note](migrations/T1-headless-viewer.md) を参照。
- メモリ Provider と UI の試験だけで、権限分離・原子的確定・障害復旧の受入を完了にしない。

## 最新ゲート（C2/C4/C5/C6後、2026-12-01）

C2/C4/C5/C6 の限定修正後、管理者が両Nodeと実tarballを直列再実行しました。以下が現在の最新結果で、過去節の数値は当時の履歴です。

- Node 26.13.0 / 24.22.2 の**それぞれ**で verify **629 tests / 48 files**、pure core、demo scoped typecheck、actual tarball consumer、3engine UI **367 passed / 2 skipped**、integration **73 passed / 2 skipped**、unexpected / flaky **0**。C4段階commit前の文書同期状態で Node 26 の `pnpm verify:t4` も全成功しました。
- 実tarballは両Node同一: core **69,485 B**（SHA-256 `c24d16472118a542aaec1d3534ff9900df71c95f37e9781e48a86e1568c22e8e`）、element **77,639 B**（`e2ce5b9315e66c28eca5f1f709adc854f5fcbe0e252ce128250cb608721a9b12`）。
- bundle gzipは **A 6,114 / B 15,576 / C 35,250 B**（予算 10/20/45 KiB、差 4,126/4,904/10,830 B）。条件・SHAは[bundle測定](measurements/bundle.md)を正とする。
- C2の紀元前表示/dayKeyとC5の長いnative cooldownは修正済み。C5のoptions例外・getter・issue.pathは別扱いのまま、safe整数deadlineは維持し、時計/host遅延のSLAは保証しない。C6は毎ページ全Set copyを解消したが、cursor完全履歴のO(N)とheap上限なしは残る。
- C4の型変更（`Readonly*`、family/content相関、`JsonValue` readonly tree）は[C4 migration note](migrations/C4-output-readonly.md)を参照。C4段階commitは `b29cb27a311913b0126792256c9043090a40d6f5` です。性能記録の保存commitは別途です。
- 性能は clean `b29cb27` で `pnpm measure:performance` を実行し、**351/351 assertions、errors 0** で成功しました。旧 `f624919` の351 assertion ID/recordと完全一致していますが、これは速度改善・SLA・P95/FPS/leak-freeの主張ではありません。canonical reportは[performance baseline](measurements/performance-baseline.md)を正とします。
- 実機 Safari・iOS/Android・OS IME・screen reader・WCAG全体・本番運用は未検証のままです。下表の未検証項目を合格へ上げません。

## 第2回レビュー後の再検証（当時、runtime `0701fcd`、履歴）

B節12件を修正し、C節6項目を調査・分類した。実装・回帰はFlash、source実読・差戻し・直列gate・段階ローカルcommitは管理者が担当した。詳細は[第2回対応記録](review2-followup.md)を参照。以下のT1〜T4・第1回の数値は当時の履歴であり、最新の計測はcanonical reportを正とする。

- 当時のNode 26.13.0 / 24.22.2の**それぞれ**でverify **572 tests / 41 files**、実tarball consumer、3engine UI **319 passed / 2 skipped**、実HTTP / SQLite integration **73 passed / 2 skipped**が成功。unexpected / flaky 0。新規レビュー72 browser casesは全件成功・skip 0。
- Controllerの[実装担当42 tests](../packages/core/test/review2-controller-regressions.test.ts)と[独立14 tests](../test/review2-controller-independent.test.ts)、[destroy cache独立回帰](../test/review2-destroy-caches-independent.test.ts)、[issue上限2 tests](../packages/core/test/review2-issue-limit.test.ts)を追加した。既存の独立試験を修正・削除していない。
- UI / CEは[UI12 cases](../test/browser/review2-ui-regressions.spec.ts)、[独立3 cases](../test/browser/review2-independent.spec.ts)、[CE9 cases](../test/browser/review2-custom-element.spec.ts)を各3engineで確認した。誤った初期fixtureを再現証拠に数えず、訂正後のbaseline RED / control GREENを残した。
- [公開型の例示unit](../packages/element/test/review2-public-api.test.ts)と、実wrapperを使う[配布consumer](../fixtures/consumers/browser-consumer/src/consumer.ts)は区別する。投稿用5操作wrapper・接続寿命・実refresh通知を公開tarballで確認し、型追加のmock移行注意も文書化した。
- 当時のbundle gzipは **6,057 / 15,494 / 34,255 B**（10 / 20 / 45KiB内）。最新値は上記「最新ゲート」と[bundle測定](measurements/bundle.md)を正とする。
- 当時未修正だったC2の年0000 / 0001付近の表示、C5の長いnative cooldown、C6の毎ページ全Set copyは、その後の限定修正で更新済み。C5のoptions/getter/issue.pathとC6のO(N)完全履歴/heap上限なしは残る。B節修正をもって下表の未検証実機・本番運用を合格に変更しない。

## 1. 認可と入力境界

| ID | 検証ケース | 期待結果 | 主な検証先 | Phase | G0 契約カバレッジ | 状態 |
|---|---|---|---|---|---|---|
| A01 | 別 tenant / subject の ID・cursor を指定 | 拒否し、他のレコードを返さない | ホスト | T1/T3 | `Scope` 型、page semantic fixture、cursor 束縛設計 | 合格（host）。tenant / subject 不一致と他 viewer の cursor を拒否（host-paging / host-http） |
| A02 | 内部メモ閲覧不可の利用者で一覧取得 | 本文、actor、日時、件数、placeholder、非公開行だけを理由とする継続が漏れない | ホスト | T3 | `RestrictedEntry`、`audience`、redacted fixture | 合格（host）。SQL ACL で内部行を除外し、空ページ / nextCursor を漏らさない（host-paging / host-http） |
| A03 | 変更前値・項目名に機密情報を含める | 開示不可の情報を応答前に除去 | ホスト | T3 | `DisplayValue`、`ChangeView` | 合格（host）。change の label / before / after を redaction で除去（host-events） |
| A04 | 操作途中で権限失効・viewer 変更 | capabilities と旧内容を破棄し、遅着応答で復活しない | SDK とホスト | T1/T3 | `accessVersion`、`generations`、`invalidate({reason:'access'})` | 合格（SDK/browser/host）。実HTTPでACL失効・viewer切替・旧list遅着・draft破棄を3engine検証。loginはnetwork要求を直列化し、signout後の旧Set-Cookieとの競合も防止（authorization-a04 / independent） |
| A05 | 本文・ラベル・error へ HTML と危険な URL を入力 | スクリプトや非許可外部読込が実行されない | element と adapter | T2 | text-only 方針、DOM イベント detail の最小化 | 部分合格（browser） |
| A06 | event JSON へ関数相当文字列・renderer URL を注入 | import / eval されず、安全な型検証または fallback | core と element | T1/T2 | `entry.schema.json` の unknown property 拒否、`EntryRenderer` はコード登録のみ | 部分合格（SDK/browser） |
| A07 | capabilities 改変で内部メモ投稿を直接要求 | ホストが現在の権限で拒否し、投稿を作らない | ホスト | T3 | capabilities は UI ヒントという契約 | 合格（host）。内部 audience の投稿権限なしで ACCESS_DENIED、entry / submission を作らない（host-submission） |
| A08 | 投稿結果のキーを別主体から照会 | 保存内容・状態を無認可で開示しない | ホスト | T3 | `(tenant, actor, submissionId)` の PK 設計 | 合格（host）。別 actor は unknown、別 tenant は拒否（host-submission / host-http） |

## 2. データとページング

| ID | 検証ケース | 期待結果 | 主な検証先 | Phase | G0 契約カバレッジ | 状態 |
|---|---|---|---|---|---|---|
| D01 | 同時刻・limit+1 先読み・本文量上限で複数ページ取得 | 未返却行を飛ばさず、確定登録順で重複・欠落なく辿れる | SDK とホスト | T1/T3 | page schema の `maxItems`、cursor の upper/last 設計 | 合格（SDK/host）。SDK のページ系列と host の limit+1 / byte cut / 全件走査を確認（host-paging） |
| D02 | 古い occurredAt のイベントが後から登録 | 旧系列へ割り込まず、新しい系列で表示 | ホスト | T3 | `viewId` / membership upper bound の契約 | 合格（host）。旧 cursor の upper は固定、refresh で新しい系列に表示（host-paging） |
| D03 | 若い登録番号を確保した処理の commit を遅延 | watermark 内へ後から未観測行が出現しない | 永続ホスト | T3 | `BEGIN IMMEDIATE` + scope 順序行ロックの DDL 設計 | 合格（host）。別接続 worker が commit を保留している間、旧 watermark に未観測行が出ないことを確認（host-concurrency） |
| D04 | cursor を改変・別 filter で再利用・期限切れ・空/過大 byte | 明示的に拒否し、無制限取得へ切り替えない | ホストと SDK | T1/T3 | `CURSOR_EXPIRED`、`CURSOR_REPEATED`、cursor 束縛設計、`minLength: 1`、T1 の非 ASCII byte 負試験 | 合格（SDK/host）。viewer / scope / filter / TTL / 空 / 8 KiB 超を拒否（host-paging / host-http） |
| D05 | cursor payload を利用者が解析 | 非公開の連番・件数・主体情報を読み取れない | ホスト | T3 | サーバー側乱数参照 cursor の設計 | 合格（host）。32 byte 乱数の base64url で、内部位置・主体・件数を埋め込まない（host-paging） |
| D06 | 同じ sourceEventId を並行再配送 | 1 つの論理イベントとなる | 永続ホスト | T3 | `timeline_source_dedup` の unique key / FK。redaction 後も内部キーを保持 | 合格（host）。並行 worker 再配送を 1 entry に収束、redaction 後も同じ entry（host-events / host-concurrency） |
| D07 | 同一 entry 同版の矛盾、未知 schema、scope 不一致 | 契約エラー。raw payload を画面やログへ公開しない | core と Controller | T1 | `PROJECTION_CONFLICT`、`SCOPE_MISMATCH`、semantic fixture | 合格（SDK） |
| D08 | 正常 schema の未知 eventType | 認可済み summary による安全な表示 | element | T2 | unknown eventType fixture、`summary` 型 | 合格（browser） |
| D09 | refresh で訂正・伏字・削除を反映 | 旧内容が新一覧へ残らない。存在非公開なら行ごと消える | SDK とホスト | T1/T3 | `projectionVersion`、redacted / deleted 型 | 合格（SDK/browser/host）。実HTTP refreshで伏字・soft deleteを反映し、internal閲覧ACL撤回では行・本文・placeholderを応答/DOMから除外（redaction-d09）。存在非公開はACL方式で確認し、物理DELETEは提供しない |
| D10 | 500 件または保持量の上限に到達 | 保持量を抑えながら、明示操作でさらに古い履歴へ進める | Controller と element | T1/T2 | `LIMITS.retainedEntriesMax` / `retainedDtoBytesMax`、pagination | 合格（SDK/browser）。実測fixtureで500行保持・8MiB手前の置換・older継続・latest復帰を確認（performance baseline） |

## 3. 投稿と障害

| ID | 検証ケース | 期待結果 | 主な検証先 | Phase | G0 契約カバレッジ | 状態 |
|---|---|---|---|---|---|---|
| C01 | 内部から関係者向けへ入力モード変更 | 本文が自動転記されない。対象が文字で明確 | element | T3 | `Audience`、audience 別 draft、文字ラベル | 合格（browser） |
| C02 | 同じ submissionId・同じ内容を並行送信 | 1 件だけ保存され、同じ結果に収束 | 永続ホスト | T3 | `(tenant, actor, submissionId)` PK、fingerprint 設計 | 合格（host）。別接続 worker の並行 same payload が 1 entry / 同一 receipt に収束（host-concurrency） |
| C03 | 同じ ID で本文または audience を変更 | conflict。上書き・追加作成をしない | 永続ホスト | T3 | fingerprint 固定配列、`IDEMPOTENCY_CONFLICT` | 合格（host）。body / audience / scope 変更を conflict とし、entry を追加しない（host-submission / host-concurrency） |
| C04 | commit 直後に HTTP 応答を喪失 | unknown となり、照会で元の結果を取得。新 ID へ自動変更しない | SDK と永続ホスト | T3 | `SubmissionStatus` の unknown、同一 ID 照会契約 | 合格（SDK/browser/host）。実commit後にstatus行を送ってbodyを切断し、unknown→同一ID照会→同一receipt・POST1回・DB1行・保存済み表示維持を3engine検証（submission-c04-c06 / independent） |
| C05 | 送信中の Abort、不正 receipt、応答順序逆転 | unknown を照合でき、committed 後の古い pending で退行しない | Controller | T3 | terminal 固定、`SUBMISSION_TERMINAL_CONFLICT`、`SUBMISSION_RECEIPT_INVALID`、`reconciliationRequired` | 部分合格（SDK）。Abort 無視・terminal 順逆・矛盾 receipt を unit で確認 |
| C06 | 保存後に投稿権限だけを失う | 結果閲覧が許可されるなら元の確定結果を取得できる | ホスト | T3 | 投稿権限と結果閲覧権限の分離方針 | 合格（SDK/browser/host）。viewResults独立で元receiptを回収。実HTTPでも投稿ACLだけ撤回後の照会・POST1回・DB1行・form非表示を確認。実ACL変更後のterminal UI破棄は安全契約どおり（submission-c04-c06） |
| C07 | 処理中の再送に認証・権限エラーを返す | その要求の拒否と論理投稿の rejected を混同しない | SDK と永続ホスト | T3 | request error と terminal rejected の分離 | 合格（SDK/host）。SDK は provider rejection を rejected にせず、host は権限エラーで terminal row を作らず後から同じ ID を受理（host-submission） |
| C08 | 使用済みキーの保持期限が過ぎる | 同じ ID を初回として再実行しない。expired または照合要求 | ホスト | T3 | `expired`、結果キー自動削除なしの設計 | 部分合格（host・無期限保持方式）。参照 host は used key を無期限に保持し、redaction 後・再起動後も同じ receipt を返す。期限切れ方式（expired / 照合要求）は未実装 |
| C09 | 投稿成功後に一覧 refresh が失敗・遅延 | 保存済み表示を維持し、再投稿を促さない | element | T3 | `receipt`、`projection: pending`、`stale` | 合格（SDK/browser/host）。refresh失敗・projection pending・filter外を区別。実host通常appendはviewIdだけ更新しaccessVersionを維持、committed receiptをrefreshで消さない（host-access-version / submission-c04-c06） |
| C10 | 投稿中に filter 変更または scope 変更 | filter 変更は元投稿を追跡。scope 変更は新画面へ旧結果を反映しない | Controller | T3 | `generations.list` と `session` / `access` の独立 | 合格（SDK）。filter/refresh は追跡継続、context/access/destroy は detach・late 破棄 |

## 4. UI と配布

| ID | 検証ケース | 期待結果 | 主な検証先 | Phase | G0 契約カバレッジ | 状態 |
|---|---|---|---|---|---|---|
| U01 | キーボード・読み上げ・IME 変換 | 順序、対象範囲、状態が伝わり、IME で誤送信しない | browser | T2 | DOM イベント detail、text-only 方針 | 部分合格（browser） |
| U02 | 更新中に閲覧・入力 | 勝手な focus 移動や下書き消失がない | browser | T2/T4 | 下書き分離、`timeline-state-change` 契約 | 合格（browser）。refresh中のfocus/選択/draft保持、長文展開のtoggle位置・focus・scroll維持を3engineで確認 |
| U03 | 複数 instance と別 locale / timeZone | scope、下書き、cursor、辞書が干渉しない | browser | T2 | instance 分離方針、locale / timeZone 既定 | 合格（browser） |
| U04 | register 前設定、disconnect / reconnect、destroy 反復 | 設定を引き継ぎ、listener・observer・遅着通知が残らない | browser | T2/T4 | `configure` / `destroy` 契約、detached 一度性 | 合格（browser・有限試験）。3engine lifecycle＋Chromium100 cyclesで確認。GC後Node/listener残差0、破棄後Provider呼出0。一般的なleak proofではない |
| U05 | renderer 例外と未知 rich codec | その行を安全に fallback し、一覧や composer は操作可能 | element | T2/T5 | `EntryRenderer` の fallback 方針、`plainText` 表示 | 合格（browser） |
| U06 | 長文・深い JSON・過大 page・同 cursor 反復・過大 byte cursor | 上限で停止し、無限取得・過大 DOM を作らない | core と adapter | T1/T2/T4 | `LIMITS`、`jsonDepthMax`、`CURSOR_REPEATED`、cursor byte 上限 | 合格（SDK/browser/adapter）。既存negative＋HTTP実chunk上限/途中cancel/UTF8/abortの15件、2,000 previewと500行/8MiBを確認 |
| P01 | 純粋 core と controller だけを Node で導入 | ブラウザ DOM や Nobita / Draflow へ依存しない | consumer | T1 | `tsconfig.pure.json`、依存方向テスト | 合格（SDK） |
| P02 | element の最小配布 fixture を bundle | 外部 runtime 依存 0。実測サイズと予算との差を記録 | consumer | T4 | 実tarballの最小A/B/C runtime fixture | 合格（consumer）。C2/C4/C5/C6後の累積gzip A=6,114/B=15,576/C=35,250 bytes、全予算内（差 4,126/4,904/10,830 B）。CSS内包・外部import/URL 0 |
| P03 | tarball を空の consumer へインストール | 公開型・import・登録が動く。内部 path を必要としない | consumer | T4 | exports / files / d.ts の契約 | 合格（consumer）。repo外空consumerへ実tgz導入、型・DOMなしNode・Chromium・明示define・日本語・plain投稿を確認。workspace sourceへのfallbackなし |
| P04 | theme、parts、翻訳、現行主要 browser | 公開契約が一致し、基本操作が欠けない | browser | T2/T4 | `TIMELINE_*` 定数、theme / locale 契約 | 部分合格（browser） |

## 5. 連携

| ID | 検証ケース | 期待結果 | 主な検証先 | Phase | G0 契約カバレッジ | 状態 |
|---|---|---|---|---|---|---|
| I01 | Nobita・Draflow を導入せず ITSM 例を実行 | 閲覧と plain 投稿が成立する | 統合例 | T4 | core / element の外部依存 0、plain 投稿契約 | 合格（browser/host）。実HTTP/Cookie/CSRF/SQLite/標準composerで投稿・refresh・再loginを3engine検証 |
| I02 | 同じ処理の承認・業務確定・外部完了を表示 | 3 つの意味を混同せず、描画で業務処理を再発火しない | ホスト例 | T4 | `family` / `eventType` の分類、renderer は action を持たない | 合格（browser/host）。同correlationの3 eventTypeを別表示、描画/再描画/再配送で外部effectを再実行しない |
| I03 | 別の subject.type へ置き換える | core の変更なしに再利用できる | 第 2 の統合例 | T4 | `Scope.subject` は型・ID のみで業務語彙を持たない | 合格（browser/host）。同SDK/mount/composerでincident→purchaseを切替、旧scope内容・draftを混ぜず投稿可能 |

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

未確認の範囲（T1 時点・歴史）: 実ブラウザ、永続 SQLite ホスト、並行 HTTP、認可された集合の決定、cursor の束縛・TTL・秘匿、投稿の冪等・照会・再送（T3）。T2 で実ブラウザの一部を追加確認しましたが、A01〜A03、A07、A08、D02、D03、D05、D06、C01〜C10、P02、P03、I01〜I03 は未着手のままです。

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

未確認の範囲（T2 時点）: screen reader 実機での読み上げ、IME 変換中の送信（composer は T3）、ホスト Provider の認可・永続化、Zoom / 200% 表示、WebKit の macOS 既定 Tab 移動（form control のみ。button は programmatic focus と Enter で確認）、bundle サイズ、tarball consumer、主要 browser の対象バージョン確定（T4）。したがって U01 / U02 / U04 / P04 は部分合格のままで、WCAG 全体への適合は主張しません。

## T3 試験証跡（SDK / 実ブラウザ）

`pnpm verify`（build / typecheck / Vitest / Node smoke / package boundary）と `pnpm test:browser`（Playwright / Vite、テスト所有の `127.0.0.1:4173`）で確認しています。この節は SDK / element の証跡です。参照永続ホストの証跡は次の「T3 試験証跡（参照永続ホスト）」に分けて記載します。

| 証跡 | 対象 |
|---|---|
| `packages/core/test/submission.test.ts` | capabilities fail-closed、LF 正規化・無 trim・UTF-8 上限、ID 1 回、二重送信抑止、provider rejection / 未知例外の安全化、不正 receipt、terminal 矛盾・非退行、late pending、照会同時抑止、manual 無制限、retry の lookup-first と同一 ID 再送、unknown 以外で再送しない、detach（original scope/ID、body なし、一度だけ、遅着破棄）、callback 再入（ID 生成・購読・detach）、保持上限、injected scheduler の最大 3 回・retryAfter・terminal 停止 |
| `test/t3-adversarial.test.ts` | 独立担当が所有する敵対試験。実装担当は編集していない |
| `test/browser/composer.spec.ts` | 標準 composer の表示条件、audience 別 draft と自動転記なし、Enter 改行・IME composition・Ctrl/Cmd+Enter で送信しない、draft-state detail に本文なし、refresh 中の focus/selection 維持、過大 text、readonly、access 無効化での draft 破棄、host composer slot と標準結果 notice、pending 凍結・committed draft 消去、filter 外の保存済み表示、rejected の修正、unknown の照会・同一 ID 再送、自動照会 3 回 |
| `test/browser/submission.spec.ts` | LF 正規化と 1 回の ID 採番、応答喪失後の status 回収、projection pending、refresh 失敗でも保存済み、複数 instance の独立、pending で retry 非表示 |
| `packages/element/test/display-helpers.test.ts` ほか | status / 辞書 / 日時整形の回帰 |

2026-11-30 の実行結果: `pnpm test` は 25 files / 423 tests pass（独立 T1 / T3 test、ホスト担当の test を含む）。`pnpm test:browser` は 244 passed / 2 skipped（visual screenshot は chromium のみ。3 engine で T3 composer / submission 24 tests を含む）。同日、参照ホストの 110 tests / 9 files、`pnpm verify` 423 tests、host tsconfig、diff check も親が再実行して成功しています。ホストの並行性・認可・永続復旧は次の host 節で検証済みです。

未確認の範囲（T3 SDK/browser 時点）: 実 IME 入力メソッドでの操作（composition を DOM で模擬）、screen reader 実機、HTTP / SQLite の実障害、投稿結果の保持期限、host composer slot から送信するホスト実装の認可。A01〜A03 / A07 / A08、C02 / C03 / C08、D02 / D03 / D05 / D06 は当時未着手でしたが、現在は参照ホスト節の実ファイル DB 試験で確認済みです。C08 の期限方式と実 browser 縦断は未実装 / T4 です。

## T3 試験証跡（参照永続ホスト）

参照実装（`examples/host`）の実ファイル SQLite・別接続 `worker_threads`・HTTP adapter で確認した証跡です。導入先ホストや本番の認証・可用性・監査・保持を保証するものではありません。設計と限界は [reference-host.md](reference-host.md) を参照してください。

実行コマンド:

```sh
pnpm vitest run test/host*.test.ts test/reference-host-schema.test.ts
pnpm exec tsc -p examples/host/tsconfig.json
pnpm verify
```

2026-11-30 の実行結果: **110 tests / 9 files pass**（host 担当の実装試験 94 + 独立検証 16。内訳: paging 19、submission 23、events 10、http 16、http-provider 12、concurrency 4、source 6、独立 16、G0 DDL 4）。`pnpm verify` は 423 tests / 25 files、host tsconfig、diff check も成功。HTTP はすべて port 0、既存 DSH GUI（56022）を使用しない。

| 証跡 | 対象 |
|---|---|
| `test/host-paging.test.ts` | A01/A02、D01/D02/D04/D05、SQL ACL、内部メモ非開示、cursor 束縛・TTL・cap、byte cut、watermark、clock 後退、accessVersion |
| `test/host-submission.test.ts` | A07/A08、C02/C03/C06/C07/C08 の逐次系、fingerprint、LF / 16 KiB / blank / closed DTO、actor 偽装、rollback、terminal rejected、再起動回収、旧 limit 回収 |
| `test/host-events.test.ts` | A03、D06/D09、source dedup、correlation 区別、redaction / soft delete、開示 projection 消去、通知 |
| `test/host-http.test.ts` | Cookie/CSRF/Origin、actor ヘッダー無視、tenant/scope 分離、HTTP provider、応答喪失、sanitized log、port close |
| `test/host-http-provider.test.ts` | closed な SubmissionStatus、Node Cookie モード、browser `credentials:'include'` モード、server entry 非依存 |
| `test/host-concurrency.test.ts` | C02/C03、D03、D06。別接続 worker の並行 same/different payload、遅い commit、並行 source dedup |
| `test/host-source.test.ts` | 実行時 import 境界、browser-safe な http-provider、schema/migration、SDK への `node:*` 非混入、Node 型ストリッピング直接起動 + 実 HTTP |
| `test/host-independent.test.ts` | 独立担当が所有する敵対・差分試験 16 件。実装担当は編集していない |
| `test/reference-host-schema.test.ts` | G0 `schema.sql` の互換性（変更なし）と T3 migration |

層別の扱い（T3完了時点の記録。現在のT4追加証跡は次節）:

- A04 は SDK の世代破棄と host の accessVersion / cursor 無効化を各層で確認済みですが、実 browser での権限失効縦断は T4 です。
- C04 は SDK の unknown / 同一 ID 照会、host の HTTP 応答喪失・再起動後の receipt 回収を各層で確認済みですが、実 browser 縦断は T4 です。
- C08 は参照 host が used key を無期限保持する方式です。redaction 後も submission row を保持し、再起動後の同一 ID / 同一 payload 再送で同じ receipt を返します。期限切れ方式（expired / 照合要求）は未実装です。
- D09 の redaction / soft delete と version 増加は host で確認済みです。存在も非公開にする行削除は参照 host の対象外です。
- I01〜I03 / P02・P03 は T4 の統合例・配布 consumer の範囲で、引き続き未着手です。

## T4 試験証跡（管理者の最終単独ゲート）

この節は `d105b3d` 時点の履歴です。後日受領した反例を否定する根拠ではなく、最新の外部レビュー対応は[対応記録](review-followup.md)と後掲の再検証節を参照してください。

2026-11-30、コード凍結後に管理者が以下を逐次再実行して、すべて成功しました。T3の110 host testsは当時の記録であり、T4追加後のhost内訳は**135 tests / 11 files**です。

```sh
pnpm verify:t4
pnpm test:browser
pnpm measure:performance
pnpm exec tsc -p examples/host/tsconfig.json
git diff --check
```

- `verify:t4`: build / typecheck / **457 tests・29 files** / Node smoke / package boundary、実tarball consumer、再測定bundle一致、integration型検査・実HTTP縦断に成功。
- component browser: **247 passed / 2 skipped**。integration browser: **73 passed / 2 skipped / 0 failed**（25 cases ×3 engines、独立8 cases ×3=24も全成功）。いずれもskipは撮影をChromiumだけで行うためであり、機能試験のskipではありません。
- 実行版: Node 26.13.0、Chromium 159.0.8154.6、Firefox 159.0、WebKit 27.2。WebKit automationはSafari製品版の実機確認ではありません。
- consumerはworkspace外の空ディレクトリに実tgzを導入し、runtime/typeの解決先がtarball内であることを検査。NodeでDOMなし、Chromiumで関数API/明示define/日本語/標準plain composerを確認。private/UNLICENSEDを維持し、公開・pushはしていません。
- bundle gzip: A=5,816 / B=14,670 / C=33,011 bytes（10/20/45KiB予算内）。B/Cは累積、CSSはJS内包、外部runtime import/URLは0。条件・SHA・raw/Brotliは[canonical bundle測定](measurements/bundle.md)を参照。
- 性能: **351/351 assertions**。50初期/+100/500行、8MiB手前のwindow置換→older→latest、長文2,000→4,000 code points、100回mount/destroyを確認。toggle移動0px、focus/scroll保持、計測区間の50ms以上long taskは0（observer自己検証成功）。数値はこの機体・Chromium・source runtimeの合成fixtureに限定し、本番性能/P95/FPS/leak proofを保証しません。[canonical性能測定](measurements/performance-baseline.md)に全sample・heap・条件を記録。
- 終了後、管理者が4173/4183のlistenerなし、integration statefile・このrunのSQLite temp root・consumer tempの削除を確認。SIGKILL/host crashでのcleanup保証はなく、実装のfinally/正常終了・捕捉例外経路の範囲です。

| 証跡 | 検証範囲 |
|---|---|
| [実HTTP統合試験](../test/integration/itsm-i01.spec.ts)、[第2業務](../test/integration/purchase-i03.spec.ts)、[3業務イベント](../test/integration/business-i02.spec.ts) | I01〜I03、server actor/time、再描画で副作用なし |
| [認可変更](../test/integration/authorization-a04.spec.ts)、[伏字・存在非公開](../test/integration/redaction-d09.spec.ts)、[応答喪失](../test/integration/submission-c04-c06.spec.ts) | A04/D09/C04/C06、実Cookie/CSRF/SQLite。C06の本物ACL変更によるterminal破棄と、C09の通常append後の維持を区別 |
| [独立縦断8 cases](../test/integration/independent.spec.ts) | 実装担当は編集せず、認可応答body、同ID回収、control token境界、env分離、login network直列化を3engine検証 |
| [AV境界10 tests](../test/host-access-version.test.ts) | 通常appendのAV安定とviewId更新、実host/HTTP provider+Controllerのcommitted維持、authorized redaction時の安全な破棄 |
| [HTTP受信15 tests](../test/host-http-limits.test.ts) | raw chunkの1MiB上限/error4KiB、正確境界/+1、早期cancel、Content-Length非信頼、UTF8、abort/途絶。4KiB message制約をstatus JSON全体制約へ誤拡張しない |
| [起動所有6 tests](../test/integration/server-ownership.test.ts) | 生存owner保護、未知state保持、既知dead run回収、所有pid/runId照合、作成時canonical root一致・symlink拒否 |
| [consumer runner](../scripts/verify-consumers.mjs)、[bundle runner](../scripts/measure-bundles.mjs) | P01/P02/P03、実tgz・型・DOMなしNode・Chromium・累積圧縮・配布範囲 |
| [性能fixture](../test/performance/fixture.ts)、[fixture合法性](../test/performance/data.test.ts)、[長文focus回帰](../test/browser/long-body-disclosure.spec.ts) | D10/U02/U04/U06。実DOM有限試験とbyte算術を分離し、scope外の本番性能を推測しない |

残る限定・未検証:

- U01のscreen reader実機・OSの実IME、P04のSafari製品版/iOS/Android、WCAG全体は未検証。Nodeのengines条件>=24は全24.x/25.xの保証ではありません。最新ゲートでは24.22.2 / 26.13.0のverify 629 tests / 48 files・consumer・browser・integrationをそれぞれ再実行しましたが、他patchへ成功を外挿しません。
- A05/A06/C05の部分合格はSDK/browserの有限negative試験の範囲。任意の導入先host rendererや外部rich codecの安全性まで証明しません。
- C08は参照hostの無期限キー保持方式での安全性を確認したもので、期限切れ方式は未実装。物理DELETE・本番認証/監査/HA/backup/水平分割・本番保持設計は対象外です。
- T5/T6（任意rich投稿・添付・メンション等）は実装範囲外。採用方式と移行手順は[Provider guide](provider-implementation-guide.md)、[統合guide](integration-guide.md)、[互換性](compatibility.md)、[release notes](release-notes-v0.1.md)を参照。

## 第1回外部レビュー後の再検証（2026-11-30、履歴）

H1〜H5/V1〜V4/R1/R2の全11件を再現・修正した。実装はFlash、別Flashの独立fixtureと管理者reviewを経て、P1を `129bb56`、残りsourceを `02d505b` にローカルcommit。個別RED/GREEN・影響の限定・互換注意は[対応記録](review-followup.md)を参照。

- 管理者の `pnpm verify` は **512 tests / 36 files**、build/型検査/smoke/package境界に成功。Node24.22.2でも全512件成功（Node26.13.0とは別run）。hostは **162 tests / 15 files**、host/integration型検査も成功。
- component 3engine **247 passed / 2 skipped**、実HTTP+SQLite integration 3engine **73 passed / 2 skipped** を再実行成功。独立縦断24件も含む。撮影だけを非Chromiumでskipする条件は維持。
- 実tarball consumer成功。core **63,526 B** / element **66,725 B**。Node26のDOMなし、Chromiumの標準composer/明示define/ja、外部request・console/pageerror 0、temp削除を確認。
- bundle再測定は累積gzip **6,057 / 14,904 / 33,272 B**（10/20/45KiB内）。旧README tableによるstale guardを検出して文書整合し、管理者の `pnpm verify:t4` 再実行でbundle照合まで成功した。
- 性能runnerのエラーauthorityを修正したうえで、cleanな `02d505b` を再測定。**351/351 assertions、errors 0、全resource closed**。機体/engine/合成Provider/source runtime等の限定はcanonical reportを正とし、普遍的な性能やleak-freeは主張しない。
- 元G0〜T4とレビューpacketを保持（旧ZIP SHA-256・manifest204 files不変）。新しい結果を元snapshotへ上書きしていない。Node24.22.3、Safari製品版/実IME/本番運用等の未検証も維持。

## 更新ルール

- 実装 Phase が終わったら、該当行の「状態」を `契約固定` → `合格` / `不合格` に更新し、試験の種類（unit / integration / browser / host）と証跡を追記する。
- メモリ Provider と UI の試験だけで、権限分離・原子的確定・障害復旧の受入を完了にしない。
- ホスト側ケースは、永続参照実装または導入先ホストで通す。

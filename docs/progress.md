# 実装・レビュー進捗（管理者記録）

## 運用方針

- 実装担当は DeepSeek V4.1 Flash サブエージェント。管理者は段階計画、差分レビュー、独立検証、ローカルコミットを担当する。
- G0 → T1 → T2 → T3 → T4 の順に進め、各段階でレビュー・検証後にコミットする。
- **GitHubへのpush、npmへのpublishは行わない。** リモートは未登録。
- Git作成者はユーザー指定の Tomoaki Kawada <tomoaki.w.kawada@gmail.com>。設定はこのリポジトリ内のみ。
- ユーザー所有の無関係なディレクトリはignoreし、変更・追跡しない。
- 仕様の正本は[設計書 v0.1](</Users/tsinfra/Library/Mobile Documents/com~apple~CloudDocs/ObsidianVault/Dev/TimelineKit/TimelineKit_Design_v0.1_ja.md>)。受入は[追跡表](acceptance-tracking.md)で管理し、試験していないものを合格にしない。

## 段階とゲート

| 段階 | 状態 | コミット | ゲート |
|---|---|---|---|
| G0 | 完了・管理者承認 | `e85465e` | 型・Schema・fixture・6 ADR・依存境界、整合性検査 |
| T1 | 完了・管理者承認 | `e62d50a` | pure validator / 表示変換 / Headless閲覧 / 世代・保持上限 / メモリProvider |
| T2 | 完了・管理者承認 | `deb8c92` | element / 関数API / ja・en / テーマ / renderer / browser検証 |
| T3 | 完了・管理者承認 | `302c293` | 投稿状態 / 下書き分離 / 永続SQLiteホスト / 認可・冪等性・障害復旧 |
| T4 | 完了・管理者承認（明記した参照実装・検証範囲） | 本段階ローカルコミット（履歴参照） | ITSM・購買申請 / tarball consumer / bundle・有限負荷計測 / 文書 / ケース別受入と未検証の明示 |

## G0 レビュー記録

実装担当: `flash-g0`。独立静的レビュー: `flash-contract-review`。

管理者が最終修正後に `pnpm verify` を再実行し、build / typecheck / 110 tests（8 files） / package export・runtime依存・公開定数freeze検査の成功を確認した。worktreeとstage双方の `git diff --check` も成功。G0は契約整合の承認であり、受入41ケースの合格を意味しない。

修正済みと確認した事項:

- cursor境界は最後に実際に返した行。未返却行・先読み行を飛ばさない。
- 継続応答ごとに新しい不透明cursorを返す。
- recordedAtは日時表示用であり、クライアントの並べ替えキーではない。
- 既存投稿結果は現在の結果閲覧権限を再検証する。
- wire DTOはclosed契約で未知項目を拒否する。入力を破壊したり、未知項目を削って再保存したりしない。
- 公開定数は実行時にもfreezeする。

最終修正で反映・差分確認した事項:

1. projectionのsourceと、ホスト内部のsource dedup記録を分離する。伏字後も再配送を重複登録しない。
2. 永続rejected結果のmessage/codeをDB制約でも必須とする。
3. 参照ホストは認可済み集合にLIMITを適用する。認可前windowの後段除外をしない。
4. cursorの文字上限をUTF-8 byte保証と混同しない。空cursorを拒否する。
5. validator / Controller / ホストの保証範囲を文書で区別する。
6. renderer/dictionary lookupはown propertyだけ、error/status messageは上限付きとする。

## T1 の担当と境界

- 基点コミット: `e85465e`（G0）。
- `flash-t1`: pure core / 閲覧Controller / メモリProvider / 通常テスト・文書。
- `flash-t1-adversarial`: 独立した `test/t1-adversarial.test.ts` のみを作成予定。実装担当はこのテストを変更しない。
- 管理者: 差分レビュー、独立テストの根拠確認、最終検証、コミット。
- 投稿挙動・永続ホストはT3、UIはT2に残す。
- 管理者が一次完成時の223 tests成功を確認した後、dedupe前のpage byte検査漏れとsubscriber再入によるaccess無効化後の復活を実再現して差戻した。
- 両件をFlashが修正し、管理者が `pnpm verify` を再実行: 231 tests / 14 files、build、typecheck、Node smoke、公開境界検査が成功。独立25 testsも含む。
- 独立コードレビュー担当 `flash-t1-review` の5指摘（access/view同時変更、未採用cursorの再試行、入力Proxy例外、content種別のclosed keys、保持設定の整合）をFlashへ差戻し、回帰テストと差分を確認。
- 最終ゲート: 管理者が `pnpm verify` を再実行し247 tests / 14 files、build、typecheck、Node smoke、公開境界検査が成功。`git diff --check` も成功。独立25 testsは実装担当が変更していない。
- メモリProviderは永続性・ACLの証明ではない。ホスト系の受入はT3へ残す。T1は閲覧SDKのゲートとして承認。
- 次段階のUI設計文脈は元設計から準備中であり、T2コミットへ含める。

## T2 の担当と設計準備

- 基点コミット: `e62d50a`（T1）。
- `flash-t2`: element / UI / demo / Playwright基盤・通常browser試験 / 文書。
- `flash-t2-adversarial`: 独立browser試験のみ（実装担当の編集禁止）。
- [PRODUCT.md](../PRODUCT.md) は元設計を要約した管理者のUI文脈。
- 管理者はmodern-web-guidanceのcustom-elements / web-componentsを取得し、upgrade前property、接続・切断反復、native controls、限定slot/parts、明示登録をレビュー条件にした。
- impeccableはproduct register。新規UIのpalette seed-090（OKLCH 0.445 0.206 279.1）を、低比率のアクセントとして使う。ホスト馴染み・可読性を優先し、デモを架空SaaS shellにしない。
- browser試験サーバーは127.0.0.1:4173のテスト所有プロセス。既存DSH GUIは変更しない。test後の後始末を確認する。
- 独立試験担当から15 cases × Chromium / Firefox / WebKit = 45 passの報告を受領。実装途中の証跡であり、最終版は管理者が再実行する。
- 管理者はruntime/custom-element/viewを実読し、ready通知再入、表示設定による不要renderer再生成、readonlyの反映整合、旧scope由来filter候補、長文折畳み、日付group追加時の行内focusを実装担当へ確認・回帰試験依頼した。修正差分と対応するbrowser回帰テストを確認済み。
- 管理者の最終再実行: `pnpm verify`（258 tests / 15 files、build、typecheck、Node smoke、package境界）成功。`pnpm test:browser` は172 passed / 2 skipped（Chromiumのみ撮影するためFirefox/WebKitの撮影をskip）。独立45試験も含む。
- 管理者がlight/dark/320pxのスクリーンショットを実見し、文字の可読性、内部メモの区別、変更値状態、狭い画面の折返しを確認。test serverの4173は終了後bind可能、常駐jobなし。
- 関数APIがnative HTMLElementを返す契約調整を承認。通常importに登録副作用はなく、define entryのみ登録する。
- T2は閲覧UIとして承認。投稿・IME送信・下書きはT3、screen reader実機・WCAG全体適合は未検証と明記。

## T3 の担当と所有境界

- 基点コミット: `deb8c92`（T2）。
- `flash-t3-sdk`: 投稿Controller、plain composer、audience別下書き、SDK・browser tests、SDK文書。root configの統合担当。
- `flash-t3-host`: 参照SQLiteホスト、HTTP/認証・CSRF adapter、実DB・別接続・再起動tests、参照ホスト文書。
- `flash-t3-adversarial`: 独立した投稿Controller試験のみ。実装担当は編集しない。
- 初回委任で、terminal非退行、lookup先行の同一ID再送、listとsubmit世代分離、凍結本文の廃棄、通知再入、認可済SQL集合のLIMIT、固定watermark、opaque cursor、永続冪等結果を明示した。
- ホストの並行性は別DB接続を持つworker/childで、応答喪失はcommit後再起動照会で検証する。同一同期接続のPromise.allを証拠にしない。
- 契約裁定: SDKもsubmit snapshot取得時にCRLF/CRをLFへ統一し、以降の上限・凍結payloadへ同じtextを使う（trimしない）。ホストの独立した正規化・検査義務は維持する。
- 契約裁定: Providerの要求失敗・不正receipt・terminal矛盾はPromise rejectionを漏らさずstateで報告する。ローカルの不正引数はprogrammer errorとしてreject可。
- 初回委任文の `not_found` は誤記。wireへ追加せず、元設計§8.5の「照会unknown後に同一ID/payloadを明示再送」を使う。unknownは未保存保証ではない。pendingは再送しない。
- 自動照会最大3回は自動反復への上限であり、利用者による手動再照会を生涯3回へ制限しない。retryAfterは尊重し、timer詳細に依存しない独立試験とする。
- 新規submitはcapabilities未取得ならControllerでも拒否し、I/OとID採番を行わない。既存投稿の結果照会は新規投稿許可と別に扱う。
- terminal確定後の無効化済要求による遅着pending/unknownは、確定状態を変更せず破棄すればよく、警告の発生までは必須としない。比較可能な同一投稿の相反terminalは照合を要求する。
- 独立投稿試験20件のpass報告を受領（実装途中の証跡）。親はapplyStatus通知後の旧cleanupが次の論理投稿をabortしないか、retryのlookup後identity、detach callback再入後の上書きを追加レビュー・回帰試験依頼した。
- 追加の独立回帰試験により、Aの確定通知中にBを開始してもAのcleanupがBをabortしないことを確認（21 tests pass）。afterTerminalのepoch/ID照合で修正済み。retryの異投稿送信は公開APIで再現できず、未確認仮説として扱いゲート阻害とはしない。
- ホストAPI共有後、`flash-t3-host-independent` を追加。新規host独立試験だけを所有し、実装担当は編集しない。親はUnicode ID長・西暦0〜99の日時・再起動後の既存投稿に対する新規body上限適用順を追加レビュー依頼した。いずれも修正し、独立試験で境界・再起動回収を確認した。返却session.actorと内部actorの参照共有も独立試験で検出・copy/freezeに修正。
- 親はHTTP providerが未知status/receipt項目・不正retryAfterを再構築で落とす経路を検出。negative 3件が修正前RED→修正後GREEN、独立host計16件pass。HTTP providerはbrowser-safe単独moduleへ分離し、ブラウザ管理cookieモードを追加（実ブラウザ結合はT4）。
- ホスト実装完了報告を受領後、親がホスト＋DDLの9 files / 110 testsを再実行し成功。恒久host tsconfigの型検査とdiff checkも成功。実DB・HTTP・再起動・別worker接続を含む。
- composer追加レビュー: readonly中の新規書込不可と既存結果照会を分離し、未解決投稿の照会ボタンを入力form外へ分離。3 engineの回帰試験で修正確認。elementはretryAfter中の手動操作をcooldownし、headless手動照会は回数無制限・即時（暗黙clockなし）、自動照会は注入schedulerで最大3回とする契約を文書化して承認。
- 管理者の最終再実行: `pnpm verify` が423 tests / 25 files、build、型検査、Node smoke、package境界を含め成功。`pnpm test:browser` は244 passed / 2 skipped（撮影の非Chromiumのみ）。追加host tsconfigとdiff checkも成功。
- 管理者がブラウザで標準composerを表示し、lightと320px darkの入力・公開範囲・送信ボタンを目視確認。証跡は `test/browser/screenshots/composer-light-review.png` / `composer-dark-narrow-review.png`。consoleはfixtureのfavicon 404のみ。レビュー用の一時Vite jobを終了・回収した。
- host文書と受入表を統合し、実DB/HTTP/workerの参照ホスト受入と、T4へ残す実ブラウザ縦断・配布・計測、実機IME/読み上げ未検証を区別した。T3を実装段階として承認する。

## T4 の担当と所有境界

- 基点コミット: `302c293`（T3）。G0/T1/T2/T3の順次ローカルコミットを完了。push/publishなし。
- `flash-t4-integration`: 新規ITSM/第2レコード統合app、実HTTP・Cookie/CSRF・SQLite・composer縦断、専用Playwright試験、Providerガイド。既存T2の閲覧専用demoは保持。
- `flash-t4-distribution`: 空consumerへ実tarball導入、公開型/import/明示登録、production最小fixtureのminified/gzip/Brotli計測、配布/互換性/リリース文書。root config/lockの唯一の編集担当。
- `flash-t4-performance`: 実browserで50/100/500件、8MiB、長文展開、mount/destroy、DOM/longtask/heapの有限ベースラインと再現script。性能保証と測定値を分ける。
- SDK/hostのコード変更は原則禁止とし、統合や計測で発見した不備は親へ根拠付きで差戻す。無断の機能削除・予算引上げ・仮想スクロール追加をしない。
- 自動試験と実機未検証（Safari製品版・IME・読み上げ）を区別し、受入表の未検証を隠して全合格にしない。
- 稼働初期の統合architecture共有後、`flash-t4-independent` を追加。所有は新規integration独立browser試験のみ、配布・性能scriptはread-onlyで証拠チェーンを検査する。
- 統合は4183の一時UI、port0の環境別SQLite hostと閉じたcontrolを所有。Node側0600 statefileのcontrol tokenをブラウザへ渡さない。親は起動失敗時の他process statefile誤削除と、temp root削除前の対象確認をレビュー依頼した。
- 親はintegration mainのrole再loginごとのlistener蓄積、遅いlogin中のsignout後の復活、login完了待ち中の旧内部draft保持を指摘。login直列化・世代照合・旧表示即時破棄と独立browser回帰を依頼した。
- 性能担当の初回ベースラインは351 assertions成功、500行/8MiB/100回mount-destroyを測定。ただし長文展開でfocusされたtoggleが1162px下へ移動して画面外になる観察があった。親がview.tsを実読し、元SDK担当へ安定位置のdisclosure controlと3engine回帰の限定修正を許可。toggleをbody前へ配置し、勝手なscroll処理は追加しなかった。
- 親がfix差分と新browser回帰を実読し、既存3engine browser全体を再実行：247 passed / 2 skipped。toggle位置・viewport内focus・preview/full/ariaの回帰も成功。性能・consumer・bundleは修正後の再実行を依頼済み（初回値は暫定扱い）。
- 独立担当の配布/性能read-only監査では、実tarball隔離、0runtimeexternal、累計gzip、CSS内包、longtask observerの自己検証・flushを確認。runnerの永久hang/強制killまでのcleanup保証はしないと区別し、配布subprocess timeoutと性能docの限定表現を追加依頼。独立8 integrationケースは作成済みで実HTTP試験の実行調整中。
- fix後の性能再測定は351/351成功、toggle移動0px・viewport内・scroll0→0・focus保持を確認（担当証跡）。配布再測定はgzip A=5,816/B=14,670/C=33,011 bytesと全予算内。親による最終全体gate前の担当報告として扱う。
- 実HTTP縦断で、新規投稿の通常appendまでhost accessVersionが変化し、committed後refreshでSDKが権限変更としてterminalを消す不整合を検出。親も算定関数を実読し、SDKのaccess破棄は弱めず、host側で通常membership追加（viewId/upper）と開示変更（accessVersion）を分離する限定修正を元host担当へ依頼した。統合試験の期待値は緩めない。
- authEpochだけではSet-Cookieの副作用を無効化できないため、signout後も旧login networkがsettleするまで新loginを許さない直列化を追加依頼。独立caseは新要求0・待機後の再login可能まで確認する。
- host AV fixは認可済みprojection_version>1のID/版digest（av2_）へ変更。親がsourceと新regressionを実読し、host計120 tests/10 files・hosttsc・diffcheckを再実行して成功。通常appendのAV安定、権限/伏字変更で破棄するSDKの安全境界を維持。旧AV cursorはVIEW_CHANGED、物理delete追加時には別の単調revisionが必要と明記。
- 親がHTTP adapterのresponse.text後検査を発見し、1MiB超過までに受信を止めるstream readerへ限定差戻し。新negativeで途中cancel・chunk分割UTF8・偽Content-Length・abort/途絶を確認する。成功wire予算は既存1MiBを維持（4KiBはerror/statusのmessageフィールド上限でありstatus JSON全体上限と混同しない）。修正後、Node serverもfresh processで再起動して実HTTP縦断を最終検証する。
- AV fix後のfresh processでintegrationは73 passed / 2 skipped（担当報告、独立8 cases ×3enginesを含む）。adapter修正後にも再実行する。C06は本物ACL変更でaccess破棄されることを正しい挙動とし、既に回収できたreceipt/POST1回/DB1行と区別する。
- 親がITSM担当者light/dark、利用者320px、購買申請の担当者/利用者の計5画像を実見し、公開範囲・標準入力・2業務の文脈・狭い画面の折返しを確認。UIの追加再設計は不要と判断。
- bounded reader修正は担当報告で新15件成功、host計135 tests/11 files・verify452 tests/29 files。親はreader sourceを実読し、実chunk byte上限・UTF8・途中cancel・abort安全化を確認。独立8cases×3は24/24成功。
- 並行Playwright runが同一outputDirのtraceを消すrunner干渉が確定したため、4183/PW実行所有を統合担当→親の一列へ限定。途中失敗は最終判定に混ぜず、sourcefreeze後の単独全体runを使う。
- 起動statefileの既知所有形式以外は削除拒否し、cleanupでも自分の所有を再確認すること、temp rootはprefixだけでなく作成時canonical pathと一致を確認することを最終差戻し。ユーザー指定の無関係ファイルや他runのtempdirを削除しないnegativeを追加する。

## T4 管理者最終承認

- 全実装担当からsource freezeと資源の引渡しを受領後、管理者が単独・逐次で `pnpm verify:t4 && pnpm test:browser && pnpm measure:performance && pnpm exec tsc -p examples/host/tsconfig.json && git diff --check` を再実行し、全て成功。
- unit/host/startup等は **457 tests / 29 files**（内host/DDL **135 tests / 11 files**、起動所有negative **6 tests**）。component browser **247 passed / 2 skipped**、実HTTP integration **73 passed / 2 skipped**、独立integrationは **24/24成功**。skipは非Chromiumの撮影だけ。
- tarball consumerは実tgzをrepo外で導入し、型/Node DOMなし/Chromium plain composer/明示defineを確認。workspace source fallbackなし、外部runtime依存0。
- bundleの再測定一致を確認：累積gzip **5,816 / 14,670 / 33,011 bytes**（A pure/B controller/C element+composer）、10/20/45KiB予算内。性能は **351/351 assertions**、500行・8MiB・100 cyclesを確認。長文toggle移動0px/focus・scroll維持。canonicalの[サイズ](measurements/bundle.md)・[性能](measurements/performance-baseline.md)に測定条件と残余を保持。
- 起動所有はmarker/version/pid/runId一致と、作成時realpath完全一致・symlink拒否へ修正。生存owner/未知file/他runのtempを壊さない回帰を確認。管理者が4173/4183 listenerなしと今回runのstate/SQLite temp/consumer temp削除を確認。常駐テストjobなし。
- 受入表・実装計画・release文書を最終結果へ整合。screen reader/実IME/Safari製品版/本番運用/期限切れ方式等の未検証を残し、全41ケースの無条件合格とはしない。T5/T6は延期、未公開private/UNLICENSEDを維持。
- 管理者はT4を依頼範囲の実装段階として承認し、本記録と成果を5番目のローカルコミットへ含める。push/publish・remote追加は行わない。

## 外部レビュー対応（T4後、2026-11-30）

- ユーザーがH1〜H5、validatorのV1〜V4、runnerのR1/R2の全11指摘の再現・修正を承認。Flashが実装、別Flashが独立fixture、管理者が差戻し・全体gate・ローカルcommitを担当。
- P1は `129bb56`、残りsourceと55件の追加回帰は `02d505b` にローカルcommit。元G0〜T4コミットは変更せず、公開型・Schema・LIMITS・依存は維持した。
- 管理者の最終source gateはNode26.13.0の `pnpm verify` とNode24.22.2の全unitで、それぞれ **512 tests / 36 files** 成功。host/DDL等は別runで **162 tests / 15 files**、host・integration型検査も成功。24.22.3そのものや全24.xの保証ではない。
- component browser **247 passed / 2 skipped**、実HTTP integration **73 passed / 2 skipped** を3engineで再実行成功。skipは非Chromiumの撮影のみ。consumerも実tgzで成功し、core **63,526 B** / element **66,725 B**、型/DOMなしNode/Chromium/zero externalを維持した。
- 新bundleは累積gzip **6,057 / 14,904 / 33,272 B**、全予算内。最初の照合で旧README数値のstale guardが作動したため文書整合し、その後管理者が `pnpm verify:t4` を再実行してbundle照合を含む全体成功を確認した。
- 修正済み性能runnerをcleanな `02d505b` に対して実行し **351/351、errors 0**、page/context/browser/serverすべてclosed。これはsingle-machine / single-Chromium / source runtimeの有限測定であり、P95/FPS/INP/OOM/leak proofではない。
- 管理者reviewでH3の同期abort設置順・null sentinel、R2のcleanup失敗false OK、新fixtureの型エラーを差戻しし、期待を緩めず回帰を追加・補正した。旧av2 cursorはVIEW_CHANGED、deny tombstoneの保持、旧版で延長済みTTLの元時刻復元不可、非協力的engineの強制終了保証なし等を[対応記録](review-followup.md)へ明記。
- 歴史的レビューZIPのSHA-256と、manifestの204 project filesを再確認して不変。テスト所有の4173/4183/consumer portにlistenerなし、今回のintegration state・consumer temp削除を確認した。既存レビューpacketを修正版へ置き換えていない。
- この節が最新の再検証記録であり、上記T4承認節の457件/旧サイズは `d105b3d` 当時の履歴として保持する。push/publish/remote追加は行わない。

## T1以降のレビュー重点

- ProviderがAbortを無視して解決しても、旧世代の内容・通知が復活しない。
- refresh/filterの一覧世代と、投稿のsession/access世代を混同しない。
- cursor循環と空ページ自動追跡を制限し、500件/8MiBでも古い履歴へ進める。
- pure coreにDOM・通信・暗黙の現在時刻・乱数を入れない。指定日時を扱う純粋処理は許容する。
- UTF-8上限・深さ・総要素数・禁止キー・非有限数・循環・不正日時を検証する。
- 投稿応答喪失はunknown。照会・再送で同じsubmissionIdを維持し、確定結果は退行させない。
- ホスト系の受入をメモリProviderで代替しない。並行要求は実DB接続・worker等で検証する。
- T2着手前にfrontend関連skillを読み、実ブラウザで検証する。別のDSHサーバーを起動して現在のGUIを置き換えない。
- T4で tarball / consumer / minified+gzip+Brotli / 主要3ブラウザ / 破棄・負荷を測定し、未検証範囲を明示する。

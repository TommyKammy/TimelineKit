# C節の承認済み追加修正

## 承認と境界

2026-12-01、ユーザーが[第2回対応記録](review2-followup.md)で調査のみとした事項について、管理者の推奨を全て承認した。実装・新規回帰はFlash、所有分離・差戻し・最終差分レビュー・全体gate・段階ローカルcommitは管理者が担当する。

基点は `697b66f4617cc25c095291d68517f1867c52d11d`。元のG0〜T4・第1回・第2回履歴、既存独立試験、両レビューpacketは保持し、push / publish / remote追加をしない。

| 項目 | 承認された修正 | 維持する境界 | 現在の状態 |
|---|---|---|---|
| C2 | 紀元前のera表示と衝突しないdayKey | 通常の西暦表示・キーを維持。入力年やSchemaの受理範囲を縮小しない | `45fe3b3`。段階検証と統合後の両Node / 3engine全体gate成功 |
| C5 timer | 論理待機期限を保持したnative分割待機 | composerと標準browser schedulerを対象。受理上限や注入scheduler契約を変更しない | `d55ca4d`。段階検証と統合後の両Node / 実tarball / 3engine全体gate成功 |
| C6 | 完全なcursor履歴を維持して全Setコピーを削減 | 循環検出範囲・保持窓置換を維持。履歴上限・古履歴破棄は導入せず、O(N)保持は残る | `61fed7f`。段階検証と統合後の両Node全体gate成功 |
| C4 | family/content相関unionと公開出力deep-readonly、移行説明と公開tarball型検証 | wire / validator受理 / 実行時凍結 / 公開operationは縮小しない。型注釈・汎用処理・mockの移行コストを明示 | `b29cb27`。root統合・両Node / 実tarball / 3engine・Node26集約T4 gate・bundle照合・clean source性能再測定が成功 |

C5のoptions例外・getter・issue.pathの動作変更と、C6の履歴上限／到達時動作は今回から分離する。文書の約束だけを縮小して修正済みに数えない。Safari実機・実AT / IME・全Node patch・全heap上限の保証を追加しない。

## 実装・証拠の運用

- C2・C5・C6は重ならないsourceと新規testだけを所有する。C4は影響計画を先にレビューし、先行担当と同じsourceを同時に編集しない。
- 実装担当と独立担当のテストを区別し、固定基点でのREDとcontrolsを確認する。missing module / API、誤fixture、環境起因failを製品REDに数えない。
- 管理者がtracked sourceだけの固定697b66f snapshotを作成した。依存directoryのsymlinkと、snapshot sourceの実解決・hashを区別する。
- full build / 全体gate / 計測は管理者が直列実行する。各段階は所有fileとhashを固定してローカルcommitする。
- 既存testの期待・assertionを緩めない。型移行に既存fixture変更が必要と判明した場合、無断変更やcastで回避せず管理者へ報告する。

## 検証・commit記録

### C2：eraと日付grouping

- Flashの実装と新規回帰を管理者が差分・全件実読。既存の西暦表示、年1の未paddingキー、timeZoneで年10000になる上限を維持し、紀元前だけ天文年番号のキー（1 BCは`0000`、2 BCは`-0001`）とGregorian表示のeraを追加した。キーは内部のgrouping識別子で、wire timestampの形式変更ではない。非Gregorian calendarの既存表示は維持する。
- 新規[owner unit](../packages/element/test/review3-era.test.ts)、[独立unit](../test/review3-independent-era.test.ts)、既存display helpersの計31件（3 files）がNode 24.22.2 / 26.13.0で成功。同じ隔離sourceでroot `tsc --noEmit`も両Nodeで成功。
- [owner browser回帰](../test/browser/review3-era.spec.ts)の同一最終specを、固定697b66fと「697b66f＋C2の4 pathsだけ」の隔離snapshotで実行。Chromium / Firefox / WebKitで、旧実装15件失敗、修正版15件成功（unexpected / flaky / skipはいずれも0）。実elementの試験も同じmonth/day/year numeralのAD / BCEを使用し、旧実装の1 headingと修正版の2 headingsを直接区別する。
- Snapshotのsource相対aliasとhashを固定し、他項目の未commit実装や既存distが混入していないことを確認。baselineでの失敗はキー・era・headingのassertionであり、missing APIや環境failではない。
- C2段階commitは`45fe3b30bf5f83a40aa38f1d27e47103fd840202`（ローカルのみ）。全体gate・公開tarball・bundle・performanceの再検証結果は後段に追記する。

### C6：完全履歴とrequest-local overlay

- Flashの[実装](../packages/core/src/controller/controller.ts)は、request開始／commitごとの全履歴copyを、小さなrequest-local overlayと所有確認後の同期commitに置き換えた。初回pageのローカルSetも所有を移譲する。失敗・superseded試行はcommitted履歴を汚さず、系列境界／destroyはSetを新しい集合に差し替える。
- [owner回帰](../packages/core/test/review3-cursor-history.test.ts)の較正済みcounterは、既存Setを引数にしたconstructorのcopyを計測する。固定697b66fではN=20 / 40回のloadMoreで40 / 80 copies、1760 / 6720 elements。修正版では両ケースとも0 copies / 0 copied elements。保持履歴の上限は導入していない。
- [独立回帰](../test/review3-independent-cursors.test.ts)は、500件の表示窓置換後かつ600超のcursorがcommitされた系列でも最古cursorの循環を検出し、failed / malformed / stale / reentry / refresh / context / destroyを確認する。これら10件は旧実装でも成功する意味論controlで、copy改善のREDとは区別した。
- 管理者が同一のowner＋独立19 testsを固定697b66fで再実行し、両Nodeともcopy予算2件失敗／意味論17件成功を確認。C2＋C6だけを重ねた隔離snapshotでは、core全件＋既存独立2 files＋新独立cursorを含む322件（15 files）がNode 24.22.2 / 26.13.0で成功。root noEmitとcore pure noEmitも両Nodeで成功した。
- C6段階commitは`61fed7f44f183a8992ac567baac28aa505d365fb`（ローカルのみ）。O(N)の完全履歴は意図的に残り、heap上限・OOM・GC改善の実測証明とはしない。

### C5：native timer分割と再入時の所有権

- Flashの[内部helper](../packages/element/src/timers.ts)、[composer](../packages/element/src/composer.ts)、[標準browser scheduler](../packages/element/src/runtime.ts)を管理者が実読。受理する非負safe integerを縮めず、native chunkを`0x7fffffff`以下にし、epoch加算ではなく開始時点からのelapsedと元のdelayを比較する。注入schedulerの論理delayとheadless controller本体は変更しない。
- 管理者は初期候補のcached-dueによる時計後退時の早期発火と、cancel / arm再入時のorphan生成を差戻した。再修正版はnative callbackごとにelapsedを再確認し、cancel前のdetach・世代更新、cancel後とarm後の所有確認、所有を失った返却handleの取消を行う。
- [owner unit](../packages/element/test/review3-long-timers.test.ts)はclamp前後・`2**31`・MAX_SAFE_INTEGER・zero非同期・時計前後移動・取消・callback再入の12件。旧helper＋同一最終testで両Nodeともcached-dueの1件RED／11 controls成功を管理者が確認し、修正版は全件成功した。missing新helperによるimport failureは製品REDに数えていない。
- 固定697b66fの[owner browser](../test/browser/review3-long-timers.spec.ts)と[独立browser](../test/browser/review3-independent.spec.ts)を管理者が3エンジンで実行。C5の必須overflow回帰12件は全てRED。旧実装でも取消がnative callbackより先に間に合うcontrolは成功し得るため、取消race6件の実測は5 RED／1成功、terminal controls6件は成功と分けた（C5計17 RED／7成功）。同時実行したC2 leap-dayの3 REDはC5件数に混ぜない。native overflow / early wakeと、controller deadline guardが防ぐ実status I/Oとは区別する。
- 同一最終specの新しいcancel / arm再入2件を、保存した初期候補へ当てて6件全てRED（3 engines）を確認。helperを持たないbaselineへのmissing importやhook未発火を根拠にしていない。最終specではpage realmへNodeのclosureを持ち込まず、clamped chunkの数ms差にも依存しないhookで実際のorphan／取消を検査する。
- 修正版source固定でNode 24.22.2 / 26.13.0の`pnpm verify`が成功（各623 tests / 46 files、build / typecheck / Node smoke / package boundariesを含む）。core pure noEmitも両Nodeで成功。最終3-engine browserはC5 30件＋C2 18件の48件成功、unexpected / flaky / skipはいずれも0。
- 数十日の実時間待機を行った証明ではない。時計後退で待機は延び、前進の認識は次native wake時となる。sleep・background throttling等のhost遅延もあり、callbackの実時間SLAは保証しない。
- C5段階commitは`d55ca4d005c653ca6259faa03ea6b8c0e8f16b94`（ローカルのみ）。C5のoptions / getter / issue.path診断の変更は今回から分離したまま。

### C4：相関unionと公開出力型

- Flashの影響計画を先に承認し、隔離prototypeで[model](../packages/core/src/model.ts)、[validator](../packages/core/src/validate.ts)、[controller型](../packages/core/src/controller/types.ts)、[display](../packages/core/src/display.ts)、[element契約](../packages/element/src/contract.ts)を実装した。`VisibleEntry`はfamily/contentの3分岐union、SDK出力は明示的な`Readonly*` aliasとした。再帰mapped typeの汎用展開は導入していない。
- 既存wire入力名とProvider戻り値はmutableのまま維持する。ただし`JsonValue`注釈後のin-place変更、非分配`Omit` / `Partial`で相関を失うfactory、既存出力への可変注釈には移行上の注意がある。[移行説明](migrations/C4-output-readonly.md)に、構造的readonlyは名目的不変性でないこと、逆方向の`content.kind`から親familyは自動narrowされないことを明記した。
- Provider requestのDTOはreadonly、`signal`は生きたAbortSignalのまま。signalを凍結したり操作メソッドをreadonly化していない。独立回帰でlistener登録とdestroy後のabort観測も確認する。公開operation / Schema / validator受理範囲 / 診断コード / 実行時deepFreezeの縮小はない。
- 独立担当が発見した`SubmissionDetachedInfo.scope`の深いreadonly欠落を差戻し、`ReadonlyScope`へ修正。outer readonlyとcallbackのcontextual推論も維持し、owner・独立・配布consumerの負の型テストで固定した。
- [owner型・実行時回帰](../packages/core/test/types-output.test.ts)と[独立型・実行時回帰](../test/review3-independent-output-types.test.ts)を追加した。管理者は旧API名だけを使う同一probeを固定697b66fとcandidateへ当て、両Nodeで旧実装は正確に7件のTS2578（期待した拒否がない）、candidateは診断0、旧入力のmutable編集controlも診断0と確認した。欠落した新aliasへのimport errorをREDにしていない。
- 配布consumerにはReadonly aliasのパラメータだけでなく、[Node consumer](../fixtures/consumers/node-consumer/src/consumer.ts)の実validator戻り値、[browser consumer](../fixtures/consumers/browser-consumer/src/consumer.ts)のcontextual renderer / detach callbackを直接検査する負の型テストを追加。旧runtime assertionsは維持し、負の関数をruntimeで呼び出していない。
- [demo](../apps/demo/main.ts)は8個の`as TimelineEntry`を撤去し、7 fixtureの値・順序を維持した分岐factoryへ移行。[参照host](../examples/host/src/host.ts)は既存family一致guardの後に分岐構築する。property挿入順の変更はあるが、byte長・DB列保存・返却再構築・受理拒否の意味は維持する。管理者と独立担当が両差分を再読した。
- root適用はレビュー済み14 pathsだけに限定し、prototypeに残っていた旧C5候補はコピーしていない。C2 / C5 / C6の確定source hash、既存96 tests / scripts、4 Schema paths、2 review ZIPの保護を前後で確認した。

### 統合後の管理者直列gate

Nodeごとに同一sourceのhashを再確認し、以下をNode 26.13.0 / 24.22.2でそれぞれ実行した。

| 検証 | Node 26.13.0 | Node 24.22.2 |
|---|---|---|
| build / workspace型 / root型 / Vitest / Node smoke / package boundaries (`pnpm verify`) | 629 tests / 48 files、成功 | 629 tests / 48 files、成功 |
| core pure noEmit / 追加demo scoped noEmit | 成功 | 成功 |
| 実tarballのみを入れた空consumerの公開d.ts / DOM不要Node / 実Chromium | 成功 | 成功 |
| 全3engine UI | 367 passed / 2 skipped | 367 passed / 2 skipped |
| integration型 / 実HTTP / SQLite / 全3engine | 73 passed / 2 skipped | 73 passed / 2 skipped |

unexpected / flakyはいずれも0。既存の非Chromium撮影skipを合格へ換算していない。環境はmacOS arm64、TypeScript 7.0.2、pnpm 10.34.9、Playwright 1.65.1、Chromium 159.0.8154.6 / Firefox 159.0 / WebKit 27.2。WebKitを実Safariの代替証明にはしない。

実tarballは両Nodeで同じdigestだった。coreは69,485 B (`c24d16472118a542aaec1d3534ff9900df71c95f37e9781e48a86e1568c22e8e`)、elementは77,639 B (`e2ce5b9315e66c28eca5f1f709adc854f5fcbe0e252ce128250cb608721a9b12`)。workspace sourceを解決に使わず、page / console error、外部requestは0、通常終了時のtemp削除も確認した。publish / registry照会 / pushはしていない。

証跡は管理者のローカル`/tmp/timelinekit-review3-evidence/`に保存した。`PARENT-C4-final-results-v3.json`は14入力hashと各command / Node / status / reportを持つ。v1はnative TypeScript 7の診断exitを旧来の2と仮定、v2は外部demo configのNode type roots不足で停止したrunner訂正記録であり、製品REDではない。v3では外部configに通常と同じNode型解決を設定し、root tsconfig / source / testsは変更せず全gateを完了した。

文書同期・管理者の全差分実読後、Node 26.13.0で`pnpm verify:t4`を集約commandとしてもう一度実行し成功した（629 tests / 48 files、実tarball、bundle記録のartifact SHA / サイズ / 公開3文書の一致、integration 73 passed / 2 skipped）。証跡は`PARENT-C4-aggregate-results-v1.json`と同名prefixのlog。bundle照合はcanonicalと同じNode 26 / Vite条件で行い、Node 24の機能・配布・UI・integration gateとは区別する。

### bundleとclean sourceからの性能再測定

統合後の[公開tarball bundle](measurements/bundle.md)を同じVite 8.4.0 / Rolldown 1.3.4 / Oxc条件で再計測した。gzipはA 6,114 / B 15,576 / C 35,250 Bで、10 / 20 / 45 KiBの3予算内（余裕4,126 / 4,904 / 10,830 B）。別々に圧縮した値の加算ではなく、各fixtureの全JS / CSSを連結した値である。

C4段階commitは`b29cb27a311913b0126792256c9043090a40d6f5`（ローカルのみ）。その時点のworking treeがcleanであることを確認して、Node 26.13.0の`pnpm measure:performance`を実行した。[新canonical report](measurements/performance-baseline.md)と[raw JSON](measurements/performance-baseline.json)の測定sourceはこのcommit、`dirty:false` / `dirtyPaths:[]`。生成日時は2026-11-30T23:19:03.580Z（2026-12-01 08:19 JST）で、351/351 assertions、errors 0、scale / long-preview / byte-budgetの3 scenariosが成功した。測定sourceと、その後に報告書を保存する本commitは区別する。

- 旧clean `f624919`のJSON / Markdownは計測前にbyte同一の不変コピーとして保管した。旧JSON SHAは`ee54fa91ead9cc6b7e22a1d14fc94b1f3b121bfb95f68ff0cc75e6fd6c097b9a`、新JSON SHAは`688699a043fa42585ba30e8cb565b8221bf130b5c9eb93ecf46cffc35942430b`。
- 管理者の比較は351個のIDだけでなく、順序 / ok / detailを含むassertion全recordの完全一致を確認した。fixture / optionsはloopback originの検証後、originと有限・非負のpageLoad / navigation timingだけをメモリ上で正規化して全fieldが一致した。machine、seed、plans、limits、repeats / warmup、viewport、longtask self-testも一致。原本JSONを正規化して書き戻していない。
- 独立担当が比較scriptと両報告書を再読・独立解析した。scenarioの全step labels / entries / rows / requests / DOM elements / retained bytes / semantic snapshots、mount cycles / failures / residue / trend / final live metrics、observationsのID / note / valueの一致も確認した。時間・heapの変動値を同一視していない。
- 500 entriesは500 rows / 6,967 DOM elements / 491,052 DTO bytesを保持する。byte予算のfixtureは400件目の取得で8 MiBを超える前に40件 / 895,544 Bへ窓を置換し、older継続も成功。長文展開はfocus維持、scroll / toggle shiftは0。これらは旧fixtureと同じ条件・値である。
- 100 mount / destroy後のforced-GC nodesは24、listenersは18でbaselineへ戻り、記録上のnode / listener slopeは0。heapやGCの人工条件をleak-free / OOM無発生の証明にせず、C6の完全cursor履歴がO(N)である制約も残す。単一Chromium・単一machine・Vite dev source・in-memory Providerであり、production bundle / 他engine / P95 / FPS / INP / SLAの保証へ拡大しない。
- owned Vite / browser / context / page / CDPのcloseを報告書で確認し、管理者がfixture port 4173 / 4183にlistenerが残っていないことを別途確認した。正常終了の有限観測であってSIGKILL / crash時の後始末保証ではない。監督用snapshot / 証跡は意図的にrepo外へ保持する。

測定・比較の証跡は`PARENT-review3-performance-results-v1.json` / `PARENT-review3-performance-comparison-v1.json`。元G0〜T4・第1回・第2回・今回の全段階commitがancestorとして残ること、既存96 tests / scripts・4 Schema paths・両review ZIPのhash / size / member数が不変であること、remote未登録・push / publish未実施を管理者が再確認した。C4後の保存差分は測定報告2本と説明文書だけで、確定runtime / 型 / consumer / testsは変更していない。

性能結果の文書同期と管理者レビュー後、Node26の`pnpm verify`（629 tests / 48 files）と`pnpm verify:bundles`（artifact SHA / サイズ / 公開3文書）を再実行し、両方成功した。証跡は`PARENT-review3-final-verify-results-v1.json`。報告書のsource / clean主張は測定時点の`b29cb27`だけに結び付け、commit前に実行した集約T4 gateをclean実行と誤記しないよう最終文書も訂正した。元のG0〜T4、review1 / review2と今回4項目の段階commitを残し、報告書は別のローカルcommitで保存する。

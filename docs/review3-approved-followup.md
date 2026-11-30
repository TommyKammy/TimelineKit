# C節の承認済み追加修正

## 承認と境界

2026-12-01、ユーザーが[第2回対応記録](review2-followup.md)で調査のみとした事項について、管理者の推奨を全て承認した。実装・新規回帰はFlash、所有分離・差戻し・最終差分レビュー・全体gate・段階ローカルcommitは管理者が担当する。

基点は `697b66f4617cc25c095291d68517f1867c52d11d`。元のG0〜T4・第1回・第2回履歴、既存独立試験、両レビューpacketは保持し、push / publish / remote追加をしない。

| 項目 | 承認された修正 | 維持する境界 | 現在の状態 |
|---|---|---|---|
| C2 | 紀元前のera表示と衝突しないdayKey | 通常の西暦表示・キーを維持。入力年やSchemaの受理範囲を縮小しない | 管理者の段階検証済み。全体gateは後段 |
| C5 timer | 論理待機期限を保持したnative分割待機 | composerと標準browser schedulerを対象。受理上限や注入scheduler契約を変更しない | 管理者の段階検証済み。公開tarball等の最終gateは後段 |
| C6 | 完全なcursor履歴を維持して全Setコピーを削減 | 循環検出範囲・保持窓置換を維持。履歴上限・古履歴破棄は導入せず、O(N)保持は残る | 管理者の段階検証済み。全体gateは後段 |
| C4 | family/content相関unionと公開出力deep-readonly、移行説明と公開tarball型検証 | wire / validator受理 / 実行時凍結 / 公開operationは縮小しない。型注釈・汎用処理・mockの移行コストを明示 | 影響計画承認、隔離snapshotで実装中（root未適用） |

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
- 本節を含むC5段階commitはローカルのみ。C5のoptions / getter / issue.path診断の変更は今回から分離したまま。

C4は隔離snapshotで実装・独立検証を継続中（root未適用）。公開tarball・全ブラウザ回帰・integration・bundle・performanceの最終gateは統合後に追記する。

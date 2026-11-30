# 第2回外部レビュー対応記録

## 管理方針

- 基点は `92dfdc16f1bf6648a15183dde3970b0fa4054a1f`。SDK・標準UI限定packetへの静的レビューを受領した。
- ユーザーは「B節12件の再現・修正＋C節6項目の調査」を選択した。静的指摘と実行再現、修正と調査のみを区別する。
- Flashが実装・テスト、管理者が所有範囲・差戻し・source実読・全体検証・ローカルcommitを担当した。P1を先行し、既存の独立テスト・期待は緩めていない。
- 公開API・型の互換性判断は相談してから実装した。文書縮小で既存契約を閉じず、Schema / LIMITS / 実行時依存は変更していない。
- 元G0〜T4と第1回修正の履歴、両レビューZIPを保持する。push / publish・remote追加はしない。無関係なignored作業ディレクトリは対象外。
- 管理者がbuild / full verify / browser / integration / consumer / bundle / performanceを直列実行した。Flashは自分の有限unit・noEmitのみで、共有build / Playwright / commitは実行していない。

## B節（12指摘）

| ID | 優先 | 受領した静的指摘 | 再現・対応 |
|---|---|---|---|
| SDK-01 | P1 | 一覧clearでaccessVersionの比較基準も失う | RED→GREEN。list-only reset / failureを跨ぐaccess基準を保持。検出Bを採用せず、回復Cで新基準を確立。`db45d27` |
| SDK-02 | P1 | detach callback再入で必須破棄・context切替が省略される | RED→GREEN。必須state commitと外部通知を分離。通常submit / status競合も追加再現し、expired / invalid後の照合lock・本文・停止flagsを非terminal応答から保護。terminalとsecurity errorの優先順位は維持。`db45d27` / `175db1f` |
| SDK-03 | P2 | abort同期listenerが始めた新要求を旧処理が上書きする | RED→GREEN。旧handleをcaptureして中断し、epoch / operation / serial / timer-tokenで再確認。clearTimeout→recursive retryの二重resendと同期throw後のtoken所有も閉じた。`db45d27` / `175db1f` |
| UI-01 | P2 | context / access境界に旧live / composer通知が残る | 3engine RED→GREEN。通知本文・dedup key・保留noticeを境界で破棄。同一世代loadingの通知は維持。`0701fcd` |
| UI-02 | P2 | 既定dictionaryの毎回生成でtheme変更だけでも行再mount | 3engine RED→GREEN。runtimeごとのfrozen fallback参照を固定し、既存native control / rendererを維持。`0701fcd` |
| API-01 | P2 | CEの独自composerを同じControllerへ接続する公開APIがない | 承認済みの実5操作wrapperを実装。型の例示unitと実wrapperのbrowser / tarball検証を区別。接続内identity・最新context追従・旧接続非追従・再入reconnectを確認。`0701fcd` |
| SDK-04 | P2 | destroy後も内部indexにEntry全文 / cursorを保持 | 同一独立白箱caseが直前`175db1f`で両Node RED、修正後GREEN。現在所有の2 collectionをhost callback前に空へ置換。外部が保持した旧collection・Providerデータの消去やheap / GC保証ではない。`5ad6768` |
| UI-03 | P3 | entry-openのDOMイベント内でdestroy / context変更しても旧callback継続 | 3engine RED→GREEN。同期DOMイベント後のcontext guardを追加。同一世代refreshのcontrolは維持。`0701fcd` |
| UI-04 | P3 | dictionary変更でaudience radio labelが再翻訳されない | 3engine RED→GREEN。既存radio / span / focus / draftを保持してlabelを更新。`0701fcd` |
| UI-05 | P3 | 複数eventTypeをnative selectがAllと誤表示 | 訂正fixtureで元版の誤表示を3engine再現。native selectにdisabledの複数選択summaryを表示し、Allを1操作で解除可能にした。0 / 1 / 2条件を検証。`0701fcd` |
| CORE-01 | P3 | Pageのissue統合とEntryループが内部100件で停止しない | 同じ2 casesを直前`5ad6768`で両Node RED→修正後GREEN。merge / Entry走査 / 余分なsize計算を停止し、部分Pageは返さない。issue code / path / Schema / LIMITSは不変。`4f3f77b` |
| DOC-01 | P3 | Controllerはpure coreの型だけに依存するとする依存図が不正確 | importを実読し、図を「型・純粋runtime」とし、validator / canonical / freeze / UTF-8 / LIMITSへの依存を説明。`f624919`で反映 |

## C節（6項目の分類）

| ID | 分類・確認したこと | 処置 |
|---|---|---|
| C1 | 接続済みCEのrequired property個別設定では初回取得が始まらない。仕様判断が必要 | ユーザー承認のcoalesced microtask開始を実装。訂正元版で未開始6 RED / configure同期開始3 GREEN（3engine）。接続前設定・upgrade・configureの同期開始を維持し、切断で旧taskを無効化。`0701fcd` |
| C2 | 合法な年0000 / 0001付近でeraを省いた可視日時・dayKeyが衝突する表示bug | 固定92 sourceのNode probeと3engineで確認。UTCの年0拒否だけではtimeZoneによる紀元前移動を解消できない。調査のみ、未修正 |
| C3 | focus復元のfocusin同期再入後に旧readyを後書きするbug | 全3engineでprecondition成立とREDを確認。restoreFocus直後のdestroy / renderSerial guardを追加しGREEN。`0701fcd` |
| C4 | family / content相関とdeep-readonlyの公開型表現が実行時保証より弱い | validator / deepFreezeの実行時は正しい。型改善候補であり、互換性判断なしにunion / readonly化はしない。型変更なし |
| C5 | 長いretryAfterMsのnative timer overflowは確認bug。他は定義・文書の曖昧さ | 下記参照。timerの修正・受理上限の追加はしていない |
| C6 | cursor全履歴はO(N)保持、全Setコピーの累積コストは超線形 | 固定92 sourceの有限probeでN=20の40回copy / 1,760要素、N=40の80回copy / 6,720要素（累積4N²+8N）を観測。DTO 500件 / 8MiBはcursor履歴や全heapの上限ではない。最適化 / 履歴上限は未実装、heap / GC / OOM未測定 |

### C5の調査内訳（挙動観測であり、契約変更ではない）

- status / Provider errorの`retryAfterMs`は非負safe integerを受理し、logical delayは注入schedulerへ正しく渡す。`2**31` msを渡す有限試験で、標準composerのnative cooldownが全3engineで約0〜2ms後に解除された。controller auto-pollはno-op schedulerで停止し、statusCalls=0を確認して分離した。browser schedulerもnative timerへ値を渡す実装だが、3engineの再現が直接確定したのはcomposerである。実Safari・24日間の実待機は未検証。
- 将来の修正候補はlogical deadlineを保持したnative分割待機。単なるdelay切詰めやSchema上限追加で受理範囲を縮小する修正は未承認・未実装。
- 深さ16はEntry rootを1とするcontainer段数。primitiveの葉は段に数えない。10,000要素はEntryごとに数え直し、root / container / 値を数えるがkeyや欠落optionalは数えない。内部issue上限100はPage全体で共有し、今回のCORE-01で停止を修正した。
- validator optionsの不正なplain-object形・limits・expected識別子等は`TypeError`をthrowする。DTO不正の`ok:false`とは別。未知のtop-level option keyは無視され、host optionsのgetterは実行される。DTO走査のgetter非実行保証と区別が必要で、今回optionsの受理・例外動作は変更していない。
- issue.pathはJSON Pointer（`~`→`~0`、`/`→`~1`）で、未知のkey名を含み、制御文字やkey長の追加制限はない。値は含めないが、入力名まで一切反射しないわけではない。pathの安全化やpublic promiseの変更は別判断とし、今回code / pathを変更していない。

## 追加承認・検証の訂正

- API-01は`readonly submissionController: TimelineSubmissionHandle | null`、getState / subscribe / submit / resolveSubmission / retrySubmissionだけのfrozen実wrapperをユーザーが選択した。型castで完全Controllerを返さない。**同一接続のcontext / viewer変更は同じhandleが最新contextへ追従する**。切断後の旧handleだけが旧destroyed Controllerに固定され、新接続へは追従しない。関数APIの完全Controllerは維持する。外部の構造的mockにrequired memberが増える互換コストは[互換性](compatibility.md)に明記した。
- C1は同一同期blockの静的option設定を取り込んでからmicrotaskで1回開始する案を承認済み。configure / upgrade / 接続前設定の同期開始は維持する。await後の静的option変更を未開始だと仮定するホストには移行が必要。
- 独立P1の14 unitは固定92の両Nodeで8 RED / 6 controls GREEN。実装担当のテストと別所有で保持した。追加の批判レビューはterminal / invalid / expired競合とrecursive retryを通常制御だけで再現し、先行候補の成功後も差戻した。
- 初期UI-01 fixtureはscope変更とEntryが不整合、UI-05はroot selectorが不正だったため、これら初回failを製品の再現証拠に数えていない。viewer-only同一scopeと正しいrootへ訂正後、元版でUI / C3の27 RED / 9 controls GREENを確認した。
- 初期CEのconfigure同期controlは欠けている新API getterに依存していた。DOMの表示で判定するcontrolへ訂正し、元版でstartupの6件だけが`Expected:1 / Received:0`で失敗、configureの3件は成功した。
- 配布consumerのsubscribe検証も、subscribe初回readyだけで通らないよう記録をresetし、refresh由来のloadingとその後readyをcallback外で検証した。
- baselineは92のtracked archiveを別rootへ展開し、sourcealiasの実path / SHAを確認した。node_modules借用とsource所在を混同していない。新規browserの全72 casesは修正候補でも最終統合sourceでも全3engine成功、skip / flaky 0。

## 親の段階commitと正式gate

| ローカルcommit | 内容 | 同一固定入力での親gate |
|---|---|---|
| `db45d279c6e1a94edfad22f8c3a40f7c1883a0a2` | 初回P1のaccess基準 / mandatory commit / 所有境界 | Node26 / 24各556 tests / 38 files、root / core / pure noEmit |
| `175db1f16424a32d655620d41f3ccac162f3098a` | 照合lock / captured retry / own-token / 同期throw | 両Node各568 / 38、同noEmit |
| `5ad676866601195a97c0572322df836c393a174a` | destroy時の現在所有cache解放 | 両Node各569 / 39、同noEmit、同一独立caseの直前RED確認 |
| `4f3f77b2a943085c0d2e946d986f2799b27e0c1d` | 内部診断上限と停止 | 両Node各571 / 40、同noEmit、同一2 casesの直前RED確認 |
| `0701fcd07b314ffe3554900aa930467458c23712` | UI / API / CE / 配布consumer回帰 | 下記全体gateを直列実行後、exact hashの10 pathsだけをstage / diff checkしてcommit |
| `f624919ba133fe6b46932bff4ec977a9b67774b3` | DOC-01 / API移行 / B・C分類 / 受入追跡 / bundle再測定 | 文書整合後にNode26の`pnpm verify:t4`を再実行。572 / 41、実tarball、bundle値・SHA・3文書table一致、integration 73 passed / 2 skippedを確認後、固定10 pathsだけをcommit |

最終runtime統合のNode 26.13.0 / 24.22.2 **それぞれ**で、次を実行した。

- `pnpm verify`: build / package型検査 / pure noEmit / **572 tests / 41 files** / Node smoke / package boundaryが成功。
- `pnpm verify:consumers`: workspace外の空consumerへ実tarballだけをoffline導入。公開d.tsの5操作限定 / readonly / nullable型、実Chromiumのfrozen wrapper / receiver非依存 / 接続寿命 / refresh通知を確認。page / console errorsと外部requestは0、temp directory削除を確認。
- `pnpm test:browser`: **319 passed / 2 skipped / unexpected 0 / flaky 0**。新規レビュー72 casesは全て成功。既存skipは非Chromiumの撮影であり、新規skipで合格扱いにしていない。
- `pnpm verify:integration`: 型検査と実HTTP / SQLite / 3engineの **73 passed / 2 skipped / unexpected 0 / flaky 0**。skipは非Chromiumの撮影。
- 成功unit logの「isolated browser/page close failure」は意図したnegative cleanup fixtureの診断であり、実consumerの後始末失敗ではない。

bundleはNode26の同一Vite / Oxc条件で **6,057 / 15,494 / 34,255 B gzip**、10 / 20 / 45KiBの予算内。最終`verify:t4`でも記録したartifact SHAと公開3文書のtableが一致した。

## clean sourceの性能再計測と保存確認

- `pnpm measure:performance`を文書commit後の**cleanな`f624919`**から実行（2026-11-30T14:12:19.474Z）。Node26 / 単一Chromium / source runtime / in-memory Providerの有限試験で **351/351 assertions、errors 0**。raw JSONの`git.dirty=false` / `dirtyPaths=[]`を確認した。
- 500件保持、8MiB超過前のwindow置換、長文toggleのfocus / scroll維持、100回mount / destroy後のGC下baseline復帰を確認。page / context / browser / Viteはclosed、CDPはpage / contextとともにclosed、一時ファイルなし。時間・heapはSLAやleak / OOMの証明ではない。[canonical性能記録](measurements/performance-baseline.md)とraw JSONに全sampleを保存する。
- 計測結果と本追記は後続の記録commitとして保存する。計測時点のcommitと、結果を保存したcommitを混同しない。runtime sourceは`0701fcd`以後変更していない。
- 管理者が第1回レビュー基点92からの**既存test / script全88 pathsのgit blob不変**と、G0〜T4・第1回・今回の全段階commitのancestor関係を確認した。Schema / LIMITS / package依存の変更はない。
- 元レビューZIPの内容・member数・SHA-256を再確認し、再梱包・上書きをしていない。

| 不変packet | bytes / members | SHA-256 |
|---|---|---|
| 第1回レビュー | 637,283 / 207 | `4b21e2f8ab402c9a53250c8f033420df6aa7c6a132a183287c8cecab05c553fa` |
| 第2回SDK静的レビュー | 171,868 / 67 | `86e07f497ab893f56915c13f8b8feb783f4ee5c924530f6bfddab9cdcb46599a` |

remote未登録のmainでローカルcommitのみを追加し、push / publishはしていない。

## 検証の留保

C2 / C5の確認bugとC4 / C6の改善候補を「修正済み」に数えていない。Modern Web Guidanceのaccessibility / custom-elementsガイド、impeccableのproduct register / 既存部品を確認し、native controls / 既存themeを維持した。実screen reader / IME / Safari・全Node patch・Windows / Linux・本番認証等はこのbrowser / consumer試験で代用していない。

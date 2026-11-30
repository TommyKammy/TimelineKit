# 外部コードレビューへの対応（G0〜T4後）

## 基点・運用

- 対象基点は `d105b3d328448fe28e9cd2d1fd198f41af98caa8`。ユーザーから全指摘の独立再現・修正を承認された。
- 実装はFlash、管理者は所有範囲の調整、コードレビュー、独立検証、追加ローカルコミットを担当する。既存コミットのamend/rebase、push、publishは行わない。
- 修正前のレビュー用コピー・manifest・ZIPは基点の証跡として変更しない。
- レビュアーの再現環境はNode 24.22.3。本リポジトリ側の既知実行環境はNode 26.13.0。レビュアーが挙げた `repros/` はリポジトリ内にないため、同じ成立条件を持つ独立の回帰テストを作成する。
- 報告済みの再現と当方での再現・修正後検証は区別する。過去のテスト成功は今回の反例を否定せず、過去の有限測定に未観測のエラーがあったとも断定しない。

## 指摘一覧

| ID | 報告重大度 | 対象・問題 | 当方の状態 |
|---|---|---|---|
| H1 | P1 | 全ACL削除後の減権再付与でrevision/accessVersionが再利用され、旧cursorと取得済みinternalのController保持が失効しない | 修正済。独立RED/GREEN・管理者gate成功。`129bb56`で先行コミット済 |
| H2 | P1 | malformed request-targetのURL parseがHTTP例外境界外でprocessを終了させる | 修正済。独立RED/GREEN・管理者gate成功。`129bb56`で先行コミット済 |
| H3 | P2 | chunkごとのPromise.raceが同一pending abortPromiseへ反応を蓄積する | 修正済。独立回帰・管理者verify成功。最終全体gateも成功 |
| H4 | P2 | HTTP投稿の不正UTF-8を置換して別本文としてcommitする | 修正済。独立回帰・管理者verify成功。最終全体gateも成功 |
| H5 | P3 | 継続cursor発行でTTLを延長し、初回から15分の契約と一致しない | 修正済。独立回帰・管理者verify成功。最終全体gateも成功 |
| V1 | P2 | 配列descriptor検査後の元要素再読で、Proxyが差し替えたgetterを実行する | 修正済。管理者verify・両Node回帰成功。最終全体gateも成功 |
| V2 | P3 | 配列own key `4294967295`をindexとして誤認し、値を捨てて受理する | 修正済。管理者verify・両Node回帰成功。最終全体gateも成功 |
| V3 | P3 | discriminator等を数えずJSON node上限10,000を超えるEntryを受理する | 修正済。管理者verify・両Node回帰成功。最終全体gateも成功 |
| V4 | P3 | structured dataのobject keyにあるlone surrogateを受理する | 修正済。管理者verify・両Node回帰成功。最終全体gateも成功 |
| R1 | P2 | consumerのChromium launch失敗で、try外で起動したHTTP serverを回収できない | 修正済。管理者verify・両Node回帰成功。最終全体gateも成功 |
| R2 | P2 | performance report.errorsと合否参照配列が別で、browser errorを記録しても成功終了する | 修正済。管理者verify・両Node回帰成功。最終全体gateも成功 |

影響の限定:

- H1は取得済み秘密を公開Controller stateから失効させられない問題。減権後SQLから新規internal本文が返るという主張とは区別する。ACLをLIMIT前に適用する構造は維持する。
- H3は読み込み中のchunk数比例の反応保持。恒久leak、実browserのOOM、既存計測値との定量比較は、追加の同条件実測なしに主張しない。
- H5はTTL契約不整合。毎回のACL再検証やcursor件数制限が無効になるという意味ではない。
- V1はin-process DTO防御契約の違反。保存JSONからのコード実行やP1漏えいに拡張しない。
- R2はverdict経路の欠陥。元の351/351測定に実際のbrowser errorがあったと推測しない。

## 修正・検証順序

1. H1/H2をhost実装担当と別の独立担当で再現・検証し、最初の追加ローカルコミットにする。通常appendのAV安定、実失効時の破棄、再起動・既存DB/旧cursorも考慮する。
2. その間、validatorとrunner担当は再現テスト・方針のみを準備する。P1コミットまでは当該製品sourceを変更せず、P1の検証対象を混在させない。
3. P1後、H3/H4/H5、V1〜V4、R1/R2を担当別に修正する。公開API/DTOと外部runtime依存0を維持し、テスト期待や上限を緩めて成功させない。
4. 管理者が最終差分と全体・host・3engine・実HTTP統合・実tarball・bundle・性能を逐次検証する。PlaywrightのoutputDir、4173/4183、build/測定レポートの同時所有を避ける。
5. 受入・測定・互換性・未検証事項を最終結果へ整合し、残りの修正を追加ローカルコミットする。

## 当方の検証証跡

### H1/H2のRED（Flash独立担当）

- [独立P1テスト](../test/review-host-independent.test.ts)の新規3 tests。基点の製品source未変更状態で、Node26.13.0および24.22.2の両方で同じ3失敗を確認したとの独立報告を受領。24.22.3で当方が再実行したという意味ではない。
- H1 host：internalを含むlimit=1の初回ページのAVと、全grant撤回→participantsのみ再付与後のfresh AVが完全一致。旧cursorが受理される。H1 Controller：ACL切替間にclient要求をせず、次のloadMore後も公開stateに旧internalが残る。
- H2：port0の自所有子serverへraw TCPで `GET http://[ HTTP/1.1` を送ると応答せずexit1。未捕捉 `TypeError: Invalid URL` はHTTP request listenerのtry外で発生。test workerは生存、子processは所有finalizerで回収。
- 管理者は対応コードと独立テストの公開host/Controller利用を実読した。

### H1/H2のGREEN・先行承認

修正内容:

- `timeline_acl` の全失効は全permission=0のdeny tombstoneへ更新し、revisionを単調化。同じgrantや既にdenyの状態の再適用ではrevision・通知を増やさない。DDL変更なしで再起動後も保持する。
- AVはpermission maskも束縛する `av3_` へ移行。旧版でrevision履歴を失った既存DBを含め、旧 `av2_` cursorは一律 `VIEW_CHANGED` になり初回再取得が必要。通常appendのAV安定、ACL-before-LIMITは維持。
- HTTP request-targetのURL parseを例外境界内へ取り込み、parse失敗は固定400 `CONTRACT_INVALID`。raw target/stackを返さず、log pathは `<invalid-target>`。同一processが次の正常要求を処理する。
- 実装担当の新規5 testsは上記の再起動、legacy namespace、Controller、raw HTTP子processを含む。独立担当の3 testsは別fixture・別所有でRED/GREENを確認し、期待を緩めていない。
- 管理者レビューで新規H2テスト自身のstartup失敗cleanupを追加差戻しし、ready拒否時の子回収、未spawn guard、startupを含むdirectory finalizerへ補強。その最終版を再検証した。

管理者実行結果（2026-11-30）:

```sh
pnpm exec vitest run test/host-*.test.ts test/reference-host-schema.test.ts test/review-host-independent.test.ts
# Node26.13.0: 13 files / 143 tests pass（135既存 + 8新規）
pnpm exec vitest run test/host-review-regressions.test.ts test/review-host-independent.test.ts test/host-access-version.test.ts
# 最終test補強後 Node26.13.0: 3 files / 18 tests pass
PATH=/opt/homebrew/opt/node@24/bin:$PATH /opt/homebrew/opt/node@24/bin/node ./node_modules/vitest/vitest.mjs run test/host-review-regressions.test.ts test/review-host-independent.test.ts
# Node24.22.2: 最終版2 files / 8 tests pass
pnpm exec tsc -p examples/host/tsconfig.json
# 成功
git diff --check
# 成功
```

限定: Node24.22.3での当方再実行ではない。legacy試験は既存DBのcursor namespaceを再現して拒否を確認するもので、旧バイナリ全体のupgrade演習ではない。再起動持続性は実装側回帰で確認し、独立側は同一processの失効・再付与を確認した。H2のmalformed target全種類や本番可用性を網羅したとはしない。

H1/H2を先行承認し `129bb56` で追加ローカルコミットした。この先行コミット時点では全体build/verify/browser/integration/tarball/bundle/性能を再実行していない。

### Phase2（H3〜H5、V1〜V4、R1/R2）

実装とRED/GREEN:

- H3：共有未解決abort Promiseへのchunkごとのraceを除去し、同時に1つだけのpending-read reject slotを設置。管理者レビューで同期abort時の設置順、duck readerのnull戻りによる永久pendingを差戻しし、専用回帰で補強した。同期throw、事前abort、native/duckのnever-settling cancelも検証。
- H3の独立対比はclosed Pageとしてvalidatorを通るJSON＋末尾whitespaceを1 byteずつ読む。旧版は4,326 chunksにrace 4,327回、修正後0。これは呼出数と機構除去の証拠であってheap定量・OOM・恒久leak解消の証明ではない。abort時の未解決readへの反応1本が残る可能性はあり、任意の非協力的streamの強制終了は保証しない。
- H4：JSON.parse前にfatal UTF-8 decodeし、invalid byteは400。raw TCPの分割invalid入力でentry/submission/outboxすべて変更0。正常U+FFFD・日本語・分割emojiは本文を保持してcommit。先頭BOMや意味的DTO違反は従来の422のまま。
- H5：継続cursorが保存済みexpires_atを継承。初回から15分で失効し、新規first pageだけが独立期限を開始する。旧版が既に延長した保存期限から元の初回時刻は復元できないため、その期限は維持されるが追加延長しない。時計後退に対する実時間TTL保証は追加していない。
- V1/V2：lengthと要素のdata descriptorをsnapshot化し、元配列の[[Get]]を再実行しない。indexは0〜2^32−2かつsnapshot length未満。Proxyのintrospection trap自体の実行は不可避という限界を維持。
- V3/V4：Entryのroot/value/container/tagを各1回数え、独立counterで10,000受理、10,001/10,007をLIMIT拒否。structured dataのkeyもlone surrogateを拒否し、正常pair/多言語keyは維持。公開API/Schema/LIMITSは不変。
- V1〜V4は独立担当が `129bb56` の隔離snapshotで両Nodeとも4/4 RED、同じ独立fixtureで4/4 GREEN。実装側も13ケースを追加。
- R1：listen/launchをtry内へ移し、page/context/browser/serverを独立に有限closeする。途中cleanup失敗が次の回収を飛ばさず、主処理成功でもcleanup失敗はrunner失敗。15秒deadlineは待機を止めるものでhung engineをkillする保証ではない。
- R2：cleanup後にreport.errorsを確定し、JSON/MD/verdict/stdoutのauthorityを統一。console/pageerror、late console、fatal前consoleに加え、管理者レビューで発見した実close失敗のfalse OKも修正。11ケースで、元scriptから抽出した同一関数・finalizationを実行し、正常351件は成功、障害注入は失敗となる。
- 実装後の管理者全体型検査で、新規fixtureのreduce推論、callback引数、BodyInit型のエラーを検出し、各Flash所有者に型のみ差戻し。最終版では全体型検査に成功した。

追加テスト:

- [実装側validator回帰](../packages/core/test/review-validator-regressions.test.ts)：13件
- [独立validator回帰](../test/review-validation-independent.test.ts)：4件
- [実装側H3〜H5回帰](../test/host-review-secondary.test.ts)：12件
- [独立H3〜H5回帰](../test/review-secondary-independent.test.ts)：7件
- [runner回帰](../test/review-runner-regressions.test.ts)：11件（source抽出seamを管理者実読）

管理者gate（2026-11-30、最終source freeze後）:

```sh
pnpm verify
# Node26.13.0: build / 全体型検査 / 512 tests・36 files / smoke / package境界 成功
PATH=/opt/homebrew/opt/node@24/bin:$PATH /opt/homebrew/opt/node@24/bin/node ./node_modules/vitest/vitest.mjs run
# Node24.22.2: 全512 tests・36 files 成功
pnpm typecheck:integration
# 成功
git diff --check
# 成功
```

512件は元457件＋今回55件。runner回帰時のstderrには意図したcleanup障害注入の診断が出るが、実browserのconsole/pageerrorを観測したものではない。この中間承認時点の範囲はsource修正と上記ゲートまでで、以降を次節で管理者が確認した。

## 最終承認（2026-11-30）

全11指摘の修正を、次の有限ゲートの範囲で承認する。実装と回帰fixtureはFlash、管理者はsource/差分の実読・差戻し・逐次検証・ローカルcommitを担当した。公開API/Schema/LIMITS、private/UNLICENSED/version 0.0.0は維持する。

| 管理者の最終確認 | 結果 |
|---|---|
| `pnpm verify:t4`（文書整合後に全体再実行） | build / 全体型検査 / 512 tests・36 files / smoke / package境界 / consumer / bundle照合 / integration型検査・縦断すべて成功 |
| Node24.22.2の全Vitest（別run） | 512/512成功。Node26.13.0の上記runとも一致 |
| host/DDL等の選択run・host型検査 | 162 tests・15 files成功、host tsc成功 |
| `pnpm test:browser` | Chromium / Firefox / WebKit、247 passed / 2 skipped |
| 実HTTP / SQLite integration | 同3engine、73 passed / 2 skipped。両suiteのskipは非Chromiumの撮影のみ |
| 実tarball consumer | core 63,526 B / element 66,725 B。workspace外の型/DOMなしNode/Chromium、console/pageerror/external request 0 |
| `pnpm measure:performance` | cleanな `02d505b` を再測定し351/351、errors 0、page/context/browser/Viteすべてclosed |
| bundle再生成・照合 | 累積gzip A 6,057 / B 14,904 / C 33,272 B、10/20/45KiB予算内。再ビルドしたサイズ・artifact SHAも記録と一致 |
| 文書・差分 | 文書リンク5 testsと`git diff --check`成功。元の独立testsは不変 |

最初のbundle照合では旧README tableを検出するstale guardが失敗した。新canonical測定値に文書を整合し、管理者が `pnpm verify:t4` 全体を再実行して成功を確認した。失敗を無視したりguardを弱めたりしていない。

測定の正本は[サイズ](measurements/bundle.md)と[性能](measurements/performance-baseline.md)。性能のGit identityは `02d505b102ae5a19eed3c3f43d82ab35f8914b0c`、dirty=false、開始日時2026-11-30T10:15:23.670Z。最終記録commitは文書・測定値のみでsourceは変更しない。単一M3 Ultra/macOS/Chromiumのsource-runtime・合成Provider測定であり、本番/P95/FPS/INP/OOM/leak-free等を保証しない。

歴史的レビューpacketは差し替えず保持。ZIP SHA-256 `4b21e2f8ab402c9a53250c8f033420df6aa7c6a132a183287c8cecab05c553fa`、manifestの204 project files、展開済み全207 filesのZIPとのbyte一致を管理者が再確認した。元G0〜T4および修正commitの履歴を維持し、push/publish/remote追加は行っていない。

旧av2 cursorの一律失効、ACL tombstone保持、旧版で延長済みTTLの元時刻復元不可、既に返したimmutable snapshotを遡及消去できないこと、非協力的stream/engineの強制終了保証なし、Node24.22.3・他patch/OS・Safari製品版/実IME/本番運用の未検証という限定は、本承認後も残る。

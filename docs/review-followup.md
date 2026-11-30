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
| H1 | P1 | 全ACL削除後の減権再付与でrevision/accessVersionが再利用され、旧cursorと取得済みinternalのController保持が失効しない | 修正済。独立RED/GREEN・管理者gate成功。先行コミット対象 |
| H2 | P1 | malformed request-targetのURL parseがHTTP例外境界外でprocessを終了させる | 修正済。独立RED/GREEN・管理者gate成功。先行コミット対象 |
| H3 | P2 | chunkごとのPromise.raceが同一pending abortPromiseへ反応を蓄積する | 再現・修正待ち |
| H4 | P2 | HTTP投稿の不正UTF-8を置換して別本文としてcommitする | 再現・修正待ち |
| H5 | P3 | 継続cursor発行でTTLを延長し、初回から15分の契約と一致しない | 再現・修正待ち |
| V1 | P2 | 配列descriptor検査後の元要素再読で、Proxyが差し替えたgetterを実行する | 再現・修正方針準備中 |
| V2 | P3 | 配列own key `4294967295`をindexとして誤認し、値を捨てて受理する | 再現・修正方針準備中 |
| V3 | P3 | discriminator等を数えずJSON node上限10,000を超えるEntryを受理する | 再現・修正方針準備中 |
| V4 | P3 | structured dataのobject keyにあるlone surrogateを受理する | 再現・修正方針準備中 |
| R1 | P2 | consumerのChromium launch失敗で、try外で起動したHTTP serverを回収できない | 再現・修正方針準備中 |
| R2 | P2 | performance report.errorsと合否参照配列が別で、browser errorを記録しても成功終了する | 再現・修正方針準備中 |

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

- `test/review-host-independent.test.ts` の新規3 tests。基点の製品source未変更状態で、Node26.13.0および24.22.2の両方で同じ3失敗を確認したとの独立報告を受領。24.22.3で当方が再実行したという意味ではない。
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

H1/H2を先行承認し追加ローカルコミットへ含める。全体build/verify/browser/integration/tarball/bundle/性能は残るP2/P3修正後の最終ゲートであり、この時点では再実行していない。

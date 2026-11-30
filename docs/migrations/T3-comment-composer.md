# T3 コメント投稿（T2 → T3）

T3 で追加・確定した公開差分のうち、SDK（controller / element）側を記録します。参照ホストは T3 で実装・受入済みです。ホスト側の永続化・認可・復旧の証跡は [受入追跡表の T3 参照永続ホスト節](../acceptance-tracking.md#t3-試験証跡参照永続ホスト) と [参照ホスト設計](../reference-host.md) を参照してください。この note は SDK の契約を記録するもので、本番ホストの認証・可用性・監査を保証しません。

## コントローラの新規投稿

- 新規 `submit()` は **fail-closed** です。次をすべて満たす場合だけ Provider I/O と ID 採番へ進みます。満たさない場合は `TypeError` で reject し、`submissionId` を採番せず、`submitComment` を呼びません。
  - 初回ページ取得済みで `capabilities` がある。
  - `audience` が `capabilities.commentAudiences` に含まれる。
  - `capabilities.maxCommentBytes > 0`。
  - Provider が `submitComment` と `getSubmissionStatus` の両方を実装している（片方だけの場合は `TimelineSubmissionUnavailableError`）。
- 1 回の `submit()` で `createSubmissionId()` を 1 回だけ呼びます。返値が識別子として不正なら `TypeError` で reject し、I/O しません。ID の自動再採番はありません。
- 送信 snapshot は CRLF / CR を LF に正規化します。**trim はしません**。正規化後の text で空・空白のみを拒否し、UTF-8 byte 上限（16 KiB と `maxCommentBytes` の小さい方）を判定し、Provider へも同じ text を渡します。body / request は凍結した複製です。
- `sending` / `pending` / `unknown` の間は新しい `submit()` を no-op にします。ID 採番も Provider 呼出しもしません。
- `committed` / `rejected` は同一 `submissionId` の終端です。同じ session / access / 論理投稿で、後着の terminal が最初の terminal と矛盾する場合は、最初の terminal を保持したまま `contractViolation: 'SUBMISSION_TERMINAL_CONFLICT'` と `submission.reconciliationRequired: true` を立てます。後着の `pending` / `unknown` / `expired` は terminal を退行させません（診断 violation も立てません）。context / access / destroy で切り離した後の旧結果は、矛盾 terminal であっても現在の state や通知へ戻しません。
- 不正 receipt・scope 不一致・未知の status 形は成功扱いしません。`phase: 'unknown'`、`receipt: null`、`reconciliationRequired: true`、`contractViolation: 'SUBMISSION_RECEIPT_INVALID'`、安全な `CONTRACT_INVALID` error にします。新 ID の自動再投稿は行いません。
- Provider の Promise rejection は `list` と同様に **reject ではなく解決**し、`state.submission.error` に正規化して載せます。未知例外は `UNAVAILABLE` と固定 safe message にし、raw message / stack / body を echo しません。
- `ACCESS_DENIED` / `SESSION_EXPIRED` / `VIEW_CHANGED` は論理投稿の `rejected` ではありません。`onSubmissionDetached` に元 scope / submissionId / reason を一度だけ渡し、旧表示・凍結本文・下書きを破棄して access（必要なら session）世代を進めます。遅着結果は破棄します。

## 照会と再送

- `resolveSubmission()` は `sending` / `pending` / `unknown` の間だけ同じ ID で照会します。同時に実行できる status 要求は 1 件で、送信 I/O 中の照会は許可します。手動照会の回数上限はありません。
- `retrySubmission()` は `unknown` のときだけ動作し、**必ず照会を先に行います**。照会結果が `unknown` の場合に限り、保存済みの同一 ID・同一 audience・同一 frozen body で明示再送します。`pending` では照会も再送もせず no-op です。照会が `committed` / `rejected` / `expired` を返した場合は再送しません。照会自体が失敗した場合も再送しません。この `unknown` は「今は保存の有無を確認できない」を意味し、未保存の証明ではありません。
- 結果照会と同一 ID の再送は、現在の `capabilities` による新規投稿可否で gate しません。投稿権限だけを失っても、サーバーが結果閲覧を許可するなら照会で回収できます。

## 自動追跡

- 自動 status 照会は **注入された scheduler がある場合だけ** 動きます。controller は暗黙の `Date.now` / `setTimeout` を持ちません。scheduler は `now()`、`setTimeout(callback, delayMs)`、`clearTimeout(handle)` を提供します。
- 自動照会は 1 論理投稿につき最大 3 回（`LIMITS.statusPollMax`）です。`retryAfterMs` と `submissionPollIntervalMs`（既定 2000 ms）の長い方を待ちます。3 回後は `autoFollowStopped: true` とし、手動の `resolveSubmission()` は制限しません。
- 標準 element はブラウザ用 scheduler を既定で注入します。ホストは `submissionScheduler` と `submissionPollIntervalMs` で差し替えられます。

## `SubmissionState` の追加フィールド

| フィールド | 意味 |
|---|---|
| `error` | 直近の submit / status 要求の正規化済み安全 error。list error とは別 |
| `checking` | status 照会中。同時照会の抑止表示用 |
| `autoFollowCount` | この論理投稿で実行した自動照会回数 |
| `autoFollowStopped` | 自動照会が上限または照合待ちで停止した |

既存フィールドの意味は変わりません。`body` は `sending` / `pending` / `unknown` の間だけ保持し、terminal、context 変更、access 無効化で破棄します。public state は引き続き全階層 frozen です。

## 世代・破棄

- list 世代（`refresh` / `setFilter`）と submission の session / access 世代を混同しません。`setFilter` と `refresh` は未解決投稿を破棄しません。
- `setContext`、`invalidate({reason:'access'})`、`destroy`、accessVersion 変更、access 系 Provider error は、未解決投稿の in-flight 要求を中断し、scheduler を解除し、`onSubmissionDetached({scope, submissionId, reason})` を一度だけ呼びます。本文は渡しません。
- 遅着応答は generation / request serial / 論理 ID で破棄します。Provider が AbortSignal を無視して解決しても、破棄後の state・DOM・イベントは復活しません。
- 外部 callback（ID 生成器、購読者、detach callback、renderer / DOM event listener）が再入して新しい投稿・context・access を開始した場合、旧操作は新しい state・request・timer に触れません。

## Element: plain composer

- 標準 composer は、Provider が両 method を実装し、`readonly` でなく、`capabilities` が受付可能な audience と正の byte 上限を返したときだけ DOM に現れます。それ以外は入力要素を DOM に残しません。
- 入力は native `<textarea>` と native radio / button です。Enter は改行、送信はボタンのみです。`Ctrl/Cmd+Enter` の送信 shortcut はありません。IME composition 中に submit する経路はありません。
- 既定 audience は `internal`（許可されていなければ許可された方）。切替時に本文を自動転記せず、audience ごとのメモリ内 draft を表示します。draft は scope / viewer / audience 単位で分離し、`localStorage` / `sessionStorage` / IndexedDB へ保存しません。
- `sending` / `pending` / `unknown` は editor・audience・送信を凍結します。`committed` は送信した draft だけを消し、`rejected` は送信 text を編集可能な draft として戻します（次の送信は新しい ID）。`expired` と照合待ちは編集を凍結します。
- action は「状態を確認」「同じコメントを再送」を状態に応じて出し、標準の結果表示を隠しません。これらは入力 form の外側の result 領域に置くため、`readonly` で入力欄を DOM から外しても、未解決投稿の「状態を確認」は残ります（再送は書込みなので `readonly` 中は非表示）。composer には `timeline-draft-state` の detail として scope / audience / hasDraft / frozen / phase だけを載せ、本文は載せません。
- element は `retryAfterMs` がある pending / unknown で手動の「状態を確認」「同じコメントを再送」を一時的に無効化し、待機時間を文言で示します。controller 自体は注入 scheduler がない場合に暗黙の clock を持たないため、headless の手動照会は利用者操作として即時実行でき、同時要求は 1 件に抑止されます。自動照会は scheduler の clock で `retryAfterMs` と最小間隔を守ります。
- `committed` になると element が `refresh()` を 1 回だけ行います。entry を直接挿入しません。refresh 失敗、`projection: 'pending'`、filter が `comment.created` を除外している場合は、保存済みであることを保ったまま別の文言で示します。
- ホストが `composer` slot に独自入力を入れた場合は標準フォームを DOM から外しますが、標準の送信結果 notice は残します。ホスト入力の送信も同じ Controller を通します。

## DOM イベント detail

`timeline-draft-state` は次の detail を持ちます（`phase` を追加）。

```ts
{ scope, audience, hasDraft, frozen, phase }
```

本文、receipt、変更値、raw error は含みません。

## 互換性

- `TimelineSubmissionUnavailableError` は、投稿 method を持たない Provider に対する `submit()` の局所的な設定エラーとして残します。通常の投稿失敗では使いません。
- T2 まで `submit` / `resolveSubmission` / `retrySubmission` はすべて `SUBMISSION_UNAVAILABLE` で reject していました。T3 では `resolveSubmission` / `retrySubmission` は未解決投稿がなければ no-op で解決し、Provider / contract 失敗も state で通知します。T1 の該当 test はこの契約へ更新しました。
- `SubmissionState` と `TimelineControllerOptions` への追加はすべて additive です。既存フィールドの削除・改名・意味変更はありません。

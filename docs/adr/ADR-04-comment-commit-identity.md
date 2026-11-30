# ADR-04 コメント確定の identity

## 状態

採用（G0、2026-11-30）。Controller の状態機械と plain composer は T3 の SDK で実装済み（TK-10）。参照永続ホスト（TK-11〜13）もT3で実装・検証済み。参照実装の受入範囲は[追跡表](../acceptance-tracking.md)を参照。

## 背景

コメント投稿は、タイムアウト・接続断・Abort の後でもサーバーに保存されている可能性がある。「失敗した」と決めつけて新しい ID で再投稿すると重複し、同じ ID の内容を変えて再送すると冪等キーが衝突する。設計書 v0.1 第 8 章は、`submissionId`、payload fingerprint、要求エラーと確定結果の分離、結果不明時の照会を求めている。

## 決定

### 論理投稿の identity

1. 1 回の送信操作で `submissionId` を 1 つ採番する。ID はホストが注入した **同期** の生成器（例: `crypto.randomUUID`）で作り、別の論理投稿で再利用しない。ライブラリ内で時刻・乱数へ暗黙依存しない。
2. `submissionId` は tenant と認証主体（actor key）に束縛する。別主体から同じ ID を照会・再送しても、保存内容や状態を開示しない。
3. payload fingerprint は、次の固定順の配列を UTF-8 で正規化したものから作る。
   `[tenantId, subject.type, subject.id, audience, body.format, normalizedText]`
   JSON のキー順や空白の見た目に依存させない。
4. 本文は改行コードを LF に統一する（CRLF / CR → LF）。正規化後の本文で空文字・空白のみを拒否する。前後の空白を勝手に削らない。`trim` 後の値で保存・上限判定・fingerprint を別々に計算しない。
5. 本文サイズは UTF-8 で 16 KiB を上限とする。上限超過は入力エラーであり、黙って切り詰めない。
6. actor と `recordedAt` はサーバーが決める。クライアントは任意名義を指定できない。

### Provider と UI の前提

7. 投稿可能な Provider は `submitComment` と `getSubmissionStatus` の両方を実装する（`CommentingTimelineProvider`）。
8. 投稿 UI は `capabilities.commentAudiences` が空でなく、現在の本文 byte 数が `maxCommentBytes` 以下で、`readonly=false` の場合だけ有効にする。ただし capabilities は UI ヒントであり、サーバーは受信時に現在の権限・audience・本文形式・サイズを再検証する。
9. 1 Controller が保持する未解決投稿は 1 件まで。`sending` / `pending` / `unknown` の間に別投稿を開始しない。送信キュー、オフライン投稿、localStorage / IndexedDB への自動保存は v0.1 に含めない。
10. 下書きは scope / viewerKey / audience 単位で分離し、内部メモから関係者向けへ切り替えても本文を自動転記しない。scope・主体変更で旧下書きを破棄する。

### 状態

11. `committed` と `rejected` は、その `submissionId` に対する不変の終端結果とする。Controller は終端を固定し、後着の `pending` / `unknown` / `editing` で退行させない。矛盾する終端結果は `SUBMISSION_TERMINAL_CONFLICT` として照合を要求する。
12. 現在の HTTP 要求への `ACCESS_DENIED`、`SESSION_EXPIRED`、通信失敗、入力の受信前拒否を、既存投稿の確定拒否（`rejected`）と混同しない。確定していない場合は要求エラーまたは `pending` / `unknown` を返す。
13. タイムアウト・接続断・Abort は保存失敗の証明ではない。まず同じ `submissionId` で `getSubmissionStatus` を呼ぶ。`unknown` なら同じ payload・同じ ID の冪等再送を許可する。新しい ID への自動置換は禁止する。
14. `pending` は `retryAfterMs` を尊重し、自動照会は最大 3 回。その後は利用者操作で再照会する。常駐 poller にしない。
15. `expired` は安全に自動再試行できない状態であり、ホストの照合に引き渡す。`reconciliationRequired` は、不正 receipt などで成功扱いできない場合にも立てる。不正結果を成功扱いせず、新 ID の自動再投稿にも進まない。
16. `destroy()` 時、または context / access の破棄時に未解決投稿を切り離す場合は、`onSubmissionDetached({scope, submissionId, reason})` を **一度だけ** 呼ぶ。本文は渡さない。destroy 完了後には呼ばない。復帰後の照会と権限確認はホストが行う。
17. filter 変更は list 世代だけを進め、元の scope の未解決投稿を追跡し続ける。scope 変更・主体変更・access 無効化では、新画面へ旧結果を反映しない。

### 永続ホスト

18. 参照ホストは `(tenant_id, actor_key, submission_id)` を主キーとし、payload fingerprint を保存する。同じキーで fingerprint が異なる要求は `IDEMPOTENCY_CONFLICT`。同じ fingerprint は現在の結果閲覧権限を確認したうえで、保存済みの terminal 結果（処理中なら `pending`）を返す。
19. コメント、Entry、冪等結果、およびホストが必要とする outbox / 通知要求は同一トランザクションで確定する。SQLite では `BEGIN IMMEDIATE`、`WAL`、`busy_timeout = 5000`、`foreign_keys = ON` を使い、scope 順序行をロックして採番する。並行要求は一意制約で 1 件へ収束させる。
20. 確定結果または使用済みキーを自動削除しない。保持期限を導入するホストは、ホスト発行の期限付きキー等により、期限後に同じ ID を初回投稿として受け付けない。結果を捨てた後に同じ ID を黙って新規実行してはならない。
21. 投稿 API / SDK は通知の送信や業務イベント・承認結果の生成を行わない。ホストはコメント確定と同一の整合性境界で、必要なら outbox / 通知要求を保存してよい（配送はホストの責務）。投稿の確定はコメントの保存であり、Draflow の run 完了や承認の正本ではない。

## 結果

- `SubmissionState` は `phase`、`audience`、`submissionId`、凍結 `body`、`receipt`、`rejection`、`retryAfterMs`、`reconciliationRequired` を持つ。
- `body` は未解決中だけ保持し、terminal・context 変更・access 無効化で破棄する。DOM イベント detail には載せない。
- `submission-status.schema.json` は 5 状態を union で表し、`committed` は receipt 必須、`rejected` は code / message 必須とする。
- `timeline_submission` は terminal 条件を CHECK 制約で表し、`timeline_entry` との複合外部キーを持つ。
- 参照ホストの DDL はテストで Node 組込 SQLite 上に実行し、redacted 行の本文残存などを拒否することを確認する。

## 代替案

- **correlationId だけで重複排除**: 1 つの処理に承認・業務確定・外部完了など複数の正当なイベントがあるため不採用。
- **失敗時に新しい submissionId で自動再送**: 保存済み投稿を重複させるため不採用。
- **クライアント生成の actor / 時刻**: サーバー権威の原則に反するため不採用。
- **trim した本文を保存**: 利用者の入力を黙って変え、fingerprint と表示を不一致にするため不採用。
- **確定結果キーの自動削除**: 期限後に同じ ID を新規実行し、二重投稿を許すため不採用。

## 公開契約への影響

`SubmissionReceipt`、`SubmissionStatus`、`TimelineProvider`、`CommentingTimelineProvider`、`TimelineControllerOptions.createSubmissionId`、`SubmissionState`、`SubmissionDetachedInfo`、`ProviderErrorCode`、`submission-status.schema.json`、`timeline_submission` に影響する。

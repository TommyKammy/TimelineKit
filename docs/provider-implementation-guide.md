# Provider 実装ガイド（T4）

業務レコードに TimelineKit を組み込むホスト開発者向けに、`TimelineProvider` のサーバー側実装で守る契約をまとめます。公開型・上限・エラー語彙の正本は [contracts.md](contracts.md)、参照実装は [examples/host](../examples/host/README.md) と [参照ホスト設計](reference-host.md)、動く縦断例は [統合ガイド](integration-guide.md) を参照してください。

本ガイドは **ホストの責務**（認証、認可、保存、確定順、通知、保持）を SDK の都合で省略しないためのチェックリストです。TimelineKit は認証・認可・可用性・監査を提供しません。

## 1. 実装するもの

```ts
interface TimelineProvider {
  list(request: TimelineListRequest): Promise<TimelinePage>;
  submitComment?(request: SubmitCommentRequest): Promise<SubmissionStatus>;
  getSubmissionStatus?(
    request: GetSubmissionStatusRequest,
  ): Promise<SubmissionStatus>;
}
```

- 閲覧だけなら `list` のみ。投稿を出すなら `submitComment` と `getSubmissionStatus` の **両方** を実装します。片方だけの Provider は posting 面として扱われません。
- Provider はブラウザと Node の両方で同じ契約です。HTTP adapter は transport 層に留め、認可・順序・冪等をサーバーで実装します。
- `AbortSignal` は I/O 中断のヒントです。中断されてもサーバー側の commit は取り消せません。Abort 後の結果は `unknown` として照会できる必要があります。

## 2. 認証と actor

- actor、tenant、閲覧可否、投稿可否、確定時刻、entry ID は **サーバーが決めます**。request body の `actor` は closed DTO の未知項目として拒否します（参照 host は 422）。`X-Actor` 等のヘッダーで主体を指定させません。
- ブラウザでは HttpOnly Cookie を transport に任せ、JS へセッショントークンを返しません。CSRF token だけをログイン応答で返し、変更系要求で要求します。
- 変更系 HTTP は **Origin の完全一致**と CSRF token の両方を要求します。GET は CSRF 不要ですが、応答は private/no-store とします。
- 既定拒否です。scope ごとに read / comment / result-view を明示し、ワイルドカードや「ログイン済みなら許可」を作りません。
- 参照 host のデモログインは loopback 専用の明示 opt-in です。本番認証（IdP、MFA、失効、レート制限、監査）の代替にしません。

## 3. 一覧と認可済み集合

- `list` は **認可条件を SQL / 検索条件へ入れた集合**に対して limit・継続判定・byte 上限を適用します。「認可前 window を読んでからクライアントで捨てる」実装は不可です。
- 内部メモの閲覧権限がない利用者へは、本文だけでなく actor、日時、件数、placeholder、非公開行だけを理由とする `nextCursor` も返しません。認可済み候補が 0 なら `nextCursor` は `null` です。
- `Capabilities.commentAudiences` / `maxCommentBytes` は UI ヒントです。投稿時の認可・上限・audience 検査を省略しません。
- 変更値も認可対象です。伏字・削除後は変更前後値、field label、summary、actor、source、occurredAt から元の秘密を除去します。
- 一覧・参照・詳細・添付・照会をそれぞれ要求時に認可します。返却済みの古い情報の完全回収は保証できません。ログアウト・利用者切替・既知の権限失効はホストがクライアントへ通知します。

## 4. 確定登録順と cursor

- 表示順は **確定登録順の降順**です。scope ごとの順序行を `BEGIN IMMEDIATE` でロックして採番し、entry・submission・outbox を同一トランザクションで確定します。単純な DB sequence の先行確保だけでは、若い番号の遅い commit が旧 watermark の内側へ現れます。
- `recordedAt` は表示用で、順序の正本ではありません。`occurredAt` は遅着・ずれがあり得るため、ページングや認可の根拠にしません。
- 初回ページで membership 上限（upper）を固定し、`position <= upper AND position < last` を降順に読みます。先読み行・byte 上限で未返却の行を cursor 境界に含めません。
- cursor はサーバー乱数参照（例: 32 byte base64url）です。内部位置・件数・主体を token に埋め込みません。署名付き base64 / JWT も、読める位置・件数を秘匿できません。
- cursor 行は `scope`、`viewer`、filter、`viewId`、`accessVersion`、`upper`、`last`、TTL を束縛します。継続応答ごとに **新しい cursor ID** を発行し、古い ID を使い回しません。不一致・期限切れは `CURSOR_EXPIRED` / `CONTRACT_INVALID` で、全件取得へ迂回しません。
- 応答 byte 上限でもページを区切り、未返却行を次のページへ残します。1 Entry の上限超過は黙って飛ばさず契約エラーにします。

## 5. `accessVersion` の意味（T4 で明確化）

`accessVersion` は **閲覧文脈の開示条件**の版です。次で変化させます。

- ACL revision の変更（read / comment / viewResults の変更）。
- 既に認可済みの projection の訂正・伏字・soft delete など、開示内容や `projectionVersion` の変化。
- それらを含む新しい一覧系列を返す場合。

次では変化させません。

- **通常の新規 event の追加**（新しい行は `viewId` / upper の変化として扱う）。
- 閲覧者に見えない内部行だけの追加・変更。
- filter の変更（filter は開示文脈ではなく一覧系列の条件）。

この区別を守らないと、投稿成功後の refresh が「権限変更」と誤認され、SDK が committed terminal や未解決投稿を破棄します。SDK 側の access 世代破棄は弱めません。host が正しい版を返す責務を持ちます。

## 6. 投稿の冪等確定

- 主キーは `(tenant, 認証主体, submissionId)`。submissionId はクライアント生成ですが、主体へ束縛します。
- 同じ ID の再送は fingerprint（tenant, subject, audience, body format, 正規化済み本文）を比較し、一致すれば保存済み terminal 結果を返します。本文・audience・scope が異なれば `IDEMPOTENCY_CONFLICT` で、上書き・追加作成をしません。
- 本文は CRLF / CR を LF へ統一し、trim しません。LF 正規化後の UTF-8 byte で上限を判定し、空白のみは拒否できます。上限判定・保存・fingerprint を別々の本文で計算しません。
- `committed` / `rejected` は不変の terminal です。後着の `pending` / `unknown` で退行させません。terminal を自動削除せず、使用済みキーを初回投稿として再利用しません。
- 既存結果の照会は **現在の結果閲覧権限**で認可します。投稿権限を失っていても `viewResults` があれば receipt を返します（C06）。
- `ACCESS_DENIED`、`SESSION_EXPIRED`、通信失敗、受信前の入力拒否は、論理投稿の `rejected` ではありません。確定していない場合は要求エラーまたは `pending` / `unknown` を返し、新しい ID へ自動で切り替えません。
- committed 後の応答喪失は `unknown` です。同じ submissionId で照会し、`unknown` のときだけ同じ payload の再送を許可します。SDK は新 ID を自動採番しません。

## 7. source event の取込と dedup

- 確定済み業務イベントの取込は **信頼済みサーバーコード専用**です。ブラウザから業務 action event を作れる HTTP ルートを追加しません。
- dedup キーは `(scope, sourceName, sourceEventId)` で、開示用 projection とは別の内部専用記録に保持します。再配送は同じ entry に収束し、新しい entry を作りません。
- `correlationId` の一致だけで dedup しません。1 つの処理に承認・業務確定・外部完了という複数の正当なイベントがあります。同じ correlation でも sourceEventId が異なれば別 entry です。
- 取込は entry と dedup を同一トランザクションで確定します。redaction 後も dedup 記録は保持し、再配送を同じ entry に収束させます。
- 描画・refresh・filter・ページ取得・再起動は業務処理を再実行しません。表示から承認や外部送信を起動する設計にしません。

## 8. 伏字・削除・存在非公開

- 伏字・soft delete は `content_state` を更新し、`projection_version` を上げます。開示用 projection から本文・変更値・秘密・内部識別子を除去し、summary / actor / source / occurredAt を開示可能な値へ置き換えます。旧内容を page・log・cache に残しません。
- 行の存在自体を開示できない場合は、`redacted` / `deleted` 行を返さず、行ごと認可集合から除外します。件数・欠番・placeholder で存在を示しません。物理削除は要求しません。
- 権限変更・伏字をクライアントへ通知する場合、`invalidate({reason:'access'})` 相当を呼ばせ、旧 DOM・下書き・未解決投稿の凍結本文を破棄します。通知しない場合でも、次の取得では認可済み集合だけを返します。

## 9. HTTP transport とエラー

- `list` は `GET /api/timeline`、投稿は `POST /api/timeline/comments`、照会は `GET /api/timeline/submissions/:id` のような固定ルートにします。未知ルートは固定エラーにし、SQL・stack・本文を返しません。
- ブラウザ用 Provider は `credentials: 'include'` で HttpOnly Cookie を browser に任せ、`Origin` を手動設定しません。Node / サービス用は Cookie と Origin を明示します。セッショントークンを DOM・JS・URL・ログへ出しません。
- `SubmissionStatus` は closed shape で検証します。未知キー、不正な `retryAfterMs`、receipt の scope / submissionId 不一致を黙って捨てたり再構築したりせず `CONTRACT_INVALID` にします。
- 別 origin への配備はホスト側の CORS / Cookie 設計対象です。参照 host は同一 origin 前提で CORS を返しません。

## 10. 適合チェックリスト

| 項目 | 確認 |
|---|---|
| actor / tenant / 時刻 / 確定可否がサーバー由来 | body の actor 偽装、`X-Actor`、capabilities 改変で拒否される |
| 内部メモの完全非開示 | 本文・actor・日時・件数・placeholder・継続が API / SQL に出ない |
| 確定登録順 | 同時刻・limit+1・byte cut・遅延 commit・時計後退で重複欠落がない |
| cursor | 改変・別 viewer / filter・期限切れ・空 / 8 KiB 超を明示拒否。内部値を読めない |
| 投稿冪等 | 同一 ID 同一 payload は 1 entry / 同一 receipt。異なる payload は conflict |
| 応答喪失 | commit 後の loss で `unknown`、同一 ID 照会で receipt、新 ID を作らない |
| 権限変更 | 投稿権限だけ失っても `viewResults` なら receipt を回収できる |
| source dedup | 再配送・並行配送・redaction 後も 1 entry。correlation だけでは dedup しない |
| accessVersion | ACL / 既存 projection の訂正・伏字で変化し、通常の新規行追加では変化しない |
| 本番境界 | デモ認証・単一 writer・保持期限・物理削除・CORS を本番保証として扱わない |

## 11. 統合例で確認していること

[統合ガイド](integration-guide.md) の実ブラウザ試験は、実ファイル SQLite・same-origin HTTP・HttpOnly Cookie・CSRF・実 DOM を通して次を確認します。

- A04: 権限失効と viewer 切替中の遅着応答で旧内部内容が復活しない。
- C04: commit 後の応答喪失で `unknown`、同一 ID 照会で元 receipt、DB 1 行。
- C06: 投稿権限だけを失っても結果閲覧が残れば receipt を回収できる。
- D09: 伏字の最新版置換と、ACL revoke による存在非公開行の消失。
- I01 / I02 / I03: Nobita / Draflow なしの ITSM 縦断、承認・業務確定・外部完了の 3 イベント区別、別 `subject.type` の再利用。

参照 host は例示実装です。本番の認証・可用性・監査・保持・バックアップはホストが設計・検証してください。

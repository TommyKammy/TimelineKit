# 参照永続ホスト設計（Node 組込 SQLite）

G0 で選定し、T3（TK-11〜TK-13）で実装した参照永続ホストの設計・実装メモです。DDL は [examples/host/schema.sql](../examples/host/schema.sql)、T3 の追加マイグレーションは [examples/host/migrations/002-t3-host.sql](../examples/host/migrations/002-t3-host.sql)、実装は [examples/host/src/index.ts](../examples/host/src/index.ts) にあります。`node:sqlite` の実ファイル DB を使い、再起動・別接続 worker を含むホスト受入テストを持ちます。

> 参照ホストは**例示用**です。認証・可用性・監査・保持・バックアップ・水平分割は本番ホストの責務であり、この実装はそれらを保証しません。T3 で実装した範囲と限界は「11. T3 実装」を参照してください。

## 1. 選定

| 項目 | 決定 |
|---|---|
| エンジン | Node.js 組込 `node:sqlite` の `DatabaseSync` |
| 選定理由 | 外部ランタイム依存 0、Node 24 以降で利用可能、参照ホスト 1 種に閉じられる |
| 想定 | 単一プロセス・単一ライターの参照実装。本番の可用性・水平分割はホストの責務 |
| 代替 | 本番ホストは Provider の背後で任意の DB / API に置き換えられる。v0.1 で複数 SQL adapter を作らない |
| G0 の検証 | `test/reference-host-schema.test.ts` が DDL を `:memory:` に実行し、テーブル・index・CHECK 制約を確認 |
| T3 の検証 | 実ファイル DB、再起動、別接続 worker、HTTP adapter、認証・CSRF、冪等、redaction、source dedup を `test/host*.test.ts` で確認 |

`node:sqlite` は同期 API です。参照ホストは要求ごとに短いトランザクションを開き、`BEGIN IMMEDIATE` で書き込みを直列化します。ライブラリ本体（core / element）は `node:sqlite` を import しません。

## 2. 接続設定

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA user_version = 1;
```

- WAL により読み取りと書き込みのブロックを抑える。
- `busy_timeout` で短時間の競合を待つ。待っても取れない場合は一時エラー（`UNAVAILABLE` / `RATE_LIMITED`）とし、無制限リトライしない。
- `foreign_keys = ON` を接続ごとに設定する（SQLite の既定は OFF）。
- 書き込みトランザクションは `BEGIN IMMEDIATE` を使う。`BEGIN DEFERRED` で後から書き込みロックへ昇格すると、競合時に失敗・再試行が必要になる。

## 3. テーブル

| テーブル | 役割 |
|---|---|
| `timeline_scope` | `(tenant, subject)` ごとの `last_position`（確定登録 watermark） |
| `timeline_entry` | 論理イベントの現行 **開示用 projection**。`(scope_key, entry_id)` が主キー、`(scope_key, position)` が一意。`source_json` は開示可能な source だけを持つ |
| `timeline_source_dedup` | **内部専用**の source dedup キー。`(scope_key, source_name, source_event_id)` が主キー、`entry_id` で entry を参照。redaction 後も保持 |
| `timeline_submission` | `(tenant, actor, submissionId)` の冪等結果。fingerprint と terminal 状態 |
| `timeline_cursor` | サーバー側 opaque cursor。viewer / scope / filter / view / access / upper / last / TTL |

`scope_key` はホストが `tenant_id`、`subject_type`、`subject_id` から衝突しない形で作る（例: U+001F 区切り）。`entry_id` は scope 内で一意であればよく、グローバル一意を要求しない。

## 4. 確定登録順の採番

登録位置は API に出さないサーバー内部の連番である。同じ scope への登録を確定順に直列化する。

```sql
BEGIN IMMEDIATE;

UPDATE timeline_scope
SET last_position = last_position + 1,
    updated_at = :now
WHERE scope_key = :scope_key
RETURNING last_position;

-- 返った position で entry を挿入する
INSERT INTO timeline_entry (..., position, ...) VALUES (..., :position, ...);

COMMIT;
```

- `BEGIN IMMEDIATE` で書き込みロックを先に取る。
- scope 行の更新が scope ごとの採番を直列化する。
- 単に DB の sequence をトランザクション開始時に確保する方式は使わない。若い番号の遅い commit が watermark の内側へ後から現れ、既読ページに未観測行が混ざるためである。
- 登録時計が後退しても `position` の順序を維持する。`recorded_at` は表示用で、順序の正本ではない。

## 5. cursor

### 形式

クライアントへ返すのは、サーバーが生成した十分な乱数（例: 32 byte）を base64url にした `cursor_id` だけである。内部位置・件数・主体情報を token に埋め込まない。署名付き base64 / JWT も、復号可能な位置や件数を秘匿できないため使わない。

`timeline_cursor` は次を保持する。

| 列 | 意味 |
|---|---|
| `cursor_id` | 乱数参照。クライアントは解釈しない |
| `scope_key` | 対象 scope |
| `viewer_key` | 閲覧文脈のキー |
| `filter_key` | 正規化済み filter（eventType を重複除去・昇順化したキー） |
| `view_id` | ページ系列 |
| `access_version` | 開示文脈の版 |
| `upper_position` | 初回取得時に固定した membership 上限 |
| `last_position` | 最後に返却した行の position |
| `expires_at` | 期限（推奨 15 分） |
| `created_at` | 発行時刻 |

### ページ取得

1. `cursor_id` で行を引き、期限・scope・viewer・filter・view・access を照合する。不一致・期限切れは `CURSOR_EXPIRED` または `CONTRACT_INVALID`。
2. 認可済み集合に対して `position <= upper_position AND position < last_position` を降順で読む。
3. 内部メモの閲覧権限を SQL の条件に含める。非公開行を読んでからクライアントで捨てる方式にしない。
4. `limit` は 1〜100 の整数。応答バイト上限でも区切り、未返却行は次ページへ残す。cursor の境界は **最後に実返却した行** だけとし、継続判定の先読み行・未返却行を含めない。
5. 継続応答では、最後に実返却した position を `last_position` に保存し、**毎回新しい乱数 `cursor_id` を発行**する。要求で受け取った `cursor_id` を `nextCursor` に戻さない。古い cursor の再要求は、副作用なしで同じページと新しい cursor を返すか、明示エラーとする。前進したことにしない。
6. 応答の `nextCursor` が要求 cursor と同じ（前進なし）場合は契約エラー（`CURSOR_REPEATED`）として追跡を止める。サーバーは同じ `cursor_id` を使い回さない。
7. `nextCursor` が `null` のときだけ終端。空ページでも `nextCursor` があれば自動追跡は最大 3 回まで。

### 件数上限と期限

- cursor 行の数と寿命はホストが制限する。参照ホストの初期値は viewer / scope あたり 1000 枚、全体 10000 枚（より小さくてよい）とし、古い行を解放する。具体値は T3 で確定してよい。
- 期限切れは「続きを取得できない」であり、全件取得へ迂回しない。UI は最新からの再読込を促す。
- cursor の内部位置から非公開行の件数を推計させない。

## 6. 投稿の冪等確定

`timeline_submission` の主キーは `(tenant_id, actor_key, submission_id)`。`actor_key` は認証済み主体からサーバーが導出し、クライアントの actor 指定を受け付けない。

### 受信手順

1. セッション、tenant / subject との対応、要求構造、受信上限を検証する。未認証の主体へキーの存在や結果を開示しない。
2. `BEGIN IMMEDIATE` で対象 scope の順序行をロックする。
3. `(tenant, actor, submissionId)` の既存行を確認する。
   - 既存 fingerprint と一致: 現在の結果閲覧権限を確認したうえで、保存済み terminal 結果を返す。投稿権限だけを失っていても、結果閲覧が許されるなら回収できる。処理中なら `pending`。
   - 既存 fingerprint と不一致: `IDEMPOTENCY_CONFLICT`。上書き・追加作成をしない。
4. 新規なら現在の投稿権限、audience、本文形式（plain のみ）を検証する。
5. 本文の改行を LF に統一する。正規化後の本文で空文字・空白のみを拒否し、UTF-8 16 KiB を検査し、同じ正規化済み本文から `[tenantId, subject.type, subject.id, audience, 'plain', normalizedText]` の固定順 fingerprint を作る。`trim` した値で保存・上限判定・fingerprint を別々に計算しない。
6. entry の position を採番し、comment entry と submission 行（`committed`）を同一トランザクションで挿入する。projection が非同期なら `projection = 'pending'` を返す。
7. commit 後に receipt を返す。並行要求は一意制約で 1 件に収束させ、競合時は既存行を読み直す。

### 結果の保持

- `committed` / `rejected` は terminal。後着の `pending` / `unknown` で上書きしない。
- `rejected` 行は `rejection_code` と `rejection_message` を非 NULL・非空で保存する。message は UTF-8 4 KiB 以下、非信頼テキストとして扱い、本文を echo しない。
- 参照ホストは確定結果・使用済みキーを自動削除しない。本文を削除しても重複防止用の最小記録を残す。
- 保持期限を導入する場合は、ホスト発行の期限付きキー等で、期限後に同じ ID を初回投稿として受け付けない。期限後は `expired` または照合要求を返す。
- 結果を捨てた後に同じ ID を黙って新規実行する実装は不適合。

### 要求エラーとの区別

現在の HTTP 要求への `ACCESS_DENIED`、`SESSION_EXPIRED`、通信失敗、受信前の入力拒否は、既存投稿の `rejected` ではない。確定していない場合は要求エラーまたは `pending` / `unknown` を返し、新しい ID で試させない。

## 7. source event の dedup

確定済みの業務イベントを取り込む場合、開示用 projection とは分離した内部専用テーブル `timeline_source_dedup` を使う。`(scope_key, source_name, source_event_id)` が主キーで、`entry_id` が `timeline_entry` を参照する。

- entry と dedup 行を同一トランザクションで挿入する。再配送は `INSERT ... ON CONFLICT DO NOTHING` の後、既存 entry を読む。
- 同じ source event を 2 件の activity にしない。
- `correlationId` の一致だけで重複排除しない。1 つの処理に承認・業務確定・外部完了という複数の正当なイベントがある。
- 再配送のたびに新しい `sourceEventId` を採番しない。
- `source_name` / `source_event_id` は内部キーであり、開示用 projection の `source_json` とは別に保持する。redaction で `source_json` を伏せても dedup 行は削除しない。監査・重複防止の内部記録は開示対象外として保持してよい。

## 8. 認可と redaction

- 一覧、投稿、結果照会、詳細、添付はそれぞれサーバーで認可する。既定拒否。
- 内部メモは閲覧権限のない利用者の SQL 結果に含めない。本文だけでなく actor、時刻、存在件数、placeholder も返さない。
- 伏字・削除は `content_state` を更新し、`projection_version` を上げる。`content_json` を NULL にし、`summary`、`actor_json`、`initiated_by_json`、`source_json`、`occurred_at` など、その行の **開示用 projection** から元の本文・変更値・秘密・内部識別子を除去するか、開示可能な値へ置き換える。旧本文や元値を projection・ログ・キャッシュに残さない。
- 元秘密の除去は開示用 projection が対象である。`timeline_source_dedup`、監査記録、重複防止用の最小記録はホスト内部に保持してよい。ただし開示 API・ログ・テレメトリへ出さない。
- ホストが権限変更・伏字を知ったら、接続中のクライアントへ access 無効化を通知し、`invalidate({reason:'access'})` 相当を呼ばせる。旧表示・下書き・凍結本文は破棄する。
- `audience` は分類であり認可結果ではない。SQL の可視条件は `audience` だけでなく、現在の主体・scope・開示条件から決める。

## 9. 空ページ・障害時の扱い

- 参照ホストは ACL を `WHERE` に入れた **認可済み集合** に `LIMIT` と継続判定を行う。認可前の window を走査して非公開行を捨てる方式にしないため、非公開行だけを理由に「空の `entries` + `nextCursor`」を生成しない。認可済み候補が 0 なら `nextCursor` は `null`。
- 走査予算超過などで正しい継続を決められない adapter は `UNAVAILABLE` を返し、cursor を前進させない。非公開行の件数・欠番を示さない。
- SDK の空ページ自動追跡（最大 3 回）は、他 adapter や同時変更との競合に対する防御であり、ホストが認可前に走査してよいという意味ではない。
- `nextCursor === null` が唯一の終端。空 `entries` + `nextCursor` は削除・権限変更との競合であり得る。自動追跡は最大 3 回、その後は明示操作。
- 取得失敗が一時的で scope / 閲覧文脈が変わっていなければ、クライアントは旧表示を `stale` として保持できる。`ACCESS_DENIED` / `SESSION_EXPIRED` / 主体変更では保持しない。

## 10. バックアップと保持

- バックアップ、restore、保持期間、投稿結果の期限、監査保管はホストが管理する。
- restore で配送をやり直す場合も、source dedup と投稿の冪等キーを維持する。
- TimelineKit の再読込で外部処理を再実行する設計にしない。

## 11. T3 実装

### 11.1 実行形態と公開 API

参照ホストは TypeScript ソース（`examples/host/src/*.ts`）として置き、ビルド成果物を要求しません。Node.js 26 の型ストリッピングで直接実行でき、Vitest からは相対 import で利用できます。`@timelinekit/*` への import は **型だけ** で、実行時の外部依存は 0（`node:*` のみ）です。`node:sqlite` は SDK の `packages/core` / `packages/element` へ漏らしません。

```ts
import {
  createReferenceTimelineHost,
  createProvider,
  createServer,
  createHttpTimelineProvider,
} from '../examples/host/src/index.ts';

const host = createReferenceTimelineHost({ databasePath: '/var/lib/app/timeline.db' });
const session = host.createSession({
  viewer: { tenantId: 'tenant_a', viewerKey: 'user_1', actor: { kind: 'user', label: 'A' } },
  access: {
    scopes: [{
      subject: { type: 'incident', id: 'INC-1' },
      read: ['participants'],
      comment: ['participants'],
      viewResults: true,
    }],
  },
});

const provider = session.provider;          // or createProvider(host, session)
const server = await createServer({ host, port: 0 });
// const httpProvider = createHttpTimelineProvider({
//   baseUrl: server.url,
//   sessionToken: session.token,
//   csrfToken: session.csrfToken,
// });
await server.close();
host.close();
```

| export | 役割 |
|---|---|
| `createReferenceTimelineHost(options)` | 同期 API のホスト。`createSession`、`updateAccess`、`createProvider`、`getSession`、`listPage`、`submitComment`、`getSubmissionStatus`、`ingestSourceEvent`、`redactEntry`、`listNotifications`、`close` |
| `createProvider(host, session)` | セッション束縛済み in-process `TimelineProvider` の別名 |
| `createReferenceHostServer(options)` / `createServer` | HTTP adapter。`port: 0` 既定、`url` / `port` / `close()` を返す |
| `createHttpTimelineProvider(options)` / `createHttpProvider` | Cookie + CSRF を付与する HTTP `TimelineProvider` |
| `HostError` / `HOST_ERROR_CODES` / `messageForCode` | 固定エラー語彙。wire に `NOT_FOUND` は無い |
| 公開型 | `HostViewer`、`HostAccess`、`HostSession`、`ReferenceHostOptions`、`ReferenceHostServerOptions`、`HostSourceEventInput` 等 |

### 11.2 接続設定とマイグレーション

`openHostDatabase` は接続ごとに `PRAGMA busy_timeout = 5000`、`foreign_keys = ON`、`journal_mode = WAL` を設定し、G0 の `schema.sql` を実行した後、明示的な T3 マイグレーションを実行します。G0 の `schema.sql` は変更せず、`timeline_acl`（SQL 認可用）と `timeline_outbox`（通知意図）を `002-t3-host.sql` で追加します。G0 の DDL テストは `schema.sql` 単体を従来どおり検証でき、ホスト側テストは `user_version = 2` を確認します。

### 11.3 認証・セッション・CSRF

- `createSession({viewer, access})` は**信頼済みサーバーコード専用**のプログラムマティックログインです。`viewer` の actor はサーバーが決め、ACL を永続化します。HTTP から任意の viewer / access を作る経路はありません。
- セッション token と CSRF token はそれぞれ 32 byte の乱数です。セッションはメモリに保持し、期限切れは `SESSION_EXPIRED` です。プロセス再起動後は再ログインが必要です（ACL・投稿結果・cursor は DB に残ります）。
- Cookie は `HttpOnly`、`SameSite=Strict`、`Path=/`、必要なら `Secure`。値は opaque token で、本文・ログ・DOM イベントへ出しません。
- 変更系 HTTP は **Origin の完全一致**と **`x-timeline-csrf` の一致**の両方を要求します。どちらか欠落・不一致は 403 です。GET は安全メソッドとして CSRF を要求しません。
- 認証は Cookie セッションだけから導出します。`X-Actor` 等のヘッダーは参照せず、payload の `actor` は closed DTO の未知項目として拒否します。既定は拒否（ACL なし）です。
- `/demo/session` は明示 opt-in のループバック専用デモログインです。固定ユーザー設定だけを使い、リクエストで access を指定させません。本番認証（MFA・パスワード管理・セッション失効・レート制限）の代替ではありません。

### 11.4 投稿の冪等確定

- 受信は closed DTO・深さ 16・要素数 10,000・禁止キー・HTTP body 128 KiB を検査します。body の raw byte は fatal UTF-8 decode で検証し、不正 byte は handler・DB 変更の前に `CONTRACT_INVALID` の 400 として拒否します。正規の U+FFFD、日本語 / emoji、chunk 境界で分割された multibyte 文字は拒否しません。先頭 BOM は従来どおり不正 JSON（422）です。本文は CRLF/CR を LF に統一し、空白のみを拒否し、UTF-8 16 KiB を上限とします。改行以外の trim・case fold・Unicode 正規化は行いません。
- fingerprint は `[tenantId, subject.type, subject.id, audience, 'plain', normalizedText]` を JSON 配列として UTF-8 化し SHA-256（hex）にした固定順です。`submissionId` は含めず、PK `(tenant_id, actor_key, submission_id)` で束縛します。
- 既存キーの照合 → 現在の結果閲覧権限 → 新規の投稿権限・現在の本文上限、の順です。現在のホスト設定が以前より厳しくても、保存済み fingerprint が一致し `viewResults` が残っていれば同じ receipt / rejected / pending を回収できます。
- 同じ ID で本文・audience・scope が異なる場合は `IDEMPOTENCY_CONFLICT`。端末・接続エラーや権限拒否は論理投稿の `rejected` に変換せず、terminal 行も書きません。committed / rejected は不変の terminal で、使用済みキーを自動削除しません。
- entry・position・submission・outbox は同一 `BEGIN IMMEDIATE` トランザクションです。失敗時の rollback はテスト専用 `faults` コンストラクタ option で注入でき、通常 HTTP から操作できません。

### 11.5 一覧・cursor・認可

- 一覧は ACL を SQL の `WHERE` に入れた認可済み集合に `LIMIT` と byte 上限を適用します。認可前 window の後段除外はしません。内部メモ閲覧不可の閲覧者には本文・actor・時刻・件数・placeholder を返さず、認可済み候補が 0 なら `nextCursor` は `null` です。
- 登録位置は scope 行の `last_position` を `BEGIN IMMEDIATE` 内で採番します。`recordedAt` は表示用で、順序は位置です。初回ページで membership upper bound を固定し、後から登録された行・遅い commit・時計後退は旧系列へ混入しません。
- cursor は 32 byte 乱数（base64url 43 文字）のサーバー参照で、内部位置・件数・主体を埋め込みません。`viewer_key`・`scope_key`・`filter_key`・`view_id`・`access_version`・`upper_position`・`last_position`・`expires_at` を束縛します。TTL は既定 15 分で、**初回取得から数えた cursor 系列の期限**です。継続で発行する cursor も受け取った cursor の `expires_at` を継承し、loadMore の繰り返しで延長されません。新しい初回ページは独立した 15 分の系列を開始します。viewer/scope あたり 1000 枚、全体 10000 枚（option で小さく注入可能）の件数制限と旧 cursor の消費は変わりません。期限切れ・不一致は `CURSOR_EXPIRED`、access 変更は `VIEW_CHANGED` で、全件取得へ迂回しません。
- 継続応答は毎回新しい cursor を発行し、旧 cursor を消費します。境界は最後に実返却した行だけです。lookahead 行・byte 上限で未返却の行は次ページへ残します。page は既定 1 MiB、entry は 64 KiB、limit は 100 以下です。
- `accessVersion` は「開示条件が変わったか」だけを表し、ページ membership の件数カウンタではありません。閲覧者・scope・ACL revision・ACL permission mask・`position <= upper` の認可済み行のうち `projection_version > 1` の `(entryId, projectionVersion)` を entryId 昇順で digest した値から決まります。新規登録行は `projection_version = 1` で寄与しないため、fresh refresh で `upper` と `viewId` が変わっても `accessVersion` は安定し、SDK Controller は保存済み terminal / receipt を破棄しません。ACL 変更、またはその閲覧者に見える行の redaction / soft delete では変化し、旧 cursor は `VIEW_CHANGED` になります。見えない内部行の追加・変更では変化しません。cursor は `upper_position` を別途束縛し、`upper` より上の行は digest から除外します。
- ACL の全失効は行を物理削除せず、全 permission flag を 0 にした deny tombstone として保持し、`revision` を単調に進めます。同じ scope を減権して再付与しても revision は 1 に戻らず、プロセス再起動後も戻りません。これにより失効前の cursor / `accessVersion` は再付与で復活しません。旧版が ACL 行を削除して revision 1 で再作成した既存 DB との互換のため、新しい accessVersion は `av3_` namespace を使い、旧 `av2_` cursor は `VIEW_CHANGED` として無効化されます。同じ grant の再適用は revision を進めません（通常 append の AV 安定を維持）。参照ホストは entry の物理削除を提供しません。物理削除を追加するホストは、version 1 行の削除も検知できる tombstone / 単調 revision を別に持つ必要があります。
- list / status は業務アクション・外部送信・entry ID の再発行を行いません。cursor 行の作成・清掃だけが書き込みです。

### 11.6 source event dedup と redaction

- `ingestSourceEvent` は信頼済みホストコード専用です。`(scope_key, source_name, source_event_id)` を内部専用 `timeline_source_dedup` に保持し、entry と同一トランザクションで登録します。再配送は同じ entry を返し、`correlationId` だけでは重複排除しません。同じ correlation の承認・業務確定・外部完了は別 `sourceEventId` として別 entry になります。
- entry ID は scope / source / sourceEventId から決定的に作ります。再配送で新しい ID を採番しません。内部キーは開示 projection に含めません（`source` は開示可能な name だけ）。
- `redactEntry({scope, entryId, mode})` は `content_json` を NULL にし、summary / actor / initiatedBy / source / occurredAt を固定の開示可能値へ置換し、`projection_version` を上げます。元本文・変更値・秘密・内部識別子を page / log / cache に残しません。`timeline_source_dedup` は削除せず、redaction 後の再配送も同じ entry に収束します。
- redaction / soft delete / ACL 変更は同一トランザクションで `timeline_outbox` に通知意図を記録します。参照ホストは配信 worker を持たず、`listNotifications` で内部記録を読めます（本文は含みません）。

### 11.7 HTTP adapter とログ

- v0.4開発版の `GET /api/timeline/summary` と `GET /api/v2/timeline/summary` は、認証済みの同一オリジンから `tenantId`、`subjectType`、`subjectId`、`periodHours`（24または168）を受け取る。読み取りトランザクション内で閲覧権限、アクセス世代、集計、先頭行を決定する。クライアントは `newer: true, summary: true` で有効化する。[期間と返信の扱い、再認可と失権時の処理](measurements/v0.4-m3.md)を参照。
- v0.4開発版で追加した `GET /api/timeline/newer` と `GET /api/v2/timeline/conversation-newer` は[後続履歴の取得契約](measurements/v0.4-m2.md)に従う。HTTPクライアントはホストの対応を確認後、`newer: true` で有効化する。
- ルートは `GET /api/timeline`、`POST /api/timeline/comments`、`GET /api/timeline/submissions/:id`、opt-in `POST /demo/session` です。`port: 0` でテスト所有のポートに bind し、`close()` は keep-alive 接続も閉じます。DSH GUI（56022）は使用しません。
- Node の HTTP parser が受理しても WHATWG URL として解釈できない request-target（例: `GET http://[ HTTP/1.1`）は、認証・route の前に固定 `CONTRACT_INVALID` の 400 で拒否します。parse 失敗を request handler の外へ投げないため、同一 server は後続の正常要求を処理し続けます。応答・ログに raw target や stack は含めず、ログの `path` は `<invalid-target>` です。
- POST / demo login の raw body が不正 UTF-8 の場合も、decode 失敗を handler・DB 変更の前に固定 `CONTRACT_INVALID` の 400 にします。`Buffer#toString('utf8')` の U+FFFD 置換で投稿を成立させません。BOM は decode で除去せず、従来どおり JSON parse の 422 に残します。
- 応答は `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`。エラーは固定 `{error:{code,message}}` で、SQL・stack・本文を返しません。
- ログは `method` / `path` / `status` / `durationMs` / `code` だけです。本文・Cookie・CSRF token・raw error stack を記録しません。
- `createHttpTimelineProvider` は transport 層です。Node / サービス側では `sessionToken` を渡して Cookie と Origin を明示し、ブラウザでは `sessionToken` を省略して `credentials: 'include'` により HttpOnly Cookie を browser に任せ、`csrfToken` だけを渡します。ブラウザ用 import は `src/http-provider.ts` に限定し、`src/index.ts`（`node:sqlite` / `node:http`）を bundle しません。HTTP status / error code は `TimelineProviderError` へ写像し、未知の失敗は `UNAVAILABLE` の固定 message です。
- 応答本文は `ReadableStream` の reader で **実 stream の生 byte** を計数します。成功する list / submit / status は 1 MiB、HTTP error body は 4 KiB の上限で、`Content-Length` は信頼しません。上限を超える最初の chunk で `reader.cancel()` を best-effort で呼び、全文読み切り・JSON parse より前に `CONTRACT_INVALID` にします（error body は安全な HTTP status fallback）。cancel の promise は待たないため、cancel が解決しない stream でも呼び出しは停止します。UTF-8 はストリーミング `TextDecoder` で chunk 分割を復元し、不正 UTF-8 は黙って byte を捨てず `CONTRACT_INVALID` にします。abort は `AbortError`、その他の transport 途絶は `UNAVAILABLE` です。
- 読み取り loop は 1 つの pending-read 中断スロットだけを使い、chunk ごとに同一の未解決 abort promise へ `Promise.race` reaction を追加しません。tiny chunk が多数あっても中断反応の保持量は chunk 数に比例せず、abort 時は待機中の read を即座に中断して cancel を fire-and-forget します。
- `SubmissionStatus` 応答は transport で再構築せず、closed shape（`receipt` / `receipt.scope` / `receipt.scope.subject` を含む）を検証して不正なら `CONTRACT_INVALID` にします。未知キーや不正な `retryAfterMs` を黙って捨てません。Page JSON は SDK validator に判定させるためそのまま返します。

### 11.8 テスト証跡

`test/host*.test.ts`（実ファイル DB、別接続 worker、Node 直接起動を含む）:

| ファイル | 主な受入 |
|---|---|
| `test/host-paging.test.ts` | A01/A02/A07、D01/D04/D05、SQL ACL、内部メモ非開示、cursor 束縛・TTL・cap、byte cut、watermark、clock 後退、accessVersion |
| `test/host-submission.test.ts` | C02/C03/C04/C06/C07/C08、fingerprint、LF/16 KiB/blank/closed DTO、actor 偽装、rollback、terminal rejected、再起動回収、旧 limit 回収 |
| `test/host-events.test.ts` | D06/D09、source dedup、correlation 区別、redaction / soft delete、開示 projection 消去、通知 |
| `test/host-http.test.ts` | Cookie/CSRF/Origin、actor ヘッダー無視、tenant/scope 分離、HTTP provider、応答喪失、sanitized log、port close |
| `test/host-http-provider.test.ts` | closed な SubmissionStatus（unknown/receipt/scope/retryAfter）、Node Cookie モード、browser `credentials:'include'` モード、server entry 非依存 |
| `test/host-http-limits.test.ts` | 成功 1 MiB / error 4 KiB の境界、stream の cancel、Content-Length 偽装・未指定、UTF-8 chunk 分割と不正 UTF-8、abort / transport 途絶、実 HTTP 大 body |
| `test/host-concurrency.test.ts` | 別接続 worker の並行 same/different payload、遅い commit、並行 source dedup |
| `test/host-access-version.test.ts` | 新規 v1 行の追加で `accessVersion` が安定、viewId は更新、authorized redaction / ACL 変更では変化、旧 cursor の固定 upper、core Controller + 実 host Provider で committed receipt が fresh refresh 後も保持 |
| `test/host-review-regressions.test.ts` | 全失効→減権再付与で旧 cursor / `accessVersion` が復活しないこと、deny tombstone の revision 単調性、旧 `av2_` cursor の無効化、Controller が旧 internal entry を保持しないこと、parser 受理済み不正 request-target が 4xx で同一 server を停止させないこと |
| `test/host-review-secondary.test.ts` | H3: tiny chunk で abort race reaction が蓄積しないこと、pending read の abort / never-settling cancel / 1 MiB・4 KiB・UTF-8 制約、H4: raw 不正 UTF-8 の 400・DB 変更 0・U+FFFD / 日本語 / emoji / TCP 分割の受理・BOM 422、H5: 初回 15 分期限の継承と継続による延長不可・新規系列の独立 TTL |
| `test/host-source.test.ts` | 実行時 import 境界、browser-safe な http-provider、schema/migration、SDK への `node:*` 非混入、Node 型ストリッピング直接起動 + 実 HTTP |
| `test/reference-host-schema.test.ts` | G0 DDL の互換性（変更なし） |

実行:

```sh
pnpm vitest run test/host*.test.ts test/reference-host-schema.test.ts
pnpm exec tsc -p examples/host/tsconfig.json
pnpm verify
```

### 11.9 既知の限界（本番前）

- 認証は trusted programmatic login とデモログインだけです。実 IdP、MFA、セッション失効・ローテーション、レート制限、監査ログ、アカウント管理は未実装です。
- 単一プロセス・単一ライター前提です。水平分割、複数 writer、フェイルオーバー、バックアップ / restore 手順は保証しません。
- cursor 清掃は機会ベースです。常駐ジョブ、保持期限、投稿結果の expiry はありません（使用済みキーは無期限に保持）。
- 通知は outbox 記録だけで、配信 worker・push・購読者への即時無効化通知はありません。ホストが `listNotifications` / accessVersion を基に実装します。
- redaction は行単位の全消去です。項目単位の部分マスクや「存在も非公開」の行削除はモデル化していません。削除は物理削除ではなく `deleted` projection です。
- source event の HTTP 取込ルートはありません（trusted host code のみ）。HTTP は TLS 終端を要求せず、`Secure` Cookie は明示 option です。
- ブラウザ統合は同一 origin 前提です（SameSite=Strict Cookie + Origin 完全一致）。参照ホストは CORS ヘッダーを返さず、別 origin への配備はホスト側の設計対象です。
- `accessVersion` は内容変更の検知用であり、権限の証明ではありません。クライアントの改変・古い capability を信頼しません。

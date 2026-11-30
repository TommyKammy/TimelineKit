# 参照永続ホスト設計（Node 組込 SQLite）

G0 で選定した参照ホストの設計です。**G0 では DDL と設計だけを置き、サーバー・認証・HTTP adapter は T3 で実装します。** DDL は [examples/host/schema.sql](../examples/host/schema.sql) にあり、Node 組込 SQLite 上で実行するテストを持ちます。

## 1. 選定

| 項目 | 決定 |
|---|---|
| エンジン | Node.js 組込 `node:sqlite` の `DatabaseSync` |
| 選定理由 | 外部ランタイム依存 0、Node 24 以降で利用可能、参照ホスト 1 種に閉じられる |
| 想定 | 単一プロセス・単一ライターの参照実装。本番の可用性・水平分割はホストの責務 |
| 代替 | 本番ホストは Provider の背後で任意の DB / API に置き換えられる。v0.1 で複数 SQL adapter を作らない |
| G0 の検証 | `test/reference-host-schema.test.ts` が DDL を `:memory:` に実行し、テーブル・index・CHECK 制約を確認 |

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

## 11. G0 で作らないもの

- HTTP サーバー、認証・認可の実装、cookie / CSRF の具体処理
- `TimelineProvider` の実装、`node:sqlite` の repository クラス
- cursor の清掃ジョブ、保持期限ジョブ
- 複数 DB の adapter 抽象化

これらは T3 の TK-11〜TK-13 で、この DDL と設計を基準に実装します。G0 の DDL テストは構文・制約・選定の妥当性だけを確認するもので、永続性・認可・障害復旧の受入ではありません。

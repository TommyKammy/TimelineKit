# 統合ガイド（T4 実 HTTP / 実 SQLite / 実ブラウザ）

自作ツールのタスク詳細に「最近の変更」を組み込む場合は、[タスクペインへの組み込みガイド](embedding-guide.md) に、タブ切替、キーボードフォーカス、閲覧者変更、切戻しの確認手順をまとめています。

T4 の統合例 `apps/integration` は、TimelineKit の element と plain composer を、参照永続ホスト（Node 組込 SQLite）へ **同一 origin の実 HTTP** で接続する縦断例です。Nobita と Draflow は使用しません。ITSM インシデントの担当者画面・利用者ポータル相当と、第 2 の `subject.type`（購買申請）を同じ core / element で表示します。

この例は参照実装です。本番の認証・認可・可用性・監査・保持を提供しません。契約の正本は [contracts.md](contracts.md)、ホスト実装の指針は [Provider 実装ガイド](provider-implementation-guide.md)、参照ホストの設計と限界は [reference-host.md](reference-host.md) を参照してください。

## 1. 実行

```sh
# 開発用（既定は TMPDIR 配下の使い捨て DB）
pnpm demo:integration
#  http://127.0.0.1:4183/apps/integration/?env=dev

# 明示 DB を使う（絶対パス。終了時に削除しません）
node apps/integration/server.ts --db /absolute/path/integration.db

# 3 engine の統合試験（webServer を自動起動・終了）
pnpm test:integration

# 型検査 + 統合試験
pnpm verify:integration
```

- ページ port は `127.0.0.1:4183`（strict）。既存 DSH GUI（56022）と T2 の browser 試験 port（4173）は使用しません。
- `pnpm demo:integration` と `pnpm test:integration` は同時に実行できません（4183 の二重起動を拒否）。
- backend の参照 host はすべて port 0、control server も port 0 です。test では各 test が専用環境を作ります。
- 結束した state file は `TMPDIR/timelinekit-integration-playwright-state.json`（test）または `--state-file` の指定先に 0600 で書かれます。実プロセスが所有していない state file は上書きしません。

## 2. 構成

```text
browser (127.0.0.1:4183)
  └─ Vite dev server / apps/integration
       ├─ /apps/integration/**       page + host UI
       ├─ /packages/**               element / core source (test only)
       └─ /env/<id>/...              same-origin bridge
            ├─ /api/timeline*        reference host HTTP (port 0)
            ├─ /demo/session         explicit loopback demo login
            └─ /events               host SSE notification (access-changed)
control (127.0.0.1:port 0, bearer token)
  └─ test/dev only: env lifecycle, fault injection, ACL, trusted ingest, redact
```

- browser は `examples/host/src/http-provider.ts` を直接 import します。Node server を含む `examples/host/src/index.ts` は browser bundle に含めません。
- `createTimeline` は標準 view を mount し、`submissionPollIntervalMs` は試験の決定性のため 60 秒にしています。手動の同一 ID 照会は常に利用できます。
- role 切替は再ログイン後に標準 view を作り直します。record 切替は `controller.setContext` で同じ mount を使い続けます。
- 権限失効は host の SSE 通知で `invalidate({reason:'access'})` を呼び、旧 DOM・下書き・未解決投稿を破棄してから再取得します。
- HttpOnly セッション Cookie は page script から読み書きしません。ログイン JSON から CSRF token だけをメモリに保持します。

## 3. デモ利用者とデータ

| role | actor | incident | purchase |
|---|---|---|---|
| agent | 担当者A | participants + internal、投稿可 | participants + internal、投稿可 |
| requester | 利用者B | participants のみ、投稿可 | participants のみ、投稿可 |

- tenant は `tenant_itsm_demo`。record は `incident/INC-1001` と `purchase/PR-2001`。
- seed は確定登録順に、レコード登録、項目変更、関係者コメント、内部メモ（担当者のみ）を持ちます。内部メモには role 非開示を検証するための固定マーカーが入っています。
- 関係者向けコメントは「このレコードを閲覧できる関係者に表示される」もので、メールや外部通知ではありません。画面にもその旨を明示しています。
- demo login はループバック限定・固定ユーザー・明示 opt-in です。アクセス指定は受け付けません（未知項目は 422）。本番認証の代替ではありません。

## 4. trusted control（test/dev server 内だけ）

通常の host HTTP には unsafe な追加ルートを作りません。control は別 port・別 token で、browser からは到達できません。test fixture と手動検証だけが使います。

| action | 用途 |
|---|---|
| `ingest-business-trio` | 信頼済み source event 取込（承認 / 業務確定 / 外部完了、同一 correlationId・別 sourceEventId） |
| `redact-entry` | 指定 entry の redaction / soft delete |
| `set-access` | role / record の read / comment / viewResults 更新。`notify:false` で SSE を抑止 |
| `delay-next-list` | 次の一覧応答を遅延（A04 の遅着検証） |
| `delay-next-login` | 次の demo login 応答を遅延（login 競合検証） |
| `arm-drop-response` | 次の投稿 commit の HTTP 応答を喪失（C04 / C06） |
| `restart` | 同じ DB で参照 host を再起動（再起動後に業務処理を再実行しない検証） |

環境の作成・照会・削除は `POST /environments`、`GET /environments/:id`、`DELETE /environments/:id` です。すべて `Authorization: Bearer <state.controlToken>` を要求します。state file は 0600 で、テスト fixture だけが読みます。

### 応答喪失の作り方

参照 host は commit 後に `dropResponseAfterCommitOnce` fault を持ちますが、**header 前の socket reset は Chromium の network stack が replayable な POST として内部再送**することがあります。すると 2 回目の要求が正常応答し、SDK が committed と誤認します。

この統合例では、bridge が参照 host の commit 応答を受け取った後に **status 行と content-length だけ送り、body を途中で切って socket を閉じます**。ブラウザは response を受信済みのため再送せず、`response.text()` が失敗して Provider は `UNAVAILABLE` → SDK は `unknown` になります。DB には 1 行だけ保存され、同一 submissionId の照会で元 receipt を回収できます。

## 5. 統合試験

`playwright.integration.config.ts` は Chromium / Firefox / WebKit を実行し、webServer を自動起動・終了します。各 test は fixture が control 経由で専用環境を作り、実 SQLite の絶対 path、DB 行、HTTP 応答、DOM を検査し、終了時に DB と環境ディレクトリの消滅まで検証します。

| spec | 主な受入 |
|---|---|
| `authorization-a04.spec.ts` | A04: 一覧遅延中の権限失効で旧 DOM・下書き・遅着応答が復活しない。viewer 切替中の旧応答。遅延 login 中の sign-out。login 連打の直列化 |
| `submission-c04-c06.spec.ts` | C04: commit 後応答喪失 → `unknown` → 同一 ID 照会で元 receipt、POST 1 回、DB 1 行。C06: 投稿権限だけ失っても result view で receipt 回収 |
| `redaction-d09.spec.ts` | D09: 伏字の最新版置換（projectionVersion 増加、content 消去）、ACL revoke による存在非公開行の SQL 除外、物理削除しないこと |
| `itsm-i01.spec.ts` | I01: Nobita / Draflow なしの閲覧・plain 投稿、server actor、内部メモ非開示、外部 asset なし |
| `business-i02.spec.ts` | I02: 同一 correlation の承認 / 業務確定 / 外部完了が別 entry、再配送 dedup、描画・filter・再起動で再実行しない |
| `purchase-i03.spec.ts` | I03: 第 2 の `subject.type`、同じ mount / composer / 認可モデル |
| `security.spec.ts` | HttpOnly / CSRF、actor 偽装拒否、tenant 分離、browser から業務 event を捏造できないこと、control token |
| `visual.spec.ts` | light / dark / 320px と agent / requester / purchase の screenshot（Chromium のみ） |
| `independent.spec.ts` | 独立担当が所有する追加の敵対・縦断試験（実装担当は編集しない） |
| `server-ownership.test.ts` | 同一 state file の二重起動拒否、所有 state file / temp root だけの cleanup（Vitest） |

screenshot は `test/integration/screenshots/` に残ります。読み上げ実機、本物の IME、Safari 実機の入力は未検証です。スクリーンショットは Chromium のみです。

### 実行結果（2026-11-30、この作業時点）

- `pnpm verify:integration`: 統合型検査成功、Playwright 3 engine で 75 tests（73 passed / 2 skipped）。skip は Firefox / WebKit の screenshot 2 件だけです。
- Chromium 25 tests（A04 4、C04/C06 2、D09 1、I01 1、I02 1、I03 1、security 4、visual 1、smoke 2、独立担当の independent 8）が pass。Firefox / WebKit も screenshot 以外は pass。
- 外部レビュー修正 `02d505b` 後の管理者再実行で、`pnpm verify`: build / typecheck / Vitest **512 tests（36 files）** / Node smoke / package boundary 成功。host suite は **162 tests（15 files）**、host tsconfig も成功。Node 24.22.2でも全512 testsが成功（Node 26.13.0とは別実行）。レビュー環境24.22.3そのものの再実行ではありません。
- `pnpm test:browser`: 既存 T2/T3 suite 249 tests（247 passed / 2 skipped、skip は screenshot の非 Chromium）。
- 実行後の 4183 は解放済みで、常駐する test server はありません。

## 6. 資源と後始末

- test 環境: `${TMPDIR}/timelinekit-integration-<random>/env-<id>/timeline.db`。fixture が `DELETE /environments/:id` を呼び、レスポンスの `removed: true` / `directoryExists: false`、DB path とディレクトリの `existsSync === false` を検証します。
- 開発用（`--db` なし）: `${TMPDIR}/timelinekit-integration-<random>`。SIGINT / SIGTERM で、realpath が OS temp root 配下かつ専用 prefix であることを確認してから削除します。
- `--db /absolute/path` 指定時: そのファイルを使い、プロセス終了時に削除しません。
- control server / 各 host server は `close()` で keep-alive 接続も閉じます。state file は自分の pid のものだけを削除します。

## 7. 既知の限界

- 認証: デモログインと trusted programmatic login だけです。実 IdP、MFA、失効・ローテーション、レート制限、監査は未実装です。
- 配置: 同一 origin 前提です（SameSite=Strict Cookie + Origin 完全一致）。CORS は追加せず、別 origin 配備はホスト設計の対象外です。
- 保持: 投稿結果は無期限です。`expired` / 照合要求の期限方式は未実装です（C08 は無期限保持方式で部分合格）。
- 削除: 物理削除ではなく `redacted` / `deleted` の soft delete と ACL による存在非開示です。行単位の部分マスクはありません。
- 通知: SSE はこの統合例の host 通知です。参照 host 自体は outbox 記録だけで、配信 worker を持ちません。
- 負荷: 単一プロセス・単一 writer の参照実装です。水平分割、フェイルオーバー、バックアップ / restore は保証しません。
- 端末・支援技術: 読み上げ実機、本物の IME、Safari 実機、WCAG 全体への適合は検証していません。IME は composition の DOM 模擬までです（T3 の browser 試験）。
- bundle サイズ・tarball consumer・3 browser の対象版は T4 の配布担当の範囲です。本ガイドは統合例の実行と受入だけを扱います。

## 8. 手動確認の例

```sh
pnpm demo:integration
# ブラウザで http://127.0.0.1:4183/apps/integration/?env=dev
# 「担当者Aとしてサインイン（デモ）」→ 内部メモと関係者コメントを確認
# レコードを購買申請へ切替 → 同じ composer / 履歴で表示
# 「表示を終了」→ 利用者Bでサインイン → 内部メモが無いことを確認
```

control を使う手動検証は、state file の `controlUrl` / `controlToken` を読んで行います。token を browser へ渡したり、URL に載せたりしないでください。

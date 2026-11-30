# 参照永続ホスト（T3 実装）

Node.js 組込 `node:sqlite`（`DatabaseSync`）だけで動く、TimelineKit の参照永続ホストです。外部ランタイム依存は 0 で、`examples/host/src` の TypeScript を Node 26 の型ストリッピングで直接実行できます。

- 実装: [src/index.ts](src/index.ts)（公開 export）
- DDL: [schema.sql](schema.sql)（G0 から変更なし）
- T3 追加マイグレーション: [migrations/002-t3-host.sql](migrations/002-t3-host.sql)
- 設計・受入・限界: [../../docs/reference-host.md](../../docs/reference-host.md)
- 契約: [../../docs/contracts.md](../../docs/contracts.md)

## 使い方

```ts
import {
  createReferenceTimelineHost,
  createHttpTimelineProvider,
  createServer,
} from './examples/host/src/index.ts';

const host = createReferenceTimelineHost({
  databasePath: '/var/lib/app/timeline.db',
});

// 信頼済みサーバーコードでのログイン。HTTP から任意の actor / access は作れません。
const session = host.createSession({
  viewer: {
    tenantId: 'tenant_a',
    viewerKey: 'user_1',
    actor: { kind: 'user', id: 'user_1', label: '担当者A' },
  },
  access: {
    scopes: [
      {
        subject: { type: 'incident', id: 'INC-1' },
        read: ['participants'],
        comment: ['participants'],
        viewResults: true,
      },
    ],
  },
});

// in-process Provider（SDK の createTimelineController / createTimeline へ渡す）
const provider = session.provider;

// または HTTP adapter
const server = await createServer({ host, port: 0 });
const httpProvider = createHttpTimelineProvider({
  baseUrl: server.url,
  sessionToken: session.token,
  csrfToken: session.csrfToken,
});

const scope = {
  tenantId: 'tenant_a',
  subject: { type: 'incident', id: 'INC-1' },
};
await httpProvider.submitComment({
  scope,
  submissionId: crypto.randomUUID(),
  audience: 'participants',
  body: { format: 'plain', text: '対応を開始しました。' },
  signal: new AbortController().signal,
});

await server.close();
host.close();
```

### 公開 API

| export | 内容 |
|---|---|
| `createReferenceTimelineHost(options)` | 同期ホスト。`createSession` / `updateAccess` / `createProvider` / `getSession` / `listPage` / `submitComment` / `getSubmissionStatus` / `ingestSourceEvent` / `redactEntry` / `listNotifications` / `close` |
| `createProvider(host, session)` | セッション束縛済み in-process `TimelineProvider` |
| `createReferenceHostServer(options)` / `createServer` | HTTP server。`port: 0` 既定、`url` / `port` / `close()` |
| `createHttpTimelineProvider(options)` / `createHttpProvider` | Cookie + CSRF 付き HTTP `TimelineProvider` |
| `HostError` / `HOST_ERROR_CODES` | 固定エラー語彙（wire に `NOT_FOUND` はありません） |
| 型 | `HostViewer`、`HostAccess`、`HostSession`、`ReferenceHostOptions`、`HostSourceEventInput` 等 |

### HTTP ルート

- `GET /api/timeline?tenantId=...&subjectType=...&subjectId=...&limit=...&cursor=...&eventType=...`
- `POST /api/timeline/comments`（`scope` / `submissionId` / `audience` / `body` の closed DTO）
- `GET /api/timeline/submissions/:submissionId?...`
- `POST /demo/session`（明示 opt-in、loopback のみ、固定ユーザーのデモログイン）

変更系は Cookie セッション + `Origin` 完全一致 + `x-timeline-csrf` を要求します。`X-Actor` 等のヘッダーは認証に使いません。payload の `actor` / 過剰属性は拒否します。

## ブラウザからの利用

ブラウザでは **`src/http-provider.ts` だけ** を import してください。`src/index.ts` は `node:sqlite` / `node:http` を含むサーバー側エントリです。

```ts
import { createHttpTimelineProvider } from './examples/host/src/http-provider.ts';

const provider = createHttpTimelineProvider({
  baseUrl: location.origin,
  csrfToken: hostCsrfToken, // ログイン応答または同一 origin のページから取得
  // sessionToken は指定しない: browser が HttpOnly Cookie を
  // credentials:'include' で送信し、Origin も browser が設定する
});
```

`sessionToken` を渡すのは Node / サービス側クライアントだけです。その場合だけ Cookie と Origin を明示送信します。ブラウザ用の例は [browser-client.ts](browser-client.ts) にあります。

参照ホストのブラウザ統合は **同一 origin** を前提にしています（SameSite=Strict Cookie + Origin 完全一致）。別 origin に置く場合は、ホスト側で CORS と Cookie 属性を設計してください。参照ホストは CORS ヘッダーを返しません。

## テスト

```sh
# ホスト受入（実ファイル DB、再起動、別接続 worker、HTTP、Node 直接起動）
pnpm vitest run test/host*.test.ts test/reference-host-schema.test.ts

# examples/host の型検査（browser-client.ts を含む）
pnpm exec tsc -p examples/host/tsconfig.json

# 既存 DDL テストを含む全体
pnpm verify
```

`test/host*.test.ts` は A01/A02/A07、C02/C03/C04/C06/C07/C08、D01〜D06、D09 など、ホスト側で確認できる受入を実 DB で検証します。並行性は `worker_threads` の別々の SQLite 接続で確認し、同一同期接続の `Promise.all` を並行証拠にしません。

## セキュリティと限界

- **参照実装です。** 本番の認証基盤、MFA、セッション失効、レート制限、監査、バックアップ、保持期限、水平分割は提供しません。
- セッションはメモリ内です。再起動後は再ログインが必要です（ACL・entry・submission・cursor は DB に残ります）。
- 単一プロセス・単一ライター前提です。複数 writer / 水平分割はホストの責務です。
- 通知は `timeline_outbox` への同一トランザクション記録までです。配送 worker や push はありません。
- redaction は行単位の全消去です。項目単位の部分マスクや「存在も非公開」の行削除は未実装です。
- source event の HTTP 取込ルートはありません。信頼済みホストコードから `ingestSourceEvent` を呼びます。
- `demoLogin` はデモ専用で、本番認証の保証ではありません。
- HTTP は TLS 終端を行いません。HTTPS 配備時は `cookieSecure: true` を指定してください。

## G0 DDL との関係

`test/reference-host-schema.test.ts` は G0 の [schema.sql](schema.sql) をそのまま実行し、テーブル・index・CHECK 制約を確認します。T3 の `timeline_acl` と `timeline_outbox` は [migrations/002-t3-host.sql](migrations/002-t3-host.sql) で追加し、`user_version` を 2 にします。既存 DB はホスト起動時にこのマイグレーションが適用されます（参照ホストは新規 DB を前提にした最小実装です）。

# Memory Provider example（T1 デモ専用）

`@timelinekit/core/controller` の `TimelineProvider` を、プロセス内メモリだけで満たす読み取り専用の例です。`createTimelineController` と組み合わせたヘッドレス閲覧の動作確認に使います。

```ts
import { createTimelineController } from '@timelinekit/core/controller';
import { createMemoryTimelineProvider } from './memory-provider/index.js';

const provider = createMemoryTimelineProvider({
  entries: authorizedProjection, // 呼び出し側が認可済みで用意した TimelineEntry[]
});

const controller = createTimelineController({
  provider,
  context: { scope, viewerKey: hostSessionKey },
  createSubmissionId: hostCreateSubmissionId,
});

await controller.refresh();
```

## 保証しないこと

- **永続性はありません。** プロセス終了・再起動で内容は消えます。
- **認可はありません。** 渡された `entries` を `viewerKey` で絞り込みません。viewer ごとの ACL はホストの DB / API の責務です。
- **cursor はセキュリティ機構ではありません。** メモリ内の offset 参照で、束縛・TTL・改ざん検知・scan 予算を持ちません。本番ではサーバー側の乱数参照 cursor を使ってください。
- **投稿は提供しません。** `list` だけを実装し、`submitComment` / `getSubmissionStatus` を持ちません。T3 の永続参照ホストに置き換えてください。
- メモリ Provider と UI の試験で、権限分離・原子的確定・障害復旧の受入を完了したことにはなりません。

設計上の責務分担は [docs/contracts.md](../../docs/contracts.md)、受入の扱いは [docs/acceptance-tracking.md](../../docs/acceptance-tracking.md) を参照してください。

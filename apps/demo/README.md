# TimelineKit デモ（T2）

`apps/demo` は T2 の薄い閲覧デモです。合成データのインシデント1件を、`<timeline-kit>` と `createTimeline` の両方で表示します。永続性・認可を提供するホストではありません。

## 起動

リポジトリ root で Vite を起動し、`/apps/demo/index.html` を開きます。

```sh
pnpm exec vite --config test/browser/vite.config.ts
# http://127.0.0.1:4173/apps/demo/index.html
```

テスト用サーバーは `pnpm test:browser` が起動・終了します。既存の DSH GUI（`127.0.0.1:56022`）は使用しません。

## 内容

- Custom Element のテーマ（light / dark / auto）と言語（ja / en）切替。
- 関数 API の独立 instance（en / UTC）。
- 日付グループ、正確な日時、内部メモ、変更前後、制限行、未知 eventType。
- 投稿 UI はありません。コメント投稿・下書き・送信状態は T3 で追加します。`composer` slot にホストが内容を入れたときだけ領域を表示します。

## 前提

- Provider は非永続・非認可のデモ実装です。cursor の秘匿・TTL・scan 予算を持ちません。
- 本番の認証・認可・保存・通知はホストが所有します。
- 表示確認用のデモであり、性能・サイズ・WCAG 適合の測定ではありません。

公開契約は [../../docs/contracts.md](../../docs/contracts.md)、段階計画は [../../docs/implementation-plan.md](../../docs/implementation-plan.md)、T2 の差分は [../../docs/migrations/T2-embedding-ui.md](../../docs/migrations/T2-embedding-ui.md) を参照してください。

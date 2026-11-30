# 統合例（T4）

TimelineKit の element / plain composer を、参照永続ホスト（Node 組込 SQLite）へ実 HTTP で接続する縦断例です。Nobita / Draflow は使用しません。

- 起動: `pnpm demo:integration` → <http://127.0.0.1:4183/apps/integration/?env=dev>
- 試験: `pnpm test:integration`（3 engine、webServer 自動起動・終了）
- 型検査: `pnpm typecheck:integration`
- 明示 DB: `node apps/integration/server.ts --db /absolute/path/integration.db`
- 設計・受入・限界: [統合ガイド](../../docs/integration-guide.md)
- ホスト実装の指針: [Provider 実装ガイド](../../docs/provider-implementation-guide.md)

## 構成

```text
apps/integration/
  server.ts         test/dev server。tempdir / 明示 DB、control、Vite、proxy、cleanup
  src/domain.ts     role / record / seed / business event の共有データ
  src/env.ts        per-env real SQLite host、SSE、trusted control actions
  src/control.ts    loopback-only control server（bearer token）
  src/proxy.ts      same-origin /env/<id> bridge と応答喪失 fault
  main.ts           browser page（参照 http-provider を直接 import）
  index.html        role / record context と timeline の host page
  app.css           system font / light dark / 320px / reduced motion
```

## 境界

- 本番認証・認可・可用性・監査・保持の保証ではありません。デモログインはループバック限定・明示 opt-in です。
- 一覧・投稿・結果照会は参照ホストが認可します。内部メモは閲覧権限のない利用者の SQL 結果に含めません。
- 通常の host HTTP に unsafe な追加ルートはありません。business event の取込は trusted server code（test/dev control）だけです。
- 同一 origin 前提です。CORS は追加していません。

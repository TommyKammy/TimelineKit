# ADR-01 製品境界と依存

## 状態

採用（G0、2026-11-30）。実装は T1 以降。

## 背景

TimelineKit は ITSM チケット等の会話と出来事を表示する独立部品である。Nobita（文書編集）と Draflow（ワークフロー）は任意の連携先であり、初期利用の前提にしない。設計書 v0.1 の第 3〜4 章は、純粋なモデル処理と I/O 調整、ブラウザ UI を分け、ホストに認可・保存・通知を残すよう求めている。

G0 では、後続パッケージを先に増やさず、公開エントリと依存方向だけを固定する必要がある。

## 決定

1. 独立リポジトリとし、pnpm workspace に `packages/core`、`packages/element`、`apps/demo`、`examples/host`、`docs` を置く。
2. 実行時パッケージは 2 つだけとする。
   - `@timelinekit/core`: 純粋な DTO 型、enum 定数、上限値、検証結果契約、JSON Schema。
   - `@timelinekit/core/controller`: Provider、Controller、状態 snapshot、投稿状態。**別パッケージにしない**。
   - `@timelinekit/element`: Web Component と関数 API の境界。G0 は型と定数のみ。
3. ESM-only、TypeScript の `tsc` で `dist` を生成する。CJS、UMD、bundler 固有出力は作らない。
4. 外部ランタイム依存は 0。開発用の TypeScript、Vitest、Ajv、ajv-formats、@types/node だけを root の devDependencies に置く。
5. `apps/demo` と `examples/host` は G0 では workspace package にしない。デモは T2/T4、参照ホストは T3 で実装する。空の React wrapper、storage、Draflow 専用サーバー等のパッケージは作らない。
6. 参照永続ホストは Node.js 組込の `node:sqlite`（`DatabaseSync`）を 1 種類だけ選ぶ。SQL 製品ごとの複数 adapter を同時に作らない。
7. ディレクトリ `dsh-flash-workers/` はユーザー所有の無関係な成果物であり、workspace・ビルド・テスト・Git の対象にしない。

## 結果

- 依存グラフは `element -> core/controller -> core` の一方向。`core` から controller / element への import を禁止する。
- `pnpm -r build` は workspace 依存順（core → element）で実行される。
- `@timelinekit/core` の公開エントリは `.`、`./controller`、`./schema/*.json`、`./package.json` に限定する。
- G0 の element は runtime 定数だけを export し、カスタム要素の登録や DOM 操作を行わない。`@timelinekit/element/define` は T2 で追加する。
- 両パッケージは公開判断まで `private: true`、`license: UNLICENSED` とする。

## 代替案

- **controller を別パッケージにする**: version と exports の管理面が増え、設計書の「core 内の subpath」方針に反するため不採用。
- **CJS 併売**: ESM 前提のブラウザ部品と二重管理になり、G0 の契約数を増やすため不採用。
- **React wrapper / storage パッケージを先に作る**: 中身のない後続パッケージになり、依存と公開面だけを増やすため不採用。
- **SQLite 以外の参照 DB を併記**: 実装検証が分散するため、G0 は `node:sqlite` 1 種に絞る。

## 公開契約への影響

`package.json` の `exports`、`type: module`、`sideEffects: false`、workspace 依存、`tsconfig.pure.json`、`test/dependencies.test.ts`、`scripts/check-packages.mjs` がこの決定を検査する。公開エントリの追加は互換性判断の対象であり、追加自体を常に破壊的変更とは扱わない。既存エントリの削除・改名・意味変更を破壊的変更として扱う。

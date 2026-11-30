# ADR-06 配布と上限

## 状態

採用（G0、2026-11-30）。サイズ測定と配布 consumer は T4（TK-15）。

## 背景

TimelineKit は軽量な組み込み部品であり、機能数・依存数・転送量・保持量に上限を置く。初期の外部ランタイム依存は 0 を必須とする。設計書 v0.1 第 12 章は、ESM と型定義、公開 exports、上限、サイズ予算、互換性を定めている。ただしサイズ予算は設計目標であり、実測値ではない。

## 決定

1. ESM のみを配布し、TypeScript の宣言ファイルを併置する。`exports` に列挙した entry だけを公開し、`dist` 内部の深い import を契約にしない。
2. 実行時依存は 0。`@timelinekit/core` への workspace 依存だけを許す。TypeScript、Vitest、Ajv、ajv-formats、@types/node は devDependencies であり、配布物へ含めない。
3. `sideEffects: false` を G0 の両パッケージに設定する。T2 で `@timelinekit/element/define` を追加するときは、そのモジュールだけを `sideEffects` の配列で明示する。公開する enum 配列と `LIMITS` は `Object.freeze` し、利用側の誤変更を実行時に拒否する。
4. `files` は `dist` と、core では `schema` を含める。fixture と test は配布物に含めない。
5. サイズ予算は、同一ビルド条件の最小 consumer で測る。
   - 純粋 core の最小利用: gzip 10 KiB 以下
   - controller 追加の累計: 20 KiB 以下
   - 標準 element + plain composer の累計: 45 KiB 以下
   CSS と標準アイコンを含み、sourcemap、デモ、任意の Nobita を除く。型だけの import で空になる fixture ではなく、core は Entry 検証と表示変換、controller は取得と投稿、element は標準表示と composer を実際に使う consumer を測る。
6. 上限値は `LIMITS` を単一の初期値とする。
   - ページ 50 / 最大 100 件、保持 500 件、DTO 8 MiB、ページ応答 1 MiB、Entry 64 KiB
   - plain text 16 KiB、変更項目 50、summary 1 KiB、エラー・status message 4 KiB、ネスト 16 段
   - ID / eventType / fieldId 256 文字、cursor 8 KiB（UTF-8 byte。JSON Schema の `maxLength` は文字数の必要条件にすぎない）
   - 並行追加取得 1、未解決投稿 1、状態照会 3 回、空ページ自動追跡 3 回
   - filter の eventType 100 種、1 Entry の JSON 要素 10,000、preview 2,000 文字
7. JSON Schema は構造上限（`maxItems`、`maxLength`、enum、pattern）を表す。UTF-8 byte 上限、JSON 要素数、ネスト深さ、scope 一致、単一ページ内の同版矛盾は T1 の validator が検査する。Controller は cursor 反復・世代・ページ跨ぎの版/系列を、ホストは認可済み集合・確定登録順・opaque cursor の生成/束縛/TTL・空ページ/走査予算を担当する。JavaScript の文字数と UTF-8 byte 数を混同しない。
8. 1 Entry が上限を超える場合、その行を黙って飛ばさず契約エラーにする。ページ応答の byte 上限で区切った未返却行は次ページへ残し、cursor の境界は最後に実返却した行だけとする（先読み行・未返却行を含めない）。
9. `schemaVersion` と package version を分ける。未知の schemaVersion は検証エラー。既知 schema 内の未知 eventType は summary へフォールバックする。未知項目を削って再保存する移行は行わない。
10. 公開前の v0.x でも、公開型、JSON Schema、fixture、parts、DOM イベント、Provider 契約の破壊的変更には migration note と fixture 更新を付ける。
11. 外部解析サービスへの自動通信を持たせない。ホストが記録する指標は一覧応答時間、取得失敗率、cursor 失効、投稿 unknown、重複抑止、projection 遅延、quota 超過等に限定し、本文・内部メモ・変更値・認証情報を標準ログやテレメトリへ送らない。
12. 公開判断まで両パッケージは `private: true`、`license: UNLICENSED` とする。npm namespace の確保と公開は T4 の配布作業で確認する。G0 では publish しない。
13. `scripts/check-packages.mjs` が build 後の exports、宣言ファイル、runtime 定数、外部依存 0 を検査する。`pnpm verify` が build → typecheck → test → package check を順に実行する。

## 結果

- `package.json` の `exports` は `.`、`./controller`、`./schema/*.json`、`./package.json`（element は `.` と `./package.json`）に限定される。
- G0 の runtime export は enum 定数と上限値だけであり、check-packages がその集合を固定する。T1 以降で関数を追加するときは、この検査も更新する。
- サイズ測定は T4 まで未実施である。G0 は予算と測定条件だけを固定し、実測値を主張しない。
- `node:sqlite` は参照ホストの実装選択であり、core / element の runtime 依存ではない。

## 代替案

- **CJS / UMD 併売**: 二重管理と bundle 増加のため不採用。
- **CSS 一式やアイコンフォントの同梱**: 転送量とテーマ契約を増やすため不採用。CSS 変数と parts で拡張する。
- **外部 sanitizer を core へ同梱**: 外部依存 0 と両立しないため不採用。rich 表示は T5 の任意 adapter に限定する。
- **実測前の P95 / フレームレート保証**: 測定条件が固まる前に性能を宣言しないため不採用。

## 公開契約への影響

`package.json` の `exports` / `files` / `sideEffects` / `private`、`LIMITS`、`entry.schema.json`、`page.schema.json`、`docs/contracts.md`、`scripts/check-packages.mjs` に影響する。公開エントリ、parts、DOM イベント、Provider 契約、上限値の変更は互換性判断の対象である。

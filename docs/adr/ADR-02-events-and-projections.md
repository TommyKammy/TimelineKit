# ADR-02 イベントと projection

## 状態

採用（G0、2026-11-30）。Entry validator は T1。

## 背景

TimelineKit が表示するのは、ホストの業務処理で確定した出来事の **projection** である。削除・伏字・権限変更で内容は変わり得るが、論理イベントの同一性と登録位置は変わらない。クライアントは表示用 DTO から業務状態や監査正本を再構築してはならない。

設計書 v0.1 第 5 章は `schemaVersion`、`projectionVersion`、本文の `formatVersion` を区別し、未知 schemaVersion・非有限数・循環参照・安全でないキー・scope 不一致を検証エラーとする。

## 決定

1. `schemaVersion` は `1` 固定。未知の schemaVersion は「非対応」の検証エラーとし、部分解釈しない。npm package version とは独立に管理する。
2. 不変とする項目は `id`、`scope`、`family`、`eventType`、初回登録位置、`recordedAt`。表示内容の訂正・匿名化・伏字・削除は `projectionVersion` を上げた新しい projection で表す。
3. `projectionVersion` は同一 viewer / access 文脈での内容版で、1 以上の安全な整数。後退させない。同一 ID・同一 version で内容が異なる応答は契約違反（`PROJECTION_CONFLICT`）とする。
4. 同一 ID・同一 version の重複は、canonical JSON（オブジェクトキーをソートし、UTF-8 で比較）が等しい場合だけ 1 件に統合する。文字列の見た目やキー順の違いで「異なる内容」と判定しない。
5. `recordedAt` と `occurredAt` は `YYYY-MM-DDTHH:mm:ssZ`、または秒の後に 1〜3 桁の小数を付けた `YYYY-MM-DDTHH:mm:ss.<1〜3桁>Z` の UTC 形式に限定する。オフセット付き日時、不正な日付、NaN は拒否する。`occurredAt` は並び順・cursor・認可の根拠にしない。
6. 入力 DTO は非破壊で扱い、validator は入力を書き換えない。wire DTO は closed contract とし、未知項目は `additionalProperties: false` で拒否する（typo 検出と契約の閉合を優先する）。source payload はホストが所有し、TimelineKit の projection へ無断で詰め替えない。schema 移行時も、未知項目を削って再保存しない。
7. 未知の `eventType` は既知の schema / family であれば `summary` による汎用表示にする。イベントを消したり、payload 全体を JSON 表示したりしない。
8. `structured` 本文は他 producer の本文を失わず受け取るために表示側で受理する。v0.1 の標準表示は認可済み `plainText` だけを使い、`data` は現在の閲覧者へ開示可能な内容に限定する。投稿は `PlainBody` のみを受け付け、`StructuredBody` の submit は契約外とする。
9. `redacted` / `deleted` は、出来事の存在自体を開示できる場合だけ行として返す。本文・変更前後・rich data・元の actor / summary / source を残さない。存在も非公開なら行を返さず、件数や欠番も示さない。
10. `audience` は分類であり認可結果ではない。`participants` はレコード関係者、`internal` は内部メモ等の対象分類を意味し、インターネット公開を意味しない。
11. 伏字・権限変更をホストが知った場合は `invalidate({reason:'access'})` 相当で旧表示・下書き・未解決投稿の凍結本文を破棄する。単なる内容更新（機密性に影響しない）は `reason:'data'` とする。
12. `accessVersion` は認証主体または scope の開示条件が変わると変わる。`projectionVersion` はその文脈内の内容版であり、両者を同じものとして扱わない。
13. G0 で固定した細部: `summary` と `actor.label` は空文字を許さない。`changes` は 1 件以上とし、空の change は activity か restricted 行で表す。`formatVersion` は codec が定義する 0 以上の安全な整数。`viewId` / `accessVersion` / `source.name` は 256 文字上限の識別子として扱う。
14. 伏字・削除は **開示用 projection** から元の本文・変更値・actor・summary・source 等を除去する。ホスト内部の source dedup / audit / 重複防止記録は開示対象外であり、redaction 後も保持してよい。source dedup キーは projection の source と分離し、開示用 source を伏せても内部キーを失わない。
15. エラー・status message は UTF-8 4 KiB 以下、非信頼テキストとして扱う。長すぎる/不正な場合は固定の定型 fallback に置き換え、本文・stack・raw response を echo しない。

## 結果

- JSON Schema は `schemaVersion`、enum、UTC pattern、未知項目、安全でないキー、`family` と `content.kind` の一致を検査する。
- scope 一致、byte 上限、ネスト深さ、同版矛盾、重複統合は T1 の semantic validator が検査する。
- `entry.schema.json` は visible / restricted の union とし、restricted 行に `content` が残ることを `unevaluatedProperties: false` で拒否する。
- ホストは source payload の保持と projection の生成を分離する。TimelineKit は未知項目を削って再保存する移行を行わない。

## 代替案

- **schema を TypeScript 型から自動生成**: 差分レビューと wire 契約の明示性が下がるため G0 では不採用。型と schema は enum・キー・上限のテストで一致を検査する。
- **`projectionVersion` をグローバル連番にする**: scope や viewer をまたぐ比較に意味がなく、情報漏えいの手掛かりになるため不採用。
- **未知 eventType を非表示にする**: 安全な summary があるのに履歴を欠落させるため不採用。
- **structured 本文をそのまま submit 可能にする**: 形式版・許可 block・サイズ検証が未設計のため不採用（T5 の任意 adapter で扱う）。

## 公開契約への影響

`EntryBase`、`VisibleEntry`、`RestrictedEntry`、`DisplayValue`、`Body`、`ValidationIssueCode`、`entry.schema.json`、`fixtures/invalid/schema/*`、`fixtures/invalid/semantic/*` に影響する。`schemaVersion` の追加は破壊的変更である。

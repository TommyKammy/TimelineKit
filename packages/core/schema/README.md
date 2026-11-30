# JSON Schema（G0）

`@timelinekit/core` が配布する wire 契約です。Draft 2020-12、Ajv strict mode でコンパイルできることをテストします。

| ファイル | `$id` | 内容 |
|---|---|---|
| [entry.schema.json](entry.schema.json) | `urn:timelinekit:schema:entry:v1` | 1 Entry。visible / restricted の union |
| [page.schema.json](page.schema.json) | `urn:timelinekit:schema:page:v1` | 1 Page。entries 最大 100、opaque cursor、capabilities |
| [submission-status.schema.json](submission-status.schema.json) | `urn:timelinekit:schema:submission-status:v1` | 投稿結果の 5 状態と receipt |

## 設計方針

- `additionalProperties: false` と `unevaluatedProperties: false` により、未知項目を黙って捨てない。
- `family` と `content.kind` の一致を visible entry の `oneOf` で表す。
- restricted 行は `content` を持てない。redacted / deleted に本文を残さない。
- 日時は `format: date-time` に加えて、秒のみまたは秒＋1〜3 桁の小数を持つ `...Z` の厳格な pattern を要求する。
- `structured.data` の再帰 `JsonValue` は `__proto__` / `prototype` / `constructor` を `propertyNames` で拒否する。
- `schemaVersion` は `1` 固定。未知版は検証エラー。
- `summary` と `actor.label` は空を許さない。`changes` は 1 件以上。`formatVersion` は codec 定義の 0 以上の安全な整数。
- `nextCursor` は `null` または空でない文字列。`maxLength: 8192` は **文字数** の構造上限であり、UTF-8 8 KiB の必要条件にすぎない。非 ASCII の 8192 文字は 8 KiB を超え得るため、T1 が byte 上限を検査する。
- 投稿結果の `rejected.message` は 1〜4096 文字の構造上限を持つ。エラー・status message の UTF-8 4 KiB 上限、固定定型 fallback、本文 echo 禁止は T1/T3 の validator と Controller が検査する。
- 上限値は `@timelinekit/core` の `LIMITS` とテストで一致させる。JSON Schema の `maxLength` は文字数であり、UTF-8 byte 上限の代用にはしない。

## 責務分担

JSON Schema は 1 つの Entry / Page の構造だけを表します。T1 で以下の validator / Controller を実装しました。次は schema の外で、層ごとに検査します。

| 層 | 検査するもの |
|---|---|
| validator（T1） | 単一 Entry / Page の型、byte・JSON 要素数・ネスト上限、scope / expectedViewId 一致、単一ページ内の同一 ID・同一 `projectionVersion` の canonical JSON 比較と重複統合。Page の 1 MiB は dedupe 前の全行（重複含む）＋envelope で判定 |
| Controller（T1） | cursor の反復（前進なし）、session / access / list 世代の照合、ページをまたぐ版・系列の破壊、保持上限、空ページ自動追跡の上限 |
| ホスト | 認可済み集合の決定（ACL を WHERE へ入れる）、確定登録順、opaque cursor の生成・束縛・TTL、空ページ / 走査予算、redaction と内部 source dedup |

- 認可前の window を走査して非公開行を捨てる方式にしない。参照ホストは認可済み集合に LIMIT と継続判定を行うため、非公開行だけを理由に「空 entries + nextCursor」を生成しない。認可済み候補が 0 なら `nextCursor` は `null`。走査予算超過で継続を決められない adapter は `UNAVAILABLE` を返し、cursor を前進させない。
- SDK の空ページ自動追跡（最大 3 回）は、他 adapter や同時変更との競合に対する防御であり、ホストが認可前に走査してよいという意味ではない。

## 合成 fixture

[../fixtures/manifest.json](../fixtures/manifest.json) が全 fixture と期待値の一覧です。G0 のテストは次を確認します。

- 全 fixture が manifest に一度だけ列挙されている。
- `expect.schema: valid` は Ajv で通り、`invalid` は通らない。
- `expect.semantics: reject` は schema を通り、T1 の期待コードが `VALIDATION_ISSUE_CODES` に含まれる。
- `expect.semantics: dedupe` は schema を通り、重複統合の対象である。

## 検証

```sh
pnpm test
```

Ajv と ajv-formats は devDependencies であり、配布物の runtime 依存ではありません。

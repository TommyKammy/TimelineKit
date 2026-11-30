# C4 型契約: family/content 相関と公開出力 deep-readonly

基点 `697b66f` の後続修正として、SDK の公開型を JSON Schema と実行時の凍結状態に合わせます。JSON Schema、validator の受理範囲、診断コード、実行時の deepFreeze、公開 operation は変更しません。

## 入力と出力

既存の公開名は **入力/wire 用の mutable 型**として維持します。

- `TimelineEntry`、`VisibleEntry`、`TimelinePage`、`Scope`、`PlainBody`、`Capabilities`、`SubmissionStatus` など
- validators はこれまでどおり `unknown` を受け取ります。
- 静的な有効 object literal と、検証前の入力 DTO 編集はそのまま動きます。ただし次の2点は例外として移行が必要です。
  - `JsonValue` 注釈後の in-place JSON 変更（後述）。
  - `Omit<TimelineEntry, ...>` や `Partial<TimelineEntry>` のような非分配の汎用型で family/content の相関を落としている factory。分配 union の入力型か、`content.kind` / `family` の分岐 helper に置き換えてください。

SDK が生成・凍結して返す値には **`Readonly*` alias** を使います。

- `ReadonlyTimelineEntry`、`ReadonlyTimelinePage`、`ReadonlySubmissionStatus`
- `ReadonlyScope`、`ReadonlyActorView`、`ReadonlyBody`、`ReadonlyChangeView` など
- validator の成功値、controller state、display view、renderer に渡る entry が対象です。

`Readonly*` は TypeScript の構造的 readonly です。SDK が返した view からの nested mutation は型エラーになりますが、mutable な別名への代入自体を禁止する名目的な不変性は提供しません。実際の不変性は従来どおり実行時の deepFreeze が担保します。

## family/content の相関

`VisibleEntry` は JSON Schema と同じ3分岐になりました。

```ts
type VisibleEntry =
  | (EntryBase & {
      family: 'comment';
      contentState: 'visible';
      content: CommentContent;
    })
  | (EntryBase & {
      family: 'change';
      contentState: 'visible';
      content: ChangeContent;
    })
  | (EntryBase & {
      family: 'activity';
      contentState: 'visible';
      content: ActivityContent;
    });
```

静的な object literal は従来どおり書けます。family と content.kind を別々の変数から組み立てるコードは、content.kind で分岐して family を literal に設定してください。validator は既存の `FAMILY_CONTENT_MISMATCH` 検査を維持し、成功 DTO は分岐ごとに構築します。

TypeScript の判別子の性質上、`family` で narrow すると対応する `content` は絞られますが、`content.kind` から親の `family` が自動で絞られるわけではありません。後者の方向が必要な場合は、`content.kind` の分岐で `family` を literal に組み立ててください。

## `JsonValue` の readonly tree

`JsonValue` は readonly tree になりました。

```ts
type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };
```

mutable な JSON リテラルやローカル `JsonValue[]` は構築時にそのまま代入できます。ただし、一度 `JsonValue` として注釈した値の配列要素や object property を in-place で変更することは型上できません。必要な場合は注釈前の mutable 値で組み立てるか、新しい値を作ってください。

## Provider 境界

`TimelineListRequest` / `SubmitCommentRequest` / `GetSubmissionStatusRequest` の `scope`、`filter`、`body` は read-only 型になります。これは controller が既に deep-frozen copy を渡している実行時の意味に合わせたものです。

`signal: AbortSignal` は **生きた WebIDL オブジェクト**です。プロパティ自体は readonly ですが、`addEventListener()` / `throwIfAborted()` / `onabort` などはこれまでどおり使え、deep-freeze / deep-readonly の対象にはしません。**中断は所有している `AbortController` の `abort()` を呼びます。`AbortSignal` 自体に `abort()` メソッドはありません。**

Provider の戻り値（`TimelinePage` / `SubmissionStatus`）は wire 入力なので mutable のままです。validator と controller が検証・複製します。

`onSubmissionDetached` の `SubmissionDetachedInfo.scope`、`onOpenEntry`、DOM event detail、renderer entry も SDK 生成の出力として read-only です。callback の `info.scope` を書き換えないでください（実行時も controller が deep-freeze 済みです）。

## Validator の戻り値

```ts
validateTimelineEntry(...): ValidationResult<ReadonlyTimelineEntry>
validateTimelinePage(...): ValidationResult<ReadonlyTimelinePage>
validateSubmissionStatus(...): ValidationResult<ReadonlySubmissionStatus>
```

`ValidationResult` 自体も readonly です。失敗時の `issues` は従来どおり frozen で、入力値・raw payload・stack を含めません。

## 移行チェックリスト

- validator / controller / display / renderer の戻り値を、mutable な `TimelineEntry` 等として注釈していないか。読み取り専用の出力には `Readonly*` を使ってください。
- 出力の nested field を書き換えていないか。実行時は従来から凍結されており、失敗していた操作が型エラーとして見えるようになります。
- family と content.kind を別変数から組み立てていないか。content.kind の分岐で family を literal にしてください。`content.kind` から親 family は自動で絞られません。
- 非分配の `Omit` / `Partial` factory で content を失っていないか。分配 union の入力型か分岐 helper にしてください。
- `JsonValue` 注釈後に JSON を in-place 変更していないか。注釈前の mutable 値で組み立ててください。
- Provider request の `scope` / `filter` / `body` を書き換えていないか。`signal` は従来どおり利用できます。
- `EntryRenderer.mount` の entry は `ReadonlyTimelineEntry` です。読み取り専用の描画にしてください。

公開 operation の削除・改名・意味変更はありません。

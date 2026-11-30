# ADR-03 ページングと cursor

## 状態

採用（G0、2026-11-30）。Controller のページ系列は T1（TK-03）、永続ホストは T3（TK-12）。

## 背景

Timeline の履歴は長く、権限で見える範囲が閲覧者ごとに異なる。offset ページングは登録中の行でずれ、署名付きの位置入り cursor は内部連番や件数を漏らす。クライアント側の再ソートや無制限の追加取得は、順序契約と機密性を壊す。

設計書 v0.1 第 7 章は、確定登録順、認可済み集合、opaque cursor、membership 上限、空ページの防御を求めている。

## 決定

### 順序とページ

1. ホストは scope ごとの **確定登録順の降順** で返す。同じ `recordedAt` でもサーバー内部の登録位置で順序を確定する。内部連番は API に出さない。
2. クライアントは返された順を尊重し、`occurredAt`、ID の文字列順、ローカル時計で再ソートしない。登録時計が後退しても内部登録順を維持し、日付見出しは連続した表示範囲ごとに付ける。
3. 初回取得時に確定済み登録位置の上限（membership upper bound）を固定する。初回以降に登録されたイベントは旧系列の途中へ割り込ませず、`refresh` が作る新しい系列で表示する。
4. 初回ページは既定 50 件、1 ページ最大 100 件。`limit` が整数でない、1 未満、100 超の場合は Provider が要求エラー（`CONTRACT_INVALID`）にする。上限を超えた応答も拒否する。
5. 保持は最大 500 件、DTO 合計 8 MiB。上限に達した後は「さらに古い履歴へ」で次のページへ表示範囲を置き換える。上限を履歴の終わりと表示しない。
6. 1 ページ応答は 1 MiB、1 Entry は 64 KiB を上限とする。cursor の境界は **最後に実際に返却した行** だけとし、継続判定の先読み行や応答バイト上限で未返却になった行を境界に含めない。未返却行は次ページへ残す。1 Entry が上限を超える場合は黙って飛ばさず契約エラーにする。

### filter

7. `eventTypes` が未指定または `[]` の場合は全 eventType を対象とする。
8. 指定時は重複を除去し、固定順（昇順）に正規化してから filter キーを作る。同じ集合は同じ list 世代・同じ cursor 系列になる。
9. 未知の eventType はエラーにせず、単に 0 件を選択する。将来ホストが追加する種別をクライアントが先に指定できるようにするため。
10. 重複除去後の eventType が 100 種を超える場合は部分適用せず契約エラーにする。
11. filter 変更は新しい list 世代を作る。読み込んだ一部だけの検索を「全履歴の検索」と表示しない。v0.1 のサーバー filter は不変の `eventType` に限定し、可変本文の検索は行わない。

### cursor

12. cursor は **ホスト側の乱数参照**（例: 32 byte の base64url ID）とし、署名付き base64 や JWT に内部位置を入れない。クライアントは cursor を解析・生成・再構成しない。
13. サーバーは cursor に少なくとも `viewerKey`、`scope`、正規化済み filter、`viewId`、`accessVersion`、`upperPosition`、`lastPosition`、`expiresAt` を保持する。別 viewer / scope / filter / view / access での再利用は拒否する。
14. cursor の寿命は初回取得から 15 分を推奨既定とし、件数上限と期限切れの解放をホストが行う。期限切れは `CURSOR_EXPIRED` とし、全件取得へ迂回しない。
15. `nextCursor === null` を終端とする。同じ cursor を繰り返す応答は契約エラー（`CURSOR_REPEATED`）とし、無制限に追跡しない。サーバーは継続応答ごとに新しい乱数 cursor を発行し、要求で受け取った cursor をそのまま `nextCursor` に戻さない。古い cursor の再要求は副作用なしで同じページを返すか明示エラーとし、前進したことにしない。
16. 空の `entries` と `nextCursor` を受け取っても直ちに終端と断定しない。空ページの自動追跡は最大 3 回（`LIMITS.emptyPageAutoFollowMax`）とし、その後は `pagination.autoFollowStopped = true` として「続きを確認」を出す。常駐 poller にしない。参照ホストは ACL を `WHERE` に入れた認可済み集合に `LIMIT` と継続判定を行い、認可前の window を走査しない。認可済み候補が 0 なら `nextCursor` は `null`。走査予算超過で継続を決められない adapter は `UNAVAILABLE` とし、cursor を前進させない。SDK の空ページ自動追跡は、他 adapter や同時変更との競合に対する防御である。
17. cursor の内部位置から見えない件数を推計しない。非公開行だけを理由に `nextCursor` や空ページを返して、内部メモの存在・件数を推測可能にしない。
18. cursor は 8 KiB 以内。超過は `CURSOR_INVALID`。JSON Schema の `maxLength: 8192` は文字数の必要条件であり、UTF-8 byte の十分条件ではない。空文字は不可（`minLength: 1`）。T1 では非 ASCII の 8192 文字が 8 KiB を超える負試験を引き継ぐ。

### 系列の整合性

19. `viewId` は同じページ系列で固定し、`refresh` または filter 変更で新しい系列を作る。
20. `accessVersion` が変わった応答は古い画面へ追加しない。access 世代を進め、旧 entries / cursor / capabilities / 下書き / renderer 保持内容 / 未解決投稿の凍結本文を破棄して、新しい閲覧文脈で初回から取得する。
21. 同一 ID・同一 `projectionVersion` の重複は 1 件に統合する。異なる版がページをまたいで現れる、または同一ページ内で同版の内容が異なるなど順序契約が壊れた場合は `PAGE_SERIES_BROKEN` / `PROJECTION_CONFLICT` とし、新しい系列で再取得する。古い系列へ任意 merge しない。
22. 手動 `refresh` は成功時に新しい first page へ原子的に置き換える。取得失敗が一時的な通信障害で scope / 閲覧文脈が変わっていなければ、旧表示を `stale` として保持できる。`ACCESS_DENIED`、`SESSION_EXPIRED`、主体変更、明示的な権限無効化では保持しない。

## 結果

- `TimelinePage` は `viewId`、`accessVersion`、`nextCursor`、`capabilities` を必須とする。
- `TimelineControllerState` は `nextCursor`、`pagination.loadingMore`、`pagination.autoFollowStopped`、`generations.list`、`stale` を持つ。
- `CURSOR_REPEATED`、`PAGE_SERIES_BROKEN`、`PROJECTION_CONFLICT` は Controller の安全な診断コードで、公開 Provider エラーは `CONTRACT_INVALID` とする。
- 参照ホストは `timeline_cursor` に乱数 ID と束縛情報を保存し、`upper_position` / `last_position` でページを切り出す。

## 代替案

- **offset ページング**: 登録中の行で重複・欠落が起きるため不採用。
- **署名付き base64 / JWT cursor**: 内部連番や件数を秘匿できず、失効も集中管理できないため不採用。
- **クライアントで `occurredAt` 再ソート**: サーバーの確定順とページ境界を壊すため不採用。
- **空ページを即終端扱い**: 削除・権限変更との競合で履歴を取りこぼすため不採用。
- **無制限の自動追加取得**: 非公開行の走査や負荷を招くため不採用。

## 公開契約への影響

`TimelineFilter`、`TimelinePage`、`TimelineControllerState.pagination`、`generations.list`、`LIMITS`、`CONTROLLER_CONTRACT_VIOLATIONS`、`page.schema.json`、`docs/reference-host.md`、`examples/host/schema.sql` に影響する。cursor の形式は非公開契約であり、クライアントへ形式を保証しない。

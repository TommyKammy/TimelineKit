# TimelineKit デモ（計画）

T2 / T4 で作るデモの置き場です。**G0 ではコードを置いていません。** これは空の後続パッケージを増やさないための判断であり、`apps/demo` は T2 まで workspace package にしません。

## T2 で作るもの

- `<timeline-kit>` と `createTimeline` の最小利用例。
- 合成 ITSM チケット 1 件の、担当者画面と利用者画面。
- 関係者向けコメント / 内部メモの表示差、日付グループ、変更前後、redacted 行。
- theme（light / dark / auto）、locale（ja / en）、timeZone の切替。
- 取得失敗、stale 表示、続きの取得、保持上限、destroy の確認。

## T4 で追加するもの

- plain composer とモード別下書き、送信中 / pending / unknown / committed / rejected の表示。
- 応答喪失と同一 `submissionId` 照会のデモ。
- 参照ホスト（`node:sqlite`）との接続例。
- 別の `subject.type`（project project task 等）への差し替え。

## 前提

- デモの Provider は合成データ用であり、永続性・マルチテナント認可を証明しない。
- Nobita / Draflow を導入せずに閲覧と plain 投稿が成立することを示す。
- 本番の認証・認可・保存はホストが所有する。

公開契約は [../../docs/contracts.md](../../docs/contracts.md)、段階計画は [../../docs/implementation-plan.md](../../docs/implementation-plan.md) を参照してください。

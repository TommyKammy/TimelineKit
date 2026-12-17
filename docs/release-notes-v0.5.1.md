# TimelineKit v0.5.1

「最近の変更」などから元の表示に戻るとき、ホストが画面を描き直しても、読んでいた行の位置を維持できるようになりました。WebKit でボタンにフォーカスだけが戻り、コメントが画面外に出る問題を修正しました。[Issue #27](https://github.com/TommyKammy/TimelineKit/issues/27)

## 修正内容

- `bindHostNavigation().restorePosition()` は、表示モードの切り替えと復帰ボタンの非表示を反映した次の描画フレームで、元の行を ID から探して位置を一度補正します。起動ボタンがない場合も対象です。補正のための追加通信や再フォーカスはありません。
- 手動スクロール、別の移動、キャンセル、閲覧者変更、対象行の消失時には補正を見送ります。入力中のフォーカスと選択範囲を維持します。
- 任意のブラウザ向け最適化スクリプトで、大きな単一 ESM ファイルの gzip サイズを削減しました。全機能の検証構成は 195,024 B です。ホスト独自のビルドには自動適用されません。

## v0.5.0 からの更新

[リリースの配布物](https://github.com/TommyKammy/TimelineKit/releases/tag/v0.5.1)から core と element を 0.5.1 に揃えてください。任意の Nobita アダプターも使用する場合は同じ版に更新します。3点とも MIT ライセンスです。配布物と `SHA256SUMS` を同じ場所に保存し、`shasum -a 256 -c SHA256SUMS` で照合できます。

公開 API、保存形式、ランタイム依存に変更はありません。DB 移行は不要です。ホストはスクロール領域を維持し、遅延描画がある場合は DOM への反映まで `applyMode()` で待ってください。v0.5.0 向けの `toolbar.offsetHeight` による回避策は、更新後に外して位置とフォーカスの両方を確認できます。

[組み込みガイド](embedding-guide.md) ／ [配布ガイド](distribution-guide.md) ／ [SHA-256](measurements/v0.5.1.sha256) ／ [最終検証](measurements/v0.5.1.md) ／ [v0.5.0 からの変更一覧](https://github.com/TommyKammy/TimelineKit/compare/v0.5.0...v0.5.1)

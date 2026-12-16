# TimelineKit v0.3.0

2026年12月16日。検索結果や共有リンクから目的のコメント・返信を開き、元の一覧や検索結果に戻れるようになりました。標準のタイムラインは外部ランタイム依存なしで使えます。

## v0.2.1 からの変更

- **直接移動**　`<timeline-kit>`、`createTimeline()` のハンドル、会話ビューに `revealEntry({ entryId })` と `restorePosition()` を追加しました。本文や日時が同じ行もIDで区別します。表示中の最新の行には追加通信なしで移動します。返信には `parentEntryId` を指定できます。
- **検索と共有**　検索結果の前後移動と選択位置への復帰に対応しました。ホストが `createEntryUrl` で許可した行にはリンクのコピー操作を表示できます。リンク先での再認可と履歴管理はホストが担当します。URLには本文、検索語、認証情報を含めないでください。
- **組み込み**　`density: 'compact'`、`controls`、メンション候補などを接続する `onComposerMount` を追加しました。パネルを閉じる前に `getDraftState()` の `hasDraft` と `frozen` を確認できます。
- **復旧とアクセシビリティ**　同一スレッド内の移動で返信の下書きを保持します。RC からの修正として、空の一覧や削除済みの行への復帰をキャンセルした後、遅い応答が移動先やフィルターを上書きする問題を解消しました。権限変更、通信断、連続移動、IME変換中の操作と、空の投稿欄での読み上げを改善しました。
- **任意のリッチ編集**　`@timelinekit/nobita-adapter/viewer` から表示を開始し、`loadEditor` で返信・編集時にエディタを読み込めます。表とデータベースのUIは必要時に読み込みます。

## 導入と移行

1. [GitHub Release](https://github.com/TommyKammy/TimelineKit/releases/tag/v0.3.0) から core と element の 0.3.0 を一緒に取得します。npm レジストリには公開していません。[配布ガイド](distribution-guide.md)の例に従い、pnpm の override も同じ core に向けてください。標準パッケージは ESM、Node.js 22 以上、開発用ワークスペースは Node.js 24 以上です。
2. 既存の v1 Provider は引き続き使用できます。未取得の行への移動には `listAround` を実装してください。未対応時は `unsupported` が返ります。`blocked` の場合は入力や送信状態を解決してから移動します。[直接移動](measurements/v0.3-m2.md)と[検索・リンク](measurements/v0.3-m3.md)に実装例があります。
3. 任意のアダプターを使う場合は同じ 0.3.0 のアダプターと、Nobita [d8ea07e](https://github.com/TommyKammy/Nobita/commit/d8ea07e97ce31a320ef426c399196e0fe53af403) の core・element を揃えます。**軽量版は `<nobita-editor>` を自動登録しません。** ホストがこのタグも使う場合は対象機能で `import '@nobita/element'` を明示してください。[アダプターの手順](../adapters/nobita/README.md)に遅延読込と権限変更時の破棄方法を掲載しています。

## 配布と検証

[SHA-256一覧](measurements/v0.3.0.sha256)と照合してください。3つの tarball と `SHA256SUMS` を同じディレクトリに置くと `shasum -a 256 -c SHA256SUMS` で確認できます。

- [標準UIと投稿欄](measurements/bundle.md)の gzip は38,269 B。任意の共有リンク込み全機能構成は193,011 B、plain からの追加量は162,277 Bで上限160 KiB以内です。構成と圧縮条件が異なるため、標準UIとの差分とは一致しません。
- [総合検証](measurements/v0.3-m5-4.md)では長時間利用、失権、通信断、日本語入力、VoiceOverを確認しました。[Proodの切戻し試験](measurements/v0.3-m5-5.md)は RC 版と旧版の組み合わせで、SQLite と PostgreSQL を使用しました。旧タブを開いたままの混在配備は試験範囲外です。
- 参照ホストは評価用です。実際の認可、履歴取得、保持期間、切戻し手順は各ホストで管理してください。

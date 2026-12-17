# TimelineKit v0.5.0

コメントに自分用のしおりを付け、次に画面を開いたときにその位置から読み進められるようになりました。検索や「最近の変更」を経由しても、最初の表示と操作元に戻れます。

## 主な変更

- **自分用のしおり**　ホストが対応する画面で、利用者・対象ごとに1か所を保存できます。置換前に確認し、応答を受け取れなかったときは同じ操作の結果を確認できます。再開時には原文を再取得し、保存後に編集された場合はその旨を表示します。共有ピンや自動既読は含みません。
- **移動と復帰**　任意の `@timelinekit/element/navigation` で検索・集計・しおり・後続取得の復帰点を共有できます。ホストの再描画とフォーカス復元の順序を揃え、応答待ちに移った入力先を尊重します。
- **「最新を表示」**　明示的に操作したときは最新の表示可能な行までスクロールします。通常の更新、移動中の手動スクロール、通信失敗時の挙動を区別します。[Issue #18](https://github.com/TommyKammy/TimelineKit/issues/18)

## 更新方法

[Release の配布物](https://github.com/TommyKammy/TimelineKit/releases/tag/v0.5.0) から core と element を同じ版に揃えます。Nobita アダプターを使う場合も 0.5.0 に揃えてください。3点とも MIT ライセンスです。npm には公開していません。

既存の Provider で一覧・投稿・検索を継続できます。しおりにはホスト側の保存処理と再認可が必要です。標準 UI への自動追加や一律の DB 変更はありません。RC からの差分は各配布物の版指定のみです。

[移行ガイド](migrations/v0.5.0.md) ／ [組み込み例](embedding-guide.md) ／ [配布ガイド](distribution-guide.md) ／ [SHA-256](measurements/v0.5.0.sha256)

## 検証

Chrome、Chromium、Firefox、WebKit で実ブラウザ試験を実施しました。標準 UI は gzip 39,859 B。Prood の隔離ビルドでは検索を経由しない初回再開の追加 JS は移動支援を含めて 3,897 B でした。組み込み先ごとにバンドルと圧縮条件が異なります。

[正式版の検証結果](measurements/v0.5-m5-4.md) ／ [RC の SQLite・PostgreSQL 切戻し試験](measurements/v0.5-m5-3.md) ／ [v0.4.0 からの変更一覧](https://github.com/TommyKammy/TimelineKit/compare/v0.4.0...v0.5.0)

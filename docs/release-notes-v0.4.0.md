# TimelineKit v0.4.0

2026年12月16日。検索や共有リンクで過去のコメントを開いたあと、その直後の履歴を順に読めるようになりました。「最近の変更」からは、過去24時間または7日間の変更件数を確認し、種別ごとの最初の行へ移動できます。

## v0.3.0 からの変更

- **この後の履歴**　`showNewer()` で表示中の境界行を残し、続く履歴に進みます。例えば、新しい順に 50・49・48 が見えていれば、上限3件で 52・51・50、次に 54・53・52 を表示します。会話ビューでは返信も対象です。終端では表示範囲を維持します。
- **最近の変更**　集計は利用者が開いたときに取得します。件数は閲覧可能な行の登録時刻 `recordedAt` を基準に、サーバーの集計時点から24時間または168時間を遡って計算します。開始時刻を含み、集計時刻を含みません。未読件数とは別の指標です。
- **移動と復帰**　集計から原文を開く際は表示済みの行でも再認可します。必要な場合は絞り込みの解除を案内し、`restorePosition()` で元の表示に戻れます。タブ変更などで移動の起点を破棄する場合は、標準UIの `resetNavigation()` を呼んでください。
- **同期と権限変更**　取得後に遅れて届いた古い同期更新による巻き戻りを防ぎ、閲覧権限を失った際には本文や集計結果を破棄します。入力中の返信を保持できない場合には移動を保留します。

## 導入と移行

1. [配布ページ](https://github.com/TommyKammy/TimelineKit/releases/tag/v0.4.0) から core と element の `0.4.0` を取得し、[配布ガイド](distribution-guide.md)のとおり同じ版に固定します。標準パッケージはESMで外部ランタイム依存はありません。npmには公開していません。
2. 既存のProviderで一覧・投稿を継続できます。先にホストのAPIを用意し、対応する操作だけを有効にします。v1では `listAround` と `listNewer` を実装し、実効ページ上限を2以上にします。[後続ページの契約](measurements/v0.4-m2.md)に従い、境界行を末尾に1回含めてください。
3. 集計を使う場合は `getActivitySummary` を追加し、`@timelinekit/core/controller/history` の `historyFeatures` で対応を判定します。`@timelinekit/element/history` の `mountActivitySummary` は必要なときだけ読み込めます。[集計の契約](measurements/v0.4-m3.md)と[組み込み例](../fixtures/consumers/history/main.js)を参照してください。ホスト側で要求ごとに閲覧権限を確認してください。
4. 任意の[リッチ編集アダプター](../adapters/nobita/README.md)は `0.4.0` を使用します。検証済みのNobitaは [d8ea07e](https://github.com/TommyKammy/Nobita/commit/d8ea07e97ce31a320ef426c399196e0fe53af403) です。会話ビューにはv2用の取得処理を渡してください。

## 配布と検証

3つのtarballと `SHA256SUMS` を同じディレクトリに置き、`shasum -a 256 -c SHA256SUMS` で[固定値](measurements/v0.4.0.sha256)を確認できます。

- [標準UIと投稿欄](measurements/bundle.md)のgzipは39,470 B。任意の分割構成の初期読み込みは60,921 B、履歴機能込みの全機能構成は193,413 Bです。
- [総合検証](measurements/v0.4-m5-2.md)では長時間操作、通信断、失権、実機の日本語入力とVoiceOverを確認しました。[RCの切戻し](measurements/v0.4-m5-3.md)に続き、[正式版の最終検証](measurements/v0.4-m5-4.md)でもProodの隔離環境を使用しました。切戻しの対象は同じDBスキーマv57を使う組み合わせです。

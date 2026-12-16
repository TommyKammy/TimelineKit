# タスクペインへの組み込みガイド

対象は v0.4 の `<timeline-kit>` と、ホストが「コメントのみ」「すべての活動」を切り替える画面です。Prood では、集計から最初の活動に移動した直後にホストが辞書を差し替え、フォーカスのある行が DOM から外れました。**移動の成功と、ホストの描画完了後のフォーカスを別々に確認します。**

[動作例のソース](../examples/task-pane/discussion-mode.ts) はホスト側の実装例です。SDK の公開 API だけを使います。`createTimeline` を使う場合は [関数 API の例](measurements/v0.4-m3.md) も参照してください。

## 「最近の変更」から移動して戻る

1. ホストで初期の表示設定と絞り込みを揃えます。例では「コメントのみ」のときに `data-comments-only` を付け、`filter = { eventTypes: ['comment.created'] }` を指定します。この属性はホストが管理します。
2. 認証済みの Provider で `historyFeatures(provider, pageSize).summary` を確認します。利用者がボタンを押した時点で初めて `@timelinekit/element/history` を読み込みます。読込後に接続、コントローラー、アクセス世代が同じことを確認します。
3. 集計からの移動は、パネルから受け取った `revalidate`、`clearFilter`、`signal` をそのまま `revealEntry` に渡します。表示済みの行でも再認可が必要です。成功時だけ最初の移動元モードを記録し、すべての活動に切り替えます。ここで `filter` を再設定すると追加の取得が走るため、絞り込みは SDK に任せます。
4. 「元の表示に戻る」では `restorePosition()` が `shown` を返してから移動元モードを復元します。現在と同じモードなら `controls` と `dictionary` の代入を省きます。必要な再認可や履歴の再取得は省きません。

### Web Component と集計パネルの接続

次は [組み込み例](../examples/task-pane/discussion-mode.ts) を呼ぶ部分です。`timeline` は設定済みの要素、`dictionaryFor` はモード別の辞書を返すホスト関数です。接続と移動元は同じ閲覧者・対象・一連の移動の間だけ共有します。

```ts
import { discussionNavigation } from './discussion-mode.js';

const connection = new AbortController();
const { signal } = connection;
const navigation = discussionNavigation(timeline, signal, dictionaryFor);

// 対応するホストで、利用者がパネルを開いたときだけ呼ぶ。
async function openSummary() {
  const handle = timeline.submissionController;
  if (!handle || signal.aborted) return;
  const state = handle.getState();
  if (state.phase !== 'ready' || !state.accessVersion) return;
  const { mountActivitySummary } = await import('@timelinekit/element/history');
  if (signal.aborted || timeline.submissionController !== handle ||
      handle.getState().generations.access !== state.generations.access) return;

  return mountActivitySummary(trigger, container, {
    provider, locale: 'ja', timeZone: 'Asia/Tokyo',
    view: {
      signal, revealEntry: navigation.revealEntry,
      controller: {
        getState: handle.getState, subscribe: handle.subscribe,
        invalidate() {
          connection.abort();
          timeline.destroy();
          clearHostState();
        },
      },
    },
  });
}
```

ホストが起動ボタン `trigger`、パネル専用領域 `container`、復帰ボタンを用意します。読込中は連打を抑止し、失敗時に再試行できるようにします。開いたパネルは保持して `close()` で閉じ、復帰ボタンからは `navigation.restorePosition()` を呼びます。`clearHostState()` でホスト側の検索結果、下書き、復帰ボタンなども消去してください。

| 操作 | ホストが行う処理 |
| --- | --- |
| 集計を閉じる、機能フラグをオフにする | パネルだけを閉じる、または破棄する。移動元を残す |
| 利用者が手動でタブを変更する | 接続を中断し、`resetNavigation()` を呼んでから新しい絞り込みを適用する。次の移動には新しい接続と `discussionNavigation` を作る |
| 閲覧者や対象が変わる | 古い接続を中断してホストの保持情報を消す。同じレコードでも `viewerKey` を更新して `setContext()` を呼ぶ。Provider が変わる場合は要素を作り直す |
| 失権、集計の `accessVersion` 不一致 | パネル、一覧、下書き、移動元を破棄する。改めて認可された情報で再開する |

### フォーカスを移し直す条件

再描画直前に `timeline.shadowRoot?.activeElement` が行そのものか確認します。`document.activeElement` だけでは Shadow DOM 内の行と入力欄を区別できません。行がフォーカスされていた場合だけ、`findVisibleEntry(id)` と照合して ID を控えます。

再描画後、古い行が切断され、他の操作先にフォーカスが移っていないときに限り、同じ ID を再検索します。新しい行があれば `tabIndex = -1` と `focus({ preventScroll: true })` で復元します。非表示・削除済みの行や別の行には移しません。入力欄、行内の編集ボタン、集計ボタンからフォーカスを奪わないでください。非同期描画を使うホストでは描画完了後に接続と閲覧者も再確認します。

## ホストの受け入れ試験

| 観点 | 手順と期待結果 |
| --- | --- |
| 移動と復帰 | 幅 390px で下書きの一部を選択し、Enter で「最近の変更」→「活動」を開く。活動行にフォーカスがある。復帰後に元の絞り込み、本文、選択範囲が戻り、集計ボタンにフォーカスがある。Escape で起動ボタンへ戻る |
| 同一モード | 「すべての活動」から同じ操作を行う。復帰時にホストが辞書やコントロールを再設定しない |
| 閲覧者変更・失権 | 公開範囲ごとに下書きを作り、集計を開いたまま閲覧者を切り替える。前の一覧、集計、両方の下書きが残らない。再集計でアクセス世代が変わった場合も確認する |
| 編集の拒否 | 閲覧専用に切り替えた後、同じコメントが見えても旧編集ボタンから処理が呼ばれない。ホストの編集 API でも拒否と本文の不変を検証する |
| IME | 確定済みの本文があり送信可能な状態で、変換中に Enter とフォームの `requestSubmit()` を試す。送信は 0 回。確定後に明示的に送信し、全文が 1 回だけ届く |
| 遅延読込 | キャッシュを空にして匿名画面、認証後、履歴表示、集計初回展開を分けて記録する。集計用 JS・集計 API は初回展開まで取得しない。ビルドの依存関係と実際の通信の両方を調べる |

### 切戻しと再適用

対応 DB ごとに隔離した同じ DB・同じ対象で **旧版 → 新版 → 旧版 → 新版** の順に検証します。DB 変更を伴う場合は旧版が読めるスキーマと復旧方法を事前に確認します。

- 各段階で配布物のハッシュ、ロックファイル、アプリと element から実際に解決される core、ブラウザが受信した JS を照合します。DB に接続してスキーマの版と必要な列・索引を確認します。
- 各段階で 1 件ずつ投稿し、過去の投稿が重複・消失していないこと、閲覧者の投稿・編集が拒否されることを確認します。
- 再適用後は集計から最初の履歴を開き、「この後の履歴」を取得して元の表示に戻ります。旧 Provider では未対応の操作を表示しません。

## TimelineKit での再現

```sh
pnpm exec playwright test task-pane.spec.ts entry-actions.spec.ts composer.spec.ts history.spec.ts
pnpm verify:consumers
```

[タスクペイン試験](../test/browser/task-pane.spec.ts) は実際の Web Component と集計パネルを使用します。[配布物の試験](../adapters/nobita/test/history-browser.mjs) は [Nobita アダプターの手順](../adapters/nobita/README.md) で実行し、Provider 接続前の通信、旧 Provider、移動と復帰を確認します。匿名画面の配信設定、編集 API、実 DB の切戻しは各ホストで検証してください。自動試験の IME 入力には DOM の composition イベントを使います。

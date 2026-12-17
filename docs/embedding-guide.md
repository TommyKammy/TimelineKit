# タスクペインへの組み込みガイド

対象は `<timeline-kit>` または `createTimeline` を使い、ホストが「コメントのみ」「すべての活動」を切り替える画面です。Prood では、集計から最初の活動に移動した直後にホストが辞書を差し替え、フォーカスのある行が DOM から外れました。**移動の成功と、ホストの描画完了後のフォーカスを別々に確認します。**

[動作例](../examples/task-pane/discussion-mode.ts) は v0.5.0の任意入口 `@timelinekit/element/navigation` を使います。公開済みの v0.4.0 を使用中の場合は [v0.4 向けの例](https://github.com/TommyKammy/TimelineKit/blob/9a6eba03233a1b532bac6743fc06dd319ab36b32/examples/task-pane/discussion-mode.ts) を参照してください。従来のホスト側のフォーカス復元は共通ヘルパーと二重に実行しないでください。

## 複数の操作で移動元を共有する

開いたパネルごとに作り直すと、最初の表示モードを失います。接続済みのビューごとに `bindHostNavigation` を1回呼び、検索、集計、しおり、後続取得、復帰で同じ戻り値を使用します。必要なホストだけがこの入口を読み込みます。

```ts
import { bindHostNavigation } from '@timelinekit/element/navigation';

// view は初期化済みの TimelineInstance または TimelineKitElement。
const connection = new AbortController();
const navigation = bindHostNavigation(view, {
  signal: connection.signal,
  getMode: () => tabs.current, // 文字列、数値、真偽値のいずれか
  modeFor: target => tabs.modeFor(target),
  async applyMode(mode, signal) {
    const labels = await loadLabels(mode, signal);
    if (signal.aborted) return;
    // この関数は表示の更新だけを行い、DOM の反映後に完了する。
    await tabs.render(mode, labels, signal);
  },
  fallbackFocus: () => document.querySelector<HTMLButtonElement>('#open-history'),
});

// 検索には navigation をそのまま、集計には navigation.revealEntry を渡す。
await navigation.revealEntry(target, { revalidate: true, clearFilter: true });
await navigation.showNewer();
await navigation.restorePosition();
```

- **表示を切り替える条件**　`shown` のときだけ移動を確定し、現在と異なるモードだけを描画します。後続取得はモードを変えません。元の行が消えたときは SDK が元の絞り込みの先頭を再取得し、`unavailable` を返します。このときも復帰点を消費して表示を戻します。`blocked`、通信失敗、中断では次の移動に備えて復帰点を保ちます。
- **描画を中断する条件**　操作ごとの `signal` は、後発の移動、呼出側のキャンセル、接続の終了やアクセス世代の変更で中断されます。ホストは非同期の書き込み直前に毎回この信号を確認します。既に確定した SDK の移動は、描画待ちの中断だけでは巻き戻りません。
- **接続を終える条件**　手動タブ変更、閲覧者変更、要素の切断前には `connection.abort()` を呼びます。接続の中断で購読を解除し、同じ接続の移動元を破棄します。接続を維持して移動元だけを消す場合は `navigation.resetNavigation()` を使います。`createTimeline` では `view.destroy()` でも中断します。
- **v2 の会話ビュー**　親と返信を持つ[会話ビュー](../adapters/nobita/src/conversation-view.ts)は固有の移動・復帰 API を使います。標準ビューのコントローラーや `findVisibleEntry` を仮定するヘルパーは直接適用しません。[検索パネル](../adapters/nobita/src/search.ts)から標準ビューの行に移動するときは上記のバインドを使用できます。

## 「最新を表示」と表示位置

v0.5 M3-1 以降の標準 UI は、「最新を表示」を押したときだけ、現在の絞り込みに合う最新の閲覧可能な項目へスクロールします。対象はコメントと活動の両方です。通常の `refresh()` と「この後の履歴」は今までどおりの位置制御を行います。ホストから追加で `refresh()` や `scrollIntoView()` を呼ぶ必要はありません。

固定ヘッダーや下部に固定した投稿欄がある場合は、実際にスクロールする親に `scroll-padding` を指定します。値はヘッダーと投稿欄の実寸に余白を加えて決め、投稿欄が伸びた場合も更新してください。例えば Prood のタスク詳細は次の指定を使っています。

```css
.prood-task-pane {
  scroll-padding-block: 7rem calc(var(--prood-composer-height, 5rem) + 1rem);
}
```

待機中に投稿欄へフォーカスを移した場合や、履歴を手動スクロールした場合は、最新ページの読込が成功しても利用者を先頭へ移動させません。画面を切り替える際は、従来どおり移動をリセットし、対象レコードや閲覧者が変わる場合はコンテキストを更新してください。

回帰試験では DOM の先頭 ID と合わせて、対象行の上下端が固定要素の間にあることを確認します。表示領域より長い項目は冒頭が読めることを確認します。[Issue #18 の再現と計測結果](measurements/v0.5-m3-1.md)も参照してください。

## 自分用のしおりを組み込む

v0.5.0の任意機能です。[参照アプリ](../apps/integration/main.ts) は `?bookmarks=1` の場合だけ有効にします。専用の JS は「しおり」またはコメントの「ここにしおり」の初回操作で読み込みます。保存先の読取は再開、保存、解除を実行するまで行いません。ホストが機能を明示的に提供し、v1 で `listAround` が利用可能な場合に有効化してください。

```ts
import { bookmarkFeatures } from '@timelinekit/core/controller/bookmark';
import { mountBookmarkControls } from '@timelinekit/element/bookmark';

const features = bookmarkFeatures(provider, store, canChangePersonalSettings);
if (features.resume) {
  const controls = mountBookmarkControls(toolbar, {
    scope, accessVersion, store, navigation, signal: navigation.signal,
    allowChanges: features.save, locale: 'ja',
    onAccessLost: discardTimelineAndDrafts,
  });
  const existing = timeline.entryActions;
  timeline.entryActions = (entry, context) => {
    const actions = existing?.(entry, context) ?? [];
    const action = controls.action(entry);
    return action ? [...actions, action] : actions;
  };
  navigation.signal.addEventListener('abort', () => {
    timeline.entryActions = existing;
  }, { once: true });
}
```

- `scope` と `accessVersion` は一覧を取得した接続の値に固定します。操作中の切替では旧接続を中断し、待機中の UI 初期化も世代で照合します。失権時はホストが一覧、下書き、詳細、復帰点を破棄します。再開時は絞り込みを解除する旨をボタンで事前に伝えます。
- 保存は表示中の参加者向けコメントでだけ許可します。編集権限と個人設定の更新権限を分離し、閲覧専用の場合は更新権限を渡しません。別の位置への上書きは確認します。独自の確認画面は `confirmReplace` で指定できます。応答を見失った場合は「保存結果を確認」で同じ操作を再送します。
- [参照ホスト](../examples/host/src/bookmark-storage.ts) は作成時に `bookmarks: { canChange(viewerKey, scope) { … } }` を指定すると有効になります。`GET` と `POST` は v1 では `/api/timeline/bookmark`、v2 では `/api/v2/timeline/bookmark` です。本人はセッションから決めます。保存には CSRF トークン、`accessVersion`、`expectedRevision`、`operationId` と `target` が必要です。解除時は `target: null` を送ります。本文や個人名を載せません。
- [単独の HTTP クライアント](../examples/host/src/bookmark-http-client.ts) には `{ scope, baseUrl, csrfToken }` を渡します。参照アプリでは代わりに [既存の通信処理](../examples/host/src/http-provider.ts) を `bindBookmarkStore` に渡し、読取処理の重複を省きます。読取専用ではトークンを省略できます。
- [v2 の動作例](../adapters/nobita/test/m7-http-browser.mjs) ではクライアントと操作部の両方で `conversation: true` を指定し、`navigation: view`、`onAccessLost: view.revokeAccess` を渡して `view.registerSensitive(controls)` に登録します。保存はホストの行ボタンから `controls.save({ entryId, parentEntryId, projectionVersion })` を呼びます。親 ID は返信の場合だけ渡します。親が削除済みでも閲覧可能な返信は対象です。非開示の親や返信は再開できません。

[受け入れ試験と配布サイズ](measurements/v0.5-m3.md)

## 「最近の変更」から移動して戻る

1. ホストで初期の表示設定と絞り込みを揃えます。例では「コメントのみ」のときに `data-comments-only` を付け、`filter = { eventTypes: ['comment.created'] }` を指定します。この属性はホストが管理します。
2. 認証済みの Provider で `historyFeatures(provider, pageSize).summary` を確認します。利用者がボタンを押した時点で初めて `@timelinekit/element/history` を読み込みます。読込後に接続、コントローラー、アクセス世代が同じことを確認します。
3. 集計からの移動は、パネルから受け取った `revalidate`、`clearFilter`、`signal` をそのまま `revealEntry` に渡します。表示済みの行でも再認可が必要です。成功時だけ最初の移動元モードを記録し、すべての活動に切り替えます。ここで `filter` を再設定すると追加の取得が走るため、絞り込みは SDK に任せます。
4. 「元の表示に戻る」では `await navigation.restorePosition()` を呼びます。`bindHostNavigation` が元の絞り込みと行位置を復元し、モードが異なるときだけ `applyMode` を呼びます。`controls`、`dictionary`、表示属性の変更はこの中で完了させます。結果が `shown` または復帰元の消失を示す `unavailable` なら、`await` の直後に復帰ボタンを隠せます。

### 再描画後の表示位置を確認する

[Issue #27](https://github.com/TommyKammy/TimelineKit/issues/27) を修正した v0.5.1 以降では、復帰後の次の描画フレームで、同じスクロール領域内の元の行を ID から探し直します。領域上端からの相対位置が 1 CSS px 以上ずれていれば、その差だけを一度補正します。この処理による再取得や再フォーカスはありません。手動スクロール、別の移動、キャンセル、閲覧権限の変更、行の消失があれば補正を見送ります。

ホストはスクロール領域を維持し、遅延描画がある場合は DOM への反映まで `applyMode` で待ってください。次のフレームより後のレイアウト変化は追跡しません。v0.5.0 で WebKit の位置ずれを回避する場合は、復帰中に限り辞書更新の直前と直後に `void toolbar.offsetHeight` でレイアウトを確定します。

[回帰試験](../test/browser/host-navigation.spec.ts) では、集計ボタンにフォーカスを置いたまま離れたコメントを中央に表示し、先頭への移動と復帰を行います。辞書更新と復帰ボタンの非表示が反映された後に、ボタンへのフォーカス、コメントの可視性、移動前との位置の差（2 CSS px 未満）を別々に確認します。

### Web Component と集計パネルの接続

次は [組み込み例](../examples/task-pane/discussion-mode.ts) を呼ぶ部分です。`timeline` は設定済みの要素、`dictionaryFor` はモード別の辞書を返すホスト関数です。接続と移動元は同じ閲覧者・対象・一連の移動の間だけ共有します。

```ts
import { discussionNavigation } from './discussion-mode.js';

const connection = new AbortController();
const { signal } = connection;
const navigation = discussionNavigation(timeline, signal, dictionaryFor, () => trigger);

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
| 利用者が手動でタブを変更する | 接続を中断して移動元を破棄してから新しい絞り込みを適用する。次の移動には新しい接続と `discussionNavigation` を作る |
| 閲覧者や対象が変わる | 古い接続を中断してホストの保持情報を消す。同じレコードでも `viewerKey` を更新して `setContext()` を呼ぶ。Provider が変わる場合は要素を作り直す |
| 失権、集計の `accessVersion` 不一致 | パネル、一覧、下書き、移動元を破棄する。改めて認可された情報で再開する |

### フォーカスを移し直す条件

再描画直前に `timeline.shadowRoot?.activeElement` が行そのものか確認します。`document.activeElement` だけでは Shadow DOM 内の行と入力欄を区別できません。行がフォーカスされていた場合だけ、`findVisibleEntry(id)` と照合して ID を控えます。

再描画後、古い行が切断され、他の操作先にフォーカスが移っていないときに限り、同じ ID を再検索します。新しい行があれば `tabIndex = -1` と `focus({ preventScroll: true })` で復元します。非表示・削除済みの行や別の行には移しません。入力欄、行内の編集ボタン、集計ボタンからフォーカスを奪わないでください。非同期描画を使うホストでは描画完了後に接続と閲覧者も再確認します。復帰時に元の操作ボタンが消えていれば、`fallbackFocus` で指定した常設の起動ボタンに戻します。

## ホストの受け入れ試験

| 観点 | 手順と期待結果 |
| --- | --- |
| 移動と復帰 | 幅 390px で下書きの一部を選択し、Enter で「最近の変更」→「活動」を開く。活動行にフォーカスがある。復帰後に元の絞り込み、本文、選択範囲が戻り、集計ボタンにフォーカスがある。Escape で起動ボタンへ戻る |
| パネルを閉じて復帰 | 集計を閉じて起点のボタンが DOM から消えても、復帰後は常設の起動ボタンにフォーカスが戻る |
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

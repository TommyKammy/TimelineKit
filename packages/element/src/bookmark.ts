import { accessErrorCode, type TimelineNavigation } from '@timelinekit/core/controller';
import { readBookmark, type BookmarkChange, type BookmarkSnapshot, type BookmarkStore,
  type BookmarkTarget } from '@timelinekit/core/controller/bookmark';
import type { ReadonlyScope, ReadonlyTimelineEntry } from '@timelinekit/core';
import type { TimelineEntryAction } from './contract.js';

/** Compose with the host's existing entryActions. Only call this for viewers
 * allowed to save a position. The host must reauthorize the write. */
export function bookmarkAction(
  entry: ReadonlyTimelineEntry,
  label: string,
  onSelect: TimelineEntryAction['onSelect'],
): TimelineEntryAction | null {
  return entry.family === 'comment' && entry.contentState === 'visible' && entry.audience === 'participants'
    ? { id: 'bookmark', label, onSelect }
    : null;
}

export interface BookmarkOptions {
  scope: ReadonlyScope;
  accessVersion: string;
  signal: AbortSignal;
  store: BookmarkStore;
  navigation: Pick<TimelineNavigation, 'revealEntry'>;
  /** Dispose the view, host drafts and private panels together. */
  onAccessLost(): void;
  allowChanges?: boolean;
  conversation?: boolean;
  locale?: string;
  /** Replace a native confirmation dialog with a host equivalent. */
  confirmReplace?(message: string): boolean | Promise<boolean>;
}

const same = (a: BookmarkTarget | null, b: BookmarkTarget | null) =>
  a?.entryId === b?.entryId && a?.parentEntryId === b?.parentEntryId;

/** Mount once per authorized context. No storage calls until a user action. */
export function mountBookmarkControls(container: HTMLElement, options: BookmarkOptions) {
  const { store, navigation, scope, accessVersion, conversation } = options;
  const writable = options.allowChanges === true && !!store.update;
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, options.signal]);
  const doc = container.ownerDocument;
  const group = doc.createElement('span');
  const status = doc.createElement('output');
  status.setAttribute('role', 'status');
  const [saveLabel, empty, unknown, conflict, unavailable, resumeLabel, filterNotice, removeLabel,
    retryLabel, checking, hint, edited, resumed, draft, confirmLabel, savedLabel, removed, failed] =
    options.locale?.startsWith('ja')
      ? [
        'ここにしおり', 'しおりはありません', '保存結果を確認できません',
        'しおりが変更されました。再確認してください', '現在表示できません', 'しおりから再開',
        '絞り込みを解除して移動します', 'しおりを外す', '保存結果を確認',
        '確認中…', 'しおりはありません。コメントで「ここにしおり」を選んでください', 'しおりを付けた後に編集されました',
        '再開しました', '下書きを確認してください', 'しおりを置き換えますか？',
        '保存しました', '解除しました', '通信に失敗しました。再試行してください',
      ] as const
      : [
        'Bookmark here', 'No bookmark', 'Update not confirmed',
        'Bookmark changed. Check again.', 'Not available', 'Resume bookmark',
        'Opens the entry without filters', 'Remove bookmark', 'Check update',
        'Checking…', 'No bookmark. Choose Bookmark here on a comment.', 'Edited since bookmarking',
        'Resumed', 'Check your draft', 'Replace your bookmark?',
        'Saved', 'Removed', 'Connection failed. Try again.',
      ] as const;
  const message = (text: string) => { if (!signal.aborted) status.textContent = text; };
  let known: BookmarkSnapshot | undefined;
  let pending: BookmarkChange | undefined;
  let busy = false;
  function button(label: string, action: () => void) {
    const node = doc.createElement('button');
    node.type = 'button';
    node.textContent = label;
    node.onclick = action;
    group.append(node);
    return node;
  }
  const resume = button(resumeLabel, () => run());
  resume.title = filterNotice;
  resume.setAttribute('aria-description', resume.title);
  if (writable) button(removeLabel, () => run(null));
  const retry = button(retryLabel, () => pending && run(undefined, true));
  retry.hidden = true;
  group.append(status);
  if (!signal.aborted) container.append(group);
  signal.addEventListener('abort', () => {
    pending = known = undefined;
    status.textContent = '';
    group.remove();
  }, { once: true });

  const checked = (raw: unknown) => readBookmark(raw, scope, accessVersion, conversation);
  async function read() {
    const value = await store.read({ scope, signal });
    if (!signal.aborted) known = checked(value);
    return known;
  }

  // Undefined resumes, null clears, a target saves. A retry reuses the entire
  // immutable change, including its operation ID and original revision.
  async function run(target?: BookmarkTarget | null, retrying = false) {
    if (busy || signal.aborted || (!writable && target !== undefined)) return;
    if (pending && !retrying) return message(unknown);
    busy = true;
    message(checking);
    try {
      if (!pending) {
        const root = group.getRootNode() as Document | ShadowRoot;
        const focused = root.activeElement;
        const snapshot = target === undefined || !known ? await read() : known;
        if (signal.aborted || !snapshot) return;
        const saved = snapshot.target;
        if (target === undefined) {
          if (root.activeElement !== focused && doc.activeElement !== doc.body) return message('');
          if (!saved) return message(writable ? hint : empty);
          const result = await navigation.revealEntry(saved, { signal, clearFilter: true, revalidate: true });
          if (signal.aborted) return;
          if (result.status === 'shown') return message(result.changed ? edited : resumed);
          if (result.status === 'blocked') return message(draft);
          if (result.status === 'cancelled') return message('');
          if (result.status === 'failed') throw Error();
          known = undefined;
          return message(unavailable);
        }
        if (!target && !saved) return message(empty);
        if (target && saved && !same(target, saved)) {
          const ok = options.confirmReplace ? await options.confirmReplace(confirmLabel) : doc.defaultView?.confirm(confirmLabel);
          if (!ok || signal.aborted) return message('');
        }
        pending = Object.freeze({ scope, signal, accessVersion, target, operationId: crypto.randomUUID(), expectedRevision: snapshot.revision });
      }
      const change = pending;
      const value = await store.update!(change);
      if (signal.aborted) return;
      const result = checked(value);
      if (result.revision !== change.expectedRevision + 1 || !same(result.target, change.target) ||
          result.target?.projectionVersion !== change.target?.projectionVersion) throw Error();
      pending = undefined;
      known = result;
      message(result.target ? savedLabel : removed);
    } catch (error) {
      if (signal.aborted) return;
      let code = (error as { code?: string })?.code;
      if (code === 'IDEMPOTENCY_CONFLICT') {
        pending = known = undefined;
        try { await read(); return message(conflict); }
        catch (reason) { code = (reason as { code?: string })?.code; }
      }
      if (signal.aborted) return;
      if (accessErrorCode(code)) {
        stop.abort();
        options.onAccessLost();
      } else message(pending ? unknown : failed);
    } finally {
      busy = false;
      if (!pending && retry.matches(':focus')) resume.focus({ preventScroll: true });
      retry.hidden = !pending;
    }
  }
  const save = (target: BookmarkTarget) => run(Object.freeze({ ...target }));
  return {
    resume, save, destroy: () => stop.abort(),
    action: (entry: ReadonlyTimelineEntry) => writable && !signal.aborted
      ? bookmarkAction(entry, saveLabel, ({ entryId, projectionVersion }) => save({ entryId, projectionVersion }))
      : null,
  };
}

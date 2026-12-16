import type { ReadonlyScope } from '@timelinekit/core';
import type { TimelineNavigation } from '@timelinekit/core/controller';
import type { TimelineInstance } from './contract.js';
import { readActivitySummary } from '@timelinekit/core/controller/activity-summary';
import type { ConversationHistory, HistoryProvider, HistoryPeriod } from '@timelinekit/core/controller/history';

/** Lazy period controls. The host owns fetching, current results and focus. */
export function mountHistoryPeriods(
  container: HTMLElement,
  labels: Readonly<Record<HistoryPeriod, string>>,
  select: (hours: HistoryPeriod) => void,
): () => void {
  const buttons = ([24, 168] as const).map(hours => {
    const button = container.ownerDocument.createElement('button');
    button.type = 'button';
    button.textContent = labels[hours];
    const click = () => select(hours);
    button.addEventListener('click', click);
    container.append(button);
    return () => {
      button.removeEventListener('click', click);
      button.remove();
    };
  });
  return () => buttons.forEach(remove => remove());
}

// A custom-element host can bind its connection's submissionController
// for reads and supply its own teardown and access-loss handlers.
type SummaryView = Pick<TimelineInstance, 'signal' | 'revealEntry'> & {
  controller: Pick<TimelineInstance['controller'], 'getState' | 'subscribe' | 'invalidate'>;
};

type SummaryOptions = {
  locale?: string;
  timeZone?: string;
} & (
  | { provider: HistoryProvider; view: SummaryView }
  | {
      transport: ConversationHistory;
      scope: ReadonlyScope;
      accessVersion: string;
      view: TimelineNavigation & {
        onHistoryChange(listener: () => void): () => void;
        registerSensitive(handle: { destroy(): void }): () => void;
        revokeAccess(): void;
      };
    }
);

/** Open on user request, after loading this entry. The host owns the trigger
 * and can destroy the panel before replacing its provider or changing routes. */
export function mountActivitySummary(trigger: HTMLButtonElement, container: HTMLElement, options: SummaryOptions) {
  const conversation = 'transport' in options;
  const source = conversation ? options.transport : options.provider;
  const standard = conversation ? undefined : options.view;
  const controller = standard?.controller;
  const state = controller?.getState();
  const access = conversation ? options.accessVersion : state?.accessVersion;
  const scope = conversation ? options.scope : state?.context.scope;
  if (!source.getActivitySummary || !access || !scope || (standard && standard.signal.aborted)) return;
  const ja = options.locale?.toLowerCase().startsWith('ja');
  const labels = ja
    ? { comment: 'コメント', change: '項目変更', activity: '活動', reply: '返信' }
    : { comment: 'Comments', change: 'Changes', activity: 'Activities', reply: 'Replies' };
  const dates = new Intl.DateTimeFormat(options.locale ?? 'en', {
    dateStyle: 'short', timeStyle: 'medium', timeZone: options.timeZone ?? 'UTC',
  });
  const doc = container.ownerDocument;
  const panel = doc.createElement('section');
  panel.setAttribute('aria-label', trigger.textContent || (ja ? '最近の変更' : 'Recent changes'));
  const live = doc.createElement('div');
  live.setAttribute('role', 'status');
  const interval = doc.createElement('div');
  const status = doc.createElement('div');
  const results = doc.createElement('div');
  const notice = doc.createElement('div');
  const button = (parent: HTMLElement, title: string, run: () => void) => {
    const node = doc.createElement('button');
    node.type = 'button';
    node.textContent = title;
    node.onclick = run;
    parent.append(node);
    return node;
  };
  let active: AbortController | undefined;
  let closed = false;
  let period: HistoryPeriod = 24;
  const cleanups: Array<() => void> = [];
  function destroy() {
    if (closed) return;
    closed = true;
    trigger.setAttribute('aria-expanded', 'false');
    panel.remove();
    results.replaceChildren();
    status.textContent = '';
    interval.textContent = '';
    cleanups.forEach(fn => fn());
    active?.abort();
  }
  function close() {
    destroy();
    trigger.focus();
  }
  function invalidate() {
    if (closed) return;
    active?.abort();
    notice.textContent = interval.textContent = '';
    results.replaceChildren();
    status.textContent = ja ? '履歴が変わりました。再集計してください。' : 'History changed. Refresh the summary.';
  }
  const controls = ([24, 168] as const).map(hours =>
    button(panel, hours === 24 ? (ja ? '24時間' : '24 hours') : (ja ? '7日間' : '7 days'), () => load(hours)));
  button(panel, ja ? '再集計' : 'Refresh', () => load(period));
  button(panel, ja ? '閉じる' : 'Close', close);
  live.append(interval, notice, results);
  status.setAttribute('role', 'status');
  panel.append(live, status);
  function filterNotice() {
    const message = controller?.getState().filter.eventTypes?.length
      ? (ja ? '移動すると絞り込みを解除します。' : 'Opening a result clears the filter.') : '';
    if (message !== notice.textContent) notice.textContent = message;
  }
  panel.onkeydown = event => {
    if (event.key === 'Escape' && !event.isComposing) {
      event.stopPropagation();
      close();
    }
  };
  async function load(hours: HistoryPeriod) {
    if (closed || !scope) return;
    if (!source.getActivitySummary) return destroy();
    period = hours;
    controls.forEach((node, i) => node.setAttribute('aria-pressed', String(i === (hours === 24 ? 0 : 1))));
    active?.abort();
    const { signal } = active = new AbortController();
    results.replaceChildren();
    notice.textContent = interval.textContent = '';
    status.textContent = ja ? '集計中…' : 'Loading…';
    const request = { scope, periodHours: hours, signal };
    try {
      const raw = await source.getActivitySummary(request);
      if (signal.aborted) return;
      const data = readActivitySummary(raw, request, conversation);
      if (data.accessVersion !== access) throw { code: 'VIEW_CHANGED' };
      status.textContent = '';
      filterNotice();
      for (const { family, first, count } of data.buckets) {
        const title = labels[family] + ' ' + count;
        const target = first && { ...first };
        const item = button(results, title, async () => {
          if (!target || signal.aborted) return;
          const result = await options.view.revealEntry(target, { revalidate: true, clearFilter: true, signal });
          if (signal.aborted) return;
          if (result.status === 'unavailable') invalidate();
          else if (result.status === 'shown') status.textContent = ja ? '最初の履歴に移動しました。' : 'First entry shown.';
          else if (result.status !== 'cancelled') status.textContent = ja ? '移動できません。もう一度お試しください。' : 'Cannot open. Try again.';
        });
        item.disabled = !first;
      }
      interval.textContent = dates.format(Date.parse(data.from)) + (ja ? ' 〜 集計時点 ' : ' – As of ') +
        dates.format(Date.parse(data.until)) + ' ' + dates.resolvedOptions().timeZone;
    } catch (error) {
      if (signal.aborted) return;
      const code = (error as { code?: string })?.code;
      if (code === 'VIEW_CHANGED' || code === 'SESSION_EXPIRED' || code === 'ACCESS_DENIED') {
        destroy();
        if (conversation) options.view.revokeAccess();
        else controller?.invalidate({ reason: 'access' });
      } else status.textContent = ja ? '集計できません。再集計してください。' : 'Could not load. Refresh to retry.';
    }
  }
  if (conversation) {
    cleanups.push(options.view.onHistoryChange(invalidate));
    cleanups.push(options.view.registerSensitive({ destroy }));
  } else if (standard && controller && state) {
    const generation = state.generations.access;
    standard.signal.addEventListener('abort', destroy, { once: true });
    cleanups.push(() => standard.signal.removeEventListener('abort', destroy));
    cleanups.push(controller.subscribe(next => {
      if (next.accessVersion !== access || next.generations.access !== generation) destroy();
      else if (next.stale || next.phase === 'loading') invalidate();
      else if (results.childElementCount) filterNotice();
    }));
  }
  if (closed) return;
  trigger.setAttribute('aria-expanded', 'true');
  container.append(panel);
  controls[0]!.focus();
  void load(period);
  return { destroy, invalidate, close };
}

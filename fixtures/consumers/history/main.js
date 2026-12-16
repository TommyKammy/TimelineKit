// M0/M1 interaction prototype. The host supplies deterministic, already authorized
// rows. No network contract or production paging changes are assumed here.
import { createTimeline } from '@timelinekit/element';
import { historyFeatures } from '@timelinekit/core/controller/history';

globalThis.startHistory = (first, legacy) => {
  const actions = document.querySelector('nav');
  const result = document.querySelector('output');
  const calls = [];
  const { scope, entries: [base] } = first;
  const rows = [54, 53, 52, 51, 50, 49, 48].map((n, index) => ({
    ...base, id: 'row-' + n, source: { ...base.source, eventId: 'source-' + n },
    recordedAt: new Date(Date.UTC(2026, 11, 16, 11 - index * 8)).toISOString(),
    content: { kind: 'comment', body: { format: 'plain', text: 'Comment ' + n } },
  }));
  const page = start => ({
    ...first, viewId: 'window-' + calls.length, nextCursor: null,
    entries: rows.slice(start, start + 3),
  });
  let boundary;
  const provider = {
    async list(request) {
      // Use refresh only to render the selected mock window with v0.3.
      if (boundary) {
        const entryId = boundary;
        boundary = undefined;
        return (await provider.listNewer({ ...request, entryId })).page;
      }
      calls.push('list');
      return page(4);
    },
  };
  if (!legacy) Object.assign(provider, {
    async listAround({ entryId }) {
      calls.push('around');
      return page(rows.findIndex(row => row.id === entryId));
    },
    async listNewer({ entryId, limit }) {
      calls.push('newer');
      const start = Math.max(0, rows.findIndex(row => row.id === entryId) - limit + 1);
      return { page: page(start), hasNewer: start > 0 };
    },
    async getActivitySummary({ periodHours }) {
      calls.push(periodHours);
      const until = '2026-12-16T12:00:00.000Z';
      const from = new Date(Date.parse(until) - periodHours * 3600000).toISOString();
      const matches = rows.filter(row => from <= row.recordedAt && row.recordedAt < until);
      return { scope, accessVersion: first.accessVersion, from, until,
        buckets: [{ family: 'comment', count: matches.length, first: { entryId: matches.at(-1).id } }] };
    },
  });
  const view = createTimeline(document.querySelector('main'), {
    provider, context: { scope, viewerKey: 'demo' }, pageSize: 3,
    createSubmissionId: () => crypto.randomUUID(),
  });
  const features = historyFeatures(provider, 3);
  const button = (parent, label, click) => {
    const control = document.createElement('button');
    control.type = 'button';
    control.textContent = label;
    control.addEventListener('click', click);
    parent.append(control);
    return control;
  };
  const ids = () => view.controller.getState().entries.map(row => row.id);
  if (features.newer) {
    const next = button(actions, 'この後の履歴', async () => {
      if (!ids().length) return;
      next.disabled = true;
      boundary = ids()[0];
      await view.controller.refresh();
      next.disabled = ids()[0] === rows[0].id;
    });
  }
  let disposed = false, cleanup, active;
  async function show(periodHours) {
    active?.abort();
    const current = active = new AbortController();
    result.replaceChildren();
    const { buckets: [bucket] } = await provider.getActivitySummary({
      scope, periodHours, signal: current.signal,
    });
    if (current.signal.aborted) return;
    button(result, 'コメント ' + bucket.count, async () => {
      await view.revealEntry(bucket.first);
      actions.firstElementChild.disabled = ids()[0] === rows[0].id;
    });
  }
  if (features.summary) {
    const open = button(actions, '最近の変更', async () => {
      open.disabled = true;
      const { mountHistoryPeriods } = await import('@timelinekit/element/history');
      if (disposed) return;
      cleanup = mountHistoryPeriods(actions, { 24: '24時間', 168: '7日間' }, show);
      await show(24);
    });
  }
  globalThis.demo = { calls, ids, view, provider, dispose() {
    disposed = true;
    active?.abort();
    cleanup?.();
    actions.replaceChildren();
    result.replaceChildren();
    view.destroy();
  } };
};

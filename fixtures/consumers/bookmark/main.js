// M0/M1 mock host. Fixed synthetic records and a single viewer only.
// Storage and delayed responses here are test fixtures, not an SDK store.
import '@timelinekit/element/define';

globalThis.startBookmark = (first, legacy) => {
  const timeline = document.querySelector('timeline-kit');
  const output = document.querySelector('output');
  const nav = document.querySelector('nav');
  const viewerKey = 'fixture';
  const key = 'tk-demo:' + JSON.stringify([viewerKey, first.scope]);
  const calls = [];
  const connection = new AbortController();
  const { signal } = connection;
  const button = (text, action) => {
    const node = document.createElement('button');
    node.type = 'button';
    node.textContent = text;
    node.onclick = action;
    nav.append(node);
    return node;
  };
  const rows = [3, 2, 1].map(n => ({
    ...first.entries[0], id: 'comment-' + n,
    recordedAt: new Date(Date.UTC(2026, 11, 16, n)).toISOString(),
    source: { name: 'demo', eventId: 'source-' + n },
    content: { kind: 'comment', body: { format: 'plain', text: 'コメント ' + n } },
  }));
  const page = start => ({ ...first, viewId: 'view-' + calls.length,
    entries: rows.slice(start, start + 2), nextCursor: null });
  let revoked = false;
  const provider = {
    async list() {
      calls.push('list');
      if (revoked) throw { code: 'FORBIDDEN' };
      return page(0);
    },
  };
  if (!legacy) provider.listAround = async ({ entryId }) => {
    calls.push('around');
    if (revoked) throw { code: 'FORBIDDEN' };
    return page(rows.findIndex(row => row.id === entryId));
  };
  const store = {
    async read() {
      calls.push('read');
      return { scope: first.scope, accessVersion: first.accessVersion,
        target: null, revision: 0, ...JSON.parse(sessionStorage.getItem(key)) };
    },
    async update({ target, expectedRevision }) {
      calls.push(target ? 'save' : 'clear');
      const revision = JSON.parse(sessionStorage.getItem(key))?.revision ?? 0;
      if (revision !== expectedRevision) throw Error('conflict');
      sessionStorage.setItem(key, JSON.stringify({ target, revision: revision + 1 }));
      return { scope: first.scope, accessVersion: first.accessVersion, target, revision: revision + 1 };
    },
  };
  timeline.configure({ provider, context: { scope: first.scope, viewerKey },
    createSubmissionId: () => crypto.randomUUID() });
  if (provider.listAround) {
    const enable = button('しおり', async () => {
      const controller = timeline.submissionController;
      if (!controller?.getState().accessVersion || enable.hasAttribute('aria-busy')) return;
      const generation = controller.getState().generations.access;
      const current = () => !signal.aborted && controller === timeline.submissionController &&
        controller.getState().generations.access === generation;
      enable.setAttribute('aria-busy', 'true');
      const modules = await Promise.all([
        import('@timelinekit/core/controller/bookmark'),
        import('@timelinekit/element/bookmark'),
        import('@timelinekit/element/navigation'),
      ]).catch(() => null);
      if (!current()) return;
      enable.removeAttribute('aria-busy');
      if (!modules) {
        output.textContent = 'しおりを読み込めませんでした。もう一度開いてください。';
        return;
      }
      const [{ bookmarkFeatures }, { bookmarkAction }, { bindHostNavigation }] = modules;
      const features = bookmarkFeatures(provider, store, true);
      if (!features.resume) return;
      const stop = controller.subscribe(state => {
        if (state.generations.access !== generation || state.phase === 'destroyed') {
          connection.abort();
          nav.replaceChildren();
          output.textContent = '';
        }
      });
      signal.addEventListener('abort', stop, { once: true });
      const focused = enable.matches(':focus');
      enable.remove();
      async function change(target) {
        const { revision } = await store.read({ scope: first.scope, signal });
        if (!current()) return;
        await store.update({ scope: first.scope, signal, operationId: crypto.randomUUID(), target, expectedRevision: revision });
        if (current()) output.textContent = target ? '保存しました' : '解除しました';
      }
      if (features.save) timeline.entryActions = entry => {
        if (!current()) return [];
        const action = bookmarkAction(entry, 'ここにしおり', ({ entryId, projectionVersion }) =>
          change({ entryId, projectionVersion }));
        return action ? [action] : [];
      };
      const navigation = bindHostNavigation(timeline, {
        signal,
        getMode: () => timeline.hasAttribute('data-resumed'),
        modeFor: () => true,
        applyMode(resumed) {
          timeline.toggleAttribute('data-resumed', resumed);
          timeline.dictionary = resumed ? { 'timeline.filterAll': 'すべての種別' } : undefined;
        },
      });
      const resume = button('しおりから再開', async () => {
        const { target } = await store.read({ scope: first.scope, signal });
        if (!current()) return;
        if (!target) { output.textContent = 'しおりはありません'; return; }
        const result = await navigation.revealEntry(target, { revalidate: true, clearFilter: true, signal });
        if (!current() || result.status !== 'shown') return;
        output.textContent = '再開しました';
      });
      button('元の表示に戻る', () => navigation.restorePosition());
      if (features.save) button('しおりを外す', () => change(null));
      if (focused) resume.focus({ preventScroll: true });
    });
  }
  globalThis.bookmarkDemo = { calls, store, timeline, revoke() { revoked = true; timeline.refresh(); } };
};

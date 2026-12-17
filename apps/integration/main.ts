/**
 * T4 integration page.
 *
 * The page is a thin host record-detail surface:
 * - same-origin demo login (loopback-only, opt-in, not production auth);
 * - the HttpOnly session cookie is never read or written by this script;
 * - only the CSRF token from the login JSON is kept, in memory;
 * - `examples/host/src/http-provider.ts` is imported directly (browser-safe
 *   module, no Node server entry);
 * - `createTimeline` mounts the standard element and composer;
 * - a host SSE notification calls `invalidate({reason:'access'})` when the
 *   server changed disclosure rules, so old DOM, drafts, and frozen bodies are
 *   discarded instead of being silently kept.
 */

import { createTimeline } from '@timelinekit/element';
import type { TimelineDictionary, TimelineInstance } from '@timelinekit/element';
import { ja } from '@timelinekit/element/locales/ja';
import type { TimelineController } from '@timelinekit/core/controller';

// @ts-ignore Explicit .ts specifier: Vite serves the browser-safe source.
import { createHttpTimelineProvider, createBookmarkRequest } from '../../examples/host/src/http-provider.ts';
import {
  RECORDS,
  RECORD_IDS,
  ROLES,
  ROLE_IDS,
  scopeFor,
  type RecordId,
  type RoleId,
} from './src/domain.ts';

type Session = {
  readonly roleId: RoleId;
  readonly viewerKey: string;
  readonly tenantId: string;
  readonly actorLabel: string;
  readonly csrfToken: string;
};

const envId = new URLSearchParams(location.search).get('env') ?? 'dev';
const basePath = `/env/${encodeURIComponent(envId)}/`;
const baseUrl = new URL(basePath, location.origin).href;

const dictionary: TimelineDictionary = Object.freeze({
  ...ja,
  'eventType.record.created': 'レコード登録',
  'eventType.record.fieldsChanged': '項目変更',
  'eventType.comment.created': 'コメント',
  'eventType.approval.decided': '承認',
  'eventType.operation.committed': '業務確定',
  'eventType.fulfillment.completed': '外部完了',
  'eventType.automation.failed': '自動処理失敗',
});

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (found === null) {
    throw new Error(`missing element #${id}`);
  }
  return found as T;
}

const signinPanel = element<HTMLElement>('signin-panel');
const appPanel = element<HTMLElement>('app-panel');
const signinStatus = element<HTMLElement>('signin-status');
const appStatus = element<HTMLElement>('app-status');
const roleButtons = element<HTMLElement>('role-buttons');
const recordSelect = element<HTMLSelectElement>('record-select');
const roleSelect = element<HTMLSelectElement>('role-select');
const signoutButton = element<HTMLButtonElement>('signout-button');
const switchRoleButton = element<HTMLButtonElement>('switch-role-button');
const recordKicker = element<HTMLElement>('record-kicker');
const appHeading = element<HTMLElement>('app-heading');
const recordViewer = element<HTMLElement>('record-viewer');
const metaSubject = element<HTMLElement>('meta-subject');
const metaViewer = element<HTMLElement>('meta-viewer');
const useBookmarks = new URLSearchParams(location.search).get('bookmarks') === '1';
const bookmarkBar = element<HTMLElement>('bookmarks');
const mount = element<HTMLElement>('timeline-mount');
const details = element<HTMLElement>('entry-details');
const detailsId = element<HTMLElement>('entry-details-id');

let session: Session | null = null;
let recordId: RecordId = 'incident';
let timeline: TimelineInstance | null = null;
let controller: TimelineController | null = null;
let events: EventSource | null = null;

/**
 * Login attempts are serialized in the UI. The epoch invalidates a late login
 * completion after sign-out or a newer attempt; the browser's Set-Cookie side
 * effect cannot be undone from script, so the UI must not let two logins race.
 */
let authEpoch = 0;
/**
 * The single network attempt currently in flight. Sign-out invalidates its UI
 * result via `authEpoch`, but the attempt keeps this slot and the controls
 * disabled until it settles, because its Set-Cookie side effect cannot be
 * cancelled from script. A new login must never race an older response.
 */
let activeLoginEpoch: number | null = null;

function setControlsBusy(busy: boolean): void {
  for (const button of roleButtons.querySelectorAll<HTMLButtonElement>('button')) {
    button.disabled = busy;
  }
  roleSelect.disabled = busy;
  switchRoleButton.disabled = busy;
  recordSelect.disabled = busy;
}

function beginLogin(): number | null {
  if (activeLoginEpoch !== null) {
    return null;
  }
  const epoch = ++authEpoch;
  activeLoginEpoch = epoch;
  setControlsBusy(true);
  return epoch;
}

function finishLogin(epoch: number): void {
  if (activeLoginEpoch !== epoch) {
    return;
  }
  activeLoginEpoch = null;
  setControlsBusy(false);
  if (epoch !== authEpoch) {
    signinStatus.textContent =
      '前のサインイン要求が完了しました。利用者を選び直してください。';
  }
}

for (const option of RECORD_IDS) {
  const record = RECORDS[option];
  const node = document.createElement('option');
  node.value = option;
  node.textContent = `${record.label}（${record.subjectId}）`;
  recordSelect.append(node);
}

for (const roleId of ROLE_IDS) {
  const role = ROLES[roleId];
  const option = document.createElement('option');
  option.value = roleId;
  option.textContent = role.label;
  roleSelect.append(option);

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'button button-primary';
  button.dataset.role = roleId;
  button.textContent = `${role.label}としてサインイン（デモ）`;
  button.title =
    roleId === 'agent'
      ? '関係者向けコメントと内部メモを閲覧・投稿できます'
      : '関係者向けコメントだけを閲覧・投稿できます';
  button.addEventListener('click', () => {
    void signIn(roleId);
  });
  roleButtons.append(button);
}

function setStatus(text: string): void {
  appStatus.textContent = text;
}

function updateRecordUi(): void {
  const record = RECORDS[recordId];
  recordKicker.textContent = `${record.label} / ${record.subjectId}`;
  appHeading.textContent = record.title;
  metaSubject.textContent = `${record.subjectType} / ${record.subjectId}`;
  document.title = `${record.title} | TimelineKit 統合例`;
  appPanel.dataset.recordType = record.subjectType;
  appPanel.dataset.recordId = record.subjectId;
  recordSelect.value = recordId;
}

function updateViewerUi(): void {
  if (session === null) {
    return;
  }
  const record = RECORDS[recordId];
  recordViewer.textContent = `${record.label} を ${session.actorLabel} として表示しています。`;
  metaViewer.textContent = `${session.actorLabel}（${session.viewerKey}）`;
  appPanel.dataset.viewerKey = session.viewerKey;
  appPanel.dataset.role = session.roleId;
  roleSelect.value = session.roleId;
}

function destroyTimeline(): void {
  events?.close();
  events = null;
  controller = null;
  if (timeline !== null) {
    try {
      timeline.destroy();
    } catch {
      // A destroy failure must not keep the old DOM or listeners around.
    }
    timeline = null;
  }
  mount.replaceChildren();
}

function accessChanged(): void {
  if (controller === null) {
    return;
  }
  setStatus('権限が変更されたため、前の内容を破棄して再読み込みしました。');
  controller.invalidate({ reason: 'access' });
  void controller.refresh().catch(() => {
    // The element surfaces the failure in its own status region.
  });
}

// Explicit demo opt-in. Fetch the optional modules only after a toolbar or row action.
function bookmarkActions(session: Session) {
  let view: TimelineInstance;
  let active: ReturnType<typeof import('@timelinekit/element/bookmark').mountBookmarkControls> | undefined;
  const writable = session.roleId === 'agent';
  const open = document.createElement('button');
  open.textContent = 'しおり';
  open.type = 'button';
  async function load() {
    if (active) return active;
    const state = view.controller.getState();
    const { accessVersion, context, generations } = state;
    if (view.signal.aborted || !accessVersion || open.hasAttribute('aria-busy')) return;
    open.setAttribute('aria-busy', 'true');
    try {
      const { mountBookmarkControls, bindHostNavigation, bindBookmarkStore } = await import('./src/bookmarks.ts');
      const current = view.controller.getState();
      if (view.signal.aborted || current.generations.access !== generations.access ||
          current.accessVersion !== accessVersion) return;
      const navigation = bindHostNavigation(view, {
        signal: view.signal, getMode: () => true, modeFor: () => true, applyMode() {},
      });
      const auth = writable ? { csrfToken: session.csrfToken } : {};
      const store = bindBookmarkStore({ baseUrl, scope: context.scope, ...auth },
        createBookmarkRequest(baseUrl, auth.csrfToken));
      const focused = open.matches(':focus');
      bookmarkBar.replaceChildren();
      active = mountBookmarkControls(bookmarkBar, {
        store, scope: context.scope, accessVersion, navigation, locale: 'ja',
        signal: navigation.signal, allowChanges: writable,
        onAccessLost() { view.controller.invalidate({ reason: 'access' }); setStatus('閲覧権限を確認してください。'); },
      });
      const back = document.createElement('button');
      back.type = 'button';
      back.textContent = '元の表示に戻る';
      back.onclick = () => void navigation.restorePosition();
      bookmarkBar.append(back);
      navigation.signal.addEventListener('abort', () => {
        active = undefined;
        if (!view.signal.aborted) bookmarkBar.replaceChildren(open);
      }, { once: true });
      if (focused) active.resume.focus({ preventScroll: true });
      return active;
    } catch {
      if (!view.signal.aborted && view.controller.getState().generations.access === generations.access)
        setStatus('しおりを読み込めませんでした。もう一度開いてください。');
    } finally {
      open.removeAttribute('aria-busy');
    }
  }
  const entryActions: import('@timelinekit/element').TimelineEntryActionsResolver = entry =>
    writable && entry.family === 'comment' && entry.contentState === 'visible' && entry.audience === 'participants'
      ? [{ id: 'bookmark', label: 'ここにしおり', async onSelect({ entryId, projectionVersion }) {
          await (await load())?.save({ entryId, projectionVersion });
        } }] : [];
  return { entryActions, connect(instance: TimelineInstance) {
    view = instance;
    open.onclick = () => void load();
    bookmarkBar.replaceChildren(open);
    bookmarkBar.hidden = false;
    view.signal.addEventListener('abort', () => {
      bookmarkBar.replaceChildren();
      bookmarkBar.hidden = true;
    }, { once: true });
  } };
}

function startTimeline(nextSession: Session): void {
  destroyTimeline();
  session = nextSession;
  signinPanel.hidden = true;
  appPanel.hidden = false;
  details.hidden = true;
  setStatus('');
  updateRecordUi();
  updateViewerUi();

  const provider = createHttpTimelineProvider({
    baseUrl,
    csrfToken: nextSession.csrfToken,
    newer: useBookmarks,
  });

  const bookmarks = useBookmarks ? bookmarkActions(nextSession) : null;
  timeline = createTimeline(mount, {
    ...(bookmarks && { entryActions: bookmarks.entryActions }),
    provider,
    context: {
      scope: scopeFor(RECORDS[recordId]),
      viewerKey: nextSession.viewerKey,
    },
    createSubmissionId: () => crypto.randomUUID(),
    dictionary,
    locale: 'ja-JP',
    timeZone: 'Asia/Tokyo',
    theme: 'auto',
    // Keep automatic status follow-up out of the deterministic browser suite;
    // the host still exposes the manual same-ID lookup.
    submissionPollIntervalMs: 60_000,
    onOpenEntry({ entryId }) {
      details.hidden = false;
      detailsId.textContent = `項目ID: ${entryId}`;
    },
  });
  controller = timeline.controller;
  bookmarks?.connect(timeline);

  events = new EventSource(`${basePath}events`);
  events.addEventListener('ready', () => {
    appPanel.dataset.events = 'ready';
  });
  events.addEventListener('access-changed', accessChanged);

  appHeading.focus();
}

// Mount listeners are registered exactly once; the standard view is destroyed
// and recreated per role, but the host container and its listener are not.
mount.addEventListener('timeline-state-change', (event) => {
  const detail = (event as CustomEvent<{ submissionPhase?: string }>).detail;
  if (typeof detail?.submissionPhase === 'string') {
    appPanel.dataset.submissionPhase = detail.submissionPhase;
  }
});

async function login(roleId: RoleId): Promise<Session> {
  const role = ROLES[roleId];
  const response = await fetch(`${basePath}demo/session`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ user: role.user, password: role.password }),
  });
  if (!response.ok) {
    throw new Error('demo login failed');
  }
  const value = (await response.json()) as {
    viewer?: {
      tenantId?: unknown;
      viewerKey?: unknown;
      actor?: { label?: unknown };
    };
    csrfToken?: unknown;
  };
  const viewerKey = value.viewer?.viewerKey;
  const tenantId = value.viewer?.tenantId;
  const actorLabel = value.viewer?.actor?.label;
  const csrfToken = value.csrfToken;
  if (
    typeof viewerKey !== 'string' ||
    typeof tenantId !== 'string' ||
    typeof actorLabel !== 'string' ||
    typeof csrfToken !== 'string'
  ) {
    throw new Error('demo login response was incomplete');
  }
  return {
    roleId,
    viewerKey,
    tenantId,
    actorLabel,
    csrfToken,
  };
}

async function signIn(roleId: RoleId): Promise<void> {
  const epoch = beginLogin();
  if (epoch === null) {
    return;
  }
  signinStatus.textContent = 'サインインしています…';
  try {
    const next = await login(roleId);
    if (epoch !== authEpoch) {
      return;
    }
    signinStatus.textContent = '';
    startTimeline(next);
  } catch {
    if (epoch === authEpoch) {
      signinStatus.textContent =
        'サインインできませんでした。デモログインの応答を確認してください。';
    }
  } finally {
    finishLogin(epoch);
  }
}

async function switchRoleTo(roleId: RoleId): Promise<void> {
  const epoch = beginLogin();
  if (epoch === null) {
    return;
  }
  // Discard the old viewer's DOM, drafts, and unresolved submission before
  // the network login starts. A failed switch must not restore them.
  destroyTimeline();
  session = null;
  details.hidden = true;
  delete appPanel.dataset.viewerKey;
  delete appPanel.dataset.role;
  delete appPanel.dataset.submissionPhase;
  delete appPanel.dataset.events;
  metaViewer.textContent = '切り替え中です。';
  setStatus('別の利用者としてサインインしています…');
  try {
    const next = await login(roleId);
    if (epoch !== authEpoch) {
      return;
    }
    startTimeline(next);
  } catch {
    if (epoch === authEpoch) {
      setStatus(
        '利用者を切り替えられませんでした。サインイン画面から選び直してください。',
      );
      signinStatus.textContent =
        '利用者を切り替えられませんでした。デモログインの応答を確認してください。';
      signinPanel.hidden = false;
    }
  } finally {
    finishLogin(epoch);
  }
}

recordSelect.addEventListener('change', () => {
  const value = recordSelect.value;
  if (value !== 'incident' && value !== 'purchase') {
    return;
  }
  recordId = value;
  updateRecordUi();
  updateViewerUi();
  details.hidden = true;
  if (controller !== null && session !== null) {
    controller.setContext({
      scope: scopeFor(RECORDS[recordId]),
      viewerKey: session.viewerKey,
    });
  }
  setStatus('表示するレコードを切り替えました。');
});

switchRoleButton.addEventListener('click', () => {
  const next = roleSelect.value;
  if (next !== 'agent' && next !== 'requester') {
    return;
  }
  void switchRoleTo(next);
});

signoutButton.addEventListener('click', () => {
  // Reject the in-flight attempt's UI result immediately and discard what is on
  // screen. Its Set-Cookie side effect still lands later, so keep a new login
  // blocked until that attempt settles; only then release the controls.
  authEpoch += 1;
  destroyTimeline();
  session = null;
  appPanel.hidden = true;
  signinPanel.hidden = false;
  if (activeLoginEpoch === null) {
    setControlsBusy(false);
    signinStatus.textContent =
      '表示を終了しました。デモセッションはブラウザを閉じるまで残ります。';
  } else {
    setControlsBusy(true);
    signinStatus.textContent =
      '表示を終了しました。前のサインイン要求が完了するまで、新しいサインインはお待ちください。';
  }
  delete appPanel.dataset.viewerKey;
  delete appPanel.dataset.role;
  delete appPanel.dataset.submissionPhase;
  delete appPanel.dataset.events;
});

/**
 * T2 demo: the same authorized projections rendered by `<timeline-kit>` and by
 * `createTimeline`.
 *
 * This is intentionally a thin host page, not a product shell. The provider is
 * an in-memory, read-only example: it does not persist, authorize, or page with
 * opaque cursors. Posting is not implemented in this build (T3), so no input
 * control or submit button is shown.
 */

import '/packages/element/src/define.ts';
import { createTimeline } from '/packages/element/src/index.ts';
import { ja } from '/packages/element/src/locales/ja.ts';
import type {
  RestrictedEntry,
  Scope,
  TimelineEntry,
  TimelinePage,
  VisibleEntry,
} from '@timelinekit/core';
import type { TimelineProvider } from '@timelinekit/core/controller';

const scope: Scope = {
  tenantId: 'tenant_demo',
  subject: { type: 'incident', id: 'INC-DEMO-001' },
};

type EntrySeed =
  | Omit<Extract<VisibleEntry, { family: 'comment' }>, 'schemaVersion' | 'scope'>
  | Omit<Extract<VisibleEntry, { family: 'change' }>, 'schemaVersion' | 'scope'>
  | Omit<Extract<VisibleEntry, { family: 'activity' }>, 'schemaVersion' | 'scope'>
  | Omit<RestrictedEntry, 'schemaVersion' | 'scope'>;

function entry(value: EntrySeed): TimelineEntry {
  if (value.contentState === 'visible') {
    const { content } = value;
    switch (content.kind) {
      case 'comment':
        return { schemaVersion: 1, scope, ...value, family: 'comment', content };
      case 'change':
        return { schemaVersion: 1, scope, ...value, family: 'change', content };
      case 'activity':
        return { schemaVersion: 1, scope, ...value, family: 'activity', content };
    }
  }
  return { schemaVersion: 1, scope, ...value };
}

const entries: TimelineEntry[] = [
  entry({
    id: 'demo_comment_1',
    projectionVersion: 1,
    family: 'comment',
    eventType: 'comment.created',
    recordedAt: '2026-11-30T05:30:00.000Z',
    audience: 'participants',
    actor: { kind: 'user', id: 'user_b', label: '利用者B' },
    summary: '関係者向けコメントが追加されました',
    source: { name: 'demo-host' },
    contentState: 'visible',
    content: {
      kind: 'comment',
      body: {
        format: 'plain',
        text: '画面が固まります。再起動後も同じです。\n再現手順を添えました。',
      },
    },
  }),
  entry({
    id: 'demo_internal_1',
    projectionVersion: 1,
    family: 'comment',
    eventType: 'comment.created',
    recordedAt: '2026-11-30T04:15:00.000Z',
    audience: 'internal',
    actor: { kind: 'user', id: 'user_a', label: '担当者A' },
    summary: '内部メモが追加されました',
    source: { name: 'demo-host' },
    contentState: 'visible',
    content: {
      kind: 'comment',
      body: {
        format: 'plain',
        text: '内部メモ: 再現環境で確認中です。関係者には共有していません。',
      },
    },
  }),
  entry({
    id: 'demo_change_1',
    projectionVersion: 1,
    family: 'change',
    eventType: 'record.fieldsChanged',
    recordedAt: '2026-11-30T03:10:00.000Z',
    occurredAt: '2026-11-30T03:09:58.000Z',
    audience: 'participants',
    actor: { kind: 'user', id: 'user_a', label: '担当者A' },
    summary: '状態・期限・メモが変更されました',
    source: { name: 'demo-host' },
    contentState: 'visible',
    content: {
      kind: 'change',
      changes: [
        {
          fieldId: 'status',
          label: '状態',
          before: { state: 'value', value: '対応中' },
          after: { state: 'value', value: '解決済み' },
        },
        {
          fieldId: 'due',
          label: '期限',
          before: { state: 'absent' },
          after: { state: 'value', value: '2026-12-01' },
        },
        {
          fieldId: 'note',
          label: 'メモ',
          before: { state: 'value', value: null },
          after: { state: 'value', value: '' },
        },
        {
          fieldId: 'owner',
          label: '担当',
          before: { state: 'value', value: '旧担当' },
          after: { state: 'redacted' },
        },
      ],
    },
  }),
  entry({
    id: 'demo_automation_1',
    projectionVersion: 1,
    family: 'activity',
    eventType: 'automation.failed',
    recordedAt: '2026-11-30T02:05:00.000Z',
    audience: 'participants',
    actor: { kind: 'service', label: '連携サービス' },
    summary: '自動処理に失敗し、担当者確認が必要です',
    source: { name: 'automation' },
    contentState: 'visible',
    content: { kind: 'activity' },
  }),
  entry({
    id: 'demo_unknown_1',
    projectionVersion: 1,
    family: 'activity',
    eventType: 'host.custom.event',
    recordedAt: '2026-11-30T00:20:00.000Z',
    audience: 'participants',
    actor: { kind: 'system', label: 'ホスト' },
    summary: 'ホスト固有の活動が記録されました',
    source: { name: 'demo-host' },
    contentState: 'visible',
    content: { kind: 'activity' },
  }),
  entry({
    id: 'demo_comment_2',
    projectionVersion: 1,
    family: 'comment',
    eventType: 'comment.created',
    recordedAt: '2026-11-29T23:40:00.000Z',
    audience: 'participants',
    actor: { kind: 'user', id: 'user_c', label: '利用者C' },
    summary: '関係者向けコメントが追加されました',
    source: { name: 'demo-host' },
    contentState: 'visible',
    content: {
      kind: 'comment',
      body: { format: 'plain', text: '前の日のコメントです。' },
    },
  }),
  entry({
    id: 'demo_deleted_1',
    projectionVersion: 2,
    family: 'activity',
    eventType: 'record.created',
    recordedAt: '2026-11-28T14:00:00.000Z',
    audience: 'participants',
    actor: { kind: 'system', label: 'ホスト' },
    summary: 'レコードが登録されました',
    source: { name: 'demo-host' },
    contentState: 'deleted',
  }),
];

function provider(): TimelineProvider {
  return {
    async list(request): Promise<TimelinePage> {
      return {
        scope: request.scope,
        viewId: 'demo-view',
        accessVersion: 'demo-access',
        entries,
        nextCursor: null,
        capabilities: { commentAudiences: [], maxCommentBytes: 0 },
      };
    },
  };
}

type TimelineElementHandle = HTMLElement & {
  configure: (config: unknown) => void;
  theme?: string;
  locale?: string;
  dictionary?: Record<string, string>;
};

const element = document.querySelector<TimelineElementHandle>('#incident-timeline');
if (element) {
  element.configure({
    context: { scope, viewerKey: 'demo-viewer' },
    provider: provider(),
    createSubmissionId: () => crypto.randomUUID(),
    dictionary: ja,
    locale: 'ja-JP',
    timeZone: 'Asia/Tokyo',
    theme: 'light',
  });
}

const themeSelect = document.querySelector<HTMLSelectElement>('#theme-select');
const localeSelect = document.querySelector<HTMLSelectElement>('#locale-select');

themeSelect?.addEventListener('change', () => {
  document.documentElement.dataset.demoTheme = themeSelect.value;
  if (element) {
    element.theme = themeSelect.value;
  }
  // The function-API mount is a host-owned element, so the demo applies the
  // same display attribute to both instances without recreating either one.
  functionTimeline?.element.setAttribute('theme', themeSelect.value);
});

localeSelect?.addEventListener('change', () => {
  if (!element) {
    return;
  }
  const japanese = localeSelect.value === 'ja';
  element.locale = japanese ? 'ja-JP' : 'en';
  element.dictionary = japanese ? ja : {};
});

const functionMount = document.querySelector('#function-mount');
let functionTimeline: ReturnType<typeof createTimeline> | undefined;
if (functionMount instanceof HTMLElement) {
  functionTimeline = createTimeline(functionMount, {
    context: { scope, viewerKey: 'demo-viewer' },
    provider: provider(),
    createSubmissionId: () => crypto.randomUUID(),
    locale: 'en-US',
    timeZone: 'UTC',
    theme: 'light',
    dictionary: {},
  });
}

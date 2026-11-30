/**
 * Browser-side harness for the T2 Playwright specs.
 *
 * This module runs inside the Vite-served page. It imports the real browser
 * entry (`/packages/element/src/index.ts`) and the Japanese dictionary, builds
 * authorized-looking sample projections, and exposes a provider whose calls
 * are observable from the test.
 *
 * It is test support only: no production code imports it.
 */

import type {
  Capabilities,
  Scope,
  TimelineEntry,
  TimelineFilter,
  TimelinePage,
} from '@timelinekit/core';
import type {
  ProviderErrorCode,
  TimelineController,
  TimelineControllerState,
  TimelineProvider,
} from '@timelinekit/core/controller';
import type {
  CreateTimelineOptions,
  EntryRenderer,
  TimelineDictionary,
  TimelineElementConfig,
  TimelineInstance,
} from '@timelinekit/element';
import { createTimeline } from '@timelinekit/element';
import { ja } from '@timelinekit/element/locales/ja';

export const scope: Scope = Object.freeze({
  tenantId: 'tenant_t2',
  subject: Object.freeze({ type: 'incident', id: 'INC-T2-001' }),
});

export type CallRecord = {
  limit: number;
  filter: TimelineFilter;
  cursor: string | null;
};

export type ProviderMode = {
  viewId?: string;
  accessVersion?: string;
  /** Overrides the page size regardless of the requested limit. */
  pageLimit?: number;
  /** Throw one TimelineProviderError on the next request. */
  errorOnce?: { code: ProviderErrorCode; message?: string };
  /** Delay every response. */
  delayMs?: number;
  /** Wait for release() before answering. */
  manual?: boolean;
  /** Ignore AbortSignal and still answer (late-response tests). */
  ignoreAbort?: boolean;
};

export type Harness = {
  container: HTMLElement;
  element: HTMLElement;
  controller?: TimelineController;
  provider: TimelineProvider;
  calls: CallRecord[];
  entries: TimelineEntry[];
  release: () => void;
  setError: (error: { code: ProviderErrorCode; message?: string } | null) => void;
  setEntries: (entries: TimelineEntry[]) => void;
  destroy: () => void;
  instance?: TimelineInstance;
};

declare global {
  interface Window {
    __tk?: Harness;
    __all?: Harness[];
    __opened?: string[];
    __events?: { type: string; detail: unknown }[];
    __rendererLog?: { mounted: number; destroyed: number };
  }
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function abortError(): Error {
  const error = new Error('aborted by test');
  error.name = 'AbortError';
  return error;
}

export function makeProvider(
  entries: readonly TimelineEntry[],
  mode: ProviderMode = {},
): {
  provider: TimelineProvider;
  calls: CallRecord[];
  release: () => void;
  setError: (error: { code: ProviderErrorCode; message?: string } | null) => void;
  setEntries: (entries: TimelineEntry[]) => void;
} {
  const calls: CallRecord[] = [];
  const store: { entries: readonly TimelineEntry[] } = {
    entries: [...entries],
  };
  let pendingError = mode.errorOnce ?? null;
  let releaseManual: (() => void) | null = null;
  let cursorSerial = 0;
  const cursorOffsets = new Map<string, number>();
  const capabilities: Capabilities = {
    commentAudiences: ['participants', 'internal'],
    maxCommentBytes: 16384,
  };

  const provider: TimelineProvider = {
    async list(request): Promise<TimelinePage> {
      calls.push({
        limit: request.limit,
        filter: clone(request.filter),
        cursor: request.cursor ?? null,
      });
      if (mode.manual) {
        await new Promise<void>((resolve) => {
          releaseManual = resolve;
        });
        releaseManual = null;
      }
      if (mode.delayMs) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, mode.delayMs);
        });
      }
      if (pendingError) {
        const error = pendingError;
        pendingError = null;
        const thrown = new Error(error.message ?? 'simulated provider failure');
        thrown.name = 'TimelineProviderError';
        (thrown as Error & { code?: string }).code = error.code;
        throw thrown;
      }
      if (!mode.ignoreAbort && request.signal.aborted) {
        throw abortError();
      }
      let offset = 0;
      if (request.cursor !== undefined) {
        offset = cursorOffsets.get(request.cursor) ?? 0;
      }
      const filter = request.filter.eventTypes ?? [];
      const selected =
        filter.length === 0
          ? store.entries
          : store.entries.filter((entry) => filter.includes(entry.eventType));
      const limit = Math.max(1, mode.pageLimit ?? request.limit);
      const slice = selected.slice(offset, offset + limit);
      const nextOffset = offset + slice.length;
      let nextCursor: string | null = null;
      if (nextOffset < selected.length) {
        cursorSerial += 1;
        nextCursor = `test-cursor-${cursorSerial}`;
        cursorOffsets.set(nextCursor, nextOffset);
      }
      return {
        scope: request.scope,
        viewId: mode.viewId ?? 'view-t2',
        accessVersion: mode.accessVersion ?? 'access-t2',
        entries: clone(slice),
        nextCursor,
        capabilities,
      };
    },
  };

  return {
    provider,
    calls,
    release() {
      releaseManual?.();
      releaseManual = null;
    },
    setError(error) {
      pendingError = error;
    },
    setEntries(next) {
      store.entries = [...next];
    },
  };
}

function resolveDictionary(input: unknown): TimelineDictionary {
  if (input === 'ja') {
    return ja;
  }
  if (input !== null && typeof input === 'object') {
    return input as TimelineDictionary;
  }
  return {};
}

function ensureRecorders(): void {
  if (!window.__events) {
    window.__events = [];
    for (const name of [
      'timeline-ready',
      'timeline-state-change',
      'timeline-entry-open',
      'timeline-draft-state',
      'timeline-error',
    ]) {
      document.addEventListener(name, (event) => {
        window.__events?.push({
          type: name,
          detail: (event as CustomEvent).detail,
        });
      });
    }
  }
  if (!window.__opened) {
    window.__opened = [];
  }
  if (!window.__all) {
    window.__all = [];
  }
}

export type FunctionalSetup = ProviderMode & {
  entries?: TimelineEntry[];
  viewerKey?: string;
  locale?: string;
  timeZone?: string;
  dictionary?: 'ja' | 'en' | 'empty' | TimelineDictionary;
  theme?: 'light' | 'dark' | 'auto';
  pageSize?: number;
  retentionLimit?: number;
  renderers?: Record<string, EntryRenderer>;
  openEntry?: boolean;
};

export function setupFunctional(options: FunctionalSetup = {}): Harness {
  ensureRecorders();
  const container = document.createElement('div');
  document.body.append(container);
  const entries = options.entries ?? sampleEntries();
  const { provider, calls, release, setError, setEntries } = makeProvider(
    entries,
    options,
  );
  const index = window.__all?.length ?? 0;
  container.id = `host-container-${index}`;
  const host = document.createElement('div');
  host.id = `host-${index}`;
  container.append(host);

  const onOpenEntry =
    options.openEntry === false
      ? undefined
      : ({ entryId }: { entryId: string }) => {
          window.__opened?.push(entryId);
        };
  const instanceOptions: CreateTimelineOptions = {
    context: {
      scope,
      viewerKey: options.viewerKey ?? 'viewer-t2',
    },
    provider,
    createSubmissionId: () => 'submission-t2',
    locale: options.locale ?? 'en',
    timeZone: options.timeZone ?? 'Asia/Tokyo',
    dictionary: resolveDictionary(options.dictionary),
    theme: options.theme ?? 'light',
    ...(options.pageSize === undefined ? {} : { pageSize: options.pageSize }),
    ...(options.retentionLimit === undefined
      ? {}
      : { retentionLimit: options.retentionLimit }),
    ...(options.renderers === undefined
      ? {}
      : { renderers: options.renderers }),
    ...(onOpenEntry === undefined ? {} : { onOpenEntry }),
  };
  const instance = createTimeline(host, instanceOptions);

  const harness: Harness = {
    container,
    element: instance.element,
    controller: instance.controller,
    provider,
    calls,
    entries,
    release,
    setError,
    setEntries,
    instance,
    destroy: () => instance.destroy(),
  };
  window.__tk = harness;
  window.__all?.push(harness);
  return harness;
}

export type ElementSetup = ProviderMode & {
  entries?: TimelineEntry[];
  viewerKey?: string;
  locale?: string;
  timeZone?: string;
  dictionary?: 'ja' | 'en' | 'empty' | TimelineDictionary;
  theme?: 'light' | 'dark' | 'auto';
  pageSize?: number;
  retentionLimit?: number;
  renderers?: Record<string, EntryRenderer>;
  openEntry?: boolean;
  /** Default: start once configured before connecting. */
  startMode?: 'before-connect' | 'after-connect';
  attributes?: Record<string, string>;
};

function elementConfig(
  options: ElementSetup,
  provider: TimelineProvider,
  viewerKey: string,
): TimelineElementConfig {
  const onOpenEntry =
    options.openEntry === false
      ? undefined
      : ({ entryId }: { entryId: string }) => {
          window.__opened?.push(entryId);
        };
  return {
    provider,
    context: { scope, viewerKey },
    createSubmissionId: () => 'submission-t2',
    dictionary: resolveDictionary(options.dictionary),
    ...(options.renderers === undefined
      ? {}
      : { renderers: options.renderers }),
    ...(onOpenEntry === undefined ? {} : { onOpenEntry }),
  };
}

async function buildElement(
  options: ElementSetup,
): Promise<Harness> {
  ensureRecorders();
  const defineUrl: string = '/packages/element/src/define.ts';
  await import(/* @vite-ignore */ defineUrl);
  const container = document.createElement('div');
  document.body.append(container);
  const entries = options.entries ?? sampleEntries();
  const { provider, calls, release, setError, setEntries } = makeProvider(
    entries,
    options,
  );
  const index = window.__all?.length ?? 0;
  container.id = `element-container-${index}`;
  const element = document.createElement('timeline-kit') as HTMLElement & {
    id: string;
    provider?: TimelineProvider;
    context?: unknown;
    createSubmissionId?: () => string;
    configure?: (config: unknown) => void;
    destroy?: () => void;
    refresh?: () => void;
    setContext?: (context: unknown) => void;
  };
  element.id = `timeline-${index}`;

  for (const [name, value] of Object.entries(options.attributes ?? {})) {
    element.setAttribute(name, value);
  }
  if (options.startMode === 'before-connect' || options.startMode === undefined) {
    element.provider = provider;
    element.context = { scope, viewerKey: options.viewerKey ?? 'viewer-t2' };
    element.createSubmissionId = () => 'submission-t2';
    element.setAttribute('locale', options.locale ?? 'en');
    element.setAttribute('time-zone', options.timeZone ?? 'Asia/Tokyo');
    element.setAttribute('theme', options.theme ?? 'light');
    if (options.pageSize !== undefined) {
      (element as unknown as { pageSize: number }).pageSize = options.pageSize;
    }
    if (options.retentionLimit !== undefined) {
      (element as unknown as { retentionLimit: number }).retentionLimit =
        options.retentionLimit;
    }
    element.configure?.(elementConfig(options, provider, options.viewerKey ?? 'viewer-t2'));
  }
  container.append(element);
  if (options.startMode === 'after-connect') {
    element.provider = provider;
    element.context = { scope, viewerKey: options.viewerKey ?? 'viewer-t2' };
    element.createSubmissionId = () => 'submission-t2';
    element.configure?.(elementConfig(options, provider, options.viewerKey ?? 'viewer-t2'));
  }

  const harness: Harness = {
    container,
    element,
    provider,
    calls,
    entries,
    release,
    setError,
    setEntries,
    destroy: () => {
      element.destroy?.();
    },
  };
  window.__tk = harness;
  window.__all?.push(harness);
  return harness;
}

export function setupElement(options: ElementSetup = {}): Promise<Harness> {
  return buildElement(options);
}

/**
 * Creates the element, assigns typed properties, appends it, then upgrades it
 * by importing `define.ts`. This is the pre-upgrade property inheritance path.
 */
export async function setupPreUpgradeElement(
  options: ElementSetup = {},
): Promise<Harness> {
  ensureRecorders();
  const container = document.createElement('div');
  document.body.append(container);
  const entries = options.entries ?? sampleEntries();
  const { provider, calls, release, setError, setEntries } = makeProvider(
    entries,
    options,
  );
  const index = window.__all?.length ?? 0;
  container.id = `pre-container-${index}`;
  const element = document.createElement('timeline-kit') as HTMLElement & {
    id: string;
    provider?: TimelineProvider;
    context?: unknown;
    createSubmissionId?: () => string;
    dictionary?: TimelineDictionary;
    locale?: string;
    timeZone?: string;
    theme?: string;
  };
  element.id = `pre-upgrade-timeline-${index}`;
  // Before define this is an HTMLUnknownElement: these are plain own
  // properties. The upgraded element adopts them in its constructor.
  element.provider = provider;
  element.context = { scope, viewerKey: 'viewer-pre-upgrade' };
  element.createSubmissionId = () => 'submission-t2';
  element.locale = options.locale ?? 'ja-JP';
  element.timeZone = options.timeZone ?? 'Asia/Tokyo';
  element.dictionary = resolveDictionary(options.dictionary ?? 'ja');
  element.theme = options.theme ?? 'light';
  container.append(element);
  const upgradeUrl: string = '/packages/element/src/define.ts';
  await import(/* @vite-ignore */ upgradeUrl);

  const harness: Harness = {
    container,
    element,
    provider,
    calls,
    entries,
    release,
    setError,
    setEntries,
    destroy: () => {
      (element as unknown as { destroy?: () => void }).destroy?.();
    },
  };
  window.__tk = harness;
  window.__all?.push(harness);
  return harness;
}

export function makeTrackingRenderer(log: {
  mounted: number;
  destroyed: number;
}): EntryRenderer {
  return {
    mount(target, entry) {
      log.mounted += 1;
      target.textContent = `custom:${entry.eventType}`;
      return {
        destroy() {
          log.destroyed += 1;
        },
      };
    },
  };
}

export function makeThrowingRenderer(): EntryRenderer {
  return {
    mount() {
      throw new Error('renderer boom');
    },
  };
}

export function makeDestroyThrowingRenderer(): EntryRenderer {
  return {
    mount(target) {
      target.textContent = 'custom with bad destroy';
      return {
        destroy() {
          throw new Error('destroy boom');
        },
      };
    },
  };
}

export function controllerState(): TimelineControllerState | null {
  return window.__tk?.controller?.getState() ?? null;
}

export function sampleEntries(): TimelineEntry[] {
  const entries: TimelineEntry[] = [
    {
      schemaVersion: 1,
      id: 'evt_t2_comment_1',
      scope,
      projectionVersion: 1,
      family: 'comment',
      eventType: 'comment.created',
      recordedAt: '2026-11-30T05:30:00.000Z',
      audience: 'participants',
      actor: { kind: 'user', id: 'user_b', label: '利用者B' },
      summary: '関係者向けコメントが追加されました',
      source: { name: 'itsm-host', eventId: 'src_t2_1' },
      contentState: 'visible',
      content: {
        kind: 'comment',
        body: {
          format: 'plain',
          text: '画面が固まります。再起動後も同じです。\n手順: 起動 → 操作 → 停止',
        },
      },
    },
    {
      schemaVersion: 1,
      id: 'evt_t2_internal_1',
      scope,
      projectionVersion: 1,
      family: 'comment',
      eventType: 'comment.created',
      recordedAt: '2026-11-30T04:15:00.000Z',
      audience: 'internal',
      actor: { kind: 'user', id: 'user_a', label: '担当者A' },
      initiatedBy: { kind: 'service', label: '取込サービス' },
      summary: '内部メモが追加されました',
      source: { name: 'itsm-host' },
      contentState: 'visible',
      content: {
        kind: 'comment',
        body: {
          format: 'plain',
          text: '内部メモ: 再現環境で確認中です。関係者には共有していません。',
        },
      },
    },
    {
      schemaVersion: 1,
      id: 'evt_t2_change_1',
      scope,
      projectionVersion: 1,
      family: 'change',
      eventType: 'record.fieldsChanged',
      recordedAt: '2026-11-30T03:10:00.000Z',
      occurredAt: '2026-11-30T03:09:58.000Z',
      audience: 'participants',
      actor: { kind: 'user', id: 'user_a', label: '担当者A' },
      summary: '状態・期限・メモ・担当が変更されました',
      source: { name: 'itsm-host' },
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
    },
    {
      schemaVersion: 1,
      id: 'evt_t2_automation_1',
      scope,
      projectionVersion: 1,
      family: 'activity',
      eventType: 'automation.failed',
      recordedAt: '2026-11-30T02:05:00.000Z',
      audience: 'participants',
      actor: { kind: 'service', label: '連携サービス' },
      summary: '自動処理に失敗し、担当者確認が必要です',
      source: { name: 'automation' },
      contentState: 'visible',
      content: {
        kind: 'activity',
        body: {
          format: 'plain',
          text: '接続がタイムアウトしました。再実行は担当者が行います。',
        },
      },
    },
    {
      schemaVersion: 1,
      id: 'evt_t2_redacted_1',
      scope,
      projectionVersion: 3,
      family: 'comment',
      eventType: 'comment.created',
      recordedAt: '2026-11-30T01:00:00.000Z',
      audience: 'internal',
      actor: { kind: 'system', label: '非公開' },
      summary: 'この活動は現在表示できません',
      source: { name: 'itsm-host' },
      contentState: 'redacted',
    },
    {
      schemaVersion: 1,
      id: 'evt_t2_unknown_1',
      scope,
      projectionVersion: 1,
      family: 'activity',
      eventType: 'host.custom.event',
      recordedAt: '2026-11-30T00:20:00.000Z',
      audience: 'participants',
      actor: { kind: 'system', label: 'ホスト' },
      summary: 'ホスト固有の活動が記録されました',
      source: { name: 'itsm-host' },
      contentState: 'visible',
      content: { kind: 'activity' },
    },
    {
      schemaVersion: 1,
      id: 'evt_t2_comment_2',
      scope,
      projectionVersion: 1,
      family: 'comment',
      eventType: 'comment.created',
      recordedAt: '2026-11-29T23:40:00.000Z',
      audience: 'participants',
      actor: { kind: 'user', id: 'user_c', label: '利用者C' },
      summary: '関係者向けコメントが追加されました',
      source: { name: 'itsm-host' },
      contentState: 'visible',
      content: {
        kind: 'comment',
        body: { format: 'plain', text: '前の日のコメントです。' },
      },
    },
    {
      schemaVersion: 1,
      id: 'evt_t2_deleted_1',
      scope,
      projectionVersion: 2,
      family: 'activity',
      eventType: 'record.created',
      recordedAt: '2026-11-28T14:00:00.000Z',
      audience: 'participants',
      actor: { kind: 'system', label: 'ホスト' },
      summary: 'レコードが登録されました',
      source: { name: 'itsm-host' },
      contentState: 'deleted',
    },
  ];
  return clone(entries);
}

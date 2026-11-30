/**
 * Browser-side fixture for the T4 performance baseline.
 *
 * The page is served by the owned Vite dev server started inside
 * `scripts/measure-performance.mjs` on an ephemeral 127.0.0.1 port. This
 * module imports the real browser runtime (`@timelinekit/element` ->
 * `createTimeline`, standard view, and the standard plain composer) and a
 * deterministic in-memory scripted provider. It never touches the network,
 * storage, cookies, or the DSH GUI.
 *
 * Measurement helpers are exported on `window.__tkPerf`; the Node script owns
 * the repeat/warmup loop, GC snapshots, and aggregation. Everything returned
 * to Node is synthetic metadata (counts, ids, byte sizes, durations). No body
 * text, host content, or internal note ever crosses the boundary.
 */

import { LIMITS } from '@timelinekit/core';
import type { TimelinePage } from '@timelinekit/core';
import type {
  TimelineControllerState,
  TimelineListRequest,
  TimelineProvider,
} from '@timelinekit/core/controller';
import { createTimeline } from '@timelinekit/element';
import type { CreateTimelineOptions, TimelineInstance } from '@timelinekit/element';
import {
  BYTE_BUDGET_PLAN,
  jsonBytes,
  LONG_PREVIEW_CODE_POINTS,
  LONG_PREVIEW_PLAN,
  makePage,
  planPages,
  PERF_SCOPE,
  PERF_SEED,
  SCALE_PLAN,
  type ScenarioPlan,
  type ScriptedPage,
} from './data';

type PlanName = 'scale' | 'long-preview' | 'byte-budget';

type ProviderCall = {
  index: number;
  limit: number;
  cursor: string | null;
  returned: number;
};

type ProviderCounters = {
  listRequests: number;
  calls: ProviderCall[];
};

type LongTaskRecord = { startTime: number; duration: number };

type LongTaskWindow = {
  supported: boolean;
  count: number;
  maxMs: number;
  totalMs: number;
  durations: number[];
};

type StateSnapshot = {
  phase: string;
  entries: number;
  rows: number;
  retainedBytes: number;
  displayWindow: string;
  retentionReached: boolean;
  loadingMore: boolean;
  autoFollowStopped: boolean;
  nextCursor: string | null;
  viewId: string | null;
  accessVersion: string | null;
  contractViolation: string | null;
  errorCode: string | null;
  firstId: string | null;
  lastId: string | null;
  listRequests: number;
  requestedLimits: number[];
  returnedSizes: number[];
  composerVisible: boolean;
  statusText: string;
  domElements: number;
  documentHeight: number;
  viewportHeight: number;
  listHeight: number | null;
  heapUsed: number | null;
  heapTotal: number | null;
  lightDomNodes: number;
};

type StepResult = {
  label: string;
  durationMs: number;
  readyMs: number;
  snapshot: StateSnapshot;
  longTasks: LongTaskWindow;
};

type Measurement = {
  steps: StepResult[];
  expanded: ExpandedResult | null;
  destroyMs: number;
  afterDestroy: {
    rows: number;
    hostChildren: number;
    phase: string;
    postDestroyPhase: string;
    postDestroyListRequests: number;
  } | null;
};

type ExpandedResult = {
  collapsedCodePoints: number;
  collapsedEndsWithEllipsis: boolean;
  expandedCodePoints: number;
  expandedEqualsFull: boolean;
  expandedTextMatchesFull: boolean;
  expandedTextLength: number;
  fullTextLength: number;
  ariaExpandedBefore: string | null;
  ariaExpandedAfter: string | null;
  focusRetained: boolean;
  focusInside: boolean;
  scrollYBefore: number;
  scrollYAfter: number;
  buttonTopBefore: number;
  buttonTopAfter: number;
  buttonVisibleAfter: boolean;
  expandMs: number;
  collapseMs: number;
  collapsedAgainCodePoints: number;
  longTasks: LongTaskWindow;
};

type FixtureInfo = {
  seed: number;
  longTaskObserverSelfTest: boolean;
  plans: Record<
    PlanName,
    {
      pageSizes: number[];
      pageBytes: number[];
      entryBytesMin: number;
      entryBytesMax: number;
      totalEntries: number;
    }
  >;
  longPreview: { codePoints: number; utf16Units: number };
  limits: {
    pageSizeMax: number;
    retainedEntriesMax: number;
    retainedDtoBytesMax: number;
    pageResponseBytesMax: number;
    entryBytesMax: number;
    previewCharsMax: number;
  };
  longTasksSupported: boolean;
  userAgent: string;
};

type BatchResult = {
  cycles: number;
  failures: string[];
  mountMs: number[];
  destroyMs: number[];
  finalHostChildren: number;
  finalRows: number;
};

type MountOptions = {
  plan: PlanName;
  label: string;
};

function longPreviewFullText(): string {
  const first = planPages(LONG_PREVIEW_PLAN)[0]?.entries[0];
  if (
    first !== undefined &&
    first.contentState === 'visible' &&
    first.content.kind === 'comment' &&
    first.content.body.format === 'plain'
  ) {
    return first.content.body.text;
  }
  return '';
}

const LONG_PREVIEW_FULL_TEXT = longPreviewFullText();

const PLANS: Record<PlanName, ScenarioPlan> = {
  scale: SCALE_PLAN,
  'long-preview': LONG_PREVIEW_PLAN,
  'byte-budget': BYTE_BUDGET_PLAN,
};

const longTasks: LongTaskRecord[] = [];
let longTaskCursor = 0;
let longTasksSupported = false;
let longTaskObserverSelfTest = false;
try {
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      longTasks.push({ startTime: entry.startTime, duration: entry.duration });
    }
  });
  observer.observe({ type: 'longtask', buffered: true });
  longTasksSupported = true;
} catch {
  longTasksSupported = false;
}

function takeLongTasks(): LongTaskWindow {
  const slice = longTasks.slice(longTaskCursor);
  longTaskCursor = longTasks.length;
  const durations = slice.map((task) => task.duration);
  return {
    supported: longTasksSupported,
    count: durations.length,
    maxMs: durations.length > 0 ? Math.max(...durations) : 0,
    totalMs: durations.reduce((sum, value) => sum + value, 0),
    durations,
  };
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

async function settleFrames(count = 2): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await nextFrame();
  }
}

async function flushTasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function now(): number {
  return performance.now();
}

const hostCandidate = document.getElementById('perf-host');
if (hostCandidate === null) {
  throw new Error('perf fixture host is missing');
}
const host: HTMLElement = hostCandidate;

let instance: TimelineInstance | null = null;
let counters: ProviderCounters = { listRequests: 0, calls: [] };
let submissionSerial = 0;

function createProvider(scripted: ScriptedPage[]): TimelineProvider {
  const indexByCursor = new Map<string, number>();
  scripted.forEach((page, index) => {
    if (page.nextCursor !== null) {
      indexByCursor.set(page.nextCursor, index + 1);
    }
  });
  const provider: TimelineProvider = {
    async list(request: TimelineListRequest): Promise<TimelinePage> {
      if (scripted.length === 0) {
        throw new Error('scripted provider exhausted');
      }
      const index =
        request.cursor === undefined ? 0 : indexByCursor.get(request.cursor);
      if (index === undefined || index >= scripted.length) {
        throw new Error(`unknown cursor in scripted provider: ${request.cursor ?? 'null'}`);
      }
      const page = scripted[index]!;
      if (page.entries.length > request.limit) {
        // The plan must stay inside the public request limit; otherwise the
        // fixture would measure an illegal page.
        throw new Error(
          `fixture page ${index} has ${page.entries.length} entries but the request limit is ${request.limit}`,
        );
      }
      counters.listRequests += 1;
      counters.calls.push({
        index,
        limit: request.limit,
        cursor: request.cursor ?? null,
        returned: page.entries.length,
      });
      return makePage(page);
    },
    // Present so the standard composer mounts: the baseline must measure
    // element + plain composer, not a read-only variant.
    async submitComment() {
      return { status: 'pending' as const, retryAfterMs: 60_000 };
    },
    async getSubmissionStatus() {
      return { status: 'pending' as const, retryAfterMs: 60_000 };
    },
  };
  return provider;
}

function mountOptions(plan: ScenarioPlan, scripted: ScriptedPage[]): CreateTimelineOptions {
  return {
    provider: createProvider(scripted),
    context: { scope: PERF_SCOPE, viewerKey: 'viewer_perf' },
    createSubmissionId: () => {
      submissionSerial += 1;
      return `sub_perf_${submissionSerial}`;
    },
    pageSize: plan.pageSize,
    ...(plan.retentionLimit === undefined ? {} : { retentionLimit: plan.retentionLimit }),
    ...(plan.maxRetainedBytes === undefined ? {} : { maxRetainedBytes: plan.maxRetainedBytes }),
    locale: 'en-US',
    timeZone: 'UTC',
    theme: 'light',
  };
}

function reset(): void {
  if (instance !== null) {
    try {
      instance.destroy();
    } catch {
      // A fixture teardown error must not hide the measurement result; the
      // batch checks report surviving DOM instead.
    }
    instance = null;
  }
  host.replaceChildren();
  counters = { listRequests: 0, calls: [] };
  takeLongTasks();
}

/**
 * Counts element nodes in the light DOM and every open shadow root. CDP
 * `Nodes` also counts text nodes; this counter is the per-step element view.
 */
function countDomElements(): number {
  let count = 0;
  const visit = (parent: ParentNode): void => {
    for (const element of parent.querySelectorAll('*')) {
      count += 1;
      if (element.shadowRoot !== null) {
        visit(element.shadowRoot);
      }
    }
  };
  visit(document);
  return count;
}

function rows(): number {
  if (instance === null) {
    return 0;
  }
  return instance.element.shadowRoot?.querySelectorAll('[part~="entry"]').length ?? 0;
}

function stateSnapshot(): StateSnapshot {
  if (instance === null) {
    throw new Error('no mounted instance');
  }
  const state: TimelineControllerState = instance.controller.getState();
  const shadow = instance.element.shadowRoot;
  const list = shadow?.querySelector('[part~="list"]');
  const status = shadow?.querySelector('[part~="status"]');
  const composer = shadow?.querySelector('[part~="composer"]');
  const first = state.entries[0];
  const last = state.entries[state.entries.length - 1];
  const memory = (
    performance as Performance & {
      memory?: { usedJSHeapSize: number; totalJSHeapSize: number };
    }
  ).memory;
  return {
    phase: state.phase,
    entries: state.entries.length,
    rows: rows(),
    retainedBytes: state.retainedBytes,
    displayWindow: state.pagination.displayWindow,
    retentionReached: state.pagination.retentionReached,
    loadingMore: state.pagination.loadingMore,
    autoFollowStopped: state.pagination.autoFollowStopped,
    nextCursor: state.nextCursor,
    viewId: state.viewId,
    accessVersion: state.accessVersion,
    contractViolation: state.contractViolation,
    errorCode: state.error?.code ?? null,
    firstId: first?.id ?? null,
    lastId: last?.id ?? null,
    listRequests: counters.listRequests,
    requestedLimits: counters.calls.map((call) => call.limit),
    returnedSizes: counters.calls.map((call) => call.returned),
    composerVisible: composer instanceof HTMLElement ? !composer.hidden : false,
    statusText: status?.textContent?.trim() ?? '',
    domElements: countDomElements(),
    documentHeight: document.documentElement.scrollHeight,
    viewportHeight: window.innerHeight,
    listHeight: list instanceof HTMLElement ? list.getBoundingClientRect().height : null,
    heapUsed: typeof memory?.usedJSHeapSize === 'number' ? memory.usedJSHeapSize : null,
    heapTotal: typeof memory?.totalJSHeapSize === 'number' ? memory.totalJSHeapSize : null,
    lightDomNodes: document.getElementsByTagName('*').length,
  };
}

async function waitForReady(target: TimelineInstance, timeoutMs = 20_000): Promise<number> {
  const started = now();
  for (;;) {
    const state = target.controller.getState();
    if (state.phase === 'ready' && state.entries.length > 0 && rows() === state.entries.length) {
      return now() - started;
    }
    if (state.phase === 'error') {
      throw new Error(`controller error during mount: ${state.error?.code ?? 'unknown'}`);
    }
    if (now() - started > timeoutMs) {
      throw new Error(
        `timed out waiting for ready (phase=${state.phase}, entries=${state.entries.length}, rows=${rows()})`,
      );
    }
    await nextFrame();
  }
}

async function mountInitial(options: MountOptions): Promise<StepResult> {
  reset();
  const plan = PLANS[options.plan];
  const scripted = planPages(plan);
  takeLongTasks();
  const started = now();
  instance = createTimeline(host, mountOptions(plan, scripted));
  const readyMs = await waitForReady(instance);
  await settleFrames();
  const durationMs = now() - started;
  await flushTasks();
  return {
    label: options.label,
    durationMs,
    readyMs,
    snapshot: stateSnapshot(),
    longTasks: takeLongTasks(),
  };
}

async function loadMore(label: string): Promise<StepResult> {
  if (instance === null) {
    throw new Error('loadMore requires a mounted instance');
  }
  takeLongTasks();
  const started = now();
  await instance.controller.loadMore();
  const readyMs = now() - started;
  await settleFrames();
  const durationMs = now() - started;
  await flushTasks();
  return {
    label,
    durationMs,
    readyMs,
    snapshot: stateSnapshot(),
    longTasks: takeLongTasks(),
  };
}

async function refresh(label: string): Promise<StepResult> {
  if (instance === null) {
    throw new Error('refresh requires a mounted instance');
  }
  takeLongTasks();
  const started = now();
  await instance.controller.refresh();
  const readyMs = now() - started;
  await settleFrames();
  const durationMs = now() - started;
  await flushTasks();
  return {
    label,
    durationMs,
    readyMs,
    snapshot: stateSnapshot(),
    longTasks: takeLongTasks(),
  };
}

function previewCodePoints(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      index += 1;
    }
    count += 1;
  }
  return count;
}

function deepActiveElement(): Element | null {
  let active: Element | null = document.activeElement;
  for (;;) {
    const shadow = active?.shadowRoot;
    if (shadow?.activeElement) {
      active = shadow.activeElement;
      continue;
    }
    return active;
  }
}

async function expandCollapse(): Promise<ExpandedResult> {
  if (instance === null) {
    throw new Error('expand requires a mounted instance');
  }
  const shadow = instance.element.shadowRoot;
  if (shadow === null) {
    throw new Error('mount has no shadow root');
  }
  const toggle = shadow.querySelector('button.body-toggle');
  if (!(toggle instanceof HTMLElement)) {
    throw new Error('long preview toggle not found');
  }
  const bodyId = toggle.getAttribute('aria-controls');
  const body = bodyId === null ? null : shadow.getElementById(bodyId);
  if (!(body instanceof HTMLElement)) {
    throw new Error('long preview body not found');
  }

  toggle.scrollIntoView({ block: 'center' });
  await settleFrames();
  const collapsedCodePoints = previewCodePoints(body.textContent ?? '');
  const collapsedEndsWithEllipsis = (body.textContent ?? '').endsWith('…');
  const ariaExpandedBefore = toggle.getAttribute('aria-expanded');
  const scrollYBefore = window.scrollY;
  const buttonTopBefore = toggle.getBoundingClientRect().top;
  toggle.focus();
  takeLongTasks();
  const started = now();
  toggle.click();
  await settleFrames();
  const expandMs = now() - started;
  await flushTasks();
  const expandTasks = takeLongTasks();
  const active = deepActiveElement();
  const expandedText = body.textContent ?? '';
  const expandedCodePoints = previewCodePoints(expandedText);
  const ariaExpandedAfter = toggle.getAttribute('aria-expanded');
  const scrollYAfter = window.scrollY;
  const buttonTopAfter = toggle.getBoundingClientRect().top;
  const buttonVisibleAfter =
    buttonTopAfter >= 0 && buttonTopAfter <= window.innerHeight;

  const collapseStarted = now();
  toggle.click();
  await settleFrames();
  const collapseMs = now() - collapseStarted;
  const collapsedAgainCodePoints = previewCodePoints(body.textContent ?? '');

  return {
    collapsedCodePoints,
    collapsedEndsWithEllipsis,
    expandedCodePoints,
    expandedEqualsFull: expandedCodePoints === LONG_PREVIEW_CODE_POINTS,
    expandedTextMatchesFull: expandedText === LONG_PREVIEW_FULL_TEXT,
    expandedTextLength: expandedText.length,
    fullTextLength: LONG_PREVIEW_FULL_TEXT.length,
    ariaExpandedBefore,
    ariaExpandedAfter,
    focusRetained: active === toggle,
    focusInside: active !== null && active.isConnected,
    scrollYBefore,
    scrollYAfter,
    buttonTopBefore,
    buttonTopAfter,
    buttonVisibleAfter,
    expandMs,
    collapseMs,
    collapsedAgainCodePoints,
    longTasks: expandTasks,
  };
}

async function destroy(): Promise<{ destroyMs: number; after: Measurement['afterDestroy'] }> {
  if (instance === null) {
    throw new Error('destroy requires a mounted instance');
  }
  const target = instance;
  const requestsBefore = counters.listRequests;
  const started = now();
  target.destroy();
  const destroyMs = now() - started;
  await settleFrames(1);
  const phase = target.controller.getState().phase;
  const shadow = target.element.shadowRoot;
  // A destroyed controller must not start I/O or re-notify subscribers. These
  // calls would reach the provider if a listener/callback survived destroy.
  try {
    await target.controller.refresh();
  } catch {
    // The resolved state is asserted below; a throw is not expected.
  }
  try {
    await target.controller.loadMore();
  } catch {
    // Same as above.
  }
  const after = {
    rows: shadow === null ? 0 : shadow.querySelectorAll('[part~="entry"]').length,
    hostChildren: host.childElementCount,
    phase,
    postDestroyPhase: target.controller.getState().phase,
    postDestroyListRequests: counters.listRequests - requestsBefore,
  };
  instance = null;
  return { destroyMs, after };
}

async function runScale(): Promise<Measurement> {
  const steps: StepResult[] = [];
  steps.push(await mountInitial({ plan: 'scale', label: 'initial-50' }));
  steps.push(await loadMore('add-100'));
  steps.push(await loadMore('hold-250'));
  steps.push(await loadMore('hold-350'));
  steps.push(await loadMore('hold-450'));
  steps.push(await loadMore('hold-500'));
  steps.push(await loadMore('replace-older'));
  steps.push(await loadMore('older-append'));
  steps.push(await refresh('back-to-latest'));
  const cleanup = await destroy();
  return {
    steps,
    expanded: null,
    destroyMs: cleanup.destroyMs,
    afterDestroy: cleanup.after,
  };
}

async function runLongPreview(): Promise<Measurement> {
  const steps: StepResult[] = [];
  steps.push(await mountInitial({ plan: 'long-preview', label: 'initial-50-long' }));
  const expanded = await expandCollapse();
  const cleanup = await destroy();
  return { steps, expanded, destroyMs: cleanup.destroyMs, afterDestroy: cleanup.after };
}

async function runByteBudget(): Promise<Measurement> {
  const steps: StepResult[] = [];
  steps.push(await mountInitial({ plan: 'byte-budget', label: 'initial-40' }));
  for (let page = 1; page <= 8; page += 1) {
    steps.push(await loadMore(`append-page-${page}`));
  }
  steps.push(await loadMore('byte-cap-replace'));
  steps.push(await loadMore('older-continue'));
  steps.push(await refresh('back-to-latest'));
  const cleanup = await destroy();
  return {
    steps,
    expanded: null,
    destroyMs: cleanup.destroyMs,
    afterDestroy: cleanup.after,
  };
}

async function runScenario(name: 'scale' | 'long-preview' | 'byte-budget'): Promise<Measurement> {
  if (name === 'scale') {
    return runScale();
  }
  if (name === 'long-preview') {
    return runLongPreview();
  }
  return runByteBudget();
}

async function mountDestroyBatch(cycles: number): Promise<BatchResult> {
  if (!Number.isInteger(cycles) || cycles < 1) {
    throw new Error('cycles must be a positive integer');
  }
  const plan = PLANS.scale;
  const firstPage = planPages(plan)[0]!;
  const scripted: ScriptedPage[] = [{ entries: firstPage.entries, nextCursor: null }];
  const mountMs: number[] = [];
  const destroyMs: number[] = [];
  const failures: string[] = [];
  for (let cycle = 0; cycle < cycles; cycle += 1) {
    const started = now();
    instance = createTimeline(host, mountOptions(plan, scripted));
    const ready = await waitForReady(instance, 10_000);
    mountMs.push(now() - started);
    void ready;
    const mount = instance;
    const destroyStarted = now();
    mount.destroy();
    const elapsed = now() - destroyStarted;
    destroyMs.push(elapsed);
    if (host.childElementCount !== 0) {
      failures.push(`cycle ${cycle}: host children ${host.childElementCount}`);
    }
    if (mount.controller.getState().phase !== 'destroyed') {
      failures.push(`cycle ${cycle}: controller phase ${mount.controller.getState().phase}`);
    }
    const shadow = mount.element.shadowRoot;
    if (shadow !== null && shadow.querySelectorAll('[part~="entry"]').length !== 0) {
      failures.push(`cycle ${cycle}: rows survived destroy`);
    }
    instance = null;
  }
  return {
    cycles,
    failures,
    mountMs,
    destroyMs,
    finalHostChildren: host.childElementCount,
    finalRows: rows(),
  };
}

async function waitForRows(expected: number, timeoutMs = 20_000): Promise<void> {
  if (instance === null) {
    throw new Error('waitForRows requires a mounted instance');
  }
  const started = now();
  for (;;) {
    const state = instance.controller.getState();
    if (state.phase === 'ready' && rows() === expected) {
      return;
    }
    if (now() - started > timeoutMs) {
      throw new Error(`timed out waiting for ${expected} rows (rows=${rows()})`);
    }
    await nextFrame();
  }
}

/**
 * Mounts a state for an optional screenshot and leaves it mounted. The Node
 * script captures the viewport and then calls reset(); this path is outside
 * all measured steps.
 */
async function prepareScreenshot(kind: 'scale-500' | 'long-preview'): Promise<unknown> {
  reset();
  if (kind === 'scale-500') {
    const plan = PLANS.scale;
    const scripted = planPages(plan);
    instance = createTimeline(host, mountOptions(plan, scripted));
    await waitForReady(instance);
    for (let index = 0; index < 5; index += 1) {
      await instance.controller.loadMore();
    }
    await waitForRows(500);
    await settleFrames();
    return stateSnapshot();
  }
  const plan = PLANS['long-preview'];
  const scripted = planPages(plan);
  instance = createTimeline(host, mountOptions(plan, scripted));
  await waitForReady(instance);
  await settleFrames();
  const shadow = instance.element.shadowRoot;
  const toggle = shadow?.querySelector('button.body-toggle');
  if (toggle instanceof HTMLElement) {
    toggle.click();
    await settleFrames();
  }
  return stateSnapshot();
}

function fixtureInfo(): FixtureInfo {
  const plans = {} as FixtureInfo['plans'];
  for (const [name, plan] of Object.entries(PLANS) as [PlanName, ScenarioPlan][]) {
    const pages = planPages(plan);
    const entryBytes = plan.entries.map((entry) => jsonBytes(entry));
    plans[name] = {
      pageSizes: pages.map((page) => page.entries.length),
      pageBytes: pages.map((page) => jsonBytes(makePage(page))),
      entryBytesMin: Math.min(...entryBytes),
      entryBytesMax: Math.max(...entryBytes),
      totalEntries: plan.entries.length,
    };
  }
  const preview = planPages(LONG_PREVIEW_PLAN)[0]!.entries[0]!;
  let previewUnits = 0;
  let previewPoints = 0;
  if (preview.contentState === 'visible' && preview.content.kind === 'comment') {
    const body = preview.content.body;
    if (body.format === 'plain') {
      previewUnits = body.text.length;
      previewPoints = previewCodePoints(body.text);
    }
  }
  return {
    seed: PERF_SEED,
    plans,
    longPreview: { codePoints: previewPoints, utf16Units: previewUnits },
    limits: {
      pageSizeMax: LIMITS.pageSizeMax,
      retainedEntriesMax: LIMITS.retainedEntriesMax,
      retainedDtoBytesMax: LIMITS.retainedDtoBytesMax,
      pageResponseBytesMax: LIMITS.pageResponseBytesMax,
      entryBytesMax: LIMITS.entryBytesMax,
      previewCharsMax: LIMITS.previewCharsMax,
    },
    longTasksSupported,
    longTaskObserverSelfTest,
    userAgent: navigator.userAgent,
  };
}

function debugState(): StateSnapshot | null {
  return instance === null ? null : stateSnapshot();
}

const api = {
  ready: false,
  reset,
  fixtureInfo,
  runScenario,
  prepareScreenshot,
  mountDestroyBatch,
  debugState,
};

declare global {
  interface Window {
    __tkPerf?: typeof api;
  }
}

window.__tkPerf = api;

// Validate the longtask observer once, before any scenario, with a 70 ms busy
// task. If the observer cannot see that task, a later "no long tasks" result
// must not be trusted. The self-test itself is outside all reported steps.
void (async () => {
  const busyStarted = performance.now();
  while (performance.now() - busyStarted < 70) {
    // Intentionally block the main thread.
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  longTaskObserverSelfTest = longTasks.some((task) => task.duration >= 50);
  longTasks.length = 0;
  longTaskCursor = 0;
  api.ready = true;
})();

import { expect, test, type Page } from '@playwright/test';
import { openFixture } from './support/setup.js';

/**
 * Review 2 API-01 / C1 regressions.
 *
 * API-01: a connected custom element exposes one frozen, posting-only handle
 * over its own controller so a host composer in the `composer` slot posts
 * through the same state machine as the standard composer.
 *
 * C1: required settings assigned one by one on a connected element are
 * coalesced into one microtask, so one initial fetch starts only after all
 * required settings exist and static options from the same synchronous block
 * are part of it. Connection and `configure()` keep their synchronous start.
 *
 * This spec imports only the public browser entries (`define.ts`) and builds
 * its own provider in the page. It intentionally does not use or modify the
 * shared page harness, so it also runs unchanged against the frozen baseline.
 */

type ListCall = { limit: number; cursor: string | null };
type SubmitCall = { submissionId: string; audience: string; text: string };
type StatusCall = { submissionId: string };

type HandleState = {
  phase: string;
  entries: readonly unknown[];
  submission: { phase: string; submissionId: string | null };
};

type PostingHandle = {
  getState(): HandleState;
  subscribe(listener: (state: unknown) => void): () => void;
  submit(input: {
    audience: string;
    body: { format: 'plain'; text: string };
  }): Promise<void>;
  resolveSubmission(): Promise<void>;
  retrySubmission(): Promise<void>;
};

type CeElement = HTMLElement & {
  provider?: unknown;
  context?: unknown;
  createSubmissionId?: (() => string) | undefined;
  pageSize?: number | undefined;
  renderers?: Record<string, unknown> | undefined;
  onSubmissionDetached?: ((info: { reason: string }) => void) | undefined;
  submissionPollIntervalMs?: number | undefined;
  readonly submissionController?: PostingHandle | null;
  configure(config: unknown): void;
  setContext(context: unknown): void;
  refresh(): void;
  destroy(): void;
};

type SceneParts = {
  provider: unknown;
  context: unknown;
  createSubmissionId: () => string;
};

type CeScene = {
  scope: { tenantId: string; subject: { type: string; id: string } };
  calls: ListCall[];
  submitCalls: SubmitCall[];
  statusCalls: StatusCall[];
  ready: number;
  errors: string[];
  rejections: string[];
  create(id: string): CeElement;
  append(element: CeElement): void;
  define(): Promise<void>;
  parts(viewerKey?: string): SceneParts;
  config(viewerKey?: string): unknown;
  release(): void;
  resolveSubmit(index: number, status: unknown): void;
  resolveStatus(index: number, status: unknown): void;
};

declare global {
  interface Window {
    __ce?: CeScene;
  }
}

async function installScene(
  page: Page,
  options: { commenting?: boolean; manual?: boolean; deferDefine?: boolean } = {},
): Promise<void> {
  await page.evaluate(
    async ({ commenting, manual, deferDefine }) => {
      const errors: string[] = [];
      const rejections: string[] = [];
      window.addEventListener('error', (event) => {
        errors.push(String((event as ErrorEvent).message));
      });
      window.addEventListener('unhandledrejection', (event) => {
        rejections.push(String((event as PromiseRejectionEvent).reason));
      });

      const defineUrl = '/packages/element/src/define.ts';
      if (!deferDefine) {
        await import(/* @vite-ignore */ defineUrl);
      }

      const scope = {
        tenantId: 'tenant_ce',
        subject: { type: 'incident', id: 'INC-CE-001' },
      };
      const entry = {
        schemaVersion: 1,
        id: 'evt_ce_1',
        scope,
        projectionVersion: 1,
        family: 'activity',
        eventType: 'record.created',
        recordedAt: '2026-11-30T00:00:00.000Z',
        audience: 'participants',
        actor: { kind: 'system', label: 'Host' },
        summary: 'Record created',
        source: { name: 'ce-test' },
        contentState: 'visible',
        content: { kind: 'activity' },
      };

      const calls: ListCall[] = [];
      const submitCalls: SubmitCall[] = [];
      const statusCalls: StatusCall[] = [];
      let releaseManual: (() => void) | null = null;
      const submitDeferreds: { resolve(value: unknown): void }[] = [];
      const statusDeferreds: { resolve(value: unknown): void }[] = [];
      let submissionSerial = 0;

      const provider = {
        async list(request: {
          scope: unknown;
          limit: number;
          cursor?: string;
        }): Promise<unknown> {
          calls.push({ limit: request.limit, cursor: request.cursor ?? null });
          if (manual) {
            await new Promise<void>((resolve) => {
              releaseManual = resolve;
            });
            releaseManual = null;
          }
          return {
            scope: request.scope,
            viewId: 'view-ce',
            accessVersion: 'access-ce',
            entries: [entry],
            nextCursor: null,
            capabilities: {
              commentAudiences: ['participants'],
              maxCommentBytes: 4096,
            },
          };
        },
        submitComment(request: {
          submissionId: string;
          audience: string;
          body: { text: string };
        }): Promise<unknown> {
          const deferred: { resolve(value: unknown): void } = {
            resolve: () => undefined,
          };
          const promise = new Promise<unknown>((resolve) => {
            deferred.resolve = resolve;
          });
          submitDeferreds.push(deferred);
          submitCalls.push({
            submissionId: request.submissionId,
            audience: request.audience,
            text: request.body.text,
          });
          return promise;
        },
        getSubmissionStatus(request: { submissionId: string }): Promise<unknown> {
          const deferred: { resolve(value: unknown): void } = {
            resolve: () => undefined,
          };
          const promise = new Promise<unknown>((resolve) => {
            deferred.resolve = resolve;
          });
          statusDeferreds.push(deferred);
          statusCalls.push({ submissionId: request.submissionId });
          return promise;
        },
      };

      const createSubmissionId = (): string => {
        submissionSerial += 1;
        return `ce-submission-${submissionSerial}`;
      };

      const parts = (viewerKey = 'viewer-ce'): SceneParts => ({
        provider: commenting ? provider : { list: provider.list },
        context: { scope, viewerKey },
        createSubmissionId,
      });
      const config = (viewerKey = 'viewer-ce'): unknown => {
        const value = parts(viewerKey);
        return {
          provider: value.provider,
          context: value.context,
          createSubmissionId: value.createSubmissionId,
        };
      };

      const scene: CeScene = {
        scope,
        calls,
        submitCalls,
        statusCalls,
        ready: 0,
        errors,
        rejections,
        create(id) {
          const element = document.createElement('timeline-kit') as CeElement;
          element.id = id;
          return element;
        },
        append(element) {
          document.body.append(element);
        },
        async define() {
          await import(/* @vite-ignore */ defineUrl);
        },
        parts,
        config,
        release() {
          releaseManual?.();
          releaseManual = null;
        },
        resolveSubmit(index, status) {
          submitDeferreds[index]?.resolve(status);
        },
        resolveStatus(index, status) {
          statusDeferreds[index]?.resolve(status);
        },
      };
      document.addEventListener('timeline-ready', () => {
        scene.ready += 1;
      });
      window.__ce = scene;
    },
    { commenting: options.commenting === true, manual: options.manual === true, deferDefine: options.deferDefine === true },
  );
}

const ENTRY = '[part~="entry"]';
const NOTICE = 'p.submission-notice';
const HANDLE_KEYS = [
  'getState',
  'resolveSubmission',
  'retrySubmission',
  'submit',
  'subscribe',
];

test.describe('Review 2 custom element posting handle and deferred start', () => {
  test('API01 exposes one frozen posting handle that drives the standard submission state machine', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await openFixture(page);
    await installScene(page, { commenting: true });

    const initial = await page.evaluate(async () => {
      const scene = window.__ce!;
      const element = scene.create('ce-api');
      const parts = scene.parts();
      element.provider = parts.provider;
      element.context = parts.context;
      element.createSubmissionId = parts.createSubmissionId;
      const unconnected = element.submissionController;
      scene.append(element);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const handle = element.submissionController;
      if (!handle) {
        throw new Error('posting handle missing after connect');
      }
      const detachedGetState = handle.getState;
      return {
        unconnectedIsNull: unconnected === null,
        frozen: Object.isFrozen(handle),
        keys: Object.keys(handle).sort(),
        stable: element.submissionController === handle,
        detachedPhase: detachedGetState().phase,
        hasDestroy: 'destroy' in handle,
        hasControllerProperty: 'controller' in handle,
        ready: scene.ready,
      };
    });
    expect(initial.unconnectedIsNull).toBe(true);
    expect(initial.frozen).toBe(true);
    expect(initial.keys).toEqual(HANDLE_KEYS);
    expect(initial.stable).toBe(true);
    expect(initial.detachedPhase).toBe('ready');
    expect(initial.hasDestroy).toBe(false);
    expect(initial.hasControllerProperty).toBe(false);
    expect(initial.ready).toBeGreaterThan(0);
    await expect(page.locator(`#ce-api ${ENTRY}`)).toHaveCount(1);

    // A host composer in the standard `composer` slot posts through the public
    // handle. Nothing else is imported and no Detail carries a body.
    await page.evaluate(() => {
      const element = document.getElementById('ce-api') as CeElement;
      const host = document.createElement('div');
      host.setAttribute('slot', 'composer');
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.ceSubmit = '';
      button.textContent = 'Post via host composer';
      button.addEventListener('click', () => {
        const handle = element.submissionController;
        if (!handle) {
          return;
        }
        void handle.submit({
          audience: 'participants',
          body: { format: 'plain', text: 'posted through the public handle' },
        });
      });
      host.append(button);
      element.append(host);
    });
    await page.locator('#ce-api button[data-ce-submit]').click();
    await expect
      .poll(() => page.evaluate(() => window.__ce!.submitCalls.length))
      .toBe(1);

    const sending = await page.evaluate(() => {
      const element = document.getElementById('ce-api') as CeElement;
      const record = window.__ce!.submitCalls[0]!;
      return {
        phase:
          element.submissionController?.getState().submission.phase ?? null,
        submissionId: record.submissionId,
        text: record.text,
        audience: record.audience,
      };
    });
    expect(sending.phase).toBe('sending');
    expect(sending.text).toBe('posted through the public handle');
    expect(sending.audience).toBe('participants');

    const pending = await page.evaluate(async (submissionId) => {
      const scene = window.__ce!;
      const element = document.getElementById('ce-api') as CeElement;
      scene.resolveSubmit(0, { status: 'pending', retryAfterMs: 30_000 });
      await new Promise((resolve) => setTimeout(resolve, 0));
      const state = element.submissionController?.getState();
      return {
        phase: state?.submission.phase ?? null,
        submissionId: state?.submission.submissionId ?? null,
        expectedSubmissionId: submissionId,
      };
    }, sending.submissionId);
    expect(pending.phase).toBe('pending');
    expect(pending.submissionId).toBe(pending.expectedSubmissionId);

    const committed = await page.evaluate(async (submissionId) => {
      const scene = window.__ce!;
      const element = document.getElementById('ce-api') as CeElement;
      const handle = element.submissionController;
      if (!handle) {
        throw new Error('posting handle missing before resolve');
      }
      const resolvePromise = handle.resolveSubmission();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const statusCalls = scene.statusCalls.length;
      scene.resolveStatus(0, {
        status: 'committed',
        receipt: {
          submissionId,
          scope: scene.scope,
          entryId: 'evt_ce_new',
          committedAt: '2026-11-30T10:00:00.000Z',
          projection: 'ready',
        },
      });
      await resolvePromise;
      await new Promise((resolve) => setTimeout(resolve, 0));
      return {
        statusCalls,
        phase: handle.getState().submission.phase,
        submissionId: handle.getState().submission.submissionId,
      };
    }, sending.submissionId);
    expect(committed.statusCalls).toBe(1);
    expect(committed.phase).toBe('committed');
    expect(committed.submissionId).toBe(sending.submissionId);
    await expect(page.locator(`#ce-api ${NOTICE}`)).toContainText(
      'Comment saved',
    );

    expect(pageErrors).toEqual([]);
  });

  test('API01 handle identity is stable per controller and never follows a new connection', async ({
    page,
  }) => {
    await openFixture(page);
    await installScene(page, { commenting: true });
    await page.evaluate(async () => {
      const scene = window.__ce!;
      const element = scene.create('ce-life');
      scene.append(element);
      const parts = scene.parts();
      element.provider = parts.provider;
      element.context = parts.context;
      element.createSubmissionId = parts.createSubmissionId;
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await expect(page.locator(`#ce-life ${ENTRY}`)).toHaveCount(1);

    const result = await page.evaluate(async () => {
      const scene = window.__ce!;
      const element = document.getElementById('ce-life') as CeElement;
      const old = element.submissionController;
      if (!old) {
        throw new Error('posting handle missing');
      }

      let notifications = 0;
      const unsubscribe = old.subscribe(() => {
        notifications += 1;
      });
      // A viewer change is a new context generation on the same controller, so
      // the handle identity must not change.
      element.setContext({ scope: scene.scope, viewerKey: 'viewer-next' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      unsubscribe();
      const sameAfterViewerChange = element.submissionController === old;
      const callsBeforeReconnect = scene.calls.length;

      element.remove();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const afterRemove = element.submissionController;
      const oldPhaseAfterRemove = old.getState().phase;
      const submitsBefore = scene.submitCalls.length;
      const statusCallsBefore = scene.statusCalls.length;
      // The captured handle stays bound to the old controller: reads report
      // the destroyed state and no operation starts I/O.
      await old.submit({
        audience: 'participants',
        body: { format: 'plain', text: 'after disconnect' },
      });
      await old.resolveSubmission();
      await old.retrySubmission();
      const submitsAfter = scene.submitCalls.length;
      const statusCallsAfter = scene.statusCalls.length;

      scene.append(element);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const fresh = element.submissionController;
      const callsAfterReconnect = scene.calls.length;
      return {
        notifications,
        sameAfterViewerChange,
        afterRemoveIsNull: afterRemove === null,
        oldPhaseAfterRemove,
        submitsBefore,
        submitsAfter,
        statusCallsBefore,
        statusCallsAfter,
        freshIsNew: fresh !== null && fresh !== old,
        freshStable: element.submissionController === fresh,
        callsBeforeReconnect,
        callsAfterReconnect,
      };
    });

    expect(result.notifications).toBeGreaterThan(0);
    expect(result.sameAfterViewerChange).toBe(true);
    expect(result.afterRemoveIsNull).toBe(true);
    expect(result.oldPhaseAfterRemove).toBe('destroyed');
    expect(result.submitsAfter).toBe(result.submitsBefore);
    expect(result.statusCallsAfter).toBe(result.statusCallsBefore);
    expect(result.freshIsNew).toBe(true);
    expect(result.freshStable).toBe(true);
    expect(result.callsAfterReconnect).toBe(result.callsBeforeReconnect + 1);
    await expect(page.locator(`#ce-life ${ENTRY}`)).toHaveCount(1);
  });

  test('C1 coalesces required settings with static options into one initial fetch', async ({
    page,
  }) => {
    await openFixture(page);
    await installScene(page, { commenting: true });

    const result = await page.evaluate(async () => {
      const scene = window.__ce!;
      const element = scene.create('ce-coalesce');
      scene.append(element);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const callsAfterConnect = scene.calls.length;

      const parts = scene.parts();
      element.provider = parts.provider;
      element.context = parts.context;
      element.createSubmissionId = parts.createSubmissionId;
      // Static options assigned in the same synchronous block must still be
      // accepted and belong to the one initial fetch.
      element.pageSize = 1;
      element.renderers = {};
      const callsBeforeMicrotask = scene.calls.length;
      const handleBeforeMicrotask = element.submissionController;

      await Promise.resolve();
      const callsAfterMicrotask = scene.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 0));
      const settle = {
        calls: scene.calls.length,
        limit: scene.calls[0]?.limit ?? null,
        phase: element.submissionController?.getState().phase ?? null,
      };
      return {
        callsAfterConnect,
        callsBeforeMicrotask,
        callsAfterMicrotask,
        handleBeforeMicrotaskIsNull: handleBeforeMicrotask === null,
        ...settle,
      };
    });

    expect(result.callsAfterConnect).toBe(0);
    expect(result.callsBeforeMicrotask).toBe(0);
    expect(result.callsAfterMicrotask).toBe(1);
    expect(result.calls).toBe(1);
    expect(result.limit).toBe(1);
    expect(result.handleBeforeMicrotaskIsNull).toBe(true);
    expect(result.phase).toBe('ready');
    await expect(page.locator(`#ce-coalesce ${ENTRY}`)).toHaveCount(1);
  });

  test('C1 completes incrementally and a disconnect or destroy cancels the pending start', async ({
    page,
  }) => {
    await openFixture(page);
    await installScene(page, { commenting: true });

    const result = await page.evaluate(async () => {
      const scene = window.__ce!;
      const parts = scene.parts();

      const incremental = scene.create('ce-incremental');
      scene.append(incremental);
      incremental.provider = parts.provider;
      await new Promise((resolve) => setTimeout(resolve, 0));
      const afterProvider = scene.calls.length;
      incremental.context = parts.context;
      await new Promise((resolve) => setTimeout(resolve, 0));
      const afterContext = scene.calls.length;
      const handleWhileIncomplete = incremental.submissionController;
      incremental.createSubmissionId = parts.createSubmissionId;
      await Promise.resolve();
      const afterIdMicrotask = scene.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 0));
      const afterIdSettled = scene.calls.length;

      const disconnected = scene.create('ce-stale-disconnect');
      scene.append(disconnected);
      disconnected.provider = parts.provider;
      disconnected.context = parts.context;
      disconnected.createSubmissionId = parts.createSubmissionId;
      // A start is pending in a microtask; disconnect before it runs.
      disconnected.remove();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const disconnectedCalls = scene.calls.length;
      const disconnectedHandle = disconnected.submissionController;
      // Reconnecting is a new connection with the retained configuration and
      // starts exactly one fresh fetch.
      scene.append(disconnected);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const reconnectedCalls = scene.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 0));
      const reconnectedSettledCalls = scene.calls.length;

      const destroyed = scene.create('ce-stale-destroy');
      scene.append(destroyed);
      destroyed.provider = parts.provider;
      destroyed.context = parts.context;
      destroyed.createSubmissionId = parts.createSubmissionId;
      destroyed.destroy();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const destroyedCalls = scene.calls.length;

      return {
        afterProvider,
        afterContext,
        handleWhileIncompleteIsNull: handleWhileIncomplete === null,
        afterIdMicrotask,
        afterIdSettled,
        disconnectedCalls,
        disconnectedHandleIsNull: disconnectedHandle === null,
        reconnectedCalls,
        reconnectedSettledCalls,
        destroyedCalls,
        destroyedHandleIsNull: destroyed.submissionController === null,
        errors: scene.errors.slice(),
        rejections: scene.rejections.slice(),
      };
    });

    expect(result.errors).toEqual([]);
    expect(result.rejections).toEqual([]);
    expect(result.afterProvider).toBe(0);
    expect(result.afterContext).toBe(0);
    // C1 RED reason first: all required settings were present after the third
    // assignment, so the missing initial fetch is the behavior under test, not
    // the absent posting surface.
    expect(result.afterIdMicrotask).toBe(1);
    expect(result.afterIdSettled).toBe(1);
    expect(result.handleWhileIncompleteIsNull).toBe(true);
    expect(result.disconnectedCalls).toBe(1);
    expect(result.disconnectedHandleIsNull).toBe(true);
    expect(result.reconnectedCalls).toBe(2);
    expect(result.reconnectedSettledCalls).toBe(2);
    expect(result.destroyedCalls).toBe(2);
    expect(result.destroyedHandleIsNull).toBe(true);
  });

  test('C1 upgrade adopts pre-upgrade properties and starts one initial fetch', async ({
    page,
  }) => {
    await openFixture(page);
    await installScene(page, { commenting: true, deferDefine: true });

    const result = await page.evaluate(async () => {
      const scene = window.__ce!;
      // Before `define.ts` this is an unknown element; the assignments are
      // plain own properties that the upgraded constructor adopts.
      const element = scene.create('ce-upgrade');
      const parts = scene.parts();
      element.provider = parts.provider;
      element.context = parts.context;
      element.createSubmissionId = parts.createSubmissionId;
      element.pageSize = 1;
      scene.append(element);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const beforeDefine = scene.calls.length;
      await scene.define();
      await new Promise((resolve) => setTimeout(resolve, 0));
      return {
        beforeDefine,
        calls: scene.calls.length,
        limit: scene.calls[0]?.limit ?? null,
        handlePresent: element.submissionController != null,
        phase: element.submissionController?.getState().phase ?? null,
      };
    });

    expect(result.beforeDefine).toBe(0);
    expect(result.calls).toBe(1);
    expect(result.limit).toBe(1);
    expect(result.handlePresent).toBe(true);
    expect(result.phase).toBe('ready');
  });

  test('C1 keeps the synchronous configure() start', async ({ page }) => {
    await openFixture(page);
    await installScene(page, { commenting: true });

    const result = await page.evaluate(async () => {
      const scene = window.__ce!;
      const element = scene.create('ce-configure');
      scene.append(element);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const before = scene.calls.length;
      element.configure(scene.config());
      const synchronous = scene.calls.length;
      // Ready evidence independent of the new posting API: the one initial
      // fetch rendered one standard row.
      const deadline = Date.now() + 250;
      while (
        (element.shadowRoot?.querySelector('[part~="entry"]') ?? null) ===
          null &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return {
        before,
        synchronous,
        settled: scene.calls.length,
        rows:
          element.shadowRoot?.querySelectorAll('[part~="entry"]').length ?? -1,
      };
    });

    expect(result.before).toBe(0);
    expect(result.synchronous).toBe(1);
    expect(result.settled).toBe(1);
    expect(result.rows).toBe(1);
  });

  test('C1 ready re-entry does not add a second initial fetch or lock display options', async ({
    page,
  }) => {
    await openFixture(page);
    await installScene(page, { commenting: true });

    const result = await page.evaluate(async () => {
      const scene = window.__ce!;
      const element = scene.create('ce-ready');
      scene.append(element);
      const parts = scene.parts();
      let readyHandleNull: boolean | null = null;
      let readyCalls = -1;
      const listener = () => {
        const handle = element.submissionController;
        readyHandleNull = handle === null;
        readyCalls = scene.calls.length;
        // Display-only re-entry during the synchronous ready callback must be
        // accepted without a second fetch and without breaking the start.
        element.renderers = {};
        element.refresh();
      };
      document.addEventListener('timeline-ready', listener, { once: true });

      element.provider = parts.provider;
      element.context = parts.context;
      element.createSubmissionId = parts.createSubmissionId;
      element.pageSize = 1;
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      return {
        readyHandleNull,
        readyCalls,
        totalCalls: scene.calls.length,
        limit: scene.calls[0]?.limit ?? null,
        phase: element.submissionController?.getState().phase ?? null,
        errors: scene.errors.slice(),
        rejections: scene.rejections.slice(),
      };
    });

    expect(result.readyHandleNull).toBe(false);
    expect(result.readyCalls).toBe(0);
    expect(result.totalCalls).toBe(1);
    expect(result.limit).toBe(1);
    expect(result.phase).toBe('ready');
    expect(result.errors).toEqual([]);
    expect(result.rejections).toEqual([]);
  });

  test('C1 invalid configuration in a deferred start reports the shell without unhandled errors', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await openFixture(page);
    await installScene(page, { commenting: true });

    const result = await page.evaluate(async () => {
      const scene = window.__ce!;
      const element = scene.create('ce-invalid');
      scene.append(element);
      const parts = scene.parts();
      element.provider = parts.provider;
      element.context = parts.context;
      element.createSubmissionId = parts.createSubmissionId;
      // The controller rejects this static option; the deferred start must
      // surface the existing configuration shell, not an uncaught exception.
      element.pageSize = 0;
      await new Promise((resolve) => setTimeout(resolve, 50));
      const status =
        element.shadowRoot?.querySelector('[part~="status"]')?.textContent ??
        '';
      return {
        calls: scene.calls.length,
        handleIsNull: element.submissionController === null,
        status,
        errors: scene.errors.slice(),
        rejections: scene.rejections.slice(),
      };
    });

    expect(result.calls).toBe(0);
    expect(result.handleIsNull).toBe(true);
    expect(result.status).toContain('Set a provider and context');
    expect(result.errors).toEqual([]);
    expect(result.rejections).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('C1 detach callback can reconnect the element without losing the new start', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await openFixture(page);
    await installScene(page, { commenting: true });

    const result = await page.evaluate(async () => {
      const scene = window.__ce!;
      const element = scene.create('ce-detach');
      const parts = scene.parts();
      const observed: {
        reason: string | null;
        handleAtEntry: boolean | null;
        callsAtEntry: number | null;
        handleAfterAppend: boolean | null;
        callsAfterAppend: number | null;
      } = {
        reason: null,
        handleAtEntry: null,
        callsAtEntry: null,
        handleAfterAppend: null,
        callsAfterAppend: null,
      };
      element.onSubmissionDetached = (info) => {
        observed.reason = info.reason;
        // During the synchronous detach callback the old controller is already
        // gone, so the posting surface must read as null.
        observed.handleAtEntry = element.submissionController != null;
        observed.callsAtEntry = scene.calls.length;
        // Re-attach the same element from inside the detach callback. The outer
        // disconnect must not tear down this new connection.
        scene.append(element);
        observed.handleAfterAppend = element.submissionController != null;
        observed.callsAfterAppend = scene.calls.length;
      };
      element.provider = parts.provider;
      element.context = parts.context;
      element.createSubmissionId = parts.createSubmissionId;
      // Keep automatic status follow-up out of this finite case.
      element.submissionPollIntervalMs = 600_000;
      scene.append(element);
      await new Promise((resolve) => setTimeout(resolve, 0));

      const oldHandle = element.submissionController;
      if (!oldHandle) {
        throw new Error('initial posting handle missing');
      }
      const callsBeforeDetach = scene.calls.length;
      void oldHandle.submit({
        audience: 'participants',
        body: { format: 'plain', text: 'pending while detaching' },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      const submissionPhase = oldHandle.getState().submission.phase;

      // remove() runs disconnectedCallback synchronously; the detach callback
      // re-appends the element inside that call.
      element.remove();

      await new Promise((resolve) => setTimeout(resolve, 0));
      const fresh = element.submissionController;
      const submitsBefore = scene.submitCalls.length;
      await oldHandle.submit({
        audience: 'participants',
        body: { format: 'plain', text: 'after detach' },
      });
      const submitsAfter = scene.submitCalls.length;
      return {
        observed,
        callsBeforeDetach,
        submissionPhase,
        connected: element.isConnected,
        freshPresent: fresh !== null,
        freshIsNew: fresh !== null && fresh !== oldHandle,
        freshPhase: fresh?.getState().phase ?? null,
        freshStable: element.submissionController === fresh,
        calls: scene.calls.length,
        rows:
          element.shadowRoot?.querySelectorAll('[part~="entry"]').length ?? -1,
        oldPhase: oldHandle.getState().phase,
        submitsBefore,
        submitsAfter,
        errors: scene.errors.slice(),
        rejections: scene.rejections.slice(),
      };
    });

    expect(result.errors).toEqual([]);
    expect(result.rejections).toEqual([]);
    expect(result.observed.reason).toBe('destroy');
    // Entry: null while the old controller is already detached.
    expect(result.observed.handleAtEntry).toBe(false);
    expect(result.observed.callsAtEntry).toBe(result.callsBeforeDetach);
    // The nested connect is a complete new connection, not a reused dead one.
    expect(result.observed.handleAfterAppend).toBe(true);
    expect(result.observed.callsAfterAppend).toBe(result.callsBeforeDetach + 1);
    expect(result.submissionPhase).toBe('sending');
    expect(result.connected).toBe(true);
    expect(result.freshPresent).toBe(true);
    expect(result.freshIsNew).toBe(true);
    expect(result.freshStable).toBe(true);
    expect(result.freshPhase).toBe('ready');
    // The outer cleanup must not remove the new runtime, handle, or DOM.
    expect(result.calls).toBe(result.callsBeforeDetach + 1);
    expect(result.rows).toBe(1);
    expect(result.oldPhase).toBe('destroyed');
    expect(result.submitsAfter).toBe(result.submitsBefore);
    expect(pageErrors).toEqual([]);
  });
});

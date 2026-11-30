/**
 * Independent T3 adversarial contract tests (comment submission only).
 *
 * These tests are written against the frozen G0 contracts, ADR-04, design v0.1
 * sections 7.5 and 8, and the lead's T3 rulings:
 *
 * - The controller normalizes CRLF / CR to LF when it freezes the submit
 *   snapshot. It does not trim. Whitespace-only text and the UTF-8 byte limit
 *   are judged on that same normalized text. The host still normalizes too.
 * - Provider rejection, invalid receipts, and terminal contradictions resolve
 *   the public promise; they are observed through `getState()` (`error`,
 *   `contractViolation`, `submission`). Only local invalid input/options may
 *   reject or throw.
 * - The wire status union has no `not_found`. After a lookup returns `unknown`
 *   an explicit same-ID/same-body resend is allowed. A submit that itself
 *   returns `unknown`, or rejects, does not by itself authorize a resend; a
 *   lookup must come first. `pending` is never a resend reason.
 * - Automatic status polling, if implemented, is capped at three attempts.
 *   The number of explicit `resolveSubmission()` calls is never capped. These
 *   tests intentionally do not depend on timers or an implicit scheduler.
 *
 * The tests use only public controller APIs (`createTimelineController`,
 * `submit`, `resolveSubmission`, `retrySubmission`, `getState`, `subscribe`,
 * `invalidate`, `setContext`, `setFilter`, `refresh`, `destroy`) plus the
 * provider boundary and `onSubmissionDetached`. They do not inspect internal
 * fields, private timers, or implementation helper modules.
 *
 * Relevant contract anchors:
 * - ADR-04 comment commit identity, items 1-17.
 * - docs/contracts.md section 5.
 * - design v0.1 sections 8.2-8.5, 9.1, 14.3 (C02-C10).
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  validateSubmissionStatus,
  type PlainBody,
  type Scope,
  type SubmissionReceipt,
  type SubmissionStatus,
  type TimelinePage,
} from '../packages/core/src/index.js';
import {
  createTimelineController,
  type GetSubmissionStatusRequest,
  type ProviderErrorCode,
  type SubmitCommentRequest,
  type SubmissionDetachedInfo,
  type TimelineContext,
  type TimelineController,
  type TimelineControllerState,
  type TimelineListRequest,
  type TimelineProvider,
  type TimelineProviderError,
  type TimelineSubmitInput,
} from '../packages/core/src/controller/index.js';

// ---------------------------------------------------------------------------
// Existing G0 fixtures
// ---------------------------------------------------------------------------

const fixtureRoot = new URL('../packages/core/fixtures/', import.meta.url);

const readFixture = (relativePath: string): unknown =>
  JSON.parse(readFileSync(new URL(relativePath, fixtureRoot), 'utf8')) as unknown;

const basePage = structuredClone(
  readFixture('pages/first-page.json') as TimelinePage,
);
const readonlyPage = readFixture('pages/readonly-page.json') as TimelinePage;
const committedFixture = readFixture('submissions/committed.json') as {
  status: 'committed';
  receipt: SubmissionReceipt;
};

const scopeA: Scope = structuredClone(basePage.scope);
const scopeB: Scope = {
  tenantId: scopeA.tenantId,
  subject: { type: 'incident', id: 'INC-T3-ADVERSARIAL-2' },
};

const contextB: TimelineContext = { scope: scopeB, viewerKey: 'viewer_t3_b' };

const defaultSubmissionId = 'submission_t3_adversarial_01';

const makePage = (overrides: Partial<TimelinePage> = {}): TimelinePage => ({
  ...structuredClone(basePage),
  entries: [],
  nextCursor: null,
  ...overrides,
});

const plainBody = (text: string): PlainBody => ({ format: 'plain', text });

const pendingStatus = (retryAfterMs?: number): SubmissionStatus =>
  retryAfterMs === undefined
    ? { status: 'pending' }
    : { status: 'pending', retryAfterMs };

const committedStatus = (
  submissionId: string,
  scope: Scope = scopeA,
  overrides: Partial<SubmissionReceipt> = {},
): SubmissionStatus => ({
  status: 'committed',
  receipt: {
    submissionId,
    scope: structuredClone(scope),
    entryId: 'evt_example_comment_03',
    committedAt: '2026-11-30T05:00:00.000Z',
    projection: 'ready',
    ...overrides,
  },
});

const rejectedStatus = (code = 'BODY_TOO_LARGE'): SubmissionStatus => ({
  status: 'rejected',
  code,
  message: '本文が上限を超えています',
});

// ---------------------------------------------------------------------------
// Deferred, abort-ignoring provider
// ---------------------------------------------------------------------------

type Deferred<T> = {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
};

const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
};

type PendingCall<TRequest, TResult> = {
  readonly request: TRequest;
  readonly deferred: Deferred<TResult>;
};

/**
 * Records every request and deliberately ignores `AbortSignal`. The
 * controller must discard late results by generation, not by trusting the
 * provider to reject on abort.
 */
class DeferredManualProvider implements TimelineProvider {
  readonly listCalls: PendingCall<TimelineListRequest, TimelinePage>[] = [];
  readonly submitCalls: PendingCall<SubmitCommentRequest, SubmissionStatus>[] =
    [];
  readonly statusCalls: PendingCall<GetSubmissionStatusRequest, SubmissionStatus>[] =
    [];

  /**
   * When set, any list request resolves immediately with a clone of this page.
   * Used after the explicit first-page setup so that a committed submission's
   * background refresh cannot leave a hanging request, while filter/refresh
   * tests can switch back to full manual control.
   */
  autoListPage: TimelinePage | null = null;

  list(request: TimelineListRequest): Promise<TimelinePage> {
    const call = { request, deferred: deferred<TimelinePage>() };
    this.listCalls.push(call);
    if (this.autoListPage !== null) {
      call.deferred.resolve(structuredClone(this.autoListPage));
    }
    return call.deferred.promise;
  }

  submitComment(
    request: SubmitCommentRequest,
  ): Promise<SubmissionStatus> {
    const call = { request, deferred: deferred<SubmissionStatus>() };
    this.submitCalls.push(call);
    return call.deferred.promise;
  }

  getSubmissionStatus(
    request: GetSubmissionStatusRequest,
  ): Promise<SubmissionStatus> {
    const call = { request, deferred: deferred<SubmissionStatus>() };
    this.statusCalls.push(call);
    return call.deferred.promise;
  }
}

/**
 * A provider that rejects one selected submission request when its signal is
 * aborted. Other requests ignore abort (the usual hostile-provider case).
 */
class AbortSensitiveProvider extends DeferredManualProvider {
  private readonly abortSensitiveSubmissionId: string;

  constructor(abortSensitiveSubmissionId: string) {
    super();
    this.abortSensitiveSubmissionId = abortSensitiveSubmissionId;
  }

  override submitComment(
    request: SubmitCommentRequest,
  ): Promise<SubmissionStatus> {
    const call = { request, deferred: deferred<SubmissionStatus>() };
    this.submitCalls.push(call);
    if (request.submissionId === this.abortSensitiveSubmissionId) {
      const rejectOnAbort = () => {
        call.deferred.reject(new Error('provider honored abort'));
      };
      if (request.signal.aborted) {
        rejectOnAbort();
      } else {
        request.signal.addEventListener('abort', rejectOnAbort, {
          once: true,
        });
      }
    }
    return call.deferred.promise;
  }
}

const lastSubmit = (
  provider: DeferredManualProvider,
): PendingCall<SubmitCommentRequest, SubmissionStatus> => {
  const call = provider.submitCalls[provider.submitCalls.length - 1];
  if (!call) {
    throw new Error('expected a provider submitComment call');
  }
  return call;
};

const lastStatus = (
  provider: DeferredManualProvider,
): PendingCall<GetSubmissionStatusRequest, SubmissionStatus> => {
  const call = provider.statusCalls[provider.statusCalls.length - 1];
  if (!call) {
    throw new Error('expected a provider getSubmissionStatus call');
  }
  return call;
};

const lastList = (
  provider: DeferredManualProvider,
): PendingCall<TimelineListRequest, TimelinePage> => {
  const call = provider.listCalls[provider.listCalls.length - 1];
  if (!call) {
    throw new Error('expected a provider list call');
  }
  return call;
};

const providerError = (
  code: ProviderErrorCode,
  message = 'synthetic provider failure',
): TimelineProviderError => ({
  name: 'TimelineProviderError',
  code,
  message,
});

// ---------------------------------------------------------------------------
// Public-only harness
// ---------------------------------------------------------------------------

const flush = async (): Promise<void> => {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

/** Awaits a promise that is allowed to reject for locally invalid input. */
const settle = async (promise: Promise<unknown>): Promise<void> => {
  await promise.catch(() => undefined);
};

const createController = (
  provider: TimelineProvider,
  options: Partial<Parameters<typeof createTimelineController>[0]> = {},
): TimelineController =>
  createTimelineController({
    provider,
    context: { scope: structuredClone(scopeA), viewerKey: 'viewer_t3_a' },
    createSubmissionId: () => defaultSubmissionId,
    ...options,
  });

/** Runs the explicit first refresh and then enables auto-resolved list pages. */
const start = async (
  controller: TimelineController,
  provider: DeferredManualProvider,
  page: TimelinePage = basePage,
  autoPage?: TimelinePage,
): Promise<void> => {
  const refreshing = controller.refresh();
  await flush();
  const first = provider.listCalls[0];
  if (!first) {
    throw new Error('expected the first list request');
  }
  first.deferred.resolve(structuredClone(page));
  await refreshing;
  provider.autoListPage =
    autoPage ?? makePage({ capabilities: page.capabilities });
};

const submissionOf = (controller: TimelineController) =>
  controller.getState().submission;

const detachRecorder = (): {
  readonly infos: SubmissionDetachedInfo[];
  readonly callback: (info: SubmissionDetachedInfo) => void;
} => {
  const infos: SubmissionDetachedInfo[] = [];
  return {
    infos,
    callback: (info: SubmissionDetachedInfo) => {
      infos.push(info);
    },
  };
};

describe('T3 submission adversarial contracts', () => {
  it('starts in editing without I/O and refuses submit before capabilities are known', async () => {
    const provider = new DeferredManualProvider();
    let generated = 0;
    const controller = createController(provider, {
      createSubmissionId: () => {
        generated += 1;
        return defaultSubmissionId;
      },
    });

    const initial = controller.getState();
    expect(initial.phase).toBe('idle');
    expect(initial.capabilities).toBeNull();
    expect(initial.submission.phase).toBe('editing');
    expect(initial.submission.audience).toBe('internal');
    expect(initial.submission.submissionId).toBeNull();
    expect(initial.submission.body).toBeNull();
    expect(initial.submission.receipt).toBeNull();
    expect(initial.submission.rejection).toBeNull();
    expect(initial.submission.retryAfterMs).toBeNull();
    expect(initial.submission.reconciliationRequired).toBe(false);

    await settle(
      controller.submit({
        audience: 'participants',
        body: plainBody('hello'),
      }),
    );
    await flush();

    expect(provider.listCalls).toHaveLength(0);
    expect(provider.submitCalls).toHaveLength(0);
    expect(provider.statusCalls).toHaveLength(0);
    expect(generated).toBe(0);
    expect(submissionOf(controller).phase).toBe('editing');
    expect(submissionOf(controller).submissionId).toBeNull();
    expect(submissionOf(controller).body).toBeNull();
  });

  it('normalizes CRLF/CR to LF, never trims, and rejects whitespace-only text', async () => {
    const provider = new DeferredManualProvider();
    const controller = createController(provider);
    await start(controller, provider);

    const submitted = controller.submit({
      audience: 'participants',
      body: plainBody('  line one\r\nline two\rline three  '),
    });
    await flush();

    expect(provider.submitCalls).toHaveLength(1);
    const request = lastSubmit(provider).request;
    expect(request.body).toEqual(plainBody('  line one\nline two\nline three  '));
    expect(request.audience).toBe('participants');
    expect(request.scope).toEqual(scopeA);
    expect(submissionOf(controller).body).toEqual(
      plainBody('  line one\nline two\nline three  '),
    );
    expect(Object.isFrozen(submissionOf(controller).body)).toBe(true);

    lastSubmit(provider).deferred.resolve(
      committedStatus(defaultSubmissionId),
    );
    await submitted;
    expect(submissionOf(controller).body).toBeNull();

    const whitespaceProvider = new DeferredManualProvider();
    const whitespaceController = createController(whitespaceProvider);
    await start(whitespaceController, whitespaceProvider);
    await settle(
      whitespaceController.submit({
        audience: 'participants',
        body: plainBody(' \r\n\t\r '),
      }),
    );
    await flush();

    expect(whitespaceProvider.submitCalls).toHaveLength(0);
    expect(whitespaceProvider.statusCalls).toHaveLength(0);
    expect(submissionOf(whitespaceController).phase).toBe('editing');
    expect(submissionOf(whitespaceController).submissionId).toBeNull();
  });

  it('requires a refreshed capability that allows the audience before posting', async () => {
    const readonlyProvider = new DeferredManualProvider();
    const readonlyController = createController(readonlyProvider);
    await start(readonlyController, readonlyProvider, readonlyPage);

    expect(readonlyController.getState().capabilities).toEqual({
      commentAudiences: [],
      maxCommentBytes: 0,
    });
    for (const audience of ['participants', 'internal'] as const) {
      await settle(
        readonlyController.submit({
          audience,
          body: plainBody('not allowed'),
        }),
      );
    }
    await flush();
    expect(readonlyProvider.submitCalls).toHaveLength(0);
    expect(readonlyProvider.statusCalls).toHaveLength(0);
    expect(submissionOf(readonlyController).phase).toBe('editing');

    const internalOnlyProvider = new DeferredManualProvider();
    const internalOnlyController = createController(internalOnlyProvider);
    await start(
      internalOnlyController,
      internalOnlyProvider,
      makePage({
        capabilities: {
          commentAudiences: ['internal'],
          maxCommentBytes: 100,
        },
      }),
    );

    await settle(
      internalOnlyController.submit({
        audience: 'participants',
        body: plainBody('audience not offered'),
      }),
    );
    await flush();
    expect(internalOnlyProvider.submitCalls).toHaveLength(0);

    const allowed = internalOnlyController.submit({
      audience: 'internal',
      body: plainBody('internal note'),
    });
    await flush();
    expect(internalOnlyProvider.submitCalls).toHaveLength(1);
    expect(lastSubmit(internalOnlyProvider).request.audience).toBe('internal');
    lastSubmit(internalOnlyProvider).deferred.resolve(
      committedStatus(defaultSubmissionId),
    );
    await allowed;
    expect(submissionOf(internalOnlyController).phase).toBe('committed');
  });

  it('enforces maxCommentBytes on the normalized UTF-8 body before I/O', async () => {
    const provider = new DeferredManualProvider();
    const controller = createController(provider);
    await start(
      controller,
      provider,
      makePage({
        capabilities: {
          commentAudiences: ['internal'],
          maxCommentBytes: 6,
        },
      }),
    );

    await settle(
      controller.submit({
        audience: 'internal',
        body: plainBody('あああ'),
      }),
    );
    await flush();
    expect(provider.submitCalls).toHaveLength(0);
    expect(submissionOf(controller).phase).toBe('editing');
    expect(submissionOf(controller).body).toBeNull();

    const accepted = controller.submit({
      audience: 'internal',
      body: plainBody('ああ'),
    });
    await flush();
    expect(provider.submitCalls).toHaveLength(1);
    lastSubmit(provider).deferred.resolve(
      committedStatus(defaultSubmissionId),
    );
    await accepted;
    expect(submissionOf(controller).phase).toBe('committed');
  });

  it('requires both provider posting methods, not just submitComment', async () => {
    const readonlyProvider: TimelineProvider = {
      list: () => Promise.resolve(makePage()),
    };
    const readonlyController = createController(readonlyProvider);
    await readonlyController.refresh();
    await settle(
      readonlyController.submit({
        audience: 'participants',
        body: plainBody('read only'),
      }),
    );
    expect(submissionOf(readonlyController).phase).toBe('editing');
    expect(submissionOf(readonlyController).submissionId).toBeNull();

    let submitCalls = 0;
    const submitOnlyProvider: TimelineProvider = {
      list: () => Promise.resolve(makePage()),
      submitComment: () => {
        submitCalls += 1;
        return Promise.resolve(committedStatus(defaultSubmissionId));
      },
    };
    const submitOnlyController = createController(submitOnlyProvider);
    await submitOnlyController.refresh();
    await settle(
      submitOnlyController.submit({
        audience: 'participants',
        body: plainBody('missing status lookup'),
      }),
    );
    await flush();

    expect(submitCalls).toBe(0);
    expect(submissionOf(submitOnlyController).phase).toBe('editing');
    expect(submissionOf(submitOnlyController).submissionId).toBeNull();
  });

  it('freezes ID/audience/body once and blocks a second unresolved submission', async () => {
    const provider = new DeferredManualProvider();
    let generated = 0;
    const controller = createController(provider, {
      createSubmissionId: () => {
        generated += 1;
        return `submission_sequence_${generated}`;
      },
    });
    await start(controller, provider);

    const input: TimelineSubmitInput = {
      audience: 'participants',
      body: plainBody('first\r\nbody'),
    };
    const submitting = controller.submit(input);
    await flush();

    expect(generated).toBe(1);
    expect(provider.submitCalls).toHaveLength(1);
    expect(lastSubmit(provider).request.submissionId).toBe(
      'submission_sequence_1',
    );
    expect(lastSubmit(provider).request.body).toEqual(plainBody('first\nbody'));

    // The caller cannot mutate the frozen snapshot or the in-flight request.
    input.body.text = 'mutated after submit';
    input.audience = 'internal';
    await flush();
    expect(lastSubmit(provider).request.body).toEqual(plainBody('first\nbody'));
    expect(lastSubmit(provider).request.audience).toBe('participants');
    expect(submissionOf(controller).body).toEqual(plainBody('first\nbody'));
    expect(Object.isFrozen(submissionOf(controller))).toBe(true);

    // A second logical submission must not start while one is unresolved.
    await settle(
      controller.submit({
        audience: 'internal',
        body: plainBody('second logical submission'),
      }),
    );
    await flush();
    expect(generated).toBe(1);
    expect(provider.submitCalls).toHaveLength(1);
    expect(submissionOf(controller).submissionId).toBe('submission_sequence_1');

    lastSubmit(provider).deferred.resolve(
      committedStatus('submission_sequence_1'),
    );
    await submitting;

    // After the terminal result a new submit gets a fresh ID.
    const next = controller.submit({
      audience: 'internal',
      body: plainBody('second logical submission'),
    });
    await flush();
    expect(generated).toBe(2);
    expect(provider.submitCalls).toHaveLength(2);
    expect(lastSubmit(provider).request.submissionId).toBe(
      'submission_sequence_2',
    );
    lastSubmit(provider).deferred.resolve(
      committedStatus('submission_sequence_2'),
    );
    await next;
    expect(submissionOf(controller).receipt?.submissionId).toBe(
      'submission_sequence_2',
    );
  });

  it('commits the exact fixture receipt, clears the body, and emits frozen snapshots', async () => {
    const provider = new DeferredManualProvider();
    const controller = createController(provider, {
      createSubmissionId: () => committedFixture.receipt.submissionId,
    });
    await start(controller, provider);

    const phases: string[] = [];
    const snapshots: TimelineControllerState[] = [];
    controller.subscribe((state) => {
      phases.push(state.submission.phase);
      snapshots.push(state);
    });

    const submitted = controller.submit({
      audience: 'participants',
      body: plainBody('normal flow'),
    });
    await flush();

    const sending = snapshots.find(
      snapshot => snapshot.submission.phase === 'sending',
    );
    expect(sending).toBeDefined();
    expect(Object.isFrozen(sending!.submission)).toBe(true);
    expect(Object.isFrozen(sending!.submission.body)).toBe(true);
    expect(sending!.submission.submissionId).toBe(
      committedFixture.receipt.submissionId,
    );

    lastSubmit(provider).deferred.resolve(structuredClone(committedFixture));
    await submitted;

    const state = controller.getState();
    expect(phases).toContain('sending');
    expect(phases[phases.length - 1]).toBe('committed');
    expect(state.submission.phase).toBe('committed');
    expect(state.submission.audience).toBe('participants');
    expect(state.submission.submissionId).toBe(
      committedFixture.receipt.submissionId,
    );
    expect(state.submission.body).toBeNull();
    expect(state.submission.receipt).toEqual(committedFixture.receipt);
    expect(state.submission.rejection).toBeNull();
    expect(state.submission.retryAfterMs).toBeNull();
    expect(state.submission.reconciliationRequired).toBe(false);

    // The committed receipt is structurally valid under the G0 validator.
    const validation = validateSubmissionStatus(
      { status: 'committed', receipt: state.submission.receipt },
      {
        expectedScope: scopeA,
        expectedSubmissionId: committedFixture.receipt.submissionId,
      },
    );
    expect(validation.ok).toBe(true);
  });

  it('turns a rejected submit request into unknown and requires a lookup before same-ID resend', async () => {
    const provider = new DeferredManualProvider();
    let generated = 0;
    const id = 'submission_reject_unknown';
    const controller = createController(provider, {
      createSubmissionId: () => {
        generated += 1;
        return id;
      },
    });
    await start(controller, provider);

    const submittedBody = plainBody('request failed\r\nafter submit');
    const submitting = controller.submit({
      audience: 'participants',
      body: submittedBody,
    });
    await flush();
    lastSubmit(provider).deferred.reject(providerError('UNAVAILABLE'));
    await submitting;

    let state = controller.getState();
    expect(state.submission.phase).toBe('unknown');
    expect(state.submission.submissionId).toBe(id);
    expect(state.submission.body).toEqual(plainBody('request failed\nafter submit'));
    expect(state.submission.receipt).toBeNull();
    expect(state.submission.rejection).toBeNull();
    expect(state.submission.error?.code).toBe('UNAVAILABLE');
    expect(generated).toBe(1);

    // retrySubmission looks up first. It must not blindly resend the body.
    const retrying = controller.retrySubmission();
    await flush();
    expect(generated).toBe(1);
    expect(provider.statusCalls).toHaveLength(1);
    expect(lastStatus(provider).request.submissionId).toBe(id);
    expect(lastStatus(provider).request.scope).toEqual(scopeA);
    expect(provider.submitCalls).toHaveLength(1);

    // Only a lookup result of unknown allows the same-ID/same-body resend.
    lastStatus(provider).deferred.resolve({ status: 'unknown' });
    await flush();
    expect(provider.submitCalls).toHaveLength(2);
    const resend = lastSubmit(provider);
    expect(resend.request.submissionId).toBe(id);
    expect(resend.request.body).toEqual(plainBody('request failed\nafter submit'));
    expect(resend.request.audience).toBe('participants');
    expect(resend.request.scope).toEqual(scopeA);

    resend.deferred.resolve(committedStatus(id));
    await retrying;
    await flush();

    state = controller.getState();
    expect(state.submission.phase).toBe('committed');
    expect(state.submission.receipt?.submissionId).toBe(id);
    expect(generated).toBe(1);
  });

  it('keeps a wire unknown submission unresolved and only resends it after a lookup', async () => {
    const provider = new DeferredManualProvider();
    let generated = 0;
    const id = 'submission_wire_unknown';
    const controller = createController(provider, {
      createSubmissionId: () => {
        generated += 1;
        return id;
      },
    });
    await start(controller, provider);

    const submitting = controller.submit({
      audience: 'internal',
      body: plainBody('wire unknown'),
    });
    await flush();
    lastSubmit(provider).deferred.resolve({ status: 'unknown' });
    await submitting;

    expect(submissionOf(controller).phase).toBe('unknown');
    expect(submissionOf(controller).body).toEqual(plainBody('wire unknown'));
    expect(submissionOf(controller).submissionId).toBe(id);
    expect(generated).toBe(1);

    const lookup = controller.resolveSubmission();
    await flush();
    expect(provider.statusCalls).toHaveLength(1);
    expect(lastStatus(provider).request.submissionId).toBe(id);
    expect(lastStatus(provider).request.scope).toEqual(scopeA);
    lastStatus(provider).deferred.resolve({ status: 'unknown' });
    await lookup;

    const resending = controller.retrySubmission();
    await flush();
    // retrySubmission performs a fresh lookup before any resend.
    expect(provider.statusCalls).toHaveLength(2);
    expect(provider.submitCalls).toHaveLength(1);
    lastStatus(provider).deferred.resolve({ status: 'unknown' });
    await flush();
    expect(provider.submitCalls).toHaveLength(2);
    expect(lastSubmit(provider).request.submissionId).toBe(id);
    expect(lastSubmit(provider).request.body).toEqual(plainBody('wire unknown'));
    lastSubmit(provider).deferred.resolve(committedStatus(id));
    await resending;

    expect(submissionOf(controller).phase).toBe('committed');
    expect(submissionOf(controller).body).toBeNull();
    expect(generated).toBe(1);
  });

  it('honors pending retryAfterMs, forbids pending resend, and never caps manual lookups', async () => {
    const provider = new DeferredManualProvider();
    const controller = createController(provider);
    await start(controller, provider);

    const submitting = controller.submit({
      audience: 'participants',
      body: plainBody('pending submission'),
    });
    await flush();
    lastSubmit(provider).deferred.resolve(pendingStatus(60_000));
    await submitting;

    let state = controller.getState();
    expect(state.submission.phase).toBe('pending');
    expect(state.submission.retryAfterMs).toBe(60_000);
    expect(state.submission.body).toEqual(plainBody('pending submission'));
    expect(state.submission.receipt).toBeNull();

    // pending is not a resend reason. A retry may perform a lookup first, but
    // it must never start another submitComment with a new ID.
    const retrying = controller.retrySubmission();
    await flush();
    expect(provider.submitCalls).toHaveLength(1);
    for (const call of provider.statusCalls) {
      call.deferred.resolve(pendingStatus(60_000));
    }
    await settle(retrying);
    await flush();
    expect(provider.submitCalls).toHaveLength(1);
    expect(provider.submitCalls[0]!.request.submissionId).toBe(
      defaultSubmissionId,
    );
    const statusCallsBeforeManualLookups = provider.statusCalls.length;

    // Manual lookup is bounded only by the user, not by the automatic poll cap.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const lookup = controller.resolveSubmission();
      await flush();
      const call = lastStatus(provider);
      expect(call.request.submissionId).toBe(defaultSubmissionId);
      expect(call.request.scope).toEqual(scopeA);
      call.deferred.resolve(pendingStatus(60_000));
      await lookup;
      expect(submissionOf(controller).phase).toBe('pending');
    }
    expect(provider.statusCalls).toHaveLength(statusCallsBeforeManualLookups + 4);
    expect(provider.submitCalls).toHaveLength(1);

    const finalLookup = controller.resolveSubmission();
    await flush();
    lastStatus(provider).deferred.resolve(committedStatus(defaultSubmissionId));
    await finalLookup;

    state = controller.getState();
    expect(state.submission.phase).toBe('committed');
    expect(state.submission.receipt?.submissionId).toBe(defaultSubmissionId);
    expect(state.submission.body).toBeNull();
    expect(state.submission.retryAfterMs).toBeNull();
  });

  it('rejects an invalid receipt without success, new ID, or silent retry', async () => {
    const provider = new DeferredManualProvider();
    let generated = 0;
    const id = 'submission_invalid_receipt';
    const controller = createController(provider, {
      createSubmissionId: () => {
        generated += 1;
        return id;
      },
    });
    await start(controller, provider);

    const submitting = controller.submit({
      audience: 'participants',
      body: plainBody('receipt cannot be trusted'),
    });
    await flush();

    // Missing receipt.entryId: schema-invalid even though the scope and ID match.
    lastSubmit(provider).deferred.resolve({
      status: 'committed',
      receipt: {
        submissionId: id,
        scope: structuredClone(scopeA),
        committedAt: '2026-11-30T05:00:00.000Z',
        projection: 'ready',
      },
    } as unknown as SubmissionStatus);
    await submitting;

    const state = controller.getState();
    expect(state.submission.phase).toBe('unknown');
    expect(state.submission.receipt).toBeNull();
    expect(state.submission.rejection).toBeNull();
    expect(state.submission.submissionId).toBe(id);
    expect(state.submission.body).toEqual(
      plainBody('receipt cannot be trusted'),
    );
    expect(state.submission.reconciliationRequired).toBe(true);
    expect(state.contractViolation).toBe('SUBMISSION_RECEIPT_INVALID');
    expect(generated).toBe(1);

    // No automatic new logical submission and no new ID are produced.
    await flush();
    expect(generated).toBe(1);
    expect(provider.submitCalls).toHaveLength(1);
    expect(provider.submitCalls[0]!.request.submissionId).toBe(id);
    expect(submissionOf(controller).receipt).toBeNull();
  });

  it('keeps an unresolved submission across filter/refresh list generations and preserves a commit through refresh failure', async () => {
    const provider = new DeferredManualProvider();
    const detach = detachRecorder();
    const controller = createController(provider, {
      onSubmissionDetached: detach.callback,
    });
    await start(controller, provider);

    const submitting = controller.submit({
      audience: 'participants',
      body: plainBody('pending across lists'),
    });
    await flush();
    lastSubmit(provider).deferred.resolve(pendingStatus(60_000));
    await submitting;

    // Losing the posting capability must not stop result lookups for the
    // already-unresolved logical submission.
    const noPostingCapabilities = {
      commentAudiences: [] as const,
      maxCommentBytes: 0,
    };
    provider.autoListPage = null;

    const filtering = controller.setFilter({ eventTypes: ['comment.created'] });
    await flush();
    expect(provider.listCalls).toHaveLength(2);
    lastList(provider).deferred.resolve(
      makePage({
        capabilities: basePage.capabilities,
      }),
    );
    await filtering;

    const refreshing = controller.refresh();
    await flush();
    expect(provider.listCalls).toHaveLength(3);
    lastList(provider).deferred.resolve(
      makePage({ capabilities: noPostingCapabilities }),
    );
    await refreshing;

    let state = controller.getState();
    expect(state.submission.phase).toBe('pending');
    expect(state.submission.submissionId).toBe(defaultSubmissionId);
    expect(state.submission.body).toEqual(plainBody('pending across lists'));
    expect(detach.infos).toHaveLength(0);

    // Let the controller's post-commit refresh resolve, then commit.
    provider.autoListPage = makePage({
      capabilities: noPostingCapabilities,
    });
    const lookup = controller.resolveSubmission();
    await flush();
    lastStatus(provider).deferred.resolve(committedStatus(defaultSubmissionId));
    await lookup;

    state = controller.getState();
    expect(state.submission.phase).toBe('committed');
    expect(state.submission.receipt?.submissionId).toBe(defaultSubmissionId);
    expect(state.submission.body).toBeNull();

    // The result lookup worked without new-posting capability. A new submit is
    // still refused and must not replace the committed terminal receipt.
    const afterCommit = controller.submit({
      audience: 'participants',
      body: plainBody('no new posting capability'),
    });
    await settle(afterCommit);
    await flush();
    expect(provider.submitCalls).toHaveLength(1);
    expect(submissionOf(controller).phase).toBe('committed');
    expect(submissionOf(controller).receipt?.submissionId).toBe(
      defaultSubmissionId,
    );

    // A later list failure must not retract the committed result (C09).
    provider.autoListPage = null;
    const failingRefresh = controller.refresh();
    await flush();
    lastList(provider).deferred.reject(providerError('UNAVAILABLE'));
    await failingRefresh;
    await flush();

    state = controller.getState();
    expect(state.submission.phase).toBe('committed');
    expect(state.submission.receipt?.submissionId).toBe(defaultSubmissionId);
    expect(state.submission.body).toBeNull();
    expect(detach.infos).toHaveLength(0);
  });

  it('detaches once on context change with original scope/ID and no body; late commit cannot revive', async () => {
    const provider = new DeferredManualProvider();
    const detach = detachRecorder();
    const controller = createController(provider, {
      onSubmissionDetached: detach.callback,
    });
    await start(controller, provider);

    const submitting = controller.submit({
      audience: 'participants',
      body: plainBody('old scope body'),
    });
    await flush();
    expect(provider.submitCalls).toHaveLength(1);
    const submitRequest = lastSubmit(provider).request;

    provider.autoListPage = makePage({
      scope: scopeB,
      capabilities: basePage.capabilities,
    });
    await controller.setContext(contextB);

    expect(detach.infos).toHaveLength(1);
    expect(detach.infos[0]).toEqual({
      scope: scopeA,
      submissionId: defaultSubmissionId,
      reason: 'context-change',
    });
    expect(detach.infos[0]).not.toHaveProperty('body');
    expect(Object.keys(detach.infos[0]!).sort()).toEqual([
      'reason',
      'scope',
      'submissionId',
    ]);
    expect(submitRequest.signal.aborted).toBe(true);

    let state = controller.getState();
    expect(state.context).toEqual(contextB);
    expect(state.submission.phase).toBe('editing');
    expect(state.submission.submissionId).toBeNull();
    expect(state.submission.body).toBeNull();

    // The provider ignored abort and still returns the old committed result.
    lastSubmit(provider).deferred.resolve(committedStatus(defaultSubmissionId));
    await settle(submitting);
    await flush();

    state = controller.getState();
    expect(state.submission.phase).toBe('editing');
    expect(state.submission.receipt).toBeNull();
    expect(state.submission.body).toBeNull();
    expect(detach.infos).toHaveLength(1);
  });

  it('detaches once on access invalidation and ignores late old-scope submit/status results', async () => {
    const provider = new DeferredManualProvider();
    const detach = detachRecorder();
    const controller = createController(provider, {
      onSubmissionDetached: detach.callback,
    });
    await start(controller, provider);

    const submitting = controller.submit({
      audience: 'internal',
      body: plainBody('access-sensitive body'),
    });
    await flush();
    const submitRequest = lastSubmit(provider).request;

    const lookingUp = controller.resolveSubmission();
    await flush();
    expect(provider.statusCalls).toHaveLength(1);
    const statusRequest = lastStatus(provider).request;
    expect(statusRequest.submissionId).toBe(defaultSubmissionId);

    controller.invalidate({ reason: 'access' });

    expect(detach.infos).toHaveLength(1);
    expect(detach.infos[0]).toEqual({
      scope: scopeA,
      submissionId: defaultSubmissionId,
      reason: 'access',
    });
    expect(detach.infos[0]).not.toHaveProperty('body');
    expect(submitRequest.signal.aborted).toBe(true);
    expect(statusRequest.signal.aborted).toBe(true);

    let state = controller.getState();
    expect(state.submission.phase).toBe('editing');
    expect(state.submission.body).toBeNull();
    expect(state.submission.submissionId).toBeNull();

    lastSubmit(provider).deferred.resolve(committedStatus(defaultSubmissionId));
    lastStatus(provider).deferred.resolve(committedStatus(defaultSubmissionId));
    await Promise.all([settle(submitting), settle(lookingUp)]);
    await flush();

    state = controller.getState();
    expect(state.submission.phase).toBe('editing');
    expect(state.submission.receipt).toBeNull();
    expect(state.submission.body).toBeNull();

    controller.destroy();
    expect(detach.infos).toHaveLength(1);
  });

  it('destroy detaches once, clears the body, and stops notifications and late commits', async () => {
    const provider = new DeferredManualProvider();
    const detach = detachRecorder();
    const controller = createController(provider, {
      onSubmissionDetached: detach.callback,
    });
    await start(controller, provider);

    let notifications = 0;
    controller.subscribe(() => {
      notifications += 1;
    });

    const submitting = controller.submit({
      audience: 'participants',
      body: plainBody('destroyed body'),
    });
    await flush();
    expect(notifications).toBeGreaterThan(0);
    const submitRequest = lastSubmit(provider).request;

    controller.destroy();

    expect(detach.infos).toHaveLength(1);
    expect(detach.infos[0]).toEqual({
      scope: scopeA,
      submissionId: defaultSubmissionId,
      reason: 'destroy',
    });
    expect(detach.infos[0]).not.toHaveProperty('body');
    expect(submitRequest.signal.aborted).toBe(true);

    let state = controller.getState();
    expect(state.phase).toBe('destroyed');
    expect(state.submission.phase).toBe('editing');
    expect(state.submission.audience).toBe('internal');
    expect(state.submission.submissionId).toBeNull();
    expect(state.submission.body).toBeNull();
    expect(state.submission.receipt).toBeNull();
    expect(state.submission.rejection).toBeNull();

    const notificationsAtDestroy = notifications;
    lastSubmit(provider).deferred.resolve(committedStatus(defaultSubmissionId));
    await settle(submitting);
    await flush();

    expect(notifications).toBe(notificationsAtDestroy);
    state = controller.getState();
    expect(state.submission.phase).toBe('editing');
    expect(state.submission.receipt).toBeNull();

    controller.destroy();
    expect(detach.infos).toHaveLength(1);
  });

  it('does not detach a terminal submission on destroy', async () => {
    const provider = new DeferredManualProvider();
    const detach = detachRecorder();
    const controller = createController(provider, {
      onSubmissionDetached: detach.callback,
    });
    await start(controller, provider);

    const committing = controller.submit({
      audience: 'participants',
      body: plainBody('first terminal'),
    });
    await flush();
    lastSubmit(provider).deferred.resolve(committedStatus(defaultSubmissionId));
    await committing;

    const rejecting = controller.submit({
      audience: 'internal',
      body: plainBody('second terminal'),
    });
    await flush();
    lastSubmit(provider).deferred.resolve(rejectedStatus());
    await rejecting;
    expect(submissionOf(controller).phase).toBe('rejected');
    expect(submissionOf(controller).body).toBeNull();

    controller.destroy();
    expect(detach.infos).toHaveLength(0);
  });

  it('survives a subscriber that invalidates access while the sending state is announced', async () => {
    const provider = new DeferredManualProvider();
    const detach = detachRecorder();
    const controller = createController(provider, {
      onSubmissionDetached: detach.callback,
    });
    await start(controller, provider);

    let fired = false;
    controller.subscribe((state) => {
      if (!fired && state.submission.phase === 'sending') {
        fired = true;
        controller.invalidate({ reason: 'access' });
      }
    });

    const submitting = controller.submit({
      audience: 'participants',
      body: plainBody('re-entrant invalidate'),
    });
    await flush();
    expect(fired).toBe(true);
    expect(submissionOf(controller).body).toBeNull();
    expect(detach.infos).toHaveLength(1);
    expect(detach.infos[0]!.reason).toBe('access');

    if (provider.submitCalls.length > 0) {
      provider.submitCalls[0]!.deferred.resolve(committedStatus(defaultSubmissionId));
    }
    await settle(submitting);
    await flush();

    const state = controller.getState();
    expect(state.submission.phase).toBe('editing');
    expect(state.submission.receipt).toBeNull();
    expect(state.submission.body).toBeNull();
    expect(detach.infos).toHaveLength(1);
  });

  it('survives an ID generator that changes context during submit without cross-scope commit', async () => {
    const provider = new DeferredManualProvider();
    const detach = detachRecorder();
    let controller!: TimelineController;
    let generated = 0;
    let contextSwitch: Promise<void> | null = null;

    controller = createController(provider, {
      createSubmissionId: () => {
        generated += 1;
        contextSwitch = controller.setContext(contextB);
        return 'submission_generator_reentry';
      },
      onSubmissionDetached: detach.callback,
    });
    await start(controller, provider);

    provider.autoListPage = makePage({
      scope: scopeB,
      capabilities: basePage.capabilities,
    });

    const submitting = controller.submit({
      audience: 'participants',
      body: plainBody('generator re-entrancy'),
    });
    await flush();
    if (contextSwitch !== null) {
      await contextSwitch;
    }
    await flush();

    expect(generated).toBe(1);
    if (provider.submitCalls.length > 0) {
      // The payload was frozen for scope A, so it must never be sent as scope B.
      expect(lastSubmit(provider).request.scope).toEqual(scopeA);
      lastSubmit(provider).deferred.resolve(
        committedStatus('submission_generator_reentry', scopeA),
      );
    }
    await settle(submitting);
    await flush();

    const state = controller.getState();
    expect(state.context).toEqual(contextB);
    expect(state.submission.phase).not.toBe('committed');
    expect(state.submission.receipt).toBeNull();
    expect(state.submission.body).toBeNull();
    if (detach.infos.length > 0) {
      expect(detach.infos).toHaveLength(1);
      expect(detach.infos[0]!.scope).toEqual(scopeA);
      expect(detach.infos[0]!.submissionId).toBe(
        'submission_generator_reentry',
      );
      expect(detach.infos[0]).not.toHaveProperty('body');
    }
  });

  it('keeps a status-committed result when the still-in-flight submit later returns pending', async () => {
    const provider = new DeferredManualProvider();
    const controller = createController(provider);
    await start(controller, provider);

    const submitting = controller.submit({
      audience: 'participants',
      body: plainBody('concurrent lookup'),
    });
    await flush();
    expect(lastSubmit(provider).request.submissionId).toBe(defaultSubmissionId);

    // A lookup while submit I/O is in flight is a distinct status request.
    const lookingUp = controller.resolveSubmission();
    await flush();
    expect(provider.statusCalls).toHaveLength(1);
    expect(lastStatus(provider).request.submissionId).toBe(
      defaultSubmissionId,
    );
    expect(lastStatus(provider).request.scope).toEqual(scopeA);

    lastStatus(provider).deferred.resolve(committedStatus(defaultSubmissionId));
    await lookingUp;

    let state = controller.getState();
    expect(state.submission.phase).toBe('committed');
    expect(state.submission.receipt?.submissionId).toBe(defaultSubmissionId);
    expect(state.submission.body).toBeNull();

    // The late pending response must not move the terminal state backwards.
    lastSubmit(provider).deferred.resolve(pendingStatus(1_000));
    await settle(submitting);
    await flush();

    state = controller.getState();
    expect(state.submission.phase).toBe('committed');
    expect(state.submission.receipt?.submissionId).toBe(defaultSubmissionId);
    expect(state.submission.body).toBeNull();
  });

  it('reports a contradictory terminal result and requires reconciliation', async () => {
    const provider = new DeferredManualProvider();
    const controller = createController(provider);
    await start(controller, provider);

    const submitting = controller.submit({
      audience: 'participants',
      body: plainBody('terminal conflict'),
    });
    await flush();

    const lookingUp = controller.resolveSubmission();
    await flush();
    lastStatus(provider).deferred.resolve(committedStatus(defaultSubmissionId));
    await lookingUp;

    let state = controller.getState();
    expect(state.submission.phase).toBe('committed');
    const committedReceipt = state.submission.receipt;
    expect(committedReceipt?.submissionId).toBe(defaultSubmissionId);

    // A late, different terminal result must not overwrite the first one.
    lastSubmit(provider).deferred.resolve(rejectedStatus('CONFLICT_LATE'));
    await settle(submitting);
    await flush();

    state = controller.getState();
    expect(state.submission.phase).toBe('committed');
    expect(state.submission.receipt).toEqual(committedReceipt);
    expect(state.submission.rejection).toBeNull();
    expect(state.submission.body).toBeNull();
    expect(state.submission.reconciliationRequired).toBe(true);
    expect(state.contractViolation).toBe('SUBMISSION_TERMINAL_CONFLICT');
  });
  it('does not abort a new submission started by a committed-status subscriber', async () => {
    const provider = new AbortSensitiveProvider('submission_reentry_2');
    let generated = 0;
    const controller = createController(provider, {
      createSubmissionId: () => {
        generated += 1;
        return `submission_reentry_${generated}`;
      },
    });
    await start(controller, provider);

    const firstSubmit = controller.submit({
      audience: 'participants',
      body: plainBody('submission A'),
    });
    await flush();
    expect(provider.submitCalls).toHaveLength(1);
    expect(lastSubmit(provider).request.submissionId).toBe(
      'submission_reentry_1',
    );

    const lookup = controller.resolveSubmission();
    await flush();
    expect(provider.statusCalls).toHaveLength(1);

    let reentrantSubmit: Promise<void> | null = null;
    let fired = false;
    controller.subscribe((state) => {
      if (
        !fired &&
        state.submission.phase === 'committed' &&
        state.submission.submissionId === 'submission_reentry_1'
      ) {
        fired = true;
        // A host may start the next logical submission from the terminal
        // notification. This runs synchronously inside applyStatus.
        reentrantSubmit = controller.submit({
          audience: 'participants',
          body: plainBody('submission B'),
        });
      }
    });

    lastStatus(provider).deferred.resolve(
      committedStatus('submission_reentry_1'),
    );
    await lookup;
    await flush();

    expect(fired).toBe(true);
    expect(generated).toBe(2);
    expect(provider.submitCalls).toHaveLength(2);
    const second = provider.submitCalls[1]!;
    expect(second.request.submissionId).toBe('submission_reentry_2');
    // The old A terminal transition must not abort B's request.
    expect(second.request.signal.aborted).toBe(false);
    let state = controller.getState();
    expect(state.submission.submissionId).toBe('submission_reentry_2');
    expect(state.submission.phase).toBe('sending');

    second.deferred.resolve(committedStatus('submission_reentry_2'));
    await reentrantSubmit!;
    state = controller.getState();
    expect(state.submission.phase).toBe('committed');
    expect(state.submission.receipt?.submissionId).toBe(
      'submission_reentry_2',
    );

    // Resolve A's still-in-flight request; it must not replace B's state.
    provider.submitCalls[0]!.deferred.resolve(
      committedStatus('submission_reentry_1'),
    );
    await settle(firstSubmit);
    await flush();
    expect(controller.getState().submission.receipt?.submissionId).toBe(
      'submission_reentry_2',
    );
  });

});

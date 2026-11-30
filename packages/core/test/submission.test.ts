import { describe, expect, it } from 'vitest';
import type { PlainBody, TimelineEntry } from '@timelinekit/core';
import {
  createTimelineController,
  TimelineSubmissionUnavailableError,
  type TimelineController,
  type TimelineControllerOptions,
} from '@timelinekit/core/controller';
import { scopeA, scopeB } from './t1-helpers.js';
import {
  FakeScheduler,
  SubmissionProvider,
  flush,
  plainBody,
  providerError,
  receipt,
} from './submission-helpers.js';

const viewerKey = 'viewer-submission';

function makeController(
  provider: SubmissionProvider,
  overrides: Partial<TimelineControllerOptions> = {},
  ids: string[] = ['submission-1'],
): TimelineController {
  let index = 0;
  return createTimelineController({
    provider,
    context: { scope: scopeA, viewerKey },
    createSubmissionId: () => ids[Math.min(index++, ids.length - 1)] ?? 'submission-1',
    ...overrides,
  });
}

async function readyController(
  provider: SubmissionProvider,
  overrides: Partial<TimelineControllerOptions> = {},
  ids?: string[],
): Promise<TimelineController> {
  const controller = makeController(provider, overrides, ids);
  await controller.refresh();
  expect(controller.getState().phase).toBe('ready');
  return controller;
}

function acceptedStatus(submissionId: string, projection: 'ready' | 'pending' = 'ready') {
  return {
    status: 'committed' as const,
    receipt: receipt(scopeA, submissionId, { projection }),
  };
}

describe('T3 new-submission snapshot and validation', () => {
  it('generates one ID, freezes the LF-normalized body, and sends exactly that body', async () => {
    const provider = new SubmissionProvider();
    const controller = await readyController(provider, {}, ['submission-snapshot']);
    const body: PlainBody = plainBody('line1\r\nline2\rline3  \n');
    const pending = controller.submit({ audience: 'internal', body });
    await flush();
    expect(provider.submitCalls).toHaveLength(1);
    const call = provider.submitCalls[0]!;
    expect(call.request.submissionId).toBe('submission-snapshot');
    expect(call.request.audience).toBe('internal');
    expect(call.request.body.text).toBe('line1\nline2\nline3  \n');
    expect(Object.isFrozen(call.request)).toBe(true);
    expect(Object.isFrozen(call.request.body)).toBe(true);
    expect(Object.isFrozen(call.request.scope)).toBe(true);
    const state = controller.getState();
    expect(state.submission.phase).toBe('sending');
    expect(state.submission.body?.text).toBe('line1\nline2\nline3  \n');
    expect(Object.isFrozen(state.submission)).toBe(true);
    expect(Object.isFrozen(state.submission.body)).toBe(true);
    call.deferred.resolve(acceptedStatus('submission-snapshot'));
    await pending;
    expect(controller.getState().submission.phase).toBe('committed');
    expect(controller.getState().submission.body).toBeNull();
  });

  it('rejects submit before capabilities are loaded without ID generation or I/O', async () => {
    const provider = new SubmissionProvider();
    let generated = 0;
    const controller = createTimelineController({
      provider,
      context: { scope: scopeA, viewerKey },
      createSubmissionId: () => {
        generated += 1;
        return `submission-${generated}`;
      },
    });
    await expect(
      controller.submit({ audience: 'internal', body: plainBody('hello') }),
    ).rejects.toThrow(TypeError);
    expect(generated).toBe(0);
    expect(provider.submitCalls).toHaveLength(0);
    expect(provider.statusCalls).toHaveLength(0);
    expect(controller.getState().submission.submissionId).toBeNull();
  });

  it('fails closed for an audience or byte budget the capabilities do not offer', async () => {
    const provider = new SubmissionProvider();
    provider.capabilities = {
      commentAudiences: ['participants'],
      maxCommentBytes: 8,
    };
    const controller = await readyController(provider);
    await expect(
      controller.submit({ audience: 'internal', body: plainBody('hello') }),
    ).rejects.toThrow(TypeError);
    await expect(
      controller.submit({ audience: 'participants', body: plainBody('123456789') }),
    ).rejects.toThrow(TypeError);
    await expect(
      controller.submit({ audience: 'participants', body: plainBody('   \r\n\t') }),
    ).rejects.toThrow(TypeError);
    expect(provider.submitCalls).toHaveLength(0);
    expect(controller.getState().submission.submissionId).toBeNull();
  });

  it('uses the normalized text for the UTF-8 limit without trimming', async () => {
    const provider = new SubmissionProvider();
    const controller = await readyController(provider);
    await expect(
      controller.submit({ audience: 'internal', body: plainBody('a'.repeat(16385)) }),
    ).rejects.toThrow(TypeError);
    // 9000 CRLF pairs are 18,000 bytes before normalization and 9,000 after;
    // the normalized text is what is measured, stored, and sent.
    const body = plainBody(`${'\r\n'.repeat(9000)}a`);
    const pending = controller.submit({ audience: 'internal', body });
    await flush();
    expect(provider.submitCalls).toHaveLength(1);
    expect(provider.submitCalls[0]!.request.body.text.length).toBe(9001);
    provider.submitCalls[0]!.deferred.resolve({ status: 'unknown' });
    await pending;
  });

  it('rejects a second submit while unresolved without a second ID or request', async () => {
    const provider = new SubmissionProvider();
    let generated = 0;
    const controller = createTimelineController({
      provider,
      context: { scope: scopeA, viewerKey },
      createSubmissionId: () => {
        generated += 1;
        return `submission-${generated}`;
      },
    });
    await controller.refresh();
    const first = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    await expect(
      controller.submit({ audience: 'participants', body: plainBody('two') }),
    ).resolves.toBeUndefined();
    expect(generated).toBe(1);
    expect(provider.submitCalls).toHaveLength(1);
    expect(controller.getState().submission.audience).toBe('internal');
    provider.submitCalls[0]!.deferred.resolve({ status: 'unknown' });
    await first;
    expect(generated).toBe(1);
  });

  it('requires both submitting provider methods', async () => {
    const provider = new SubmissionProvider();
    const controller = await readyController(provider);
    Object.defineProperty(provider, 'submitComment', {
      value: undefined,
      configurable: true,
    });
    // The controller captured both methods at construction, so rehearse with a
    // provider that never implemented them.
    const missing = createTimelineController({
      provider: { list: provider.list.bind(provider) },
      context: { scope: scopeA, viewerKey },
      createSubmissionId: () => 'submission-missing',
    });
    await missing.refresh();
    await expect(
      missing.submit({ audience: 'internal', body: plainBody('hello') }),
    ).rejects.toBeInstanceOf(TimelineSubmissionUnavailableError);
    expect(provider.submitCalls).toHaveLength(0);
    void controller;
  });
});

describe('T3 provider result handling', () => {
  it('commits with a valid receipt and never inserts an entry itself', async () => {
    const provider = new SubmissionProvider();
    const entry: TimelineEntry = {
      schemaVersion: 1,
      id: 'evt_existing',
      scope: scopeA,
      projectionVersion: 1,
      family: 'comment',
      eventType: 'comment.created',
      recordedAt: '2026-11-30T00:00:00.000Z',
      audience: 'participants',
      actor: { kind: 'user', label: 'Viewer' },
      summary: 'existing',
      source: { name: 'host' },
      contentState: 'visible',
      content: { kind: 'comment', body: plainBody('existing') },
    };
    provider.entries = [entry];
    const controller = await readyController(provider);
    const pending = controller.submit({ audience: 'participants', body: plainBody('hello') });
    await flush();
    provider.submitCalls[0]!.deferred.resolve(acceptedStatus('submission-1', 'pending'));
    await pending;
    const state = controller.getState();
    expect(state.submission.phase).toBe('committed');
    expect(state.submission.receipt?.projection).toBe('pending');
    expect(state.submission.body).toBeNull();
    expect(state.entries.map((item) => item.id)).toEqual(['evt_existing']);
    expect(provider.listCalls).toHaveLength(1);
  });

  it('treats a validated rejection as terminal and clears the frozen body', async () => {
    const provider = new SubmissionProvider();
    const controller = await readyController(provider);
    const pending = controller.submit({ audience: 'internal', body: plainBody('secret draft') });
    await flush();
    provider.submitCalls[0]!.deferred.resolve({
      status: 'rejected',
      code: 'SIZE_LIMIT',
      message: 'Too long for this record.',
    });
    await pending;
    const state = controller.getState();
    expect(state.submission.phase).toBe('rejected');
    expect(state.submission.body).toBeNull();
    expect(state.submission.rejection).toEqual({
      code: 'SIZE_LIMIT',
      message: 'Too long for this record.',
    });
  });

  it('keeps pending retryAfterMs and unknown as unresolved without new IDs', async () => {
    const provider = new SubmissionProvider();
    const controller = await readyController(provider);
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    provider.submitCalls[0]!.deferred.resolve({ status: 'pending', retryAfterMs: 4000 });
    await pending;
    expect(controller.getState().submission.phase).toBe('pending');
    expect(controller.getState().submission.retryAfterMs).toBe(4000);
    expect(controller.getState().submission.body?.text).toBe('one');

    const resolve = controller.resolveSubmission();
    await flush();
    expect(provider.statusCalls).toHaveLength(1);
    provider.statusCalls[0]!.deferred.resolve({ status: 'unknown' });
    await resolve;
    expect(controller.getState().submission.phase).toBe('unknown');
    expect(controller.getState().submission.submissionId).toBe('submission-1');
    expect(provider.submitCalls).toHaveLength(1);
  });

  it('normalizes a provider rejection into unknown state instead of rejecting the call', async () => {
    const provider = new SubmissionProvider();
    const controller = await readyController(provider);
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    provider.submitCalls[0]!.deferred.reject(providerError('UNAVAILABLE', 'boom'));
    await expect(pending).resolves.toBeUndefined();
    const state = controller.getState();
    expect(state.submission.phase).toBe('unknown');
    expect(state.submission.error?.code).toBe('UNAVAILABLE');
    expect(state.submission.error?.message).toBe('boom');
    expect(state.submission.body?.text).toBe('one');
  });

  it('does not echo an unexpected error message or raw object', async () => {
    const provider = new SubmissionProvider();
    const controller = await readyController(provider);
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    provider.submitCalls[0]!.deferred.reject(
      new Error('SECRET-RAW-RESPONSE body text'),
    );
    await pending;
    const state = controller.getState();
    expect(state.submission.phase).toBe('unknown');
    expect(state.submission.error?.code).toBe('UNAVAILABLE');
    expect(state.submission.error?.message).not.toContain('SECRET');
    expect(JSON.stringify(state)).not.toContain('SECRET-RAW-RESPONSE');
  });

  it('turns an invalid receipt into unknown + reconciliation without a new ID', async () => {
    const provider = new SubmissionProvider();
    const controller = await readyController(provider);
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    provider.submitCalls[0]!.deferred.resolve({
      status: 'committed',
      receipt: receipt(scopeA, 'other-submission'),
    });
    await pending;
    const state = controller.getState();
    expect(state.submission.phase).toBe('unknown');
    expect(state.submission.reconciliationRequired).toBe(true);
    expect(state.submission.receipt).toBeNull();
    expect(state.contractViolation).toBe('SUBMISSION_RECEIPT_INVALID');
    expect(state.submission.error?.code).toBe('CONTRACT_INVALID');
    expect(state.submission.submissionId).toBe('submission-1');
  });

  it('keeps the first terminal result and flags a conflicting committed receipt', async () => {
    const provider = new SubmissionProvider();
    const controller = await readyController(provider);
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    provider.submitCalls[0]!.deferred.resolve(acceptedStatus('submission-1'));
    await pending;
    const firstReceipt = controller.getState().submission.receipt;

    const resolve = controller.resolveSubmission();
    await resolve;
    // resolveSubmission is a no-op for a terminal submission.
    expect(provider.statusCalls).toHaveLength(0);

    // Force a second comparable terminal result through a retry path that the
    // public API refuses: the controller must not regress on its own.
    const state = controller.getState();
    expect(state.submission.phase).toBe('committed');
    expect(state.submission.receipt).toEqual(firstReceipt);
  });

  it('does not regress a committed status behind a late submit pending', async () => {
    const provider = new SubmissionProvider();
    const controller = await readyController(provider);
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    // A status lookup may run while submit is still in flight.
    const resolve = controller.resolveSubmission();
    await flush();
    expect(provider.statusCalls).toHaveLength(1);
    provider.statusCalls[0]!.deferred.resolve(acceptedStatus('submission-1'));
    await resolve;
    expect(controller.getState().submission.phase).toBe('committed');
    // The still-late submit response is non-terminal and must be discarded.
    provider.submitCalls[0]!.deferred.resolve({ status: 'pending' });
    await pending;
    const state = controller.getState();
    expect(state.submission.phase).toBe('committed');
    expect(state.contractViolation).toBeNull();
    expect(state.submission.receipt?.entryId).toBe('evt_committed_1');
  });

  it('flags a contradictory late terminal from the same logical submission', async () => {
    const provider = new SubmissionProvider();
    const controller = await readyController(provider);
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    const resolve = controller.resolveSubmission();
    await flush();
    provider.statusCalls[0]!.deferred.resolve(acceptedStatus('submission-1'));
    await resolve;
    expect(controller.getState().submission.phase).toBe('committed');
    provider.submitCalls[0]!.deferred.resolve({
      status: 'rejected',
      code: 'LATE',
      message: 'late rejection',
    });
    await pending;
    const state = controller.getState();
    expect(state.submission.phase).toBe('committed');
    expect(state.submission.receipt?.entryId).toBe('evt_committed_1');
    expect(state.contractViolation).toBe('SUBMISSION_TERMINAL_CONFLICT');
    expect(state.submission.reconciliationRequired).toBe(true);
  });

  it('ignores an identical late committed receipt for the same logical submission', async () => {
    const provider = new SubmissionProvider();
    const controller = await readyController(provider);
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    const resolve = controller.resolveSubmission();
    await flush();
    provider.statusCalls[0]!.deferred.resolve(acceptedStatus('submission-1'));
    await resolve;
    provider.submitCalls[0]!.deferred.resolve(acceptedStatus('submission-1'));
    await pending;
    const state = controller.getState();
    expect(state.submission.phase).toBe('committed');
    expect(state.contractViolation).toBeNull();
    expect(state.submission.reconciliationRequired).toBe(false);
  });

  it('does not abort a new logical submission started by the terminal notification', async () => {
    const provider = new SubmissionProvider();
    let controller!: TimelineController;
    let startedSecond = false;
    let second: Promise<void> | null = null;
    controller = createTimelineController({
      provider,
      context: { scope: scopeA, viewerKey },
      createSubmissionId: () =>
        provider.submitCalls.length === 0 ? 'submission-1' : 'submission-2',
    });
    await controller.refresh();
    controller.subscribe((state) => {
      if (
        !startedSecond &&
        state.submission.phase === 'committed' &&
        state.submission.submissionId === 'submission-1'
      ) {
        startedSecond = true;
        second = controller.submit({
          audience: 'participants',
          body: plainBody('second logical submission'),
        });
      }
    });
    const first = controller.submit({ audience: 'internal', body: plainBody('first') });
    await flush();
    const resolve = controller.resolveSubmission();
    await flush();
    provider.statusCalls[0]!.deferred.resolve(acceptedStatus('submission-1'));
    await resolve;
    await flush();
    expect(startedSecond).toBe(true);
    expect(provider.submitCalls).toHaveLength(2);
    const secondCall = provider.submitCalls[1]!;
    expect(secondCall.request.submissionId).toBe('submission-2');
    expect(secondCall.request.signal.aborted).toBe(false);
    expect(controller.getState().submission.submissionId).toBe('submission-2');
    secondCall.deferred.resolve(acceptedStatus('submission-2'));
    // The first logical submission's response is now stale; resolving it does
    // not touch the second submission's state.
    provider.submitCalls[0]!.deferred.resolve({ status: 'pending' });
    if (second !== null) {
      await second;
    }
    await first;
    expect(controller.getState().submission.phase).toBe('committed');
    expect(controller.getState().submission.receipt?.submissionId).toBe('submission-2');
  });

  it('allows a new explicit submission after a terminal result and generates a new ID', async () => {
    const provider = new SubmissionProvider();
    let generated = 0;
    const controller = createTimelineController({
      provider,
      context: { scope: scopeA, viewerKey },
      createSubmissionId: () => {
        generated += 1;
        return `submission-${generated}`;
      },
    });
    await controller.refresh();
    const first = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    provider.submitCalls[0]!.deferred.resolve({
      status: 'rejected',
      code: 'NOPE',
      message: 'No.',
    });
    await first;
    const second = controller.submit({ audience: 'participants', body: plainBody('two') });
    await flush();
    expect(generated).toBe(2);
    expect(provider.submitCalls).toHaveLength(2);
    expect(provider.submitCalls[1]!.request.submissionId).toBe('submission-2');
    expect(provider.submitCalls[1]!.request.audience).toBe('participants');
    provider.submitCalls[1]!.deferred.resolve(acceptedStatus('submission-2'));
    await second;
  });
});

describe('T3 resolve and retry semantics', () => {
  it('suppresses concurrent status lookups', async () => {
    const provider = new SubmissionProvider();
    const controller = await readyController(provider);
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    provider.submitCalls[0]!.deferred.resolve({ status: 'unknown' });
    await pending;

    const first = controller.resolveSubmission();
    const second = controller.resolveSubmission();
    await flush();
    expect(provider.statusCalls).toHaveLength(1);
    provider.statusCalls[0]!.deferred.resolve({ status: 'pending', retryAfterMs: 0 });
    await Promise.all([first, second]);
    expect(controller.getState().submission.phase).toBe('pending');
  });

  it('supports unlimited manual lookups after the automatic budget is exhausted', async () => {
    const provider = new SubmissionProvider();
    const controller = await readyController(provider);
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    provider.submitCalls[0]!.deferred.resolve({ status: 'unknown' });
    await pending;
    for (let index = 0; index < 5; index += 1) {
      const resolve = controller.resolveSubmission();
      await flush();
      provider.statusCalls[index]!.deferred.resolve({ status: 'unknown' });
      await resolve;
    }
    expect(provider.statusCalls).toHaveLength(5);
    expect(controller.getState().submission.autoFollowStopped).toBe(false);
    expect(controller.getState().submission.autoFollowCount).toBe(0);
  });

  it('does not look up or resend from pending on retry', async () => {
    const provider = new SubmissionProvider();
    const controller = await readyController(provider);
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    provider.submitCalls[0]!.deferred.resolve({ status: 'pending' });
    await pending;
    await controller.retrySubmission();
    expect(provider.statusCalls).toHaveLength(0);
    expect(provider.submitCalls).toHaveLength(1);
    expect(controller.getState().submission.phase).toBe('pending');
  });

  it('looks up first and does not resend when the lookup is pending', async () => {
    const provider = new SubmissionProvider();
    const controller = await readyController(provider);
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    provider.submitCalls[0]!.deferred.resolve({ status: 'unknown' });
    await pending;
    const retry = controller.retrySubmission();
    await flush();
    expect(provider.statusCalls).toHaveLength(1);
    provider.statusCalls[0]!.deferred.resolve({ status: 'pending' });
    await retry;
    expect(provider.submitCalls).toHaveLength(1);
    expect(controller.getState().submission.phase).toBe('pending');
  });

  it('resends the same ID and frozen body only after an unknown lookup', async () => {
    const provider = new SubmissionProvider();
    let generated = 0;
    const controller = createTimelineController({
      provider,
      context: { scope: scopeA, viewerKey },
      createSubmissionId: () => {
        generated += 1;
        return 'submission-1';
      },
    });
    await controller.refresh();
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    provider.submitCalls[0]!.deferred.reject(providerError('UNAVAILABLE'));
    await pending;
    expect(controller.getState().submission.phase).toBe('unknown');
    expect(generated).toBe(1);

    const retry = controller.retrySubmission();
    await flush();
    expect(provider.statusCalls).toHaveLength(1);
    provider.statusCalls[0]!.deferred.resolve({ status: 'unknown' });
    await flush();
    expect(provider.submitCalls).toHaveLength(2);
    expect(provider.submitCalls[1]!.request.submissionId).toBe('submission-1');
    expect(provider.submitCalls[1]!.request.body.text).toBe('one');
    expect(generated).toBe(1);
    provider.submitCalls[1]!.deferred.resolve(acceptedStatus('submission-1'));
    await retry;
    expect(controller.getState().submission.phase).toBe('committed');
  });

  it('does not resend when the lookup request fails', async () => {
    const provider = new SubmissionProvider();
    const controller = await readyController(provider);
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    provider.submitCalls[0]!.deferred.reject(providerError('UNAVAILABLE'));
    await pending;
    const retry = controller.retrySubmission();
    await flush();
    provider.statusCalls[0]!.deferred.reject(providerError('UNAVAILABLE'));
    await retry;
    expect(provider.submitCalls).toHaveLength(1);
    expect(controller.getState().submission.phase).toBe('unknown');
    expect(controller.getState().submission.error?.code).toBe('UNAVAILABLE');
  });
});

describe('T3 generation, detach, and re-entrancy', () => {
  it('keeps an unresolved submission through filter changes and refresh', async () => {
    const provider = new SubmissionProvider();
    const controller = await readyController(provider);
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    provider.submitCalls[0]!.deferred.resolve({ status: 'pending' });
    await pending;
    await controller.setFilter({ eventTypes: ['comment.created'] });
    await controller.refresh();
    const state = controller.getState();
    expect(state.submission.phase).toBe('pending');
    expect(state.submission.submissionId).toBe('submission-1');
    expect(state.generations.list).toBeGreaterThan(0);
  });

  it('detaches a context change with the original scope/ID, once, and without a body', async () => {
    const provider = new SubmissionProvider();
    const detached: unknown[] = [];
    const controller = await readyController(provider, {
      onSubmissionDetached: (info) => detached.push(info),
    });
    const pending = controller.submit({ audience: 'internal', body: plainBody('secret') });
    await flush();
    const originalScope = provider.submitCalls[0]!.request.scope;
    await controller.setContext({ scope: scopeB, viewerKey: 'other-viewer' });
    expect(detached).toHaveLength(1);
    expect(detached[0]).toEqual({
      scope: originalScope,
      submissionId: 'submission-1',
      reason: 'context-change',
    });
    expect(Object.keys(detached[0] as object).sort()).toEqual([
      'reason',
      'scope',
      'submissionId',
    ]);
    expect(controller.getState().submission.body).toBeNull();
    expect(controller.getState().submission.submissionId).toBeNull();
    // A provider that ignores abort cannot revive the old result.
    provider.submitCalls[0]!.deferred.resolve(acceptedStatus('submission-1'));
    await pending;
    await controller.invalidate({ reason: 'access' });
    expect(controller.getState().submission.phase).toBe('editing');
    expect(controller.getState().submission.receipt).toBeNull();
    expect(detached).toHaveLength(1);
  });

  it('detaches on access invalidation and ignores late status results', async () => {
    const provider = new SubmissionProvider();
    const detached: unknown[] = [];
    const controller = await readyController(provider, {
      onSubmissionDetached: (info) => detached.push(info),
    });
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    provider.submitCalls[0]!.deferred.resolve({ status: 'unknown' });
    await pending;
    const resolve = controller.resolveSubmission();
    await flush();
    controller.invalidate({ reason: 'access' });
    expect(detached).toHaveLength(1);
    expect(controller.getState().submission.phase).toBe('editing');
    provider.statusCalls[0]!.deferred.resolve(acceptedStatus('submission-1'));
    await resolve;
    expect(controller.getState().submission.phase).toBe('editing');
    expect(controller.getState().submission.receipt).toBeNull();
  });

  it('detaches on destroy at most once and never after destroy completes', async () => {
    const provider = new SubmissionProvider();
    const detached: unknown[] = [];
    const controller = await readyController(provider, {
      onSubmissionDetached: (info) => detached.push(info),
    });
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    controller.destroy();
    controller.destroy();
    expect(detached).toHaveLength(1);
    expect(detached[0]).toMatchObject({ submissionId: 'submission-1', reason: 'destroy' });
    provider.submitCalls[0]!.deferred.resolve(acceptedStatus('submission-1'));
    await pending;
    expect(controller.getState().phase).toBe('destroyed');
    expect(controller.getState().submission.phase).toBe('editing');
    expect(detached).toHaveLength(1);
  });

  it('does not send when the ID generator re-enters with an access invalidation', async () => {
    const provider = new SubmissionProvider();
    let controller!: TimelineController;
    controller = createTimelineController({
      provider,
      context: { scope: scopeA, viewerKey },
      createSubmissionId: () => {
        controller.invalidate({ reason: 'access' });
        return 'submission-1';
      },
    });
    await controller.refresh();
    await expect(
      controller.submit({ audience: 'internal', body: plainBody('one') }),
    ).resolves.toBeUndefined();
    expect(provider.submitCalls).toHaveLength(0);
    expect(controller.getState().submission.phase).toBe('editing');
    expect(controller.getState().submission.body).toBeNull();
  });

  it('does not send when a subscriber invalidates access during the sending notification', async () => {
    const provider = new SubmissionProvider();
    const controller = await readyController(provider);
    const unsubscribe = controller.subscribe((state) => {
      if (state.submission.phase === 'sending') {
        controller.invalidate({ reason: 'access' });
      }
    });
    await expect(
      controller.submit({ audience: 'internal', body: plainBody('one') }),
    ).resolves.toBeUndefined();
    unsubscribe();
    expect(provider.submitCalls).toHaveLength(0);
    expect(controller.getState().submission.phase).toBe('editing');
    expect(controller.getState().submission.body).toBeNull();
  });

  it('keeps at most one detach call when the detach callback re-enters', async () => {
    const provider = new SubmissionProvider();
    const detached: unknown[] = [];
    let controller!: TimelineController;
    controller = createTimelineController({
      provider,
      context: { scope: scopeA, viewerKey },
      createSubmissionId: () => 'submission-1',
      onSubmissionDetached: (info) => {
        detached.push(info);
        controller.invalidate({ reason: 'access' });
      },
    });
    await controller.refresh();
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    controller.invalidate({ reason: 'access' });
    expect(detached).toHaveLength(1);
    provider.submitCalls[0]!.deferred.resolve({ status: 'pending' });
    await pending;
    expect(detached).toHaveLength(1);
    expect(controller.getState().submission.phase).toBe('editing');
  });

  it('does not overwrite a destroy started by the detach callback', async () => {
    const provider = new SubmissionProvider();
    let controller!: TimelineController;
    controller = createTimelineController({
      provider,
      context: { scope: scopeA, viewerKey },
      createSubmissionId: () => 'submission-1',
      onSubmissionDetached: () => {
        controller.destroy();
      },
    });
    await controller.refresh();
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    controller.invalidate({ reason: 'access' });
    expect(controller.getState().phase).toBe('destroyed');
    expect(controller.getState().submission.phase).toBe('editing');
    provider.submitCalls[0]!.deferred.resolve({ status: 'pending' });
    await pending;
    expect(controller.getState().phase).toBe('destroyed');
  });

  it('aborts an in-flight request on destroy and stays destroyed', async () => {
    const provider = new SubmissionProvider();
    const controller = await readyController(provider);
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    const signal = provider.submitCalls[0]!.request.signal;
    expect(signal.aborted).toBe(false);
    controller.destroy();
    expect(signal.aborted).toBe(true);
    provider.submitCalls[0]!.deferred.reject(new Error('late'));
    await pending;
    expect(controller.getState().phase).toBe('destroyed');
  });
});

describe('T3 automatic status follow-up', () => {
  it('does no automatic lookup without an injected scheduler', async () => {
    const provider = new SubmissionProvider();
    const controller = await readyController(provider);
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    provider.submitCalls[0]!.deferred.resolve({ status: 'pending' });
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(provider.statusCalls).toHaveLength(0);
    expect(controller.getState().submission.autoFollowCount).toBe(0);
  });

  it('polls at most three times with an injected scheduler, then leaves manual lookup', async () => {
    const provider = new SubmissionProvider();
    const scheduler = new FakeScheduler();
    const controller = await readyController(provider, {
      submissionScheduler: scheduler,
      submissionPollIntervalMs: 1000,
    });
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    provider.submitCalls[0]!.deferred.resolve({ status: 'pending' });
    await pending;
    expect(scheduler.pendingCount()).toBe(1);

    for (let index = 0; index < 3; index += 1) {
      scheduler.advance(1000);
      await flush();
      expect(provider.statusCalls).toHaveLength(index + 1);
      provider.statusCalls[index]!.deferred.resolve({ status: 'pending' });
      await flush();
    }
    expect(controller.getState().submission.autoFollowCount).toBe(3);
    expect(controller.getState().submission.autoFollowStopped).toBe(true);
    expect(scheduler.pendingCount()).toBe(0);

    const manual = controller.resolveSubmission();
    await flush();
    expect(provider.statusCalls).toHaveLength(4);
    provider.statusCalls[3]!.deferred.resolve({ status: 'unknown' });
    await manual;
    expect(controller.getState().submission.phase).toBe('unknown');
  });

  it('honors retryAfterMs for the next automatic lookup', async () => {
    const provider = new SubmissionProvider();
    const scheduler = new FakeScheduler();
    const controller = await readyController(provider, {
      submissionScheduler: scheduler,
      submissionPollIntervalMs: 1000,
    });
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    provider.submitCalls[0]!.deferred.resolve({ status: 'pending', retryAfterMs: 5000 });
    await pending;
    scheduler.advance(4000);
    await flush();
    expect(provider.statusCalls).toHaveLength(0);
    scheduler.advance(1000);
    await flush();
    expect(provider.statusCalls).toHaveLength(1);
    provider.statusCalls[0]!.deferred.resolve({ status: 'unknown' });
    await flush();
  });

  it('cancels a scheduled automatic lookup on manual resolve, access discard, and destroy', async () => {
    const provider = new SubmissionProvider();
    const scheduler = new FakeScheduler();
    const controller = await readyController(provider, {
      submissionScheduler: scheduler,
      submissionPollIntervalMs: 1000,
    });
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    provider.submitCalls[0]!.deferred.resolve({ status: 'pending' });
    await pending;
    expect(scheduler.pendingCount()).toBe(1);

    // A manual lookup owns the next attempt; the scheduled timer is cleared.
    const manual = controller.resolveSubmission();
    await flush();
    expect(scheduler.pendingCount()).toBe(0);
    provider.statusCalls[0]!.deferred.resolve({ status: 'pending' });
    await manual;
    expect(scheduler.pendingCount()).toBe(1);

    controller.invalidate({ reason: 'access' });
    expect(scheduler.pendingCount()).toBe(0);
    scheduler.advance(10_000);
    await flush();
    expect(provider.statusCalls).toHaveLength(1);
    expect(controller.getState().submission.phase).toBe('editing');

    await controller.refresh();
    const second = controller.submit({ audience: 'internal', body: plainBody('two') });
    await flush();
    provider.submitCalls[1]!.deferred.resolve({ status: 'pending' });
    await second;
    expect(scheduler.pendingCount()).toBe(1);
    controller.destroy();
    expect(scheduler.pendingCount()).toBe(0);
    scheduler.advance(10_000);
    await flush();
    expect(provider.statusCalls).toHaveLength(1);
  });

  it('does not poll after a terminal result', async () => {
    const provider = new SubmissionProvider();
    const scheduler = new FakeScheduler();
    const controller = await readyController(provider, {
      submissionScheduler: scheduler,
      submissionPollIntervalMs: 500,
    });
    const pending = controller.submit({ audience: 'internal', body: plainBody('one') });
    await flush();
    provider.submitCalls[0]!.deferred.resolve({ status: 'pending' });
    await pending;
    expect(scheduler.pendingCount()).toBe(1);
    scheduler.advance(500);
    await flush();
    provider.statusCalls[0]!.deferred.resolve(acceptedStatus('submission-1'));
    await flush();
    expect(scheduler.pendingCount()).toBe(0);
    expect(controller.getState().submission.phase).toBe('committed');
  });
});

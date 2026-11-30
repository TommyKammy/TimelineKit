/**
 * Review 2 API-01: the custom element's posting surface.
 *
 * These are compile-time assertions (checked by the workspace `--noEmit` run)
 * plus one small runtime shape check. They pin the approved narrow handle and
 * the unchanged functional API; they never import an internal module or the
 * DOM-registering `define` entry.
 */

import { describe, expect, it } from 'vitest';
import type {
  TimelineController,
  TimelineControllerState,
  TimelineSubmitInput,
} from '@timelinekit/core/controller';
import type {
  TimelineInstance,
  TimelineKitElement,
  TimelineSubmissionHandle,
} from '@timelinekit/element';

type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Expect<T extends true> = T;
type HasKey<T, K extends PropertyKey> = K extends keyof T ? true : false;

/** The approved surface is exactly these five operations, nothing wider. */
const HANDLE_KEYS = [
  'getState',
  'resolveSubmission',
  'retrySubmission',
  'submit',
  'subscribe',
] as const;

export type HandleHasExactlyFiveOperations = Expect<
  Equal<keyof TimelineSubmissionHandle, (typeof HANDLE_KEYS)[number]>
>;

/** Each operation keeps the controller's own signature, not a widened copy. */
export type GetStateIsControllerOperation = Expect<
  Equal<TimelineSubmissionHandle['getState'], TimelineController['getState']>
>;
export type SubscribeIsControllerOperation = Expect<
  Equal<TimelineSubmissionHandle['subscribe'], TimelineController['subscribe']>
>;
export type SubmitIsControllerOperation = Expect<
  Equal<TimelineSubmissionHandle['submit'], TimelineController['submit']>
>;
export type ResolveIsControllerOperation = Expect<
  Equal<
    TimelineSubmissionHandle['resolveSubmission'],
    TimelineController['resolveSubmission']
  >
>;
export type RetryIsControllerOperation = Expect<
  Equal<
    TimelineSubmissionHandle['retrySubmission'],
    TimelineController['retrySubmission']
  >
>;

/** Teardown, paging, scope, and invalidation stay with the element. */
export type HandleHasNoDestroy = Expect<
  Equal<HasKey<TimelineSubmissionHandle, 'destroy'>, false>
>;
export type HandleHasNoRefresh = Expect<
  Equal<HasKey<TimelineSubmissionHandle, 'refresh'>, false>
>;
export type HandleHasNoLoadMore = Expect<
  Equal<HasKey<TimelineSubmissionHandle, 'loadMore'>, false>
>;
export type HandleHasNoSetContext = Expect<
  Equal<HasKey<TimelineSubmissionHandle, 'setContext'>, false>
>;
export type HandleHasNoSetFilter = Expect<
  Equal<HasKey<TimelineSubmissionHandle, 'setFilter'>, false>
>;
export type HandleHasNoInvalidate = Expect<
  Equal<HasKey<TimelineSubmissionHandle, 'invalidate'>, false>
>;
export type HandleHasNoControllerProperty = Expect<
  Equal<HasKey<TimelineSubmissionHandle, 'controller'>, false>
>;

/** The element exposes the handle as `TimelineSubmissionHandle | null`. */
export type ElementHandleIsNullable = Expect<
  Equal<
    TimelineKitElement['submissionController'],
    TimelineSubmissionHandle | null
  >
>;

/** The functional API keeps its complete controller (additive change only). */
export type FunctionalInstanceStillExposesController = Expect<
  Equal<TimelineInstance['controller'], TimelineController>
>;

/**
 * Compile-time proof that the handle is read-only and cannot grow operations.
 * The function is exported so the compiler checks it and the linter does not
 * flag an unused parameter; it is never called.
 */
export function rejectedHandleMutations(
  handle: TimelineSubmissionHandle,
): void {
  // @ts-expect-error the handle is read-only.
  handle.submit = async () => undefined;
  // @ts-expect-error the handle is read-only.
  handle.getState = () => ({} as TimelineControllerState);
  // @ts-expect-error destroy is not part of the posting surface.
  handle.destroy();
  // @ts-expect-error refresh is not part of the posting surface.
  handle.refresh();
  // @ts-expect-error paging is not part of the posting surface.
  handle.loadMore();
  // @ts-expect-error scope changes are not part of the posting surface.
  handle.setContext({ scope: { tenantId: 't', subject: { type: 'x', id: 'y' } }, viewerKey: 'v' });
  // @ts-expect-error filters are not part of the posting surface.
  handle.setFilter({});
  // @ts-expect-error access invalidation is not part of the posting surface.
  handle.invalidate({ reason: 'access' });
}

/** The handle accepts exactly the controller's submit input. */
export function sampleSubmitInput(): TimelineSubmitInput {
  return {
    audience: 'participants',
    body: { format: 'plain', text: 'posted through the public handle' },
  };
}

describe('review 2 public posting handle', () => {
  it('documents the frozen five-operation shape without exposing teardown', async () => {
    const seen: string[] = [];
    const state = Object.freeze({ phase: 'idle' }) as unknown as TimelineControllerState;
    const handle: TimelineSubmissionHandle = Object.freeze({
      getState: () => {
        seen.push('getState');
        return state;
      },
      subscribe: (_listener) => {
        seen.push('subscribe');
        return () => undefined;
      },
      submit: async (_input) => {
        seen.push('submit');
      },
      resolveSubmission: async () => {
        seen.push('resolveSubmission');
      },
      retrySubmission: async () => {
        seen.push('retrySubmission');
      },
    });

    expect(Object.isFrozen(handle)).toBe(true);
    expect(Object.keys(handle).sort()).toEqual([...HANDLE_KEYS]);

    // A real wrapper delegates with its own receiver, so a detached method
    // keeps working. A down-cast controller would lose `this`.
    const detachedGetState = handle.getState;
    expect(detachedGetState().phase).toBe('idle');

    const unsubscribe = handle.subscribe(() => undefined);
    unsubscribe();
    await handle.submit(sampleSubmitInput());
    await handle.resolveSubmission();
    await handle.retrySubmission();
    expect(seen).toEqual([
      'getState',
      'subscribe',
      'submit',
      'resolveSubmission',
      'retrySubmission',
    ]);
  });
});

/**
 * Internal long-delay timer support for the standard element.
 *
 * Native `setTimeout` accepts a 32-bit delay. A larger value becomes a nearly
 * immediate timer, so passing a host `retryAfterMs` (any non-negative safe
 * integer) straight through would release the composer cooldown early and make
 * the standard submission scheduler requeue the same multi-day wait on every
 * tick.
 *
 * The helper keeps the caller-visible contract of one asynchronous callback and
 * one cancellable handle while arming native timers in clamped chunks. It
 * measures elapsed time instead of adding the delay to the epoch, because an
 * epoch sum can exceed `Number.MAX_SAFE_INTEGER` and round down.
 *
 * Clock transitions: elapsed time is clamped at zero, so a wall clock that
 * moves backwards pauses progress instead of consuming the deadline and the
 * callback is never released before the requested delay has elapsed on that
 * same clock. A forward jump is recognized at the next native wake, not
 * started immediately, so it can be delayed by up to the currently armed chunk.
 */

export const MAX_NATIVE_TIMER_DELAY_MS = 0x7fff_ffff;

export type LongTimerHost = {
  readonly now: () => number;
  readonly setTimeout: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
};

export type ScheduledLongTimer = {
  cancel(): void;
};

/** Browser clock and native timer used by the standard element paths. */
export const browserTimerHost: LongTimerHost = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle) => {
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
  },
};

function normalizeDelay(delayMs: number): number {
  if (!Number.isFinite(delayMs) || delayMs <= 0) {
    return 0;
  }
  return Math.floor(delayMs);
}

/**
 * Schedules `callback` once, after at least `delayMs` on `host`'s clock.
 * The returned handle can be cancelled repeatedly; a cancelled timer never
 * invokes its callback, even when a native host delivers a stale callback.
 */
export function scheduleLongTimer(
  host: LongTimerHost,
  delayMs: number,
  callback: () => void,
): ScheduledLongTimer {
  const total = normalizeDelay(delayMs);
  const start = host.now();
  let handle: unknown = null;
  let cancelled = false;

  const elapsed = (): number => {
    const delta = host.now() - start;
    return delta > 0 ? delta : 0;
  };

  const fire = (): void => {
    if (cancelled) {
      return;
    }
    // Ownership is released before the external callback so re-entrant
    // cancellation can never clear a handle that already fired.
    cancelled = true;
    handle = null;
    callback();
  };

  function arm(): void {
    if (cancelled) {
      return;
    }
    const remaining = total - elapsed();
    // A non-positive remainder still gets one asynchronous native turn. The
    // deadline is rechecked in that callback, because the clock can move
    // backwards between this decision and the native callback.
    const chunk =
      remaining > 0 ? Math.min(remaining, MAX_NATIVE_TIMER_DELAY_MS) : 0;
    scheduleChunk(chunk);
  }

  function scheduleChunk(chunkMs: number): void {
    let synchronous = false;
    let armed: unknown = null;
    try {
      armed = host.setTimeout(() => {
        synchronous = true;
        handle = null;
        if (cancelled) {
          return;
        }
        // Never cache "due" across a native turn: the previous arm may have
        // observed the deadline, then the wall clock moved backwards before
        // this callback ran. Re-evaluate elapsed on every callback; the
        // clamp at zero keeps a zero-length delay asynchronous.
        if (elapsed() >= total) {
          fire();
          return;
        }
        arm();
      }, chunkMs);
    } catch (error) {
      cancelled = true;
      handle = null;
      throw error;
    }
    if (!synchronous) {
      handle = armed;
    }
  }

  const timer: ScheduledLongTimer = {
    cancel(): void {
      if (cancelled) {
        return;
      }
      cancelled = true;
      const armed = handle;
      handle = null;
      if (armed !== null) {
        host.clearTimeout(armed);
      }
    },
  };

  arm();
  return timer;
}

/** Cancels a handle returned by `scheduleLongTimer`; other values are ignored. */
export function clearScheduledLongTimer(handle: unknown): void {
  if (
    handle !== null &&
    typeof handle === 'object' &&
    typeof (handle as ScheduledLongTimer).cancel === 'function'
  ) {
    (handle as ScheduledLongTimer).cancel();
  }
}

import { describe, expect, it } from 'vitest';
import {
  MAX_NATIVE_TIMER_DELAY_MS,
  clearScheduledLongTimer,
  scheduleLongTimer,
  type LongTimerHost,
} from '../src/timers.js';

/**
 * Review 3: finite, deterministic coverage of the internal long-delay timer.
 *
 * `FakeTimers` is a faithful stand-in for a browser event loop plus the native
 * clamp: a delay above 2**31-1 becomes an almost-immediate timer. The old
 * direct pass-through therefore fires at roughly one millisecond; the helper
 * must split the wait and only release the callback once the requested logical
 * delay has elapsed on the shared clock.
 */

type PendingTimer = {
  readonly id: number;
  readonly at: number;
  readonly callback: () => void;
};

class FakeTimers {
  now = 0;
  readonly nativeDelays: number[] = [];
  clearCalls = 0;
  private nextId = 1;
  private readonly pending = new Map<number, PendingTimer>();
  private readonly queuedNow: number[] = [];

  private readNow(): number {
    const queued = this.queuedNow.shift();
    return queued ?? this.now;
  }

  /** Supplies the next `host.now()` readings, one per call. */
  queueNow(...values: number[]): void {
    this.queuedNow.push(...values);
  }

  readonly host: LongTimerHost = {
    now: () => this.readNow(),
    setTimeout: (callback, delayMs) => {
      this.nativeDelays.push(delayMs);
      const delay = Number.isFinite(delayMs) ? Math.max(0, Math.floor(delayMs)) : 0;
      // Chromium turns 2**31 into an immediate timer; MAX itself is accepted.
      const effective = delay > MAX_NATIVE_TIMER_DELAY_MS ? 0 : delay;
      const id = this.nextId;
      this.nextId += 1;
      this.pending.set(id, { id, at: this.now + effective, callback });
      return id;
    },
    clearTimeout: (handle) => {
      this.clearCalls += 1;
      if (typeof handle === 'number') {
        this.pending.delete(handle);
      }
    },
  };

  get pendingCount(): number {
    return this.pending.size;
  }

  /** Runs every timer due up to `milliseconds` from now, in due order. */
  advance(milliseconds: number): void {
    const target = this.now + milliseconds;
    for (;;) {
      let next: PendingTimer | undefined;
      for (const timer of this.pending.values()) {
        if (timer.at <= target && (next === undefined || timer.at < next.at)) {
          next = timer;
        }
      }
      if (next === undefined) {
        break;
      }
      this.pending.delete(next.id);
      this.now = next.at;
      next.callback();
    }
    this.now = target;
  }

  /**
   * Delivers the earliest pending callback without changing the clock. Tests
   * use this to simulate a host clock jump and a native timer that still fires.
   */
  runNext(): void {
    let next: PendingTimer | undefined;
    for (const timer of this.pending.values()) {
      if (next === undefined || timer.at < next.at) {
        next = timer;
      }
    }
    if (next === undefined) {
      throw new Error('no pending timer');
    }
    this.pending.delete(next.id);
    next.callback();
  }

  captureNextCallback(): () => void {
    const next = this.pending.values().next().value as PendingTimer | undefined;
    if (next === undefined) {
      throw new Error('no pending timer');
    }
    return next.callback;
  }
}

describe('review3 long timers', () => {
  it('keeps every delay at or below the native clamp exact', () => {
    const values = [
      { delay: 0, before: 0 },
      { delay: 1, before: 0 },
      { delay: MAX_NATIVE_TIMER_DELAY_MS - 1, before: MAX_NATIVE_TIMER_DELAY_MS - 2 },
      { delay: MAX_NATIVE_TIMER_DELAY_MS, before: MAX_NATIVE_TIMER_DELAY_MS - 1 },
    ];
    for (const { delay, before } of values) {
      const timers = new FakeTimers();
      let fired = 0;
      scheduleLongTimer(timers.host, delay, () => {
        fired += 1;
      });
      expect(fired).toBe(0);
      expect(timers.nativeDelays).toEqual([delay]);
      if (before > 0) {
        timers.advance(before);
        expect(fired).toBe(0);
      }
      timers.advance(delay - before);
      expect(fired).toBe(1);
    }
  });

  it('splits a delay above the native clamp without firing early', () => {
    const timers = new FakeTimers();
    const delay = MAX_NATIVE_TIMER_DELAY_MS + 5;
    let firedAt = -1;
    scheduleLongTimer(timers.host, delay, () => {
      firedAt = timers.now;
    });
    expect(timers.nativeDelays).toEqual([MAX_NATIVE_TIMER_DELAY_MS]);

    timers.advance(MAX_NATIVE_TIMER_DELAY_MS);
    expect(firedAt).toBe(-1);
    expect(timers.nativeDelays).toEqual([MAX_NATIVE_TIMER_DELAY_MS, 5]);

    timers.advance(4);
    expect(firedAt).toBe(-1);
    timers.advance(1);
    expect(firedAt).toBe(delay);
  });

  it('splits the first clamped delay, 2**31, into max plus one', () => {
    const timers = new FakeTimers();
    let fired = 0;
    const delay = MAX_NATIVE_TIMER_DELAY_MS + 1;
    scheduleLongTimer(timers.host, delay, () => {
      fired += 1;
    });
    expect(timers.nativeDelays).toEqual([MAX_NATIVE_TIMER_DELAY_MS]);
    timers.advance(MAX_NATIVE_TIMER_DELAY_MS);
    expect(fired).toBe(0);
    expect(timers.nativeDelays).toEqual([MAX_NATIVE_TIMER_DELAY_MS, 1]);
    timers.advance(1);
    expect(fired).toBe(1);
  });

  it('rechecks the deadline after a zero-delay arm instead of caching due', () => {
    const timers = new FakeTimers();
    let firedAt = -1;
    scheduleLongTimer(timers.host, 1000, () => {
      firedAt = timers.now;
    });
    expect(timers.nativeDelays).toEqual([1000]);

    // The first callback observes 999 (< 1000) and calls arm(); arm's next
    // now() reading is 1000, so it schedules a zero-delay turn. The clock then
    // moves backwards before that native turn runs. The earlier "due" decision
    // must not be cached into an early release.
    timers.now = 999;
    timers.queueNow(999, 1000);
    timers.runNext();
    expect(firedAt).toBe(-1);
    expect(timers.nativeDelays).toEqual([1000, 0]);

    timers.now = 500;
    timers.runNext();
    expect(firedAt).toBe(-1);
    expect(timers.nativeDelays).toEqual([1000, 0, 500]);

    timers.now = 1000;
    timers.runNext();
    expect(firedAt).toBe(1000);
  });

  it('does not shorten Number.MAX_SAFE_INTEGER through epoch addition', () => {
    const timers = new FakeTimers();
    // This epoch makes `start + MAX_SAFE_INTEGER` round *down* by one, so a
    // deadline built from that sum would release before the exact delay.
    const start = 1_800_000_000_002;
    timers.now = start;
    const delay = Number.MAX_SAFE_INTEGER;
    let firedAt = -1;
    scheduleLongTimer(timers.host, delay, () => {
      firedAt = timers.now;
    });

    // Only a native-sized chunk is armed; passing the safe-integer delay down
    // would overflow the native timer.
    expect(timers.nativeDelays).toEqual([MAX_NATIVE_TIMER_DELAY_MS]);
    timers.advance(MAX_NATIVE_TIMER_DELAY_MS);
    expect(firedAt).toBe(-1);
    expect(timers.nativeDelays).toEqual([
      MAX_NATIVE_TIMER_DELAY_MS,
      MAX_NATIVE_TIMER_DELAY_MS,
    ]);

    // `start + delay` is not exactly representable. At the rounded sum the
    // requested delay has not elapsed yet; the helper compares elapsed time
    // instead and waits for the first representable clock value at or past the
    // exact deadline.
    const roundedDeadline = start + delay;
    timers.now = roundedDeadline;
    timers.runNext();
    expect(firedAt).toBe(-1);

    timers.now = roundedDeadline + 2;
    timers.runNext();
    expect(firedAt).toBe(roundedDeadline + 2);
    expect(firedAt - start).toBeGreaterThanOrEqual(delay);
  });

  it('keeps zero-length delays asynchronous and fires once', () => {
    const timers = new FakeTimers();
    let fired = 0;
    scheduleLongTimer(timers.host, 0, () => {
      fired += 1;
    });
    expect(fired).toBe(0);
    expect(timers.nativeDelays).toEqual([0]);
    timers.advance(0);
    expect(fired).toBe(1);
    timers.advance(MAX_NATIVE_TIMER_DELAY_MS);
    expect(fired).toBe(1);
  });

  it('normalizes a non-positive delay to one asynchronous turn', () => {
    const timers = new FakeTimers();
    let fired = 0;
    scheduleLongTimer(timers.host, -5, () => {
      fired += 1;
    });
    expect(timers.nativeDelays).toEqual([0]);
    expect(fired).toBe(0);
    timers.advance(0);
    expect(fired).toBe(1);
  });

  it('cancels idempotently and ignores a stale native callback', () => {
    const timers = new FakeTimers();
    let fired = 0;
    const timer = scheduleLongTimer(
      timers.host,
      MAX_NATIVE_TIMER_DELAY_MS + 10,
      () => {
        fired += 1;
      },
    );
    const stale = timers.captureNextCallback();
    clearScheduledLongTimer(timer);
    expect(timers.pendingCount).toBe(0);
    expect(timers.clearCalls).toBe(1);

    // Host defects must not resurrect a cancelled timer.
    stale();
    clearScheduledLongTimer(timer);
    expect(fired).toBe(0);
    expect(timers.clearCalls).toBe(1);
    expect(timers.pendingCount).toBe(0);
  });

  it('releases callback ownership before invoking it', () => {
    const timers = new FakeTimers();
    let fired = 0;
    const timer = scheduleLongTimer(timers.host, 10, () => {
      fired += 1;
      // The helper has already detached its handle, so this is a no-op and
      // must not clear a handle or the timer's own bookkeeping.
      timer.cancel();
    });
    timers.advance(10);
    expect(fired).toBe(1);
    expect(timers.clearCalls).toBe(0);
    expect(timers.pendingCount).toBe(0);
  });

  it('lets a callback arm a new generation without the old timer clearing it', () => {
    const timers = new FakeTimers();
    let firstFired = 0;
    let secondFired = 0;
    let second: ReturnType<typeof scheduleLongTimer> | null = null;
    const first = scheduleLongTimer(timers.host, MAX_NATIVE_TIMER_DELAY_MS + 1, () => {
      firstFired += 1;
      second = scheduleLongTimer(timers.host, 10, () => {
        secondFired += 1;
      });
      first.cancel();
    });
    timers.advance(MAX_NATIVE_TIMER_DELAY_MS + 1);
    expect(firstFired).toBe(1);
    expect(secondFired).toBe(0);
    expect(second).not.toBeNull();
    timers.advance(9);
    expect(secondFired).toBe(0);
    timers.advance(1);
    expect(secondFired).toBe(1);
  });

  it('does not consume the deadline when the wall clock moves backwards', () => {
    const timers = new FakeTimers();
    let firedAt = -1;
    scheduleLongTimer(timers.host, 2000, () => {
      firedAt = timers.now;
    });
    expect(timers.nativeDelays).toEqual([2000]);

    // A clock that returns to an earlier wall time has made no progress; the
    // helper clamps elapsed to zero and re-arms the full remaining delay.
    timers.now = 1000;
    timers.runNext();
    expect(firedAt).toBe(-1);
    expect(timers.nativeDelays).toEqual([2000, 1000]);

    timers.now = 0;
    timers.runNext();
    expect(firedAt).toBe(-1);
    expect(timers.nativeDelays).toEqual([2000, 1000, 2000]);

    timers.now = 1999;
    timers.runNext();
    expect(firedAt).toBe(-1);
    expect(timers.nativeDelays).toEqual([2000, 1000, 2000, 1]);

    timers.now = 2000;
    timers.runNext();
    expect(firedAt).toBe(2000);
  });

  it('finishes when a forward clock jump reaches the logical deadline', () => {
    const timers = new FakeTimers();
    let firedAt = -1;
    scheduleLongTimer(timers.host, MAX_NATIVE_TIMER_DELAY_MS + 10, () => {
      firedAt = timers.now;
    });
    timers.advance(MAX_NATIVE_TIMER_DELAY_MS);
    expect(firedAt).toBe(-1);
    timers.now = MAX_NATIVE_TIMER_DELAY_MS + 10_000;
    timers.runNext();
    expect(firedAt).toBe(MAX_NATIVE_TIMER_DELAY_MS + 10_000);
  });
});

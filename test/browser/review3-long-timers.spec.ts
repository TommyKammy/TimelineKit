import { expect, test, type Page } from '@playwright/test';
import { openFixture, setupHarness, waitForLoadedEntries } from './support/setup.js';

/**
 * Review 3 long-timer probes.
 *
 * A host-supplied `retryAfterMs` may be any non-negative safe integer, so the
 * standard element must honor delays above the native 2**31-1 clamp. These
 * probes keep the wall-clock wait finite: they arm a multi-day retry window and
 * then observe a short window in which the old code released early (composer
 * cooled down) or churned clamped native timers (browser scheduler).
 */

const HOST = '#host-0';
const TEXTAREA = `${HOST} textarea.composer-text`;
const SUBMIT = `${HOST} button.composer-submit`;
const RESOLVE = `${HOST} button.composer-resolve`;
const NOTICE = `${HOST} p.submission-notice`;

/**
 * The first delay Chromium converts to a nearly-immediate native timer is
 * exactly 2**31; it is still a safe integer for the controller schema and
 * represents a multi-day retry window. Larger values can wrap to other
 * durations, so this boundary is the faithful, deterministic probe.
 */
const LONG_RETRY_AFTER_MS = 2_147_483_648;

/**
 * The helper splits a long wait into native chunks of at most 2**31-1. Its
 * start and arm readings call `Date.now()` separately, so the first chunk can
 * be a few milliseconds smaller, or more under CPU preemption. Probes must
 * therefore match a generous long-delay bound, not an exact native value.
 * After the manual lookup has cleared the controller timer, the next long arm
 * belongs to the composer cooldown.
 */
const LONG_TIMER_PROBE_MIN_MS = 1000;
const NATIVE_TIMER_CHUNK_MAX_MS = 2_147_483_647;

type TimerRecord = {
  delay: number;
  fired: boolean;
  firedAt: number | null;
  cleared: boolean;
};

type TimerProbe = {
  calls: TimerRecord[];
  clears: number;
  /** Full-call index captured when a test hook destroys during a cancel. */
  destroyedAtCallCount: number | null;
  /** Full-call index of a timer armed while a test hook destroys. */
  armReentryIndex: number | null;
};

declare global {
  interface Window {
    __timerProbe3?: TimerProbe;
    __timerProbe3Handle?: (handle: number) => TimerRecord | undefined;
  }
}

async function waitForComposer(page: Page): Promise<void> {
  await waitForLoadedEntries(page);
  await expect(page.locator(`${HOST} [part~="composer"]`)).toBeVisible();
}

async function submit(page: Page, text: string): Promise<void> {
  await page.locator(TEXTAREA).fill(text);
  await page.locator(SUBMIT).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __tk: { submission: { submitCalls: unknown[] } };
            }
          ).__tk.submission.submitCalls.length,
      ),
    )
    .toBe(1);
}

async function resolvePending(page: Page): Promise<void> {
  await page.evaluate((retryAfterMs) => {
    (
      window as unknown as {
        __tk: {
          submission: {
            resolveSubmit(index: number, value: unknown): void;
          };
        };
      }
    ).__tk.submission.resolveSubmit(0, {
      status: 'pending',
      retryAfterMs,
    });
  }, LONG_RETRY_AFTER_MS);
}

async function installTimerProbe(page: Page): Promise<void> {
  await page.evaluate(() => {
    const probe: TimerProbe = {
      calls: [],
      clears: 0,
      destroyedAtCallCount: null,
      armReentryIndex: null,
    };
    window.__timerProbe3 = probe;
    const originalSetTimeout = window.setTimeout;
    const originalClearTimeout = window.clearTimeout;
    const recordsByHandle = new Map<number, TimerRecord>();
    window.__timerProbe3Handle = (handle) => recordsByHandle.get(handle);
    window.setTimeout = function (
      handler: TimerHandler,
      timeout?: number,
      ...args: unknown[]
    ): number {
      const record: TimerRecord = {
        delay: typeof timeout === 'number' ? timeout : 0,
        fired: false,
        firedAt: null,
        cleared: false,
      };
      probe.calls.push(record);
      const wrapped =
        typeof handler === 'function'
          ? function (this: unknown, ...callbackArgs: unknown[]): unknown {
              record.fired = true;
              record.firedAt = performance.now();
              return (handler as (...values: unknown[]) => unknown).apply(
                this,
                callbackArgs,
              );
            }
          : handler;
      const handle = originalSetTimeout(
        wrapped as TimerHandler,
        timeout,
        ...args,
      );
      recordsByHandle.set(handle, record);
      return handle;
    } as typeof window.setTimeout;
    window.clearTimeout = function (handle?: number): void {
      probe.clears += 1;
      if (handle !== undefined) {
        const record = recordsByHandle.get(handle);
        if (record !== undefined) {
          record.cleared = true;
          recordsByHandle.delete(handle);
        }
      }
      originalClearTimeout(handle);
    } as typeof window.clearTimeout;
  });
}

async function longTimerSnapshot(page: Page): Promise<{
  calls: TimerRecord[];
  clears: number;
}> {
  return page.evaluate(() => {
    const probe = window.__timerProbe3;
    if (!probe) {
      throw new Error('timer probe missing');
    }
    return {
      calls: probe.calls.filter((call) => call.delay > 1000),
      clears: probe.clears,
    };
  });
}

async function rawTimerSnapshot(page: Page): Promise<TimerProbe> {
  return page.evaluate(() => {
    const probe = window.__timerProbe3;
    if (!probe) {
      throw new Error('timer probe missing');
    }
    return {
      calls: probe.calls.map((call) => ({ ...call })),
      clears: probe.clears,
      destroyedAtCallCount: probe.destroyedAtCallCount,
      armReentryIndex: probe.armReentryIndex,
    };
  });
}

async function openLongPending(page: Page, text: string): Promise<void> {
  await openFixture(page);
  await installTimerProbe(page);
  await setupHarness(page, 'setupFunctional', {
    commenting: true,
    submissionPollIntervalMs: 60_000,
  });
  await waitForComposer(page);
  await submit(page, text);
  await resolvePending(page);
  await expect(page.locator(NOTICE)).toContainText('still processing');
}

/**
 * Starts a manual status lookup without awaiting its deferred provider
 * response, then waits for the composer/controller to mark it checking.
 */
async function beginManualStatusCheck(page: Page): Promise<void> {
  await page.evaluate(() => {
    void (
      window as unknown as {
        __tk: { controller: { resolveSubmission(): Promise<void> } };
      }
    ).__tk.controller.resolveSubmission();
  });
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __tk: {
                controller: {
                  getState(): { submission: { checking: boolean } };
                };
              };
            }
          ).__tk.controller.getState().submission.checking,
      ),
    )
    .toBe(true);
}

async function resolveStatusPending(page: Page): Promise<void> {
  await page.evaluate((retryAfterMs) => {
    (
      window as unknown as {
        __tk: {
          submission: {
            resolveStatus(index: number, value: unknown): void;
          };
        };
      }
    ).__tk.submission.resolveStatus(0, {
      status: 'pending',
      retryAfterMs,
    });
  }, LONG_RETRY_AFTER_MS);
}

test.describe('Review 3 long timers', () => {
  test('composer cooldown survives a retryAfter above the native clamp', async ({
    page,
  }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);
    await submit(page, 'long retry composer');
    await resolvePending(page);

    await expect(page.locator(NOTICE)).toContainText('still processing');
    await expect(page.locator(NOTICE)).toContainText('Check again in about');
    await expect(page.locator(RESOLVE)).toBeVisible();
    await expect(page.locator(RESOLVE)).toBeDisabled();

    // The old implementation armed a clamped native timer and cleared the
    // cooldown in ~1ms. A finite 250ms probe sees that release; the fixed
    // implementation keeps the logical multi-day deadline.
    await page.waitForTimeout(250);
    await expect(page.locator(RESOLVE)).toBeDisabled();
    await expect(page.locator(RESOLVE)).toBeVisible();
    await expect(page.locator(NOTICE)).toContainText('Check again in about');
  });

  test('browser scheduler splits the wait instead of churning clamped timers', async ({
    page,
  }) => {
    await openFixture(page);
    await installTimerProbe(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);
    await submit(page, 'long retry scheduler');
    await resolvePending(page);
    await expect(page.locator(NOTICE)).toContainText('still processing');

    await page.waitForTimeout(300);
    const probe = await longTimerSnapshot(page);
    // Both the composer cooldown and the standard browser submission scheduler
    // must arm native chunks at or below the clamp, and none may fire inside
    // the probe. Passing 2**31 straight to setTimeout used to fire at ~1ms and
    // requeue the remaining multi-day wait on every tick.
    expect(probe.calls.length).toBeGreaterThan(0);
    expect(
      probe.calls.every((call) => call.delay <= 2_147_483_647),
    ).toBe(true);
    expect(probe.calls.filter((call) => call.fired)).toEqual([]);
  });

  test('destroy cancels both long waits without firing them', async ({ page }) => {
    await openFixture(page);
    await installTimerProbe(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);
    await submit(page, 'long retry destroy');
    await resolvePending(page);
    await expect(page.locator(NOTICE)).toContainText('still processing');

    await page.evaluate(() => {
      (
        window as unknown as {
          __tk: { destroy(): void };
        }
      ).__tk.destroy();
    });
    await page.waitForTimeout(250);
    const probe = await longTimerSnapshot(page);
    expect(probe.calls.length).toBeGreaterThan(0);
    expect(probe.calls.filter((call) => call.fired)).toEqual([]);
    expect(probe.calls.every((call) => call.cleared)).toBe(true);
  });

  test('a context change cancels both long waits without firing them', async ({
    page,
  }) => {
    await openFixture(page);
    await installTimerProbe(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);
    await submit(page, 'long retry context');
    await resolvePending(page);
    await expect(page.locator(NOTICE)).toContainText('still processing');

    await page.evaluate(async () => {
      await (
        window as unknown as {
          __tk: {
            controller: {
              setContext(context: unknown): Promise<void>;
            };
          };
        }
      ).__tk.controller.setContext({
        scope: {
          tenantId: 'tenant_t2',
          subject: { type: 'incident', id: 'INC-T2-002' },
        },
        viewerKey: 'viewer-next',
      });
    });
    await page.waitForTimeout(250);
    const probe = await longTimerSnapshot(page);
    expect(probe.calls.length).toBeGreaterThan(0);
    expect(probe.calls.filter((call) => call.fired)).toEqual([]);
    expect(probe.calls.every((call) => call.cleared)).toBe(true);
  });

  test('destroy during the cooldown cancel does not arm an orphan', async ({
    page,
  }) => {
    await openLongPending(page, 'cooldown cancel reentry');
    await beginManualStatusCheck(page);

    // At this point the manual lookup has already cleared the controller's
    // automatic timer; only the composer cooldown timer remains. Destroy from
    // inside its native clear hook: the old code kept running after
    // clearResolveCooldown() and armed a replacement timer after destroy.
    await page.evaluate(() => {
      const probe = window.__timerProbe3;
      const lookup = window.__timerProbe3Handle;
      if (!probe || !lookup) {
        throw new Error('timer probe missing');
      }
      const previousClear = window.clearTimeout;
      let destroyed = false;
      window.clearTimeout = function (handle?: number): void {
        if (!destroyed && handle !== undefined) {
          const record = lookup(handle);
          if (record !== undefined && record.delay > 1000) {
            destroyed = true;
            probe.destroyedAtCallCount = probe.calls.length;
            (
              window as unknown as { __tk: { destroy(): void } }
            ).__tk.destroy();
          }
        }
        previousClear(handle);
      } as typeof window.clearTimeout;
    });

    await resolveStatusPending(page);
    await expect
      .poll(() =>
        page.evaluate(() => window.__timerProbe3?.destroyedAtCallCount ?? null),
      )
      .not.toBeNull();
    await page.waitForTimeout(250);

    const probe = await rawTimerSnapshot(page);
    const destroyedAt = probe.destroyedAtCallCount;
    if (destroyedAt === null) {
      throw new Error('destroy hook did not run');
    }
    const armedAfterDestroy = probe.calls
      .slice(destroyedAt)
      .filter((call) => call.delay > 1000);
    expect(armedAfterDestroy).toEqual([]);
  });

  test('destroy during the cooldown arm cancels the returned timer', async ({
    page,
  }) => {
    await openLongPending(page, 'cooldown arm reentry');
    await beginManualStatusCheck(page);

    // The re-pending notification rearms the composer cooldown. Destroy from
    // inside the host arm call, before scheduleLongTimer returns. The old code
    // assigned the returned timer unconditionally after destroy. The manual
    // lookup already cleared the controller timer, so the next long arm is the
    // composer's; its first chunk is at most 2**31-1 and may be a few ms
    // smaller, so match a generous lower bound instead of an exact value.
    await page.evaluate((longTimerMinMs) => {
      const probe = window.__timerProbe3;
      if (!probe) {
        throw new Error('timer probe missing');
      }
      const previousSetTimeout = window.setTimeout;
      let destroyed = false;
      window.setTimeout = function (
        handler: TimerHandler,
        timeout?: number,
        ...args: unknown[]
      ): number {
        if (
          !destroyed &&
          typeof timeout === 'number' &&
          timeout > longTimerMinMs
        ) {
          destroyed = true;
          const handle = previousSetTimeout(handler, timeout, ...args);
          probe.armReentryIndex = probe.calls.length - 1;
          (
            window as unknown as { __tk: { destroy(): void } }
          ).__tk.destroy();
          return handle;
        }
        return previousSetTimeout(handler, timeout, ...args);
      } as typeof window.setTimeout;
    }, LONG_TIMER_PROBE_MIN_MS);

    await resolveStatusPending(page);
    await expect
      .poll(() =>
        page.evaluate(() => window.__timerProbe3?.armReentryIndex ?? null),
      )
      .not.toBeNull();
    await page.waitForTimeout(250);

    const probe = await rawTimerSnapshot(page);
    const index = probe.armReentryIndex;
    if (index === null) {
      throw new Error('arm hook did not run');
    }
    const armedDuringReentry = probe.calls[index];
    expect(armedDuringReentry).toBeDefined();
    // The captured arm must be the long composer chunk, not a short timer or
    // the raw 2**31 retryAfter. Its exact value is timing-dependent.
    expect(armedDuringReentry?.delay).toBeGreaterThan(LONG_TIMER_PROBE_MIN_MS);
    expect(armedDuringReentry?.delay).toBeLessThanOrEqual(
      NATIVE_TIMER_CHUNK_MAX_MS,
    );
    expect(armedDuringReentry?.cleared).toBe(true);
  });
});

import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { afterEach, describe, expect, it } from 'vitest';

import {
  loadVerifyConsumerFunctions,
  runMeasurePerformanceTail,
} from './fixtures/review-runners/runner-source.js';

const tempDirectories: string[] = [];
const tempPrefix = 'timelinekit-review-runners-';

function makeConsumerDirectory(): string {
  const directory = mkdtempSync(path.join(tmpdir(), tempPrefix));
  tempDirectories.push(directory);
  mkdirSync(path.join(directory, 'dist-browser'), { recursive: true });
  writeFileSync(
    path.join(directory, 'dist-browser', 'index.html'),
    '<!doctype html><title>review runner fixture</title>',
    'utf8',
  );
  return directory;
}

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    const resolved = path.resolve(directory);
    const tempRoot = path.resolve(tmpdir());
    if (
      !resolved.startsWith(`${tempRoot}${path.sep}`) ||
      !path.basename(resolved).startsWith(tempPrefix)
    ) {
      throw new Error(`refusing to remove an unexpected temp path: ${resolved}`);
    }
    rmSync(resolved, { recursive: true, force: true });
  }
});

async function listeningAfterMs(server: Server, waitMs: number): Promise<0 | 1> {
  if (!server.listening) {
    return 0;
  }
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await delay(20);
    if (!server.listening) {
      return 0;
    }
  }
  return server.listening ? 1 : 0;
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) {
    return;
  }
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function expectErrorAuthorityConsistent(
  result: Awaited<ReturnType<typeof runMeasurePerformanceTail>>,
): void {
  expect(result.jsonReport?.errors).toEqual(result.report.errors);
  expect(result.markdownReport?.errors).toEqual(result.report.errors);
}

describe('review runner regressions: verify-consumers browser lifecycle', () => {
  it('P2-1 RED/GREEN: launch rejection leaves no listening static server', async () => {
    const consumerDirectory = makeConsumerDirectory();
    const servers: Server[] = [];
    const functions = loadVerifyConsumerFunctions({
      chromium: {
        launch: async (): Promise<unknown> => {
          throw new Error('isolated launch rejection');
        },
      },
      createServer: (listener) => {
        const server = createHttpServer(listener);
        servers.push(server);
        return server;
      },
    });

    let rejection: unknown;
    try {
      await functions.runBrowserConsumer(consumerDirectory);
    } catch (error) {
      rejection = error;
    }

    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toContain('isolated launch rejection');
    expect(servers).toHaveLength(1);
    const server = servers[0];
    if (server === undefined) {
      throw new Error('static server was not created');
    }
    try {
      const listeningAfterRejection = await listeningAfterMs(server, 2_000);
      expect(
        listeningAfterRejection,
        `listeningAfterRejection=${listeningAfterRejection}`,
      ).toBe(0);
    } finally {
      await closeServer(server);
    }
  });

  it('P2-1 RED/GREEN: listen failure closes the acquired static server without launching', async () => {
    const consumerDirectory = makeConsumerDirectory();
    let closeCalls = 0;
    let launchCalls = 0;
    const fakeServer = Object.assign(new EventEmitter(), {
      listen: (): void => {
        queueMicrotask(() => {
          fakeServer.emit('error', new Error('isolated listen failure'));
        });
      },
      address: (): null => null,
      close: (callback?: (error?: Error) => void): void => {
        closeCalls += 1;
        callback?.();
      },
    });
    const functions = loadVerifyConsumerFunctions({
      chromium: {
        launch: async (): Promise<unknown> => {
          launchCalls += 1;
          throw new Error('launch should not be called after a listen failure');
        },
      },
      createServer: () => fakeServer as unknown as Server,
    });

    let rejection: unknown;
    try {
      await functions.runBrowserConsumer(consumerDirectory);
    } catch (error) {
      rejection = error;
    }

    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toContain('isolated listen failure');
    expect(launchCalls).toBe(0);
    expect(closeCalls).toBe(1);
  });

  it('P2-1 RED/GREEN: browser.close rejection does not skip static server cleanup', async () => {
    const consumerDirectory = makeConsumerDirectory();
    const servers: Server[] = [];
    const fakePage = {
      on: (): void => undefined,
      goto: async (): Promise<void> => {
        throw new Error('isolated navigation failure');
      },
      waitForFunction: async (): Promise<void> => undefined,
      evaluate: async (): Promise<Record<string, unknown>> => ({}),
      close: async (): Promise<void> => undefined,
    };
    const fakeContext = {
      newPage: async () => fakePage,
      close: async (): Promise<void> => undefined,
    };
    const fakeBrowser = {
      version: (): string => 'fake-chromium',
      newContext: async () => fakeContext,
      close: async (): Promise<void> => {
        throw new Error('isolated browser close failure');
      },
    };
    const functions = loadVerifyConsumerFunctions({
      chromium: { launch: async () => fakeBrowser },
      createServer: (listener) => {
        const server = createHttpServer(listener);
        servers.push(server);
        return server;
      },
    });

    let rejection: unknown;
    try {
      await functions.runBrowserConsumer(consumerDirectory);
    } catch (error) {
      rejection = error;
    }

    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toContain('isolated navigation failure');
    expect(servers).toHaveLength(1);
    const server = servers[0];
    if (server === undefined) {
      throw new Error('static server was not created');
    }
    try {
      const listeningAfterBrowserCloseRejection = await listeningAfterMs(server, 2_000);
      expect(
        listeningAfterBrowserCloseRejection,
        `listeningAfterBrowserCloseRejection=${listeningAfterBrowserCloseRejection}`,
      ).toBe(0);
    } finally {
      await closeServer(server);
    }
  });

  it('P2-1 RED/GREEN: page.close failure still closes context, browser and server', async () => {
    const consumerDirectory = makeConsumerDirectory();
    const servers: Server[] = [];
    const closeCalls: string[] = [];
    const fakePage = {
      on: (): void => undefined,
      goto: async (): Promise<void> => {
        throw new Error('isolated navigation failure');
      },
      waitForFunction: async (): Promise<void> => undefined,
      evaluate: async (): Promise<Record<string, unknown>> => ({}),
      close: async (): Promise<void> => {
        closeCalls.push('page');
        throw new Error('isolated page close failure');
      },
    };
    const fakeContext = {
      newPage: async () => fakePage,
      close: async (): Promise<void> => {
        closeCalls.push('context');
      },
    };
    const fakeBrowser = {
      version: (): string => 'fake-chromium',
      newContext: async () => fakeContext,
      close: async (): Promise<void> => {
        closeCalls.push('browser');
      },
    };
    const functions = loadVerifyConsumerFunctions({
      chromium: { launch: async () => fakeBrowser },
      createServer: (listener) => {
        const server = createHttpServer(listener);
        servers.push(server);
        return server;
      },
    });

    let rejection: unknown;
    try {
      await functions.runBrowserConsumer(consumerDirectory);
    } catch (error) {
      rejection = error;
    }

    const rejectionMessage =
      rejection instanceof Error ? rejection.message : String(rejection);
    expect(rejectionMessage).toContain('isolated navigation failure');
    expect(closeCalls).toEqual(['page', 'context', 'browser']);
    expect(servers).toHaveLength(1);
    const server = servers[0];
    if (server === undefined) {
      throw new Error('static server was not created');
    }
    try {
      const listeningAfterPageCloseFailure = await listeningAfterMs(server, 2_000);
      expect(
        listeningAfterPageCloseFailure,
        `listeningAfterPageCloseFailure=${listeningAfterPageCloseFailure}`,
      ).toBe(0);
    } finally {
      await closeServer(server);
    }
  });

  it('P2-1 RED/GREEN: a successful primary path fails when cleanup fails', async () => {
    const consumerDirectory = makeConsumerDirectory();
    const servers: Server[] = [];
    const successResult = {
      ok: true,
      tagBeforeDefine: null,
      tagAfterDefine: 'timeline-kit',
      functionalComposerVisible: true,
      submittedText: '配布consumerから標準composerで投稿',
      submittedTextVisible: true,
      japaneseLabelVisible: true,
      customElementRendered: true,
      instanceDestroyed: true,
    };
    const fakePage = {
      on: (): void => undefined,
      goto: async (): Promise<void> => undefined,
      waitForFunction: async (): Promise<void> => undefined,
      evaluate: async (): Promise<typeof successResult> => successResult,
      close: async (): Promise<void> => undefined,
    };
    const fakeContext = {
      newPage: async () => fakePage,
      close: async (): Promise<void> => undefined,
    };
    const fakeBrowser = {
      version: (): string => 'fake-chromium',
      newContext: async () => fakeContext,
      close: async (): Promise<void> => {
        throw new Error('isolated cleanup failure after success');
      },
    };
    const functions = loadVerifyConsumerFunctions({
      chromium: { launch: async () => fakeBrowser },
      createServer: (listener) => {
        const server = createHttpServer(listener);
        servers.push(server);
        return server;
      },
    });

    let rejection: unknown;
    try {
      await functions.runBrowserConsumer(consumerDirectory);
    } catch (error) {
      rejection = error;
    }

    // Cleanup failures are raised from the extracted (vm) realm; compare the
    // message rather than relying on cross-realm Error identity.
    const rejectionMessage =
      rejection instanceof Error ? rejection.message : String(rejection);
    expect(rejectionMessage).toContain('isolated cleanup failure after success');
    expect(servers).toHaveLength(1);
    const server = servers[0];
    if (server === undefined) {
      throw new Error('static server was not created');
    }
    try {
      const listeningAfterCleanupFailure = await listeningAfterMs(server, 2_000);
      expect(
        listeningAfterCleanupFailure,
        `listeningAfterCleanupFailure=${listeningAfterCleanupFailure}`,
      ).toBe(0);
    } finally {
      await closeServer(server);
    }
  });
});

describe('review runner regressions: measure-performance error authority', () => {
  it('P2-2 RED/GREEN: a console error in the final report fails the run and is printed', async () => {
    const result = await runMeasurePerformanceTail({
      consoleErrors: ['isolated console error'],
    });
    expect(result.report.errors).toHaveLength(1);
    expect(result.report.errors[0]).toMatchObject({
      phase: 'console',
      message: 'isolated console error',
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('measure:performance FAILED');
    expect(result.stdout).toContain('error [console]: isolated console error');
    expectErrorAuthorityConsistent(result);
  });

  it('P2-2 RED/GREEN: a pageerror in the final report fails the run and is printed', async () => {
    const result = await runMeasurePerformanceTail({
      pageErrors: ['isolated page error'],
    });

    expect(result.report.errors).toHaveLength(1);
    expect(result.report.errors[0]).toMatchObject({
      phase: 'pageerror',
      message: 'isolated page error',
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('measure:performance FAILED');
    expect(result.stdout).toContain('error [pageerror]: isolated page error');
    expectErrorAuthorityConsistent(result);
  });

  it('P2-2 RED/GREEN: a console error raised during finally cleanup is still authoritative', async () => {
    const result = await runMeasurePerformanceTail({
      lateConsoleErrorOnPageClose: 'late cleanup console error',
    });

    expect(result.report.errors).toHaveLength(1);
    expect(result.report.errors[0]).toMatchObject({
      phase: 'console',
      message: 'late cleanup console error',
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('measure:performance FAILED');
    expect(result.stdout).toContain('error [console]: late cleanup console error');
    expectErrorAuthorityConsistent(result);
  });

  it('P2-2 RED/GREEN: a real closeResource failure becomes the single report error authority', async () => {
    const result = await runMeasurePerformanceTail({
      realCloseResource: true,
      pageCloseError: 'isolated cleanup close failure',
    });

    expect(result.report.errors).toHaveLength(1);
    expect(result.report.errors[0]).toMatchObject({ phase: 'cleanup' });
    expect(result.report.errors[0]?.message).toContain('page.close');
    expect(result.report.errors[0]?.message).toContain('isolated cleanup close failure');
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('measure:performance FAILED');
    expect(result.stdout).toContain('error [cleanup]');
    expect(String(result.report.cleanup?.page)).toContain('close failed');
    expectErrorAuthorityConsistent(result);
  });

  it('P2-2 RED/GREEN: a fatal before concat still merges console errors into the final report', async () => {
    const result = await runMeasurePerformanceTail({
      consoleErrors: ['console before fatal'],
      failOnRecords: true,
    });

    const phases = result.report.errors.map((error) => error.phase);
    expect(phases).toContain('console');
    expect(phases).toContain('fatal');
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('error [console]: console before fatal');
    expect(result.stdout).toContain('error [fatal]:');
    expectErrorAuthorityConsistent(result);
  });

  it('P2-2 GREEN: a clean 351-assertion run stays OK with no errors', async () => {
    const result = await runMeasurePerformanceTail({ assertionCount: 351 });

    expect(result.report.errors).toEqual([]);
    expect(result.exitCode).toBeUndefined();
    expect(result.stdout).toContain('measure:performance OK');
    expect(result.stdout).toContain('351/351 assertions');
    expectErrorAuthorityConsistent(result);
  });
});

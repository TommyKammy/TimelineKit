/**
 * Regression: two server processes must not share or clobber one state file.
 *
 * A second live process (different page port, same --state-file) must refuse
 * before it creates a temp root or touches the first process's state. The first
 * token/pid must survive, and the first process must remove only its own state
 * file and verified temp root on SIGTERM.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const serverPath = join(repoRoot, 'apps/integration/server.ts');
const TEST_PREFIX = 'timelinekit-integration-ownership-';

type StateShape = {
  format: string;
  version: number;
  runId: string;
  pid: number;
  port: number;
  phase: string;
  controlToken: string;
  controlUrl: string;
  tempRoot: string | null;
};

const children = new Set<ChildProcess>();
const stderrByChild = new WeakMap<ChildProcess, string>();

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      if (address === null || typeof address === 'string') {
        probe.close();
        reject(new Error('could not allocate a probe port'));
        return;
      }
      const port = address.port;
      probe.close(() => resolve(port));
    });
  });
}

function waitForState(
  path: string,
  predicate: (value: StateShape) => boolean,
  timeoutMs = 30_000,
): Promise<StateShape> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = (): void => {
      if (existsSync(path)) {
        try {
          const value = JSON.parse(readFileSync(path, 'utf8')) as StateShape;
          if (predicate(value)) {
            resolve(value);
            return;
          }
        } catch {
          // The file may be half-written during a rename; retry.
        }
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`state file did not become ready: ${path}`));
        return;
      }
      setTimeout(poll, 50);
    };
    poll();
  });
}

function startServer(port: number, statePath: string): ChildProcess {
  const child = spawn(
    process.execPath,
    [serverPath, '--port', String(port), '--state-file', statePath],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        INTEGRATION_DB: '',
        INTEGRATION_STATE_FILE: '',
        INTEGRATION_PORT: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  children.add(child);
  stderrByChild.set(child, '');
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrByChild.set(child, (stderrByChild.get(child) ?? '') + chunk.toString('utf8'));
  });
  child.once('exit', () => children.delete(child));
  return child;
}

function exitWithin(
  child: ChildProcess,
  timeoutMs: number,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stderr: stderrByChild.get(child) ?? '' });
    });
  });
}

afterEach(() => {
  for (const child of children) {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already gone.
    }
  }
  children.clear();
});

function writeOwnedFile(path: string, value: string): void {
  writeFileSync(path, value, { mode: 0o600 });
}

describe('integration server state-file ownership', () => {
  it('refuses a second live owner and preserves the first token', async () => {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), TEST_PREFIX)));
    const statePath = join(parent, 'state.json');
    const [portA, portB] = await Promise.all([freePort(), freePort()]);
    expect(portA).not.toBe(portB);

    const first = startServer(portA, statePath);
    try {
      const ready = await waitForState(
        statePath,
        (value) => value.phase === 'ready' && value.pid !== undefined,
      );
      expect(ready.port).toBe(portA);
      expect(ready.controlToken.length).toBeGreaterThanOrEqual(32);
      expect(ready.tempRoot).toMatch(/timelinekit-integration-/);

      const before = readFileSync(statePath, 'utf8');
      const second = startServer(portB, statePath);
      const secondExit = await exitWithin(second, 15_000);
      expect(secondExit.code).not.toBe(0);
      expect(secondExit.stderr).toContain('owned by running process');

      // The first process's state, token, and temp root are untouched.
      expect(readFileSync(statePath, 'utf8')).toBe(before);
      expect(existsSync(ready.tempRoot!)).toBe(true);

      // The second process did not bind the other page port.
      const probe = createServer();
      await new Promise<void>((resolve, reject) => {
        probe.once('error', reject);
        probe.listen(portB, '127.0.0.1', () => probe.close(() => resolve()));
      });

      first.kill('SIGTERM');
      const firstExit = await exitWithin(first, 20_000);
      expect(firstExit.signal === null || firstExit.code !== null).toBe(true);
      expect(existsSync(statePath)).toBe(false);
      expect(existsSync(ready.tempRoot!)).toBe(false);
      expect(existsSync(parent)).toBe(true);
    } finally {
      first.kill('SIGKILL');
      rmSync(parent, { recursive: true, force: true });
    }
  }, 60_000);

  it.each([
    ['corrupt non-JSON', 'this is not json'],
    ['unrelated JSON', JSON.stringify({ hello: 'world' }, null, 2)],
    [
      'foreign JSON with a live-looking pid',
      JSON.stringify(
        { pid: process.pid, port: 1, phase: 'ready', runId: 'x'.repeat(32) },
        null,
        2,
      ),
    ],
  ])('refuses and preserves a %s state file', async (_label, contents) => {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), TEST_PREFIX)));
    const statePath = join(parent, 'state.json');
    const port = await freePort();
    writeOwnedFile(statePath, contents);
    const child = startServer(port, statePath);
    try {
      const exit = await exitWithin(child, 15_000);
      expect(exit.code).not.toBe(0);
      expect(exit.stderr).toContain('not a recognizable integration state');
      expect(readFileSync(statePath, 'utf8')).toBe(contents);
      expect(existsSync(statePath)).toBe(true);
    } finally {
      child.kill('SIGKILL');
      rmSync(parent, { recursive: true, force: true });
    }
  }, 30_000);

  it('replaces a well-formed state record whose owner pid is dead', async () => {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), TEST_PREFIX)));
    const statePath = join(parent, 'state.json');
    const port = await freePort();
    writeOwnedFile(
      statePath,
      JSON.stringify(
        {
          format: 'timelinekit-integration-state',
          version: 1,
          pid: 2_000_000_000,
          runId: 'dead-run-id-0123456789',
          port,
          phase: 'ready',
          startedAt: '2026-11-30T00:00:00.000Z',
        },
        null,
        2,
      ),
    );
    const child = startServer(port, statePath);
    try {
      const ready = await waitForState(
        statePath,
        (value) => value.phase === 'ready' && value.pid === child.pid,
      );
      expect(ready.pid).toBe(child.pid);
      expect(ready.runId).not.toBe('dead-run-id-0123456789');
      expect(existsSync(ready.tempRoot!)).toBe(true);

      child.kill('SIGTERM');
      await exitWithin(child, 20_000);
      expect(existsSync(statePath)).toBe(false);
      expect(existsSync(ready.tempRoot!)).toBe(false);
    } finally {
      child.kill('SIGKILL');
      rmSync(parent, { recursive: true, force: true });
    }
  }, 60_000);

  it('refuses to remove a temp root replaced by a symlink', async () => {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), TEST_PREFIX)));
    const statePath = join(parent, 'state.json');
    const port = await freePort();
    const child = startServer(port, statePath);
    const moved = `${parent}-moved`;
    let root: string | null = null;
    try {
      const ready = await waitForState(
        statePath,
        (value) => value.phase === 'ready' && value.pid === child.pid,
      );
      root = ready.tempRoot!;
      renameSync(root, moved);
      symlinkSync(moved, root);

      child.kill('SIGTERM');
      await exitWithin(child, 20_000);
      // The state file still belongs to this process and is removed, but the
      // symlinked temp path must remain untouched.
      expect(existsSync(statePath)).toBe(false);
      expect(lstatSync(root).isSymbolicLink()).toBe(true);
      expect(existsSync(moved)).toBe(true);
    } finally {
      child.kill('SIGKILL');
      try {
        unlinkSync(statePath);
      } catch {
        // Already removed.
      }
      if (root !== null) {
        try {
          if (lstatSync(root).isSymbolicLink()) {
            unlinkSync(root);
          }
        } catch {
          // The guard left no path or it was already cleared by the harness.
        }
      }
      rmSync(parent, { recursive: true, force: true });
      rmSync(moved, { recursive: true, force: true });
    }
  }, 60_000);
});

/**
 * T4 integration example server (dev and Playwright-owned test run).
 *
 * One process owns:
 * - a dedicated temporary root (or the explicit `--db` path) with one real
 *   SQLite database per environment;
 * - a loopback-only trusted control server on an ephemeral port;
 * - the Vite dev server on 127.0.0.1:4183 that serves the page and bridges
 *   same-origin `/env/<id>/...` requests to each environment's reference host.
 *
 * Usage:
 *   node apps/integration/server.ts
 *   node apps/integration/server.ts --db /absolute/path/app.db
 *   node apps/integration/server.ts --port 4183 --state-file /tmp/state.json
 *
 * Without `--db`, all data lives under a fresh
 * `${TMPDIR}/timelinekit-integration-*` directory that is removed on shutdown.
 * With `--db`, that file is used as-is and never removed by this process.
 *
 * Playwright starts this command itself via playwright.integration.config.ts.
 * Do not run it while the suite is running: the page port is strict.
 */

import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createServer as createViteServer } from 'vite';

// @ts-ignore Allow explicit .ts specifiers for Node type stripping.
import { createBridgeMiddleware } from './src/proxy.ts';
// @ts-ignore
import {
  createIntegrationControlServer,
  type IntegrationControlServer,
} from './src/control.ts';
// @ts-ignore
import {
  createIntegrationEnvironment,
  createIntegrationTempRoot,
  type IntegrationEnvironment,
} from './src/env.ts';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const DEFAULT_PORT = 4183;
const DEFAULT_STATE_FILE = join(
  tmpdir(),
  'timelinekit-integration-runtime.json',
);
const STATE_FORMAT = 'timelinekit-integration-state';
const STATE_VERSION = 1;
const runId = randomBytes(16).toString('hex');

type Options = {
  port: number;
  dbPath: string | null;
  stateFile: string;
};

function readOptions(argv: readonly string[]): Options {
  let port = Number(process.env.INTEGRATION_PORT ?? DEFAULT_PORT);
  let dbPath: string | null = process.env.INTEGRATION_DB ?? null;
  let stateFile = process.env.INTEGRATION_STATE_FILE ?? DEFAULT_STATE_FILE;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--port') {
      port = Number(argv[index + 1]);
      index += 1;
    } else if (argument === '--db') {
      dbPath = argv[index + 1] ?? '';
      index += 1;
    } else if (argument === '--state-file') {
      stateFile = argv[index + 1] ?? '';
      index += 1;
    } else if (argument === '--help' || argument === '-h') {
      console.log(
        'usage: node apps/integration/server.ts [--port 4183] [--db /abs/path.db] [--state-file /abs/state.json]',
      );
      process.exit(0);
    } else {
      throw new TypeError(`unknown argument: ${argument}`);
    }
  }

  if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) {
    throw new TypeError('--port must be 1..65535');
  }
  if (dbPath !== null && dbPath !== '') {
    if (!isAbsolute(dbPath)) {
      throw new TypeError('--db must be an absolute path');
    }
    dbPath = resolve(dbPath);
  } else {
    dbPath = null;
  }
  if (!isAbsolute(stateFile)) {
    throw new TypeError('--state-file must be an absolute path');
  }
  return { port, dbPath, stateFile };
}

type StateRecord = {
  format?: unknown;
  version?: unknown;
  pid?: unknown;
  runId?: unknown;
  port?: number;
  phase?: string;
  [key: string]: unknown;
};

function readStateFile(path: string): StateRecord | null {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return value !== null && typeof value === 'object'
      ? (value as StateRecord)
      : null;
  } catch {
    return null;
  }
}

/** Only a well-formed record created by this server is a known owned state. */
function isOwnedStateRecord(value: StateRecord | null): value is StateRecord & {
  format: string;
  version: number;
  pid: number;
  runId: string;
} {
  return (
    value !== null &&
    value.format === STATE_FORMAT &&
    value.version === STATE_VERSION &&
    typeof value.pid === 'number' &&
    Number.isSafeInteger(value.pid) &&
    value.pid > 0 &&
    typeof value.runId === 'string' &&
    value.runId.length >= 16
  );
}

function pidIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function writeStateFile(path: string, value: Record<string, unknown>): void {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    mode: 0o600,
  });
  renameSync(temporary, path);
}

/**
 * Claim the state file before any expensive startup. `wx` is atomic, so a
 * second process cannot overwrite a live owner's token; a stale file whose
 * process is gone may be replaced. Only the claiming process unlocks it.
 */
function claimStateFile(path: string): void {
  if (existsSync(path)) {
    const previous = readStateFile(path);
    if (!isOwnedStateRecord(previous)) {
      // A foreign, unrelated, or corrupt file is never evidence of a dead run
      // of ours. Refusing is safer than unlinking a path the caller chose.
      throw new Error(
        'state file exists but is not a recognizable integration state; refusing to overwrite',
      );
    }
    if (pidIsAlive(previous.pid)) {
      throw new Error(
        `state file is owned by running process ${previous.pid}; refusing to start`,
      );
    }
    // A well-formed record whose owner pid is gone is a known dead run.
    try {
      unlinkSync(path);
    } catch {
      throw new Error('stale integration state file is not removable');
    }
  }
  try {
    const fd = openSync(path, 'wx', 0o600);
    try {
      writeFileSync(
        fd,
        `${JSON.stringify(
          {
            format: STATE_FORMAT,
            version: STATE_VERSION,
            runId,
            pid: process.pid,
            port: options.port,
            phase: 'starting',
            startedAt: new Date().toISOString(),
          },
          null,
          2,
        )}\n`,
      );
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    throw new Error(
      `cannot claim integration state file: ${
        error instanceof Error ? error.message : 'unknown error'
      }`,
    );
  }
  stateFileOwned = true;
}

/** Remove the state file only when it still belongs to this process. */
function releaseStateFile(path: string): void {
  if (!stateFileOwned) {
    return;
  }
  stateFileOwned = false;
  const current = readStateFile(path);
  // Remove only the exact record this process claimed. A missing, unreadable,
  // or foreign file is left alone.
  if (
    !isOwnedStateRecord(current) ||
    current.pid !== process.pid ||
    current.runId !== runId
  ) {
    return;
  }
  try {
    unlinkSync(path);
  } catch {
    // A missing state file is fine during shutdown.
  }
}

/** Only remove a directory proven to be this process's temp root. */
function removeOwnedTempRoot(root: string, expectedReal: string): void {
  // lstat does not follow a symlink. A symlinked path must never be removed,
  // even when its target looks like another run's temp root.
  const linkStat = lstatSync(root);
  if (linkStat.isSymbolicLink()) {
    throw new Error('refusing to remove a symlinked integration temp root');
  }
  if (!linkStat.isDirectory()) {
    throw new Error('refusing to remove a non-directory integration temp root');
  }
  const real = realpathSync(root);
  const temp = realpathSync(tmpdir());
  const base = real.slice(real.lastIndexOf(sep) + 1);
  if (
    !statSync(real).isDirectory() ||
    real !== expectedReal ||
    !real.startsWith(`${temp}${sep}`) ||
    !base.startsWith('timelinekit-integration-')
  ) {
    throw new Error('refusing to remove an unowned integration temp root');
  }
  rmSync(real, { recursive: true, force: true });
}

const options = readOptions(process.argv.slice(2));
const origin = `http://127.0.0.1:${options.port}`;
const managedRoot = options.dbPath === null;
let stateFileOwned = false;

claimStateFile(options.stateFile);

const tempRoot = managedRoot ? createIntegrationTempRoot() : null;
// createIntegrationTempRoot returns a canonical realpath. Keep it as the exact
// identity that cleanup must match; never trust a later path string alone.
const tempRootReal = tempRoot;
const controlRoot = tempRoot ?? dirname(options.dbPath!);

let control: IntegrationControlServer | null = null;
let vite: Awaited<ReturnType<typeof createViteServer>> | null = null;
let httpServer: HttpServer | null = null;
let devEnvironment: IntegrationEnvironment | null = null;
let shuttingDown = false;
let ownedFilesCleaned = false;

/**
 * Remove only this process's state file and verified temp root. This runs
 * synchronously at signal time: a harness may escalate to SIGKILL before the
 * async server close finishes, and a graceful path must still leave no owned
 * file behind. File-system deletion is independent of the DB handles.
 */
function cleanupOwnedFiles(): void {
  if (ownedFilesCleaned) {
    return;
  }
  ownedFilesCleaned = true;
  releaseStateFile(options.stateFile);
  if (managedRoot && tempRoot !== null && tempRootReal !== null) {
    try {
      removeOwnedTempRoot(tempRootReal, tempRootReal);
    } catch {
      // Best effort: never delete an unverified target.
    }
  }
}

async function shutdown(code = 0): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  cleanupOwnedFiles();
  // Close the environments first: their SSE responses and reference servers can
  // otherwise keep Vite's HTTP server open, which would prevent this graceful
  // path from reaching cleanup before the harness escalates to SIGKILL.
  try {
    devEnvironment = null;
    await control?.close();
  } catch {
    // Continue cleanup.
  }
  control = null;
  try {
    httpServer?.closeAllConnections?.();
    if (httpServer !== null) {
      await new Promise<void>((resolve) => {
        httpServer!.close(() => resolve());
      });
    }
  } catch {
    // Continue cleanup.
  }
  httpServer = null;
  try {
    await vite?.close();
  } catch {
    // Continue cleanup.
  }
  vite = null;
  process.exitCode = code;
}

process.on('SIGINT', () => {
  cleanupOwnedFiles();
  void shutdown(0);
});
process.on('SIGTERM', () => {
  cleanupOwnedFiles();
  void shutdown(0);
});

try {
  control = await createIntegrationControlServer({
    root: controlRoot,
    appUrlBase: origin,
    origin,
  });

  if (options.dbPath !== null) {
    mkdirSync(dirname(options.dbPath), { recursive: true });
    devEnvironment = await createIntegrationEnvironment({
      id: 'dev',
      root: controlRoot,
      directory: dirname(options.dbPath),
      databasePath: options.dbPath,
      managedDirectory: false,
      appUrlBase: origin,
      origin,
    });
  } else {
    devEnvironment = await createIntegrationEnvironment({
      id: 'dev',
      root: tempRoot!,
      appUrlBase: origin,
      origin,
    });
  }
  control.environments.set('dev', devEnvironment);

  httpServer = createHttpServer();
  const pageServer = httpServer;
  vite = await createViteServer({
    root: repoRoot,
    appType: 'mpa',
    logLevel: 'warn',
    resolve: {
      alias: [
        { find: '@timelinekit/core/controller/bookmark', replacement: `${repoRoot}packages/core/src/controller/bookmark.ts` },
        { find: '@timelinekit/element/bookmark', replacement: `${repoRoot}packages/element/src/bookmark.ts` },
        { find: '@timelinekit/element/navigation', replacement: `${repoRoot}packages/element/src/navigation.ts` },
        {
          find: '@timelinekit/core/controller',
          replacement: `${repoRoot}packages/core/src/controller/index.ts`,
        },
        {
          find: '@timelinekit/core',
          replacement: `${repoRoot}packages/core/src/index.ts`,
        },
        {
          find: '@timelinekit/element/locales/ja',
          replacement: `${repoRoot}packages/element/src/locales/ja.ts`,
        },
        {
          find: '@timelinekit/element',
          replacement: `${repoRoot}packages/element/src/index.ts`,
        },
      ],
    },
    server: {
      // Middleware mode is required: Vite's standalone server installs its own
      // SIGTERM handler that exits before this host can finish async cleanup.
      middlewareMode: true,
      hmr: { server: pageServer },
      fs: { strict: true },
    },
    plugins: [
      {
        name: 'timelinekit-integration-bridge',
        configureServer(server) {
          server.middlewares.use(
            createBridgeMiddleware((id) => control?.environments.get(id)),
          );
        },
      },
    ],
  });
  pageServer.on('request', (request, response) => {
    const middleware = vite?.middlewares;
    if (middleware === undefined) {
      response.statusCode = 503;
      response.end('integration server is not ready');
      return;
    }
    middleware(request, response, () => {
      if (response.writableEnded || response.destroyed) {
        return;
      }
      response.statusCode = 404;
      response.setHeader('content-type', 'text/plain; charset=utf-8');
      response.end('Not found');
    });
  });
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      pageServer.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      pageServer.off('error', onError);
      resolve();
    };
    pageServer.once('error', onError);
    pageServer.once('listening', onListening);
    pageServer.listen(options.port, '127.0.0.1');
  });

  const info = devEnvironment.info();
  writeStateFile(options.stateFile, {
    format: STATE_FORMAT,
    version: STATE_VERSION,
    runId,
    pid: process.pid,
    phase: 'ready',
    appUrl: `${origin}/apps/integration/?env=dev`,
    pageOrigin: origin,
    port: options.port,
    controlUrl: control.url,
    controlToken: control.token,
    tempRoot,
    managedRoot,
    devEnvironmentId: 'dev',
    databasePath: info.databasePath,
    startedAt: new Date().toISOString(),
  });

  console.log(
    `TimelineKit integration example: ${origin}/apps/integration/?env=dev`,
  );
  console.log(
    `database: ${info.databasePath}${managedRoot ? ' (removed on exit)' : ' (explicit --db, kept)'}`,
  );
  console.log(`control: loopback-only, token written to ${options.stateFile}`);
} catch (error) {
  console.error(
    `failed to start integration example: ${
      error instanceof Error ? error.message : 'unknown error'
    }`,
  );
  await shutdown(1);
}

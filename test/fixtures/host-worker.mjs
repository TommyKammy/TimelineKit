/**
 * Worker fixture for the reference-host concurrency tests.
 *
 * Each worker opens its own `node:sqlite` connection to the same file. The
 * parent never accepts `Promise.all` on one synchronous connection as
 * concurrency evidence; every contention test runs in a separate worker.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';

const shared = workerData.sharedBuffer
  ? new Int32Array(workerData.sharedBuffer)
  : null;

function waitForRelease() {
  if (shared === null) {
    return;
  }
  Atomics.store(shared, 0, 1);
  Atomics.notify(shared, 0);
  const result = Atomics.wait(shared, 0, 1, 15_000);
  if (result === 'timed-out') {
    throw new Error('worker release timed out');
  }
}

let host = null;
try {
  const module = await import(pathToFileURL(workerData.hostModule).href);
  const faults =
    workerData.mode === 'slow-submit'
      ? {
          beforeCommit: (operation) => {
            if (operation === 'submit') {
              waitForRelease();
            }
          },
        }
      : undefined;
  host = module.createReferenceTimelineHost({
    databasePath: workerData.databasePath,
    ...(faults === undefined ? {} : { faults }),
  });
  const session = host.createSession({
    viewer: workerData.viewer,
    access: workerData.access,
  });
  let result;
  if (workerData.mode === 'slow-submit' || workerData.mode === 'submit') {
    result = host.submitComment(session, {
      scope: workerData.scope,
      submissionId: workerData.submissionId,
      audience: workerData.audience,
      body: workerData.body,
    });
  } else if (workerData.mode === 'ingest') {
    result = host.ingestSourceEvent({
      scope: workerData.scope,
      sourceName: workerData.sourceName,
      sourceEventId: workerData.sourceEventId,
      correlationId: workerData.correlationId,
      family: workerData.family,
      eventType: workerData.eventType,
      audience: workerData.audience,
      actor: workerData.actor,
      summary: workerData.summary,
      content: workerData.content,
    });
  } else {
    throw new Error('unknown worker mode');
  }
  parentPort.postMessage({ ok: true, result });
} catch (error) {
  parentPort.postMessage({
    ok: false,
    code:
      error !== null && typeof error === 'object' && 'code' in error
        ? String(error.code)
        : 'UNKNOWN',
    name: error instanceof Error ? error.name : 'Unknown',
  });
} finally {
  if (host !== null) {
    try {
      host.close();
    } catch {
      // The worker exit is the cleanup boundary.
    }
  }
}

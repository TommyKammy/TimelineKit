import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from '../examples/host/src/index.ts';
import { createReferenceTimelineHost } from '../examples/host/src/host.ts';
import {
  applyConversationFrame,
  initializeConversation,
  visibleConversation,
} from '../packages/core/dist/v2/conversation/index.js';
const dir = mkdtempSync(join(tmpdir(), 'timelinekit-m7-http-sse-'));
const path = join(dir, 'host.db');
const scope = {
  tenantId: 'm7-http-live',
  subject: { type: 'incident', id: 'FEED' },
};
const queryScope = {
  tenantId: scope.tenantId,
  subjectType: scope.subject.type,
  subjectId: scope.subject.id,
};
const grants = {
  scopes: [
    {
      subject: scope.subject,
      read: ['participants'],
      comment: ['participants'],
      viewResults: true,
    },
  ],
};
let host, server, alice, otherDevice, bob;
const live = new Set();
const main = { kind: 'main' };
function identity(viewerKey) {
  return host.createSession({
    viewer: {
      tenantId: scope.tenantId,
      viewerKey,
      actor: { kind: 'user', label: viewerKey },
    },
    access: grants,
  });
}
async function open() {
  host = createReferenceTimelineHost({ databasePath: path });
  alice = identity('alice');
  otherDevice = identity('alice');
  bob = identity('bob');
  server = await createServer({ host, port: 0 });
}
async function shutdown() {
  for (const socket of live) socket.abort.abort();
  await Promise.allSettled([...live].map((x) => x.reading));
  live.clear();
  if (server) {
    await server.close();
    server = undefined;
  }
  if (host) {
    host.close();
    host = undefined;
  }
}
const q = (surface) =>
  surface.kind === 'main'
    ? { surface: 'main' }
    : { surface: 'thread', rootId: surface.rootId, audience: surface.audience };
const cookie = (viewer) => ({ cookie: 'tk_session=' + viewer.token });
async function snapshot(viewer, surface) {
  const url =
    server.url +
    '/api/v2/timeline/conversation-snapshot?' +
    new URLSearchParams({ ...queryScope, ...q(surface), limit: '30' });
  const json = await checked(fetch(url, { headers: cookie(viewer) }));
  const state = initializeConversation(json, 1);
  assert.ok(state.ok);
  return state.value;
}
async function checked(pending) {
  const response = await pending;
  assert.equal(response.status, 200, String(response.url));
  return response.json();
}
function command(viewer, route, value) {
  return checked(
    fetch(server.url + '/api/v2/timeline/' + route, {
      method: 'POST',
      headers: {
        ...cookie(viewer),
        origin: server.url,
        'x-timeline-csrf': viewer.csrfToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ schemaVersion: 2, scope, ...value }),
    }),
  );
}
async function connect(viewer, surface, state) {
  const abort = new AbortController();
  const url =
    server.url +
    '/api/v2/timeline/conversation-stream?' +
    new URLSearchParams({
      ...queryScope,
      ...q(surface),
      checkpoint: state.sync.checkpoint,
    });
  const response = await fetch(url, {
    headers: cookie(viewer),
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(18000)]),
  });
  assert.equal(
    response.status,
    200,
    'stream admission ' + viewer.viewerKey + ' ' + surface.kind,
  );
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  const view = { abort, frames: [], state, status: null, reading: null };
  view.reading = (async () => {
    let pending = '';
    try {
      for await (const text of response.body.pipeThrough(
        new TextDecoderStream(),
      )) {
        pending += text;
        let end;
        while ((end = pending.indexOf('\n\n')) >= 0) {
          const record = pending.slice(0, end);
          pending = pending.slice(end + 2);
          const data = record
            .split('\n')
            .find((line) => line.startsWith('data: '));
          if (!data) continue;
          const frame = JSON.parse(data.slice(6));
          view.frames.push(frame);
          view.state = applyConversationFrame(view.state, frame, 1);
        }
      }
    } catch (e) {
      if (!abort.signal.aborted) view.status = e;
    }
  })();
  live.add(view);
  return view;
}
async function next(view, previous = 0) {
  for (let i = 0; i < 100; i++) {
    if (view.status) throw view.status;
    const frame = view.frames[previous];
    if (frame) return frame;
    await delay(20);
  }
  throw Error('stream did not deliver frame');
}
try {
  await open();
  const root = host.submitComment(alice, {
    scope,
    submissionId: 'root',
    audience: 'participants',
    body: { format: 'plain', text: 'reference root' },
  });
  const thread = {
    kind: 'thread',
    rootId: root.receipt.entryId,
    audience: 'participants',
  };
  const a1 = await connect(alice, main, await snapshot(alice, main));
  const a2 = await connect(
    otherDevice,
    main,
    await snapshot(otherDevice, main),
  );
  const ownThread = await connect(
    otherDevice,
    thread,
    await snapshot(otherDevice, thread),
  );
  const beforeReply = ownThread.state;
  const strangerMain = await connect(bob, main, await snapshot(bob, main));
  const strangerThread = await connect(
    bob,
    thread,
    await snapshot(bob, thread),
  );
  const reply = {
    rootId: thread.rootId,
    submissionId: 'first-real-reply',
    audience: 'participants',
    body: { format: 'plain', text: 'private-to-thread lookup' },
    attachments: [],
    mentions: [],
  };
  assert.equal(
    (await command(alice, 'reply-reservations', reply)).status.status,
    'pending',
  );
  const child = (await command(alice, 'replies', reply)).status.receipt.entryId;
  const collapsed = await Promise.all([next(a1), next(a2), next(strangerMain)]);
  assert.ok(
    collapsed.every(
      (frame) =>
        frame.kind === 'conversation_delta' &&
        frame.summaries[0].replyCount === 1 &&
        !JSON.stringify(frame).includes('private-to-thread lookup'),
    ),
  );
  for (const socket of [ownThread, strangerThread]) {
    const initial = await next(socket);
    assert.equal(socket.state.phase, 'live');
    assert.equal(initial.changes[0].entry.entry.id, child);
    assert.equal(initial.read.unread, 1);
  }
  const readMarker = await command(alice, 'read-markers', {
    surface: thread,
    targetId: child,
  });
  await command(alice, 'read-commands', {
    surface: thread,
    operationId: 'read-1',
    marker: readMarker.marker,
  });
  const privateFrame = await next(ownThread, 1);
  assert.equal(privateFrame.read.unread, 0);
  assert.deepEqual(privateFrame.changes, []);
  await delay(620);
  assert.equal(strangerThread.frames.length, 1);
  assert.equal(strangerMain.frames.length, 1);
  assert.equal(a2.frames.length, 1);
  await command(alice, 'reaction-commands', {
    surface: thread,
    operationId: 'react-1',
    targetId: child,
    emoji: '🎉',
    active: true,
  });
  const mine = await next(ownThread, 2);
  const theirs = await next(strangerThread, 1);
  assert.deepEqual(mine.reactions[0].values[2], {
    emoji: '🎉',
    count: 1,
    self: true,
  });
  assert.deepEqual(theirs.reactions[0].values[2], {
    emoji: '🎉',
    count: 1,
    self: false,
  });
  const search = () =>
    command(alice, 'search', { query: 'lookup', cursor: null });
  const before = await search();
  assert.ok(
    JSON.stringify(before).includes(child) &&
      JSON.stringify(before).includes('lookup'),
    JSON.stringify(before),
  );
  const remove = {
    action: 'delete',
    targetId: child,
    expectedWriteRevision: '1',
    audience: 'participants',
    operationId: 'delete-reply',
  };
  assert.equal(
    (await command(alice, 'edit-reservations', remove)).status,
    'pending',
  );
  assert.equal(
    (await command(alice, 'edit-commands', remove)).status,
    'committed',
  );
  assert.ok(!JSON.stringify(await search()).includes(child));
  const removal = await next(ownThread, 3);
  assert.ok(!JSON.stringify(removal).includes('private-to-thread lookup'));
  assert.ok(
    !JSON.stringify(visibleConversation(ownThread.state)).includes(
      'private-to-thread lookup',
    ),
  );
  const last = ownThread.state;
  await shutdown();
  await open();
  const replay = await connect(otherDevice, thread, beforeReply);
  const replayFrame = await next(replay);
  assert.ok(
    !JSON.stringify(replayFrame).includes('private-to-thread lookup'),
    JSON.stringify(replayFrame),
  );
  assert.ok(
    !JSON.stringify(visibleConversation(replay.state)).includes(
      'private-to-thread lookup',
    ),
  );
  const fresh = await snapshot(otherDevice, thread);
  assert.ok(
    !JSON.stringify(visibleConversation(fresh)).includes(
      'private-to-thread lookup',
    ),
  );
  replay.abort.abort();
  await replay.reading;
  live.delete(replay);
  const resumed = await connect(otherDevice, thread, last);
  host.redactEntry({ scope, entryId: thread.rootId, mode: 'deleted' });
  const deleted = await next(resumed);
  assert.equal(deleted.kind, 'conversation_delta');
  assert.equal(deleted.base, last.sync.checkpoint);
  assert.equal(deleted.threadCapability.rootContentState, 'deleted');
  assert.equal(deleted.threadCapability.reply, false);
  assert.ok(
    !JSON.stringify(visibleConversation(resumed.state)).includes(
      'private-to-thread lookup',
    ),
  );
  host.redactEntry({ scope, entryId: thread.rootId, mode: 'redacted' });
  const revoked = await next(resumed, 1);
  assert.equal(revoked.kind, 'conversation_reset');
  assert.equal(revoked.reason, 'access_changed');
  assert.equal(visibleConversation(resumed.state), null);
  console.log(
    JSON.stringify({
      liveHttpStreams: 5,
      firstReplyNoReset: true,
      collapsedNoReplyBody: true,
      ownerReadOnlyOtherDevice: true,
      perViewerReaction: true,
      restartResumed: true,
      visibleDeletedHistory: true,
      hiddenRootClears: true,
      searchAfterDelete: true,
      oldReplayExcludedDeletedText: true,
      newSnapshotExcludedDeletedText: true,
      replayKind: replayFrame.kind,
    }),
  );
} finally {
  await shutdown();
  rmSync(dir, { recursive: true, force: true });
}

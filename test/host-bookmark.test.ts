import { expect, it } from 'vitest';
import * as conversationValidators from '../packages/core/src/v2/conversation/index.js';
import * as v2Validators from '../packages/core/src/v2/index.js';
import * as editValidators from '../packages/core/src/v2/edits/index.js';
import { createServer } from '../examples/host/src/index.js';
import { accessFor, cookieHeader, createHost, databasePath, makeTempDir, openSession,
  removeTempDir, scopeA as scope, viewerB } from './fixtures/host-test-helpers.js';

function setup() {
  const dir = makeTempDir();
  const options = { databasePath: databasePath(dir), conversationValidators, v2Validators, editValidators };
  let writable = true;
  const config = { ...options, bookmarks: { canChange: () => writable } };
  const host = createHost(config);
  const alice = openSession(host);
  function post(audience: 'participants' | 'internal') {
    const result = host.submitComment(alice, {
      scope, submissionId: audience, audience, body: { format: 'plain', text: 'private text' },
    });
    if (result.status !== 'committed') throw Error('post');
    return { entryId: result.receipt.entryId, projectionVersion: 1 };
  }
  const target = post('participants');
  const internal = post('internal');
  const change = { scope, accessVersion: host.getBookmark(alice, scope).accessVersion,
    expectedRevision: 0, operationId: 'save', target };
  return { host, alice, target, internal, change, options, config, disable: () => { writable = false; },
    cleanup: () => { host.close(); removeTempDir(dir); } };
}

it('binds the position to its owner, access and revision, including retries after removal', () => {
  const { host, alice, change, disable, cleanup } = setup();
  try {
    const bob = openSession(host, viewerB, accessFor(scope.subject, { read: ['participants'] }));
    const saved = host.updateBookmark(alice, change);
    expect(saved).toMatchObject({ revision: 1, target: change.target });
    expect(host.updateBookmark(alice, change)).toEqual(saved);
    const other = host.getBookmark(bob, scope);
    expect(other).toMatchObject({ revision: 0, target: null });
    expect(() => host.updateBookmark(bob, change)).toThrow(expect.objectContaining({ code: 'VIEW_CHANGED' }));
    expect(host.updateBookmark(bob, { ...change, accessVersion: other.accessVersion }).target).toEqual(change.target);
    const clear = { ...change, target: null, expectedRevision: 1 };
    for (const request of [clear, { ...change, operationId: 'other-tab' }])
      expect(() => host.updateBookmark(alice, request)).toThrow(expect.objectContaining({ code: 'IDEMPOTENCY_CONFLICT' }));
    expect(host.updateBookmark(alice, { ...clear, operationId: 'clear' })).toMatchObject({ revision: 2, target: null });
    expect(() => host.updateBookmark(alice, change)).toThrow();
    disable();
    expect(() => host.updateBookmark(bob, { ...clear, accessVersion: other.accessVersion })).toThrow();
    expect(host.getBookmark(bob, scope).target).toEqual(change.target);
    expect(host.getBookmark(alice, scope).target).toBeNull();
    expect(() => host.getBookmark(alice, { ...scope, tenantId: 'other' })).toThrow();
  } finally { cleanup(); }
});

it('rejects extra identity and content fields, hidden, internal, stale and deleted targets', () => {
  const { host, alice, change, target, internal, cleanup } = setup();
  try {
    for (const input of [{ ...change, viewerKey: 'other' }, { ...change, target: { ...target, text: 'x' } },
      { ...change, target: internal }, { ...change, target: { ...target, projectionVersion: 2 } }])
      expect(() => host.updateBookmark(alice, input)).toThrow();
    host.updateBookmark(alice, change);
    host.redactEntry({ scope, entryId: target.entryId, mode: 'deleted' });
    expect(host.getBookmark(alice, scope)).toMatchObject({ target: null, revision: 1 });
    expect(() => host.updateBookmark(alice, { ...change, accessVersion: host.getBookmark(alice, scope).accessVersion,
      expectedRevision: 1, operationId: 'again' })).toThrow();
  } finally { cleanup(); }
});

it('requires the actual v2 parent and rechecks it even on a replay', () => {
  const { host, alice, target, change, cleanup } = setup();
  try {
    const rootId = target.entryId;
    const input = { schemaVersion: 2, scope, rootId, audience: 'participants', submissionId: 'reply',
      body: { format: 'plain', text: 'answer' }, attachments: [], mentions: [] };
    host.reserveReply(alice, input);
    const result = host.commitReply(alice, input);
    if (result.status.status !== 'committed') throw Error('reply');
    const entryId = result.status.receipt.entryId;
    const reply = { entryId, parentEntryId: rootId, projectionVersion: 1 };
    const request = { ...change, target: reply, accessVersion: host.getBookmark(alice, scope, true).accessVersion };
    expect(() => host.updateBookmark(alice, request)).toThrow();
    for (const candidate of [{ entryId, projectionVersion: 1 }, { ...reply, parentEntryId: 'wrong' }])
      expect(() => host.updateBookmark(alice, { ...request, target: candidate }, true)).toThrow();
    expect(host.updateBookmark(alice, request, true).target).toEqual(reply);
    expect(host.getBookmark(alice, scope).target).toBeNull();
    host.redactEntry({ scope, entryId: rootId, mode: 'deleted' });
    expect(host.getBookmark(alice, scope, true).target).toEqual(reply);
    const page = host.conversationSnapshot(alice, { scope, surface: { kind: 'thread', rootId, audience: 'participants' },
      anchorId: entryId, limit: 10 });
    expect(JSON.stringify(page)).toContain(entryId);
    host.redactEntry({ scope, entryId: rootId, mode: 'redacted' });
    expect(host.getBookmark(alice, scope, true).target).toBeNull();
    expect(() => host.updateBookmark(alice, request, true)).toThrow();
  } finally { cleanup(); }
});

it('lets a host without the extension reopen the DB without exposing positions', () => {
  const { host, alice, change, options, config, cleanup } = setup();
  try {
    host.updateBookmark(alice, change);
    const legacy = createHost(options);
    try { expect(() => legacy.getBookmark(openSession(legacy), scope)).toThrow(); }
    finally { legacy.close(); }
    const restored = createHost(config);
    try { expect(restored.getBookmark(openSession(restored), scope).target).toEqual(change.target); }
    finally { restored.close(); }
  } finally { cleanup(); }
});

it('requires session, same origin and CSRF and never caches private responses', async () => {
  const { host, alice, change, cleanup } = setup();
  const server = await createServer({ host, port: 0 });
  try {
    const path = server.url + '/api/timeline/bookmark';
    const read = path + '?tenantId=tenant_a&subjectType=incident&subjectId=INC-1';
    const headers = { cookie: cookieHeader(alice), origin: server.url, 'content-type': 'application/json' };
    expect((await fetch(read)).ok).toBe(false);
    expect((await fetch(read, { headers: { ...headers, origin: 'https://other.invalid' } })).ok).toBe(false);
    const res = await fetch(read, { headers });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    const post = { method: 'POST', body: JSON.stringify(change) };
    expect((await fetch(path, { ...post, headers })).ok).toBe(false);
    expect((await fetch(path, { ...post, headers: { ...headers, 'x-timeline-csrf': alice.csrfToken } })).status).toBe(200);
  } finally { await server.close(); cleanup(); }
});

import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createEditHttpClient } from '../examples/host/src/edits-http-client.js';

const read = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../packages/core/fixtures/edits/${name}.json`, import.meta.url),
      'utf8',
    ),
  );
const edit = read('edit');
const visible = read('visible');
const { scope, schemaVersion: _, ...request } = edit;
const options = {
  scope,
  accessVersion: 'access-1',
  csrfToken: 'csrf',
  baseUrl: 'http://127.0.0.1:41001',
};
const json = (value: unknown) =>
  new Response(JSON.stringify(value), {
    headers: { 'content-type': 'application/json' },
  });
const pending = () =>
  json({ schemaVersion: 2, status: 'pending', operationId: 'op1' });
const committed = () =>
  json({
    schemaVersion: 2,
    status: 'committed',
    scope,
    operationId: 'op1',
    targetId: 'e1',
    writeRevision: 'w2',
    projectionVersion: 2,
  });

describe('M4 browser edit transport', () => {
  it('reserves and commits the same frozen snapshot; pending lookup does not write', async () => {
    let initial = true;
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = vi.fn(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(url), init: init! });
        if (initial) {
          initial = false;
          throw new TypeError('lost reservation response');
        }
        if (String(url).includes('/operations/')) return pending();
        if (String(url).includes('edit-reservations')) return pending();
        return committed();
      },
    );
    const client = createEditHttpClient({
      ...options,
      fetchImpl: fetchImpl as typeof fetch,
    });
    await expect(client.submit(request)).rejects.toThrow();
    expect((await client.lookup('op1', 'e1')).status).toBe('pending');
    expect(calls).toHaveLength(2);
    expect((await client.submit(request)).status).toBe('committed');
    expect(calls[0]!.init.body).toBe(calls[2]!.init.body);
    expect(calls[2]!.init.body).toBe(calls[3]!.init.body);
    expect(calls[2]!.init.credentials).toBe('same-origin');
    expect(calls[2]!.init.redirect).toBe('error');
    expect(
      (calls[2]!.init.headers as Record<string, string>)['x-timeline-csrf'],
    ).toBe('csrf');
  });
  it('resolves a lost commit by read-only status, and supports delete', async () => {
    let count = 0;
    const fetchImpl = vi.fn(async () => {
      count++;
      if (count === 1) return pending();
      if (count === 2) throw new TypeError('lost');
      return committed();
    });
    const client = createEditHttpClient({
      ...options,
      fetchImpl: fetchImpl as typeof fetch,
    });
    await expect(client.submit(request)).rejects.toThrow();
    expect((await client.lookup('op1', 'e1')).status).toBe('committed');
    expect(count).toBe(3);
    const del = read('delete');
    const {
      schemaVersion: ignored,
      scope: ignoredScope,
      ...deleteRequest
    } = del;
    void ignored;
    void ignoredScope;
    const next = createEditHttpClient({
      ...options,
      fetchImpl: (async () => committed()) as typeof fetch,
    });
    expect((await next.submit(deleteRequest)).status).toBe('committed');
  });
  it('rejects altered retries and malicious getters without sending them', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('offline');
    });
    const client = createEditHttpClient({
      ...options,
      fetchImpl: fetchImpl as typeof fetch,
    });
    let called = false;
    await expect(
      client.submit({
        ...request,
        get body() {
          called = true;
          return request.body;
        },
      }),
    ).rejects.toMatchObject({ code: 'CONTRACT_INVALID' });
    expect(called).toBe(false);
    await expect(client.submit(request)).rejects.toThrow();
    await expect(
      client.submit({ ...request, expectedWriteRevision: 'w2' }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it('rejects wrong operation, target, scope and changed access context', async () => {
    let data: unknown = visible;
    const client = createEditHttpClient({
      ...options,
      fetchImpl: (async () => json(data)) as typeof fetch,
    });
    expect((await client.projection('e1')).entryId).toBe('e1');
    data = { ...visible, entryId: 'other' };
    await expect(client.projection('e1')).rejects.toMatchObject({
      code: 'CONTRACT_INVALID',
    });
    data = { ...visible, scope: { ...scope, tenantId: 'other' } };
    await expect(client.projection('e1')).rejects.toMatchObject({
      code: 'CONTRACT_INVALID',
    });
    data = { ...visible, accessVersion: 'stale' };
    await expect(client.projection('e1')).rejects.toMatchObject({
      code: 'VIEW_CHANGED',
    });
    data = {
      schemaVersion: 2,
      status: 'committed',
      scope,
      operationId: 'op1',
      targetId: 'other',
      writeRevision: 'w2',
      projectionVersion: 2,
    };
    await expect(client.lookup('op1', 'e1')).rejects.toMatchObject({
      code: 'CONTRACT_INVALID',
    });
    data = { schemaVersion: 2, status: 'pending', operationId: 'other' };
    await expect(client.lookup('op1', 'e1')).rejects.toMatchObject({
      code: 'CONTRACT_INVALID',
    });
  });
  it('forwards cancellation and recognizes non-JSON authentication failures', async () => {
    const controller = new AbortController();
    const client = createEditHttpClient({
      ...options,
      fetchImpl: (async (_url, init) => {
        expect(init?.signal).toBe(controller.signal);
        return new Response('<html>denied</html>', { status: 403 });
      }) as typeof fetch,
    });
    await expect(
      client.lookup('op1', 'e1', controller.signal),
    ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    const expired = createEditHttpClient({
      ...options,
      fetchImpl: (async () =>
        new Response('denied', { status: 401 })) as typeof fetch,
    });
    await expect(expired.lookup('op1', 'e1')).rejects.toMatchObject({
      code: 'SESSION_EXPIRED',
    });
  });
  it('distinguishes stale access from an operation ID conflict', async () => {
    let count = 0;
    const fetchImpl = vi.fn(async () => {
      count++;
      if (count === 1) throw new TypeError('lost');
      return new Response(
        JSON.stringify({ error: { code: 'VIEW_CHANGED', message: 'stale' } }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      );
    });
    const client = createEditHttpClient({
      ...options,
      fetchImpl: fetchImpl as typeof fetch,
    });
    await expect(client.submit(request)).rejects.toThrow();
    await expect(client.lookup('op1', 'e1')).rejects.toMatchObject({
      code: 'VIEW_CHANGED',
    });
    await expect(
      client.submit({ ...request, operationId: 'op2' }),
    ).rejects.toMatchObject({ code: 'VIEW_CHANGED' });
  });
  it('rejects oversized and non-JSON responses', async () => {
    const client = createEditHttpClient({
      ...options,
      fetchImpl: (async () =>
        new Response('{}', {
          headers: {
            'content-type': 'application/json',
            'content-length': '1048577',
          },
        })) as typeof fetch,
    });
    await expect(client.projection('e1')).rejects.toMatchObject({
      code: 'CONTRACT_INVALID',
    });
    const bad = createEditHttpClient({
      ...options,
      fetchImpl: (async () =>
        new Response('no', {
          headers: { 'content-type': 'text/plain' },
        })) as typeof fetch,
    });
    await expect(bad.lookup('op1', 'e1')).rejects.toMatchObject({
      code: 'CONTRACT_INVALID',
    });
  });
});

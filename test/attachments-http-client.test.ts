import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createAttachmentHttpClient } from '../examples/host/src/attachments-http-client.js';

const fixture = JSON.parse(
  readFileSync(
    new URL(
      '../packages/core/fixtures/attachments/valid-submission.json',
      import.meta.url,
    ),
    'utf8',
  ),
);
const { scope, schemaVersion: _, ...submission } = fixture;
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
const pending = () => json({ schemaVersion: 2, status: { status: 'pending' } });
const committed = () =>
  json({
    schemaVersion: 2,
    status: {
      status: 'committed',
      receipt: {
        submissionId: 's1',
        scope,
        entryId: 'e1',
        committedAt: '2026-12-03T00:00:00Z',
        projection: 'ready',
      },
    },
  });

describe('M3 browser transport', () => {
  it('rejects accessors, hidden fields and extra symbols before sending a submission', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const getter = vi.fn(() => submission.body);
    const client = createAttachmentHttpClient({ ...options, fetchImpl });
    for (const bad of [
      Object.defineProperty({ ...submission }, 'body', { get: getter }),
      Object.defineProperty({ ...submission }, 'body', { enumerable: false }),
      { ...submission, [Symbol('extra')]: true },
    ]) {
      await expect(client.submit(bad)).rejects.toMatchObject({ code: 'CONTRACT_INVALID' });
    }
    expect(getter).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reserves and commits the exact same immutable request; lookup remains read-only', async () => {
    const requests: { url: string; init: RequestInit }[] = [];
    let first = true;
    const fetchImpl = vi.fn(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        requests.push({ url: String(url), init: init! });
        if (first) {
          first = false;
          throw new TypeError('lost reserve response');
        }
        if (String(url).includes('attachment-submissions')) return pending();
        if (String(url).includes('attachment-reservations')) return pending();
        return committed();
      },
    );
    const client = createAttachmentHttpClient({
      ...options,
      fetchImpl: fetchImpl as typeof fetch,
    });
    await expect(client.submit(submission)).rejects.toThrow();
    expect((await client.lookup('s1')).status).toBe('pending');
    expect(requests).toHaveLength(2);
    const result = await client.submit(submission);
    expect(result.status).toBe('committed');
    expect(requests[0]!.init.body).toBe(requests[2]!.init.body);
    expect(requests[2]!.init.body).toBe(requests[3]!.init.body);
    expect(requests[2]!.init.credentials).toBe('same-origin');
    expect(requests[2]!.init.redirect).toBe('error');
    expect(
      (requests[2]!.init.headers as Record<string, string>)['x-timeline-csrf'],
    ).toBe('csrf');
  });
  it('recovers a lost commit using status without issuing another write', async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls++;
      if (calls === 1) return pending();
      if (calls === 2) throw new TypeError('lost commit');
      return committed();
    });
    const client = createAttachmentHttpClient({
      ...options,
      fetchImpl: fetchImpl as typeof fetch,
    });
    await expect(client.submit(submission)).rejects.toThrow();
    expect((await client.lookup('s1')).status).toBe('committed');
    expect(calls).toBe(3);
  });
  it('refuses altered retries, invalid receipt context and non-JSON denial', async () => {
    const fail = vi.fn(async () => {
      throw new TypeError('offline');
    });
    const client = createAttachmentHttpClient({
      ...options,
      fetchImpl: fail as typeof fetch,
    });
    await expect(client.submit(submission)).rejects.toThrow();
    await expect(
      client.submit({ ...submission, audience: 'participants' }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const denied = createAttachmentHttpClient({
      ...options,
      fetchImpl: (async () =>
        new Response('<html>denied</html>', { status: 403 })) as typeof fetch,
    });
    await expect(denied.lookup('s1')).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
    const expired = createAttachmentHttpClient({
      ...options,
      fetchImpl: (async () =>
        new Response('not json', { status: 401 })) as typeof fetch,
    });
    await expect(expired.lookup('s1')).rejects.toMatchObject({
      code: 'SESSION_EXPIRED',
    });
    const wrong = createAttachmentHttpClient({
      ...options,
      fetchImpl: (async () =>
        json({
          schemaVersion: 2,
          status: {
            status: 'committed',
            receipt: {
              submissionId: 's1',
              scope: { ...scope, tenantId: 'other' },
              entryId: 'e1',
              committedAt: '2026-12-03T00:00:00Z',
              projection: 'ready',
            },
          },
        })) as typeof fetch,
    });
    await expect(wrong.lookup('s1')).rejects.toMatchObject({
      code: 'CONTRACT_INVALID',
    });
  });
  it('does not invoke submission getters and forwards cancellation', async () => {
    let called = false;
    const input = {
      ...submission,
      get body() {
        called = true;
        return submission.body;
      },
    };
    const fetchImpl = vi.fn(
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        expect(init?.signal).toBe(controller.signal);
        throw new DOMException('aborted', 'AbortError');
      },
    );
    const client = createAttachmentHttpClient({
      ...options,
      fetchImpl: fetchImpl as typeof fetch,
    });
    await expect(client.submit(input)).rejects.toMatchObject({
      code: 'CONTRACT_INVALID',
    });
    expect(called).toBe(false);
    const controller = new AbortController();
    await expect(client.lookup('s1', controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
  it('rejects mismatched access version and bounded download', async () => {
    const candidate = {
      schemaVersion: 2,
      scope,
      audience: 'internal',
      accessVersion: 'stale',
      candidates: [],
    };
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) =>
      String(url).includes('mention-candidates')
        ? json(candidate)
        : new Response(new Uint8Array(1), {
            headers: {
              'content-type': 'application/octet-stream',
              'content-length': String(10485761),
            },
          }),
    );
    const client = createAttachmentHttpClient({
      ...options,
      fetchImpl: fetchImpl as typeof fetch,
    });
    await expect(client.candidates('internal', 'x')).rejects.toMatchObject({
      code: 'VIEW_CHANGED',
    });
    await expect(client.download('e1', 'a1')).rejects.toMatchObject({
      code: 'CONTRACT_INVALID',
    });
  });
  it('returns a bounded binary download and forwards abort signals', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        expect(init?.signal).toBe(controller.signal);
        expect(init?.credentials).toBe('same-origin');
        return new Response(new Uint8Array([1, 2, 3]), {
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': '3',
          },
        });
      },
    );
    const client = createAttachmentHttpClient({
      ...options,
      fetchImpl: fetchImpl as typeof fetch,
    });
    const blob = await client.download('e1', 'a1', controller.signal);
    expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([1, 2, 3]);
  });
  it('validates projection scope, entry and access generation', async () => {
    const value = JSON.parse(
      readFileSync(
        new URL(
          '../packages/core/fixtures/attachments/valid-projection.json',
          import.meta.url,
        ),
        'utf8',
      ),
    );
    let response = value;
    const fetchImpl = vi.fn(
      async (_url: RequestInfo | URL, init?: RequestInit) => {
        expect(init?.credentials).toBe('same-origin');
        return json(response);
      },
    );
    const client = createAttachmentHttpClient({
      ...options,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect((await client.projection('e1')).entryId).toBe('e1');
    response = { ...value, entryId: 'other' };
    await expect(client.projection('e1')).rejects.toMatchObject({
      code: 'CONTRACT_INVALID',
    });
    response = { ...value, scope: { ...scope, tenantId: 'other' } };
    await expect(client.projection('e1')).rejects.toMatchObject({
      code: 'CONTRACT_INVALID',
    });
    response = { ...value, accessVersion: 'stale' };
    await expect(client.projection('e1')).rejects.toMatchObject({
      code: 'VIEW_CHANGED',
    });
    response = { ...value, unknown: true };
    await expect(client.projection('e1')).rejects.toMatchObject({
      code: 'CONTRACT_INVALID',
    });
  });
  it('uses XHR upload progress and rejects mismatched upload IDs', async () => {
    class FakeXHR {
      upload: {
        onprogress?: (e: {
          lengthComputable: boolean;
          loaded: number;
          total: number;
        }) => void;
      } = {};
      status = 200;
      responseURL = 'http://127.0.0.1:41001/api/v2/timeline/uploads/u1';
      responseText = JSON.stringify({
        schemaVersion: 2,
        scope,
        audience: 'internal',
        uploadId: 'u1',
        status: 'scanning',
      });
      onprogress?: (e: { loaded: number }) => void;
      onload?: () => void;
      onabort?: () => void;
      onerror?: () => void;
      withCredentials = true;
      headers: Record<string, string> = {};
      open() {}
      setRequestHeader(k: string, v: string) {
        this.headers[k] = v;
      }
      getResponseHeader() {
        return 'application/json';
      }
      abort() {
        this.onabort?.();
      }
      send() {
        this.upload.onprogress?.({
          lengthComputable: true,
          loaded: 2,
          total: 4,
        });
        this.onload?.();
      }
    }
    const xhr = new FakeXHR();
    const onProgress = vi.fn();
    const client = createAttachmentHttpClient({
      ...options,
      xhrFactory: () => xhr as unknown as XMLHttpRequest,
    });
    expect(
      (
        await client.upload(
          'u1',
          new File(['data'], 'f'),
          'internal',
          undefined,
          onProgress,
        )
      ).status,
    ).toBe('scanning');
    expect(onProgress).toHaveBeenCalledWith(2, 4);
    expect(xhr.headers['x-timeline-csrf']).toBe('csrf');
    const bad = new FakeXHR();
    bad.responseText = JSON.stringify({
      schemaVersion: 2,
      scope,
      audience: 'internal',
      uploadId: 'other',
      status: 'scanning',
    });
    const other = createAttachmentHttpClient({
      ...options,
      xhrFactory: () => bad as unknown as XMLHttpRequest,
    });
    await expect(
      other.upload('u1', new File(['x'], 'f'), 'internal'),
    ).rejects.toMatchObject({ code: 'CONTRACT_INVALID' });
    const denied = new FakeXHR();
    denied.status = 403;
    denied.responseText = '<html>denied</html>';
    const deniedClient = createAttachmentHttpClient({
      ...options,
      xhrFactory: () => denied as unknown as XMLHttpRequest,
    });
    await expect(
      deniedClient.upload('u1', new File(['x'], 'f'), 'internal'),
    ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  });
});

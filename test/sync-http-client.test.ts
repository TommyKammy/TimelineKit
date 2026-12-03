import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createSyncHttpClient } from '../examples/host/src/sync-http-client.js';

const read = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../packages/core/fixtures/sync/${name}.json`, import.meta.url),
      'utf8',
    ),
  );
const snapshot = read('snapshot');
const syncPage = read('page');
const delta = read('delta');
const options = {
  scope: snapshot.page.scope,
  baseUrl: 'http://127.0.0.1:41001',
};
const json = (value: unknown) =>
  new Response(JSON.stringify(value), {
    headers: { 'content-type': 'application/json' },
  });
function sse(parts: Uint8Array[], onCancel?: () => void): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        if (!onCancel) controller.close();
      },
      cancel() {
        onCancel?.();
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}
const encoder = new TextEncoder();
function fragmented(text: string): Uint8Array[] {
  const bytes = encoder.encode(text);
  return Array.from(bytes, (byte) => new Uint8Array([byte]));
}

describe('M5 sync HTTP/SSE transport', () => {
  it('validates snapshot and page then parses fragmented UTF-8, CRLF and multiline JSON', async () => {
    const frame = {
      ...delta,
      changes: [{ type: 'remove', entryId: '日本語' }],
    };
    const encoded = JSON.stringify(frame);
    const split = encoded.indexOf(',') + 1;
    const body = `: heartbeat\r\nevent: delta\r\nid: c1\r\ndata: ${encoded.slice(0, split)}\r\ndata: ${encoded.slice(split)}\r\n\r\n`;
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = vi.fn(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(url), init: init! });
        if (String(url).includes('sync-snapshot')) return json(snapshot);
        if (String(url).includes('sync-page')) return json(syncPage);
        return sse(fragmented(body));
      },
    );
    const client = createSyncHttpClient({
      ...options,
      fetchImpl: fetchImpl as typeof fetch,
    });
    await client.snapshot();
    await client.page('older-1');
    const onFrame = vi.fn((_frame: unknown) => ({
      status: 'applied' as const,
      checkpoint: 'c1',
    }));
    const onOpen = vi.fn();
    await client.stream('c0', { onFrame, onOpen });
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onFrame).toHaveBeenCalledTimes(1);
    expect(onFrame.mock.calls[0]![0]).toEqual(frame);
    expect(new URL(calls[2]!.url).searchParams.get('checkpoint')).toBe('c0');
    expect(calls[2]!.init.credentials).toBe('same-origin');
    expect(calls[2]!.init.redirect).toBe('error');
  });
  it('does not acknowledge unadopted frames or process subsequent events', async () => {
    const first = JSON.stringify(delta);
    const second = JSON.stringify({ ...delta, base: 'c1', next: 'c2' });
    let cancelled = false;
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) =>
      String(url).includes('snapshot')
        ? json(snapshot)
        : sse(
            [
              encoder.encode(
                `event: delta\nid: c1\ndata: ${first}\n\nevent: delta\nid: c2\ndata: ${second}\n\n`,
              ),
            ],
            () => {
              cancelled = true;
            },
          ),
    );
    const client = createSyncHttpClient({
      ...options,
      fetchImpl: fetchImpl as typeof fetch,
    });
    await client.snapshot();
    const onFrame = vi.fn(() => ({ status: 'stop' as const }));
    await client.stream('c0', { onFrame });
    expect(onFrame).toHaveBeenCalledTimes(1);
    expect(cancelled).toBe(true);
  });
  it('accepts an explicitly verified older duplicate without regressing applied checkpoint', async () => {
    const frames = [
      delta,
      { ...delta, base: 'c1', next: 'c2' },
      delta,
      { ...delta, base: 'c2', next: 'c3' },
    ];
    const wire = frames
      .map(
        (frame) =>
          `event: delta\nid: ${frame.next}\ndata: ${JSON.stringify(frame)}\n\n`,
      )
      .join('');
    const client = createSyncHttpClient({
      ...options,
      fetchImpl: (async (url) =>
        String(url).includes('snapshot')
          ? json(snapshot)
          : sse([encoder.encode(wire)])) as typeof fetch,
    });
    await client.snapshot();
    let count = 0;
    await client.stream('c0', {
      onFrame: (frame) => {
        count++;
        if (count === 3) return { status: 'duplicate', checkpoint: 'c2' };
        return {
          status: 'applied',
          checkpoint: frame.kind === 'delta' ? frame.next : '',
        };
      },
    });
    expect(count).toBe(4);
  });
  it('accepts a 1 MiB JSON frame plus SSE framing overhead', async () => {
    const base = readFileSync(
      new URL('../packages/core/fixtures/v2/valid-page.json', import.meta.url),
      'utf8',
    );
    const row = JSON.parse(base).entries[0];
    const changes = Array.from({ length: 64 }, (_, i) => ({
      type: 'upsert',
      placement: 'new',
      entry: {
        ...row,
        entry: {
          ...row.entry,
          id: `n${i}`,
          content: {
            kind: 'comment',
            body: { format: 'plain', text: 'x'.repeat(15000) },
          },
        },
      },
    }));
    const frame = { ...delta, changes };
    const limit = 1048576;
    let remaining = limit - encoder.encode(JSON.stringify(frame)).length;
    expect(remaining).toBeGreaterThan(0);
    for (const change of changes) {
      const addition = Math.min(remaining, 1384);
      change.entry.entry.content.body.text += 'x'.repeat(addition);
      remaining -= addition;
      if (remaining === 0) break;
    }
    expect(remaining).toBe(0);
    const body = JSON.stringify(frame);
    expect(encoder.encode(body).length).toBe(limit);
    const wire = encoder.encode(`event: delta\nid: c1\ndata: ${body}\n\n`);
    const client = createSyncHttpClient({
      ...options,
      fetchImpl: (async (url) =>
        String(url).includes('snapshot')
          ? json(snapshot)
          : sse([wire])) as typeof fetch,
    });
    await client.snapshot();
    const onFrame = vi.fn(() => ({
      status: 'applied' as const,
      checkpoint: 'c1',
    }));
    await client.stream('c0', { onFrame });
    expect(onFrame).toHaveBeenCalledTimes(1);
    const remainingRow = changes.find(
      (change) => change.entry.entry.content.body.text.length < 16384,
    )!;
    remainingRow.entry.entry.content.body.text += 'x';
    const tooLarge = encoder.encode(
      `event: delta\nid: c1\ndata: ${JSON.stringify(frame)}\n\n`,
    );
    const invalid = createSyncHttpClient({
      ...options,
      fetchImpl: (async (url) =>
        String(url).includes('snapshot')
          ? json(snapshot)
          : sse([tooLarge])) as typeof fetch,
    });
    await invalid.snapshot();
    await expect(invalid.stream('c0', { onFrame })).rejects.toMatchObject({
      code: 'CONTRACT_INVALID',
    });
  });
  it('delivers generic access reset then closes', async () => {
    const reset = { schemaVersion: 2, kind: 'reset', reason: 'access_changed' };
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) =>
      String(url).includes('snapshot')
        ? json(snapshot)
        : sse([
            encoder.encode(`event: reset\ndata: ${JSON.stringify(reset)}\n\n`),
          ]),
    );
    const client = createSyncHttpClient({
      ...options,
      fetchImpl: fetchImpl as typeof fetch,
    });
    await client.snapshot();
    const onFrame = vi.fn(() => ({ status: 'stop' as const }));
    await client.stream('c0', { onFrame });
    expect(onFrame).toHaveBeenCalledWith(reset);
    await expect(client.page('older-1')).rejects.toMatchObject({
      code: 'CONTRACT_INVALID',
    });
  });
  it('rejects mismatched IDs, malformed reset and invalid UTF-8 without applying', async () => {
    const values = [
      encoder.encode(
        `event: delta\nid: wrong\ndata: ${JSON.stringify(delta)}\n\n`,
      ),
      encoder.encode(
        `event: reset\nid: c1\ndata: {"schemaVersion":2,"kind":"reset","reason":"access_changed"}\n\n`,
      ),
      new Uint8Array([0xff]),
    ];
    for (const body of values) {
      const client = createSyncHttpClient({
        ...options,
        fetchImpl: (async (url) =>
          String(url).includes('snapshot')
            ? json(snapshot)
            : sse([body])) as typeof fetch,
      });
      await client.snapshot();
      const onFrame = vi.fn(() => ({
        status: 'applied' as const,
        checkpoint: 'c1',
      }));
      await expect(client.stream('c0', { onFrame })).rejects.toMatchObject({
        code: 'CONTRACT_INVALID',
      });
      expect(onFrame).not.toHaveBeenCalled();
    }
  });
  it('bounds framing and treats non-JSON authentication failures correctly', async () => {
    const denied = createSyncHttpClient({
      ...options,
      fetchImpl: (async () =>
        new Response('<html>denied</html>', { status: 403 })) as typeof fetch,
    });
    await expect(denied.snapshot()).rejects.toMatchObject({
      code: 'ACCESS_DENIED',
    });
    const large = encoder.encode('x'.repeat(1048576 + 65536 + 1));
    const client = createSyncHttpClient({
      ...options,
      fetchImpl: (async (url) =>
        String(url).includes('snapshot')
          ? json(snapshot)
          : sse([large])) as typeof fetch,
    });
    await client.snapshot();
    await expect(
      client.stream('c0', {
        onFrame: () => ({ status: 'applied', checkpoint: 'c1' }),
      }),
    ).rejects.toMatchObject({ code: 'CONTRACT_INVALID' });
  });
  it('rejects changed access and forwards the supplied AbortSignal', async () => {
    const controller = new AbortController();
    const changed = {
      ...syncPage,
      page: { ...syncPage.page, accessVersion: 'changed' },
    };
    const fetchImpl = vi.fn(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        if (String(url).includes('snapshot')) return json(snapshot);
        expect(init?.signal).toBe(controller.signal);
        return json(changed);
      },
    );
    const client = createSyncHttpClient({
      ...options,
      fetchImpl: fetchImpl as typeof fetch,
    });
    await client.snapshot();
    await expect(
      client.page('older-1', controller.signal),
    ).rejects.toMatchObject({ code: 'VIEW_CHANGED' });
  });
  it('does not let a stale denied snapshot invalidate a newer context', async () => {
    let release!: (response: Response) => void;
    let count = 0;
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes('snapshot')) {
        count++;
        if (count === 1)
          return new Promise<Response>((resolve) => {
            release = resolve;
          });
        return json(snapshot);
      }
      return json(syncPage);
    });
    const client = createSyncHttpClient({
      ...options,
      fetchImpl: fetchImpl as typeof fetch,
    });
    const old = client.snapshot();
    await client.snapshot();
    release(new Response('denied', { status: 403 }));
    await expect(old).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect((await client.page('older-1')).kind).toBe('page');
  });
  it.each(['page', 'stream'])(
    'does not let a stale denied %s invalidate a newer context',
    async (kind) => {
      let release!: (response: Response) => void;
      let pending = true;
      const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
        if (String(url).includes('snapshot')) return json(snapshot);
        if (pending) {
          pending = false;
          return new Promise<Response>((resolve) => {
            release = resolve;
          });
        }
        return json(syncPage);
      });
      const client = createSyncHttpClient({
        ...options,
        fetchImpl: fetchImpl as typeof fetch,
      });
      await client.snapshot();
      const old =
        kind === 'page'
          ? client.page('older-1')
          : client.stream('c0', { onFrame: () => ({ status: 'stop' }) });
      await client.snapshot();
      release(new Response('denied', { status: 403 }));
      await expect(old).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      expect((await client.page('older-1')).kind).toBe('page');
    },
  );
  it('cancels an open stream when its signal aborts', async () => {
    let cancelled = false;
    const open = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    const client = createSyncHttpClient({
      ...options,
      fetchImpl: (async (url) =>
        String(url).includes('snapshot')
          ? json(snapshot)
          : open()) as typeof fetch,
    });
    await client.snapshot();
    const controller = new AbortController();
    const running = client.stream('c0', {
      signal: controller.signal,
      onFrame: () => ({ status: 'applied', checkpoint: 'c1' }),
    });
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    await expect(running).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancelled).toBe(true);
  });
  it('clear invalidates context and closes an active stream', async () => {
    let cancelled = false;
    const open = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    const client = createSyncHttpClient({
      ...options,
      fetchImpl: (async (url) =>
        String(url).includes('snapshot')
          ? json(snapshot)
          : open()) as typeof fetch,
    });
    await client.snapshot();
    let opened!: () => void;
    const ready = new Promise<void>((resolve) => {
      opened = resolve;
    });
    const running = client.stream('c0', {
      onOpen: opened,
      onFrame: () => ({ status: 'stop' }),
    });
    await ready;
    client.clear();
    await running;
    expect(cancelled).toBe(true);
    await expect(client.page('older-1')).rejects.toMatchObject({
      code: 'CONTRACT_INVALID',
    });
  });
});

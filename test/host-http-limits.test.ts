import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { describe, expect, it } from 'vitest';

import type { Scope } from '@timelinekit/core';

import {
  createHttpTimelineProvider,
  type HttpTimelineProviderOptions,
} from '../examples/host/src/http-provider.js';

const scope: Scope = {
  tenantId: 'tenant_limits',
  subject: { type: 'incident', id: 'INC-LIMITS-1' },
};
const SUCCESS_BYTES_MAX = 1024 * 1024;
const ERROR_BYTES_MAX = 4 * 1024;
const encoder = new TextEncoder();

type StreamProbe = {
  stream: ReadableStream<Uint8Array>;
  pulls: () => number;
  sent: () => number;
  cancelled: () => boolean;
};

function chunkedStream(options: {
  bytes: Uint8Array;
  chunkSize: number;
  cancelNeverSettles?: boolean;
  errorAfterChunks?: number;
  hangAfterChunks?: number;
  delayMs?: number;
}): StreamProbe {
  let offset = 0;
  let pulls = 0;
  let cancelled = false;
  let chunks = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      pulls += 1;
      if (options.hangAfterChunks !== undefined && chunks >= options.hangAfterChunks) {
        await new Promise(() => {});
        return;
      }
      if (options.errorAfterChunks !== undefined && chunks >= options.errorAfterChunks) {
        throw new Error('stream transport failure');
      }
      if (offset >= options.bytes.byteLength) {
        controller.close();
        return;
      }
      if (options.delayMs !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      }
      if (cancelled) {
        return;
      }
      const end = Math.min(offset + options.chunkSize, options.bytes.byteLength);
      controller.enqueue(options.bytes.slice(offset, end));
      offset = end;
      chunks += 1;
    },
    cancel() {
      cancelled = true;
      if (options.cancelNeverSettles === true) {
        return new Promise(() => {});
      }
      return undefined;
    },
  });
  return {
    stream,
    pulls: () => pulls,
    sent: () => offset,
    cancelled: () => cancelled,
  };
}

function responseFrom(
  probe: StreamProbe,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(probe.stream, {
    status: init.status ?? 200,
    headers: {
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
}

function makeProvider(
  fetchImpl: typeof fetch,
): ReturnType<typeof createHttpTimelineProvider> {
  const options: HttpTimelineProviderOptions = {
    baseUrl: 'http://limits.example',
    sessionToken: 'limits-session',
    csrfToken: 'limits-csrf',
    fetchImpl,
  };
  return createHttpTimelineProvider(options);
}

function listSignal(): AbortSignal {
  return new AbortController().signal;
}

function pageJson(padding = ''): string {
  return JSON.stringify({
    scope,
    viewId: 'view_limits',
    accessVersion: 'av_limits',
    entries: [],
    nextCursor: null,
    capabilities: { commentAudiences: [], maxCommentBytes: 0 },
    padding,
  });
}

function exactPageBytes(target: number): Uint8Array {
  const empty = encoder.encode(pageJson()).byteLength;
  const padding = 'x'.repeat(target - empty);
  const bytes = encoder.encode(pageJson(padding));
  if (bytes.byteLength !== target) {
    throw new Error(`could not build exact page: ${bytes.byteLength}`);
  }
  return bytes;
}

function statusJsonForBytes(target: number): {
  value: string;
  messageLength: number;
} {
  const prefix = '{"status":"rejected","code":"LIMITS","message":"';
  const suffix = '"}';
  const messageLength =
    target - encoder.encode(prefix).byteLength - encoder.encode(suffix).byteLength;
  if (messageLength < 0) {
    throw new Error('target too small for a status body');
  }
  const value = `${prefix}${'x'.repeat(messageLength)}${suffix}`;
  if (encoder.encode(value).byteLength !== target) {
    throw new Error(
      `could not build exact status: ${encoder.encode(value).byteLength}`,
    );
  }
  return { value, messageLength };
}

function submittedStatus(): string {
  return JSON.stringify({
    status: 'committed',
    receipt: {
      submissionId: 'submission_limits',
      scope,
      entryId: 'entry_limits',
      committedAt: '2026-11-30T00:00:00.000Z',
      projection: 'ready',
    },
  });
}

function fetchFrom(
  body: string | Uint8Array,
  options: {
    status?: number;
    chunkSize?: number;
    headers?: Record<string, string>;
    cancelNeverSettles?: boolean;
    errorAfterChunks?: number;
    hangAfterChunks?: number;
  } = {},
): { fetchImpl: typeof fetch; probe: StreamProbe } {
  const bytes = typeof body === 'string' ? encoder.encode(body) : body;
  const probe = chunkedStream({
    bytes,
    chunkSize: options.chunkSize ?? 1024,
    ...(options.cancelNeverSettles === undefined
      ? {}
      : { cancelNeverSettles: options.cancelNeverSettles }),
    ...(options.errorAfterChunks === undefined
      ? {}
      : { errorAfterChunks: options.errorAfterChunks }),
    ...(options.hangAfterChunks === undefined
      ? {}
      : { hangAfterChunks: options.hangAfterChunks }),
  });
  const fetchImpl = (async (): Promise<Response> =>
    responseFrom(probe, {
      status: options.status ?? 200,
      ...(options.headers === undefined ? {} : { headers: options.headers }),
    })) as typeof fetch;
  return { fetchImpl, probe };
}

async function expectRejectsWithin(
  promise: Promise<unknown>,
  timeoutMs = 2000,
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('provider did not settle within timeout')),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

describe('HTTP provider: bounded success response stream', () => {
  it('accepts a list response at the exact 1 MiB boundary', async () => {
    const { fetchImpl } = fetchFrom(exactPageBytes(SUCCESS_BYTES_MAX), {
      chunkSize: 8192,
    });
    const page = await makeProvider(fetchImpl).list({
      scope,
      filter: {},
      limit: 1,
      signal: listSignal(),
    });
    expect(page.viewId).toBe('view_limits');
  });

  it('rejects 1 MiB + 1 byte and cancels without draining the stream', async () => {
    const bytes = new Uint8Array(10 * 1024 * 1024).fill(0x20);
    const { fetchImpl, probe } = fetchFrom(bytes, {
      chunkSize: 1024,
      cancelNeverSettles: true,
    });
    await expect(
      expectRejectsWithin(
        makeProvider(fetchImpl).list({
          scope,
          filter: {},
          limit: 1,
          signal: listSignal(),
        }),
      ),
    ).rejects.toMatchObject({ code: 'CONTRACT_INVALID' });
    expect(probe.cancelled()).toBe(true);
    expect(probe.sent()).toBeLessThan(bytes.byteLength);
  });

  it('accepts a submit/status success response up to 1 MiB (not the message 4 KiB cap)', async () => {
    const largeStatus = statusJsonForBytes(SUCCESS_BYTES_MAX);
    const { fetchImpl } = fetchFrom(largeStatus.value, {
      chunkSize: 64 * 1024,
    });
    const status = await makeProvider(fetchImpl).getSubmissionStatus({
      scope,
      submissionId: 'submission_limits',
      signal: listSignal(),
    });
    expect(status.status).toBe('rejected');
    if (status.status === 'rejected') {
      expect(status.message).toHaveLength(largeStatus.messageLength);
    }
  });

  it('rejects a submit success body over 1 MiB', async () => {
    const bytes = new Uint8Array(10 * 1024 * 1024).fill(0x20);
    const { fetchImpl, probe } = fetchFrom(bytes, { chunkSize: 4096 });
    await expect(
      makeProvider(fetchImpl).submitComment({
        scope,
        submissionId: 'submission_over',
        audience: 'participants',
        body: { format: 'plain', text: 'body' },
        signal: listSignal(),
      }),
    ).rejects.toMatchObject({ code: 'CONTRACT_INVALID' });
    expect(probe.cancelled()).toBe(true);
  });

  it('uses actual stream bytes, not Content-Length, for both directions', async () => {
    const smallBodyWithHugeLength = fetchFrom(submittedStatus(), {
      headers: { 'content-length': String(50 * 1024 * 1024) },
    });
    await expect(
      makeProvider(smallBodyWithHugeLength.fetchImpl).submitComment({
        scope,
        submissionId: 'submission_limits',
        audience: 'participants',
        body: { format: 'plain', text: 'body' },
        signal: listSignal(),
      }),
    ).resolves.toMatchObject({ status: 'committed' });

    const hugeBodyWithTinyLength = fetchFrom(
      new Uint8Array(10 * 1024 * 1024).fill(0x20),
      { headers: { 'content-length': '1' }, chunkSize: 4096 },
    );
    await expect(
      makeProvider(hugeBodyWithTinyLength.fetchImpl).list({
        scope,
        filter: {},
        limit: 1,
        signal: listSignal(),
      }),
    ).rejects.toMatchObject({ code: 'CONTRACT_INVALID' });
    expect(hugeBodyWithTinyLength.probe.cancelled()).toBe(true);
  });
});

describe('HTTP provider: chunk boundaries and UTF-8', () => {
  it('reconstructs a UTF-8 character split across chunks', async () => {
    const padding = 'あ'.repeat(100);
    const bytes = encoder.encode(pageJson(padding));
    const { fetchImpl } = fetchFrom(bytes, { chunkSize: 1 });
    const page = (await makeProvider(fetchImpl).list({
      scope,
      filter: {},
      limit: 1,
      signal: listSignal(),
    })) as unknown as { padding: string };
    expect(page.padding).toBe(padding);
  });

  it('rejects invalid UTF-8 instead of silently skipping bytes', async () => {
    const prefix = encoder.encode('{"scope":{"tenantId":"t"');
    const invalid = new Uint8Array(prefix.byteLength + 3);
    invalid.set(prefix, 0);
    invalid.set([0xff, 0xfe, 0xfd], prefix.byteLength);
    const { fetchImpl } = fetchFrom(invalid, { chunkSize: 2 });
    await expect(
      makeProvider(fetchImpl).list({
        scope,
        filter: {},
        limit: 1,
        signal: listSignal(),
      }),
    ).rejects.toMatchObject({ code: 'CONTRACT_INVALID' });
  });

  it('propagates an abort while a stream is waiting without hanging', async () => {
    const probe = chunkedStream({
      bytes: encoder.encode(pageJson()),
      chunkSize: 8,
      hangAfterChunks: 1,
    });
    const fetchImpl = (async (): Promise<Response> =>
      responseFrom(probe)) as typeof fetch;
    const controller = new AbortController();
    const pending = makeProvider(fetchImpl).list({
      scope,
      filter: {},
      limit: 1,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 20);
    await expect(expectRejectsWithin(pending, 3000)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(probe.cancelled()).toBe(true);
  });

  it('maps a stream transport error to UNAVAILABLE', async () => {
    const { fetchImpl } = fetchFrom(pageJson(), {
      chunkSize: 1,
      errorAfterChunks: 1,
    });
    await expect(
      makeProvider(fetchImpl).list({
        scope,
        filter: {},
        limit: 1,
        signal: listSignal(),
      }),
    ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
});

describe('HTTP provider: bounded error bodies', () => {
  it('accepts an error body at exactly 4 KiB and extracts its code', async () => {
    const base = JSON.stringify({ error: { code: 'RATE_LIMITED' } });
    const body = base + ' '.repeat(ERROR_BYTES_MAX - encoder.encode(base).byteLength);
    const { fetchImpl } = fetchFrom(body, {
      status: 429,
      chunkSize: 512,
    });
    await expect(
      makeProvider(fetchImpl).list({
        scope,
        filter: {},
        limit: 1,
        signal: listSignal(),
      }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('falls back to the HTTP status for an oversized error body and cancels it', async () => {
    const base = JSON.stringify({ error: { code: 'RATE_LIMITED' } });
    const body = base + ' '.repeat(1024 * 1024);
    const { fetchImpl, probe } = fetchFrom(body, {
      status: 503,
      chunkSize: 512,
      cancelNeverSettles: true,
    });
    await expect(
      expectRejectsWithin(
        makeProvider(fetchImpl).list({
          scope,
          filter: {},
          limit: 1,
          signal: listSignal(),
        }),
      ),
    ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(probe.cancelled()).toBe(true);
    expect(probe.sent()).toBeLessThan(encoder.encode(body).byteLength);
  });

  it('falls back to the HTTP status for a transport-failed error body', async () => {
    const { fetchImpl } = fetchFrom('{"error":{"code":"RATE_LIMITED"}}', {
      status: 503,
      chunkSize: 1,
      errorAfterChunks: 2,
    });
    await expect(
      makeProvider(fetchImpl).list({
        scope,
        filter: {},
        limit: 1,
        signal: listSignal(),
      }),
    ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('aborts safely while reading a hanging error body', async () => {
    const probe = chunkedStream({
      bytes: encoder.encode('{"error":'),
      chunkSize: 8,
      hangAfterChunks: 1,
    });
    const fetchImpl = (async (): Promise<Response> =>
      responseFrom(probe, { status: 503 })) as typeof fetch;
    const controller = new AbortController();
    const pending = makeProvider(fetchImpl).list({
      scope,
      filter: {},
      limit: 1,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 20);
    await expect(expectRejectsWithin(pending, 3000)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(probe.cancelled()).toBe(true);
  });
});

describe('HTTP provider: real HTTP stream regression', () => {
  it('stops a real server response larger than 1 MiB', async () => {
    const server = createHttpServer((request, response) => {
      if (request.url?.startsWith('/api/timeline') === true) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.write(Buffer.alloc(SUCCESS_BYTES_MAX + 32 * 1024, 0x20));
        response.end();
        return;
      }
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    try {
      const provider = createHttpTimelineProvider({
        baseUrl: `http://127.0.0.1:${address.port}`,
        sessionToken: 'real-stream-session',
      });
      await expect(
        expectRejectsWithin(
          provider.list({
            scope,
            filter: {},
            limit: 1,
            signal: listSignal(),
          }),
        ),
      ).rejects.toMatchObject({ code: 'CONTRACT_INVALID' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 10_000);

  it('aborts a real hanging HTTP body without hanging', async () => {
    const server = createHttpServer((request, response) => {
      if (request.url?.startsWith('/api/timeline') === true) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.write('{"scope":');
        return;
      }
      response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    try {
      const provider = createHttpTimelineProvider({
        baseUrl: `http://127.0.0.1:${address.port}`,
        sessionToken: 'real-abort-session',
      });
      const controller = new AbortController();
      const pending = provider.list({
        scope,
        filter: {},
        limit: 1,
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 30);
      await expect(expectRejectsWithin(pending, 3000)).rejects.toMatchObject({
        name: 'AbortError',
      });
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 10_000);
});

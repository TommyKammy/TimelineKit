import { describe, expect, it } from 'vitest';

import type { Scope, TimelinePage } from '@timelinekit/core';

import {
  createHttpTimelineProvider,
} from '../examples/host/src/http-provider.js';
import type { HttpTimelineProviderOptions } from '../examples/host/src/http-provider.js';

const scope: Scope = {
  tenantId: 'tenant_http_provider',
  subject: { type: 'incident', id: 'INC-PROVIDER-1' },
};

function signal(): AbortSignal {
  return new AbortController().signal;
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function validPage(): TimelinePage {
  return {
    scope,
    viewId: 'view_provider',
    accessVersion: 'av_provider',
    entries: [],
    nextCursor: null,
    capabilities: { commentAudiences: [], maxCommentBytes: 0 },
  };
}

type Captured = {
  url: string;
  init: RequestInit;
};

function captureFetch(
  body: unknown,
): { fetchImpl: typeof fetch; calls: Captured[] } {
  const calls: Captured[] = [];
  const fetchImpl = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    calls.push({ url: String(input), init: init ?? {} });
    return jsonResponse(body);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function providerOptions(
  fetchImpl: typeof fetch,
  overrides: Partial<HttpTimelineProviderOptions> = {},
): HttpTimelineProviderOptions {
  return {
    baseUrl: 'http://timeline.example',
    fetchImpl,
    ...overrides,
  };
}

const statusScope = {
  tenantId: scope.tenantId,
  subject: { type: scope.subject.type, id: scope.subject.id },
};

function committedReceipt(extra: Record<string, unknown> = {}) {
  return {
    submissionId: 'submission_provider',
    scope: statusScope,
    entryId: 'entry_provider',
    committedAt: '2026-11-30T00:00:00.000Z',
    projection: 'ready',
    ...extra,
  };
}

const providerSession = {
  token: 'session-token-provider',
  csrfToken: 'csrf-token-provider',
};

describe('HTTP provider: closed submission-status DTO', () => {
  it.each([
    {
      name: 'unknown with an unknown key',
      body: { status: 'unknown', unexpected: true },
    },
    {
      name: 'committed receipt with an unknown key',
      body: {
        status: 'committed',
        receipt: committedReceipt({ unexpected: true }),
      },
    },
    {
      name: 'committed receipt scope with an unknown key',
      body: {
        status: 'committed',
        receipt: {
          ...committedReceipt(),
          scope: { ...statusScope, unexpected: true },
        },
      },
    },
    {
      name: 'pending with a bad retryAfterMs',
      body: { status: 'pending', retryAfterMs: 'bad' },
    },
    {
      name: 'rejected with an unknown key',
      body: { status: 'rejected', code: 'CODE', message: 'message', extra: 1 },
    },
    {
      name: 'unknown status string',
      body: { status: 'mystery' },
    },
  ])('rejects $name instead of normalizing it', async ({ body }) => {
    const { fetchImpl, calls } = captureFetch(body);
    const provider = createHttpTimelineProvider(
      providerOptions(fetchImpl, {
        sessionToken: providerSession.token,
        csrfToken: providerSession.csrfToken,
      }),
    );
    await expect(
      provider.getSubmissionStatus({
        scope,
        submissionId: 'submission_provider',
        signal: signal(),
      }),
    ).rejects.toMatchObject({
      name: 'TimelineProviderError',
      code: 'CONTRACT_INVALID',
    });
    expect(calls).toHaveLength(1);
  });

  it('returns a valid terminal status unchanged and preserves wire values', async () => {
    const body = {
      status: 'committed',
      receipt: committedReceipt(),
    };
    const { fetchImpl, calls } = captureFetch(body);
    const provider = createHttpTimelineProvider(
      providerOptions(fetchImpl, {
        sessionToken: providerSession.token,
        csrfToken: providerSession.csrfToken,
      }),
    );
    const status = await provider.getSubmissionStatus({
      scope,
      submissionId: 'submission_provider',
      signal: signal(),
    });
    expect(status).toEqual(body);
    expect(Object.keys(status).sort()).toEqual(['receipt', 'status']);
    expect(calls).toHaveLength(1);
  });

  it('rejects an invalid receipt submissionId rather than returning it', async () => {
    const { fetchImpl } = captureFetch({
      status: 'committed',
      receipt: committedReceipt({ submissionId: 'other-submission' }),
    });
    const provider = createHttpTimelineProvider(
      providerOptions(fetchImpl, {
        sessionToken: providerSession.token,
        csrfToken: providerSession.csrfToken,
      }),
    );
    await expect(
      provider.getSubmissionStatus({
        scope,
        submissionId: 'submission_provider',
        signal: signal(),
      }),
    ).rejects.toMatchObject({ code: 'CONTRACT_INVALID' });
  });
});

describe('HTTP provider: Node cookie mode and browser credential mode', () => {
  it('sends Cookie and Origin explicitly only in Node cookie mode', async () => {
    const { fetchImpl, calls } = captureFetch(validPage());
    const provider = createHttpTimelineProvider(
      providerOptions(fetchImpl, {
        sessionToken: providerSession.token,
        csrfToken: providerSession.csrfToken,
        origin: 'http://timeline.example',
      }),
    );
    await provider.list({ scope, filter: {}, limit: 1, signal: signal() });
    expect(calls).toHaveLength(1);
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.cookie).toBe(
      `tk_session=${encodeURIComponent(providerSession.token)}`,
    );
    expect(headers.origin).toBe('http://timeline.example');
    expect(calls[0]!.init.credentials).toBe('omit');
  });

  it('uses browser credentials include and never sets Cookie or Origin manually', async () => {
    const { fetchImpl, calls } = captureFetch(validPage());
    const provider = createHttpTimelineProvider(
      providerOptions(fetchImpl, {
        csrfToken: providerSession.csrfToken,
      }),
    );
    await provider.list({ scope, filter: {}, limit: 1, signal: signal() });
    expect(calls).toHaveLength(1);
    const listInit = calls[0]!.init;
    const listHeaders = listInit.headers as Record<string, string>;
    expect(listInit.credentials).toBe('include');
    expect(listHeaders.cookie).toBeUndefined();
    expect(listHeaders.origin).toBeUndefined();

    const { fetchImpl: postFetch, calls: postCalls } = captureFetch({
      status: 'committed',
      receipt: committedReceipt(),
    });
    const browserProvider = createHttpTimelineProvider(
      providerOptions(postFetch, {
        csrfToken: providerSession.csrfToken,
      }),
    );
    await browserProvider.submitComment({
      scope,
      submissionId: 'submission_provider',
      audience: 'participants',
      body: { format: 'plain', text: 'browser body' },
      signal: signal(),
    });
    expect(postCalls).toHaveLength(1);
    const postInit = postCalls[0]!.init;
    const postHeaders = postInit.headers as Record<string, string>;
    expect(postInit.credentials).toBe('include');
    expect(postHeaders.cookie).toBeUndefined();
    expect(postHeaders.origin).toBeUndefined();
    expect(postHeaders['x-timeline-csrf']).toBe(providerSession.csrfToken);
  });

  it('rejects an explicit origin in browser mode and missing CSRF before any fetch', async () => {
    const { fetchImpl, calls } = captureFetch(validPage());
    expect(() =>
      createHttpTimelineProvider(
        providerOptions(fetchImpl, {
          csrfToken: providerSession.csrfToken,
          origin: 'http://timeline.example',
        }),
      ),
    ).toThrow(TypeError);

    const provider = createHttpTimelineProvider(
      providerOptions(fetchImpl, {
        sessionToken: providerSession.token,
      }),
    );
    await expect(
      provider.submitComment({
        scope,
        submissionId: 'submission_provider',
        audience: 'participants',
        body: { format: 'plain', text: 'no csrf' },
        signal: signal(),
      }),
    ).rejects.toMatchObject({ code: 'CONTRACT_INVALID' });
    expect(calls).toHaveLength(0);
  });

  it('loads http-provider.ts directly under Node without the server entry', async () => {
    const module = await import('../examples/host/src/http-provider.js');
    expect(typeof module.createHttpTimelineProvider).toBe('function');
  });
});

/** Browser-safe reference transport for the optional rich composer. */
// @ts-ignore Node type stripping requires an explicit .ts path.
import { bytes, sameScope } from './browser-http.ts';
import { validateRichCapabilities, validateRichSubmission, validateRichSubmissionStatus } from '../../../packages/core/src/v2/rich/index.js';
import type { RichBody, RichCapabilities } from '../../../packages/core/src/v2/rich/index.js';
import type { Audience, ReadonlyScope, ReadonlySubmissionStatus } from '@timelinekit/core';
import { validateV2Error } from '../../../packages/core/src/v2/index.js';

export class RichHttpError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(`Rich request failed (${status})`);
    this.name = 'RichHttpError';
  }
}

export type RichHttpClientOptions = {
  baseUrl: string;
  scope: ReadonlyScope;
  csrfToken: string;
  /** Server-side test/client mode only; browsers use their HttpOnly cookie. */
  sessionToken?: string;
  fetchImpl?: typeof fetch;
};

export function createRichHttpClient(options: RichHttpClientOptions) {
  const base = new URL(options.baseUrl);
  if (!/^https?:$/.test(base.protocol) || base.username || base.password || base.pathname !== '/' || base.search || base.hash) throw new TypeError('baseUrl must be an HTTP origin');
  if (typeof window !== 'undefined' && base.origin !== window.location.origin) throw new TypeError('baseUrl must be same-origin');
  const scope = structuredClone(options.scope);
  const fetcher = options.fetchImpl ?? fetch;
  function url(path: string): URL {
    const value = new URL(path, base);
    value.searchParams.set('tenantId', scope.tenantId);
    value.searchParams.set('subjectType', scope.subject.type);
    value.searchParams.set('subjectId', scope.subject.id);
    return value;
  }
  function headers(write: boolean): Record<string, string> {
    return {
      ...(options.sessionToken ? {cookie:`tk_session=${encodeURIComponent(options.sessionToken)}`,origin:base.origin} : {}),
      ...(write ? {'content-type':'application/json','x-timeline-csrf':options.csrfToken} : {}),
    };
  }
  async function json(response: Response): Promise<unknown> {
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      throw new RichHttpError(response.status === 401 ? 'UNAUTHENTICATED' : 'FORBIDDEN', response.status);
    }
    if (!response.body) throw new Error('Empty response');
    const data = await bytes(response, 1024 * 1024);
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
    if (!response.ok) {
      const error = validateV2Error(parsed);
      throw new RichHttpError(error.ok ? error.value.code : 'UNAVAILABLE', response.status);
    }
    return parsed;
  }
  async function status(response: Response, submissionId: string): Promise<ReadonlySubmissionStatus> {
    const parsed = validateRichSubmissionStatus(await json(response));
    if (!parsed.ok) throw new Error('Invalid rich status');
    const result = parsed.value.status;
    if (result.status === 'committed' && (result.receipt.submissionId !== submissionId || !sameScope(scope, result.receipt.scope))) throw new Error('Mismatched rich receipt');
    return result;
  }
  return {
    async capabilities(): Promise<RichCapabilities> {
      const response = await fetcher(url('/api/v2/timeline/rich-capabilities'), {credentials:'include',headers:headers(false)});
      const parsed = validateRichCapabilities(await json(response));
      if (!parsed.ok || !sameScope(scope, parsed.value.scope)) throw new Error('Invalid rich capabilities');
      return parsed.value;
    },
    async submit(input: {submissionId:string; audience:Audience; body:RichBody}): Promise<ReadonlySubmissionStatus> {
      const parsed = validateRichSubmission({schemaVersion:2,scope,...input});
      if (!parsed.ok) throw new Error('Invalid rich submission');
      const response = await fetcher(new URL('/api/v2/timeline/rich-comments',base), {method:'POST',credentials:'include',headers:headers(true),body:JSON.stringify(parsed.value)});
      return status(response,input.submissionId);
    },
    async lookup(submissionId: string): Promise<ReadonlySubmissionStatus> {
      const response = await fetcher(url(`/api/v2/timeline/rich-submissions/${encodeURIComponent(submissionId)}`), {credentials:'include',headers:headers(false)});
      return status(response,submissionId);
    },
  };
}

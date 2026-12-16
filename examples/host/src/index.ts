import type { HistoryProvider } from '@timelinekit/core/controller/history';
/**
 * T3 reference persistent host — public entry.
 *
 * Straightforward use:
 *
 * ```ts
 * import { createReferenceTimelineHost } from './examples/host/src/index.ts';
 *
 * const host = createReferenceTimelineHost({ databasePath: '/var/lib/app/timeline.db' });
 * const session = host.createSession({
 *   viewer: { tenantId: 'tenant_a', viewerKey: 'user_1', actor: { kind: 'user', label: 'A' } },
 *   access: {
 *     scopes: [{
 *       subject: { type: 'incident', id: 'INC-1' },
 *       read: ['participants'],
 *       comment: ['participants'],
 *       viewResults: true,
 *     }],
 *   },
 * });
 *
 * const provider = session.provider; // or createProvider(host, session)
 * // const server = await createServer({ host, port: 0 });
 * host.close();
 * ```
 */

import type { CommentingTimelineProvider } from '@timelinekit/core/controller';

// @ts-ignore Node type stripping requires an explicit .ts specifier.
import { createHttpTimelineProvider } from './http-provider.ts';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
import { createReferenceHostServer } from './http.ts';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
import { createReferenceTimelineHost } from './host.ts';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
import type { HostSession, ReferenceTimelineHost, } from './types.ts';

// @ts-ignore Node type stripping requires an explicit .ts specifier.
export { createReferenceTimelineHost } from './host.ts';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
export { createReferenceHostServer } from './http.ts';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
export { createHttpTimelineProvider } from './http-provider.ts';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
export type { HttpTimelineProviderOptions } from './http-provider.ts';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
export { HOST_ERROR_CODES, HostError, messageForCode } from './errors.ts';

// @ts-ignore Node type stripping requires an explicit .ts specifier.
export type { DemoLoginOptions, DemoLoginUser, HostAccess, HostActivityContent, HostChangeView, HostDisplayValue, HostIngestResult, HostListInput, HostNotification, HostNotificationKind, HostNotificationQuery, HostRedactionMode, HostRedactionResult, HostScopeAccess, HostSession, HostSourceEventInput, HostStatusInput, HostSubmitInput, HostViewer, ReferenceHostFaults, ReferenceHostOptions, ReferenceHostServer, ReferenceHostServerFaults, ReferenceHostServerOptions, ReferenceTimelineHost, SubmissionPolicyInput, SubmissionPolicyRejection, } from './types.ts';

/** Alias used by hosts and examples: create an in-process provider for a session. */
export function createProvider(
  host: ReferenceTimelineHost,
  session: HostSession | string,
): CommentingTimelineProvider & HistoryProvider {
  return host.createProvider(session);
}

/** Alias for the HTTP adapter factory. */
export const createServer = createReferenceHostServer;

export { createHttpTimelineProvider as createHttpProvider };

/** Re-exported type-level provider option so consumers can annotate factories. */
export type { CommentingTimelineProvider };

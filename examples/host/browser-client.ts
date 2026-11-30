/**
 * Browser integration example for the reference host.
 *
 * Import only `src/http-provider.ts` (not `src/index.ts`, which contains the
 * Node server). The browser attaches the host-managed HttpOnly session cookie
 * through `credentials: 'include'`; the page supplies only the CSRF token.
 *
 * This file is illustrative and is not part of the SDK bundle.
 */

import { createTimeline } from '@timelinekit/element';
import type { Scope } from '@timelinekit/core';

// @ts-ignore Node type stripping requires an explicit .ts specifier.
import { createHttpTimelineProvider } from './src/http-provider.ts';

export type HostTimelineBootstrap = {
  scope: Scope;
  /** Host session view key; not a credential. */
  viewerKey: string;
  /** CSRF token delivered by the host login response or a same-origin page value. */
  csrfToken: string;
};

export function mountHostTimeline(
  container: HTMLElement,
  bootstrap: HostTimelineBootstrap,
): { destroy(): void } {
  const provider = createHttpTimelineProvider({
    baseUrl: location.origin,
    csrfToken: bootstrap.csrfToken,
    // sessionToken is intentionally omitted: the browser sends the HttpOnly
    // cookie with credentials:'include' and sets Origin itself.
  });

  return createTimeline(container, {
    provider,
    context: {
      scope: bootstrap.scope,
      viewerKey: bootstrap.viewerKey,
    },
    createSubmissionId: () => crypto.randomUUID(),
    locale: 'ja-JP',
    timeZone: 'Asia/Tokyo',
    theme: 'auto',
  });
}

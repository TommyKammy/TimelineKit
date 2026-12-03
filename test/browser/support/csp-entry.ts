/**
 * Strict-CSP browser fixture entry (issue #3).
 *
 * The spec serves an HTML page with
 * `Content-Security-Policy: default-src 'self'; frame-ancestors 'none'` that
 * loads only this same-origin module. Every import is static on purpose: a
 * variable dynamic `import()` would make Vite pull in its HMR client, whose
 * WebSocket is not what this fixture measures.
 *
 * It mounts one `createTimeline()` and two `<timeline-kit>` instances, records
 * every `securitypolicyviolation`, and exposes the result on `window.__csp`.
 */

import type { Scope, TimelineEntry, TimelinePage } from '@timelinekit/core';
import type { TimelineProvider } from '@timelinekit/core/controller';
import { createTimeline, type TimelineKitElement } from '@timelinekit/element';
import '../../../packages/element/src/define.js';

type CspFixture = {
  violations: string[];
  ready: boolean;
  remount(): void;
};

declare global {
  interface Window {
    __csp?: CspFixture;
  }
}

const violations: string[] = [];
document.addEventListener(
  'securitypolicyviolation',
  (event) => {
    violations.push(`${event.effectiveDirective} ${event.blockedURI}`);
  },
  true,
);

const scope: Scope = { tenantId: 'tenant_csp', subject: { type: 'task', id: 'TASK-CSP-1' } };

function entries(): TimelineEntry[] {
  return [
    {
      schemaVersion: 1,
      id: 'evt_csp_comment',
      scope,
      projectionVersion: 1,
      family: 'comment',
      eventType: 'comment.created',
      recordedAt: '2026-12-01T05:30:00.000Z',
      audience: 'participants',
      actor: { kind: 'user', id: 'user_a', label: 'User A' },
      summary: 'Comment added',
      source: { name: 'csp-fixture' },
      contentState: 'visible',
      content: { kind: 'comment', body: { format: 'plain', text: 'Styled under strict CSP.' } },
    },
    {
      schemaVersion: 1,
      id: 'evt_csp_activity',
      scope,
      projectionVersion: 1,
      family: 'activity',
      eventType: 'record.created',
      recordedAt: '2026-12-01T04:00:00.000Z',
      audience: 'participants',
      actor: { kind: 'system', label: 'System' },
      summary: 'Task created',
      source: { name: 'csp-fixture' },
      contentState: 'visible',
      content: { kind: 'activity' },
    },
  ];
}

function provider(): TimelineProvider {
  return {
    async list(): Promise<TimelinePage> {
      return {
        scope,
        viewId: 'view_csp',
        accessVersion: 'access_csp',
        entries: entries(),
        nextCursor: null,
        capabilities: { commentAudiences: ['participants'], maxCommentBytes: 4096 },
      };
    },
    async submitComment() {
      throw new Error('not used');
    },
    async getSubmissionStatus() {
      throw new Error('not used');
    },
  };
}

let serial = 0;
const nextId = (): string => `csp-submission-${(serial += 1)}`;

const functionalHost = document.createElement('div');
functionalHost.id = 'csp-functional';
document.body.append(functionalHost);
createTimeline(functionalHost, {
  provider: provider(),
  context: { scope, viewerKey: 'viewer-csp' },
  createSubmissionId: nextId,
  theme: 'light',
  timeZone: 'Asia/Tokyo',
});

function mountElement(id: string, theme: 'light' | 'dark'): TimelineKitElement {
  const element = document.createElement('timeline-kit');
  element.id = id;
  element.setAttribute('theme', theme);
  element.setAttribute('time-zone', 'Asia/Tokyo');
  element.provider = provider();
  element.context = { scope, viewerKey: 'viewer-csp' };
  element.createSubmissionId = nextId;
  document.body.append(element);
  return element;
}

const first = mountElement('csp-element-a', 'light');
mountElement('csp-element-b', 'dark');

window.__csp = {
  violations,
  ready: true,
  remount() {
    // Disconnect + reconnect: the old connection releases the shared sheet
    // and the new connection adopts it again.
    first.remove();
    document.body.append(first);
  },
};

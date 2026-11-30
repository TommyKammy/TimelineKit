/**
 * Bundle fixture A: pure core only.
 *
 * Uses the real runtime path a minimal host would use: validate one wire Entry
 * and derive its display projection. No type-only imports and no dead
 * `if (false)` branches; the exported function and its call retain the code.
 */

import {
  createTextPreview,
  toEntryDisplayView,
  validateTimelineEntry,
} from '@timelinekit/core';
import type { TimelineEntry } from '@timelinekit/core';

const entry: TimelineEntry = {
  schemaVersion: 1,
  id: 'evt_bundle_core_1',
  scope: {
    tenantId: 'tenant_bundle',
    subject: { type: 'incident', id: 'INC-BUNDLE-1' },
  },
  projectionVersion: 1,
  family: 'comment',
  eventType: 'comment.created',
  recordedAt: '2026-11-30T02:00:00.000Z',
  audience: 'participants',
  actor: { kind: 'user', id: 'user_bundle', label: 'Bundle User' },
  summary: 'Bundle core comment',
  source: { name: 'bundle-fixture' },
  contentState: 'visible',
  content: {
    kind: 'comment',
    body: {
      format: 'plain',
      text: 'A real comment body used by the core bundle fixture.',
    },
  },
};

export function renderCoreEntry(input: TimelineEntry): {
  id: string;
  text: string;
  preview: string;
} {
  const validated = validateTimelineEntry(input);
  if (!validated.ok) {
    throw new Error('bundle fixture entry must validate');
  }
  const view = toEntryDisplayView(validated.value);
  const preview = createTextPreview(view.text ?? '', 80);
  return { id: view.id, text: view.text ?? '', preview: preview.text };
}

(globalThis as Record<string, unknown>)['__TK_BUNDLE_CORE__'] =
  renderCoreEntry(entry);

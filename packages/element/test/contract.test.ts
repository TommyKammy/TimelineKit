import { describe, expect, it } from 'vitest';
import type { TimelineEntry, TimelinePage } from '@timelinekit/core';
import {
  TIMELINE_CSS_VARIABLES,
  TIMELINE_DOM_EVENTS,
  TIMELINE_ELEMENT_TAG,
  TIMELINE_PARTS,
  TIMELINE_SLOTS,
  TIMELINE_THEMES,
  type CreateTimelineOptions,
  type EntryRenderer,
  type EntryRendererRegistry,
  type TimelineDomEventDetailMap,
  type TimelineDomEventName,
} from '@timelinekit/element';

type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Expect<T extends true> = T;

export type EventNamesMatchDetailMap = Expect<
  Equal<keyof TimelineDomEventDetailMap, TimelineDomEventName>
>;

const sampleRenderer: EntryRenderer = {
  mount(_target, _entry, _context) {
    return { destroy() {} };
  },
};

const sampleRenderers: EntryRendererRegistry = {
  'host.custom.event': sampleRenderer,
};

const sampleOptions = {
  context: {
    scope: {
      tenantId: 'tenant_example',
      subject: { type: 'incident', id: 'INC-EXAMPLE-001' },
    },
    viewerKey: 'viewer_sample',
  },
  provider: {
    async list(): Promise<TimelinePage> {
      throw new Error('not called in G0 contract tests');
    },
  },
  createSubmissionId: () => 'submission_sample',
  locale: 'ja-JP',
  timeZone: 'Asia/Tokyo',
  theme: 'auto',
  readonly: false,
  renderers: sampleRenderers,
  onOpenEntry({ entryId }: { entryId: string }) {
    void entryId;
  },
} satisfies CreateTimelineOptions;

const sampleEntry = {
  schemaVersion: 1,
  id: 'evt_sample',
  scope: sampleOptions.context.scope,
  projectionVersion: 1,
  family: 'activity',
  eventType: 'record.created',
  recordedAt: '2026-11-30T01:00:00.000Z',
  audience: 'participants',
  actor: { kind: 'system', label: 'ホスト' },
  summary: 'レコードが登録されました',
  source: { name: 'itsm-host' },
  contentState: 'visible',
  content: { kind: 'activity' },
} satisfies TimelineEntry;

describe('element G0 constants', () => {
  it('freezes the element tag and presentation contract', () => {
    expect(TIMELINE_ELEMENT_TAG).toBe('timeline-kit');
    expect(TIMELINE_THEMES).toEqual(['light', 'dark', 'auto']);
    expect(TIMELINE_SLOTS).toEqual(['header-extra', 'empty-state', 'composer']);
    expect(TIMELINE_PARTS).toEqual([
      'root',
      'header',
      'status',
      'list',
      'entry',
      'comment',
      'activity',
      'composer',
      'submit-button',
      'pagination',
      'entry-actions',
      'entry-action',
      'content',
      'meta',
      'composer-text',
    ]);
    expect(TIMELINE_CSS_VARIABLES).toEqual([
      '--timeline-background',
      '--timeline-text',
      '--timeline-muted',
      '--timeline-border',
      '--timeline-accent',
      '--timeline-internal-background',
      '--timeline-font-family',
      '--timeline-radius',
      '--timeline-surface',
      '--timeline-on-accent',
      '--timeline-control-border',
      '--timeline-content-font-size',
      '--timeline-meta-font-size',
      '--timeline-composer-min-height',
    ]);
    expect(TIMELINE_DOM_EVENTS).toEqual([
      'timeline-ready',
      'timeline-state-change',
      'timeline-entry-open',
      'timeline-draft-state',
      'timeline-error',
    ]);
  });

  it('has no duplicate public names', () => {
    for (const names of [
      TIMELINE_THEMES,
      TIMELINE_SLOTS,
      TIMELINE_PARTS,
      TIMELINE_CSS_VARIABLES,
      TIMELINE_DOM_EVENTS,
    ]) {
      expect(new Set(names).size).toBe(names.length);
    }
  });

  it('keeps the functional options constructible', () => {
    expect(sampleOptions.provider).toBeDefined();
    expect(sampleOptions.renderers?.['host.custom.event']).toBe(sampleRenderer);
    expect(sampleEntry.contentState).toBe('visible');
  });
});

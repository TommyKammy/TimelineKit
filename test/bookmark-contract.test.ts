import { describe, expect, it, vi } from 'vitest';
import type { TimelineProvider } from '@timelinekit/core/controller';
import { bookmarkFeatures } from '@timelinekit/core/controller/bookmark';
import { bookmarkAction } from '@timelinekit/element/bookmark';
import { validateTimelinePage } from '@timelinekit/core';
import { readFileSync } from 'node:fs';

describe('optional bookmark contracts', () => {
  it('keeps legacy providers inert and separates resume from explicit write permission', () => {
    const unexpected = vi.fn(async () => { throw Error('capability probe'); });
    const provider: TimelineProvider = { list: unexpected };
    const store = { read: unexpected, update: unexpected };
    const off = { resume: false, save: false };
    const readOnly = { resume: true, save: false };
    expect(bookmarkFeatures(provider, store, true)).toEqual(off);
    provider.listAround = unexpected;
    expect(bookmarkFeatures(provider)).toEqual(off);
    expect(bookmarkFeatures(provider, store)).toEqual(readOnly);
    expect(bookmarkFeatures(provider, { read: unexpected }, true)).toEqual(readOnly);
    expect(bookmarkFeatures(provider, store, true)).toEqual({ resume: true, save: true });
    expect(unexpected).not.toHaveBeenCalled();
  });

  it('only offers a bookmark for visible participant comments', () => {
    const fixture = new URL('../packages/core/fixtures/pages/first-page.json', import.meta.url);
    const raw = JSON.parse(readFileSync(fixture, 'utf8'));
    const checked = validateTimelinePage(raw, { expectedScope: raw.scope });
    if (!checked.ok) throw Error('invalid fixture');
    const [first, change] = checked.value.entries;
    const save = vi.fn();
    expect(bookmarkAction(first!, 'Save', save)).toEqual({ id: 'bookmark', label: 'Save', onSelect: save });
    expect(bookmarkAction(change!, 'Save', save)).toBeNull();
    expect(bookmarkAction({ ...first!, audience: 'internal' }, 'Save', save)).toBeNull();
    for (const contentState of ['deleted', 'redacted'] as const) {
      const { content: _, ...base } = raw.entries[0];
      expect(bookmarkAction({ ...base, contentState }, 'Save', save)).toBeNull();
    }
    expect(save).not.toHaveBeenCalled();
  });
});

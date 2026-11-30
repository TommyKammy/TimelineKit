import { describe, expect, it } from 'vitest';
import {
  LIMITS,
  createTextPreview,
  toEntryDisplayView,
  validateTimelineEntry,
} from '@timelinekit/core';
import { makeEntry } from './t1-helpers.js';

describe('pure display projections', () => {
  it('bounds previews by code points without splitting surrogate pairs', () => {
    expect(createTextPreview('hello', 10)).toEqual({
      text: 'hello',
      truncated: false,
    });
    const emoji = '😀'.repeat(5);
    const preview = createTextPreview(emoji, 3);
    expect(preview.truncated).toBe(true);
    expect(Array.from(preview.text)).toEqual(['😀', '😀', '…']);
    expect(createTextPreview('abcdef', 3)).toEqual({
      text: 'ab…',
      truncated: true,
    });
    expect(createTextPreview('abcdef')).toEqual({
      text: 'abcdef',
      truncated: false,
    });
    expect(createTextPreview('a'.repeat(LIMITS.previewCharsMax + 1)).truncated).toBe(
      true,
    );
  });

  it('rejects invalid preview lengths', () => {
    expect(() => createTextPreview('x', 0)).toThrow(TypeError);
    expect(() => createTextPreview('x', LIMITS.previewCharsMax + 1)).toThrow(
      TypeError,
    );
    expect(() => createTextPreview('x', 1.5)).toThrow(TypeError);
  });

  it('projects a visible plain comment without touching HTML', () => {
    const entry = makeEntry('evt_html', {
      summary: '<b>summary</b>',
      actor: { kind: 'user', label: '<script>x</script>' },
      content: {
        kind: 'comment',
        body: { format: 'plain', text: '<img src=x onerror=alert(1)>' },
      },
    });
    const validated = validateTimelineEntry(entry);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const view = toEntryDisplayView(validated.value);
    expect(view.summary).toBe('<b>summary</b>');
    expect(view.actorLabel).toBe('<script>x</script>');
    expect(view.text).toBe('<img src=x onerror=alert(1)>');
    expect(Object.isFrozen(view)).toBe(true);
    expect(Object.isFrozen(view.changes)).toBe(true);
  });

  it('uses plainText for structured bodies and exposes change values distinctly', () => {
    const structured = makeEntry('evt_structured', {
      content: {
        kind: 'comment',
        body: {
          format: 'structured',
          codec: 'test.codec',
          formatVersion: 1,
          data: { ignored: 'for display' },
          plainText: 'display text',
        },
      },
    });
    const validatedStructured = validateTimelineEntry(structured);
    expect(validatedStructured.ok).toBe(true);
    if (!validatedStructured.ok) return;
    expect(toEntryDisplayView(validatedStructured.value).text).toBe(
      'display text',
    );

    const change = makeEntry('evt_change', {
      family: 'change',
      eventType: 'record.fieldsChanged',
      content: {
        kind: 'change',
        changes: [
          {
            fieldId: 'status',
            label: 'Status',
            before: { state: 'absent' },
            after: { state: 'value', value: null },
          },
          {
            fieldId: 'owner',
            label: 'Owner',
            before: { state: 'redacted' },
            after: { state: 'value', value: 'A' },
          },
        ],
      },
    });
    const validatedChange = validateTimelineEntry(change);
    expect(validatedChange.ok).toBe(true);
    if (!validatedChange.ok) return;
    const view = toEntryDisplayView(validatedChange.value);
    expect(view.text).toBeNull();
    expect(view.preview).toBeNull();
    expect(view.changes).toHaveLength(2);
    expect(view.changes[0]?.before.state).toBe('absent');
    expect(view.changes[0]?.after).toEqual({ state: 'value', value: null });
    expect(view.changes[1]?.before.state).toBe('redacted');
  });

  it('projects restricted rows without content and returns isolated copies', () => {
    const { content: _content, ...rest } = makeEntry('evt_redacted') as {
      content?: unknown;
    } & Record<string, unknown>;
    void _content;
    const restricted = {
      ...rest,
      contentState: 'deleted',
    } as never;
    const validated = validateTimelineEntry(restricted);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const view = toEntryDisplayView(validated.value);
    expect(view.contentState).toBe('deleted');
    expect(view.text).toBeNull();
    expect(view.changes).toEqual([]);
  });
});

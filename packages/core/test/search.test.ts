import { describe, expect, it } from 'vitest';
import { readFixture, createSchemaHarness } from './contract-helpers.js';
import {
  matchSearchText,
  normalizeSearchQuery,
  searchIndexTerms,
  validateSearchRequest,
  validateSearchResponse,
} from '../src/v2/search/index.js';

const fixture = (name: string) => readFixture(`search/${name}.json`);
function match(query: string, text: string) {
  const result = matchSearchText(query, text);
  if (!result.ok) throw Error('invalid search');
  return result.value;
}

describe('M6 search normalization and safe snippets', () => {
  it('normalizes NFKC, case and whitespace with bounded inputs', () => {
    const query = normalizeSearchQuery('  ＡＰＰＲＯＶＡＬ\t承認  ');
    expect(query.ok).toBe(true);
    if (query.ok) expect(query.value.normalized).toBe('approval 承認');
    expect(normalizeSearchQuery('あ').ok).toBe(false);
    expect(normalizeSearchQuery('承認 a'.repeat(30)).ok).toBe(false);
    expect(normalizeSearchQuery('㍿'.repeat(30)).ok).toBe(false);
    expect(normalizeSearchQuery('\ud800').ok).toBe(false);
  });
  it('uses AND across whitespace, JP substring and case-insensitive whole English words', () => {
    expect(
      match('承認 approval', '購買承認済\nAPPROVAL complete').matched,
    ).toBe(true);
    expect(match('承認 approval', '購買承認済 approvals').matched).toBe(false);
    expect(match('承認 approval', 'APPROVAL').matched).toBe(false);
    expect(match('approval', 'preapproval').matched).toBe(false);
    expect(match('approval', '承認approval!').matched).toBe(true);
  });
  it('treats accented Latin as part of the same complete word', () => {
    expect(match('café', 'CAFÉ').matched).toBe(true);
    expect(match('café', 'cafés').matched).toBe(false);
    expect(match('café', 'décafé').matched).toBe(false);
    expect(match('é', 'équipe').matched).toBe(false);
    const query = normalizeSearchQuery('CAFÉ'),
      index = searchIndexTerms('承認ＣＡＦÉ');
    expect(query.ok && index.ok).toBe(true);
    if (query.ok && index.ok)
      for (const word of query.value.words)
        expect(index.value.words).toContain(word);
  });
  it('keeps mixed script tokens contiguous and requires a complete Latin word', () => {
    expect(match('承認approval', '承認approval').matched).toBe(true);
    expect(match('承認approval', '承認 approvals').matched).toBe(false);
    expect(match('承認approval', '承認approvals').matched).toBe(false);
    expect(match('承認approval', '承認 approval').matched).toBe(false);
    expect(match('approval承認', 'preapproval承認').matched).toBe(false);
    expect(normalizeSearchQuery('日approval').ok).toBe(false);
  });
  it('keeps every matching query index term in the candidate index', () => {
    for (const [query, text] of [
      ['承認approval', '😀承認ＡＰＰＲＯＶＡＬ!'],
      ['ガラス', '窓はｶﾞﾗｽです'],
      ['approval', '新しい Approval'],
      ['café', 'CAFÉ'],
    ] as const) {
      const q = normalizeSearchQuery(query),
        i = searchIndexTerms(text);
      expect(q.ok && i.ok).toBe(true);
      if (!q.ok || !i.ok) continue;
      expect(match(query, text).matched).toBe(true);
      for (const gram of q.value.bigrams)
        expect(i.value.bigrams).toContain(gram);
      for (const word of q.value.words) expect(i.value.words).toContain(word);
    }
  });
  it('maps half-width composition, compatibility expansion and emoji to original code-point offsets', () => {
    expect(match('ガラ', '😀 ｶﾞﾗｽ').snippet).toEqual({
      text: '😀 ｶﾞﾗｽ',
      ranges: [{ start: 2, end: 5 }],
    });
    expect(match('ffi', '😀 ﬃ').snippet).toEqual({
      text: '😀 ﬃ',
      ranges: [{ start: 2, end: 3 }],
    });
    expect(match('approval', '😀 ＡＰＰＲＯＶＡＬ').snippet).toEqual({
      text: '😀 ＡＰＰＲＯＶＡＬ',
      ranges: [{ start: 2, end: 10 }],
    });
  });
  it('coalesces overlapping matches and retains markup only as plain text', () => {
    expect(match('承認 認済', '😀承認済').snippet).toEqual({
      text: '😀承認済',
      ranges: [{ start: 1, end: 4 }],
    });
    const snippet = match('alert', '<script>alert</script>').snippet;
    expect(snippet).toEqual({
      text: '<script>alert</script>',
      ranges: [{ start: 8, end: 13 }],
    });
  });
  it('falls back to unhighlighted text when lowercase is context-sensitive', () => {
    const snippet = match('ος', 'ΟΣ').snippet;
    expect(snippet).toEqual({ text: 'ΟΣ', ranges: [] });
  });
  it('validates result ranges and closed envelopes without leaking hidden metadata', () => {
    const request = fixture('valid-request'),
      response = fixture('valid-results');
    expect(validateSearchRequest(request).ok).toBe(true);
    expect(validateSearchResponse(response).ok).toBe(true);
    expect(validateSearchResponse(fixture('valid-restart')).ok).toBe(true);
    expect(validateSearchResponse(fixture('invalid-extra-count')).ok).toBe(
      false,
    );
    const item = response.results[0];
    expect(
      validateSearchResponse({
        ...response,
        results: [
          { ...item, snippet: { text: '😀a', ranges: [{ start: 0, end: 3 }] } },
        ],
      }).ok,
    ).toBe(false);
    expect(
      validateSearchResponse({
        ...response,
        results: [
          {
            ...item,
            snippet: {
              text: 'abcdef',
              ranges: [
                { start: 0, end: 3 },
                { start: 2, end: 4 },
              ],
            },
          },
        ],
      }).ok,
    ).toBe(false);
    expect(
      validateSearchResponse({ ...response, results: [item, item] }).ok,
    ).toBe(false);
    let called = false;
    const bad = {
      ...request,
      get query() {
        called = true;
        return 'safe';
      },
    };
    expect(validateSearchRequest(bad).ok).toBe(false);
    expect(called).toBe(false);
  });
  it('compiles the closed schema against positive and negative fixtures', () => {
    const schema = createSchemaHarness().validators.search;
    for (const name of [
      'valid-request',
      'valid-results',
      'valid-restart',
      'valid-unavailable',
    ])
      expect(schema(fixture(name)), JSON.stringify(schema.errors)).toBe(true);
    for (const name of [
      'invalid-extra-count',
      'invalid-long-query',
      'invalid-extra-status',
    ])
      expect(schema(fixture(name))).toBe(false);
  });
});

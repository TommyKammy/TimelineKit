import { describe, expect, it } from 'vitest';
import { createSchemaHarness, readFixture } from './contract-helpers.js';
import {
  normalizeRichData,
  readRichDisplay,
  richFingerprintInput,
  validateRichBody,
  validateRichCapabilities,
  validateRichLookup,
  validateRichSubmission,
  validateRichSubmissionStatus,
} from '../src/v2/rich/index.js';

const fixture = {
  body: readFixture('rich/body.json'),
  submission: readFixture('rich/submission.json'),
  lookup: readFixture('rich/lookup.json'),
  capabilities: readFixture('rich/capabilities.json'),
  pending: readFixture('rich/pending.json'),
};
const { validators } = createSchemaHarness();

describe('M2 rich contract', () => {
  it.each(['invalid-format', 'invalid-unsafe-link', 'invalid-unexpected-field'])(
    'rejects fixture %s in schema and runtime',
    (name) => {
      const value = readFixture(`rich/${name}.json`);
      expect(validators.rich(value)).toBe(false);
      expect(validateRichBody(value).ok).toBe(false);
    },
  );
  it('validates matching positive fixtures and strict schema', () => {
    for (const value of Object.values(fixture))
      expect(validators.rich(value)).toBe(true);
    expect(validateRichBody(fixture.body).ok).toBe(true);
    expect(validateRichSubmission(fixture.submission).ok).toBe(true);
    expect(validateRichLookup(fixture.lookup).ok).toBe(true);
    expect(validateRichCapabilities(fixture.capabilities).ok).toBe(true);
    expect(validateRichSubmissionStatus(fixture.pending).ok).toBe(true);
  });
  it('normalizes mark order, URL and plain text without retaining mutable input', () => {
    const input = structuredClone(fixture.body.data);
    input.blocks[0].children[0].marks = [
      { type: 'link', href: 'https://EXAMPLE.com:443' },
      { type: 'bold' },
    ];
    const output = normalizeRichData(input);
    expect(output.ok).toBe(true);
    if (!output.ok) return;
    expect(output.value).toEqual(fixture.body);
    expect(Object.isFrozen(output.value.data.blocks)).toBe(true);
    input.blocks[0].children[0].text = 'changed';
    expect(output.value.plainText).toBe('Hello\n世界\nItem');
    expect(validateRichBody({ ...fixture.body, data: input }).ok).toBe(false);
  });
  it('rejects malformed links, duplicate marks, fabricated plain text and unsupported nodes', () => {
    for (const href of [
      'javascript:alert(1)',
      'https://user:pass@example.com/',
      'https://@example.com/',
      'https://example.com\\evil',
      'https://example.com/%0a',
      'https://example.com/%zz',
    ]) {
      const data = {
        blocks: [
          {
            type: 'paragraph',
            children: [
              { type: 'text', text: 'x', marks: [{ type: 'link', href }] },
            ],
          },
        ],
      };
      expect(normalizeRichData(data).ok, href).toBe(false);
    }
    const dup = {
      blocks: [
        {
          type: 'paragraph',
          children: [
            {
              type: 'text',
              text: 'x',
              marks: [{ type: 'bold' }, { type: 'bold' }],
            },
          ],
        },
      ],
    };
    expect(normalizeRichData(dup).ok).toBe(false);
    expect(validateRichBody({ ...fixture.body, plainText: 'forged' }).ok).toBe(
      false,
    );
    expect(
      normalizeRichData({ blocks: [{ type: 'html', html: '<b>x</b>' }] }).ok,
    ).toBe(false);
  });
  it('bounds structure and UTF-8 data, and refuses unsafe accessors', () => {
    const paragraph = (text: string) => ({
      blocks: [
        { type: 'paragraph', children: [{ type: 'text', text, marks: [] }] },
      ],
    });
    expect(normalizeRichData(paragraph('あ'.repeat(5462))).ok).toBe(false);
    expect(normalizeRichData(paragraph('a'.repeat(16384))).ok).toBe(true);
    const large = {
      blocks: [
        {
          type: 'paragraph',
          children: Array.from({ length: 2000 }, () => ({
            type: 'text',
            text: 'a',
            marks: [],
          })),
        },
      ],
    };
    expect(normalizeRichData(large).ok).toBe(false);
    let called = false;
    const unsafe = {
      get blocks() {
        called = true;
        return [];
      },
    };
    expect(normalizeRichData(unsafe).ok).toBe(false);
    expect(called).toBe(false);
  });
  it('treats unknown codec/version as plain only and rejects corrupt known data', () => {
    expect(readRichDisplay({ ...fixture.body, codec: 'future.codec' })).toEqual(
      { ok: true, value: { mode: 'plain', plainText: 'Hello\n世界\nItem' } },
    );
    expect(readRichDisplay({ ...fixture.body, formatVersion: 2 })).toEqual({
      ok: true,
      value: { mode: 'plain', plainText: 'Hello\n世界\nItem' },
    });
    expect(readRichDisplay({ ...fixture.body, plainText: 'forged' }).ok).toBe(
      false,
    );
  });
  it('keeps submission identity out of the canonical fingerprint input', () => {
    const a = richFingerprintInput(fixture.submission);
    const b = richFingerprintInput({
      ...fixture.submission,
      submissionId: 'different',
    });
    expect(a.ok).toBe(true);
    expect(a).toEqual(b);
    expect(
      richFingerprintInput({ ...fixture.submission, audience: 'internal' }),
    ).not.toEqual(a);
    expect(
      validateRichSubmission({ ...fixture.submission, principal: 'spoof' }).ok,
    ).toBe(false);
  });
  it('separates capability access and validates closed status payloads', () => {
    const caps = structuredClone(fixture.capabilities);
    caps.audiences[0].writable = [];
    expect(validateRichCapabilities(caps).ok).toBe(true);
    caps.audiences.push(caps.audiences[0]);
    expect(validateRichCapabilities(caps).ok).toBe(false);
    expect(
      validateRichSubmissionStatus({
        schemaVersion: 2,
        status: { status: 'pending', unexpected: true },
      }).ok,
    ).toBe(false);
  });
});

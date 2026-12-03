import { describe, expect, it } from 'vitest';
import {
  createSchemaHarness,
  readFixture,
  readJson,
  type JsonObject,
} from './contract-helpers.js';
import {
  editFingerprintInput,
  validateEditCommand,
  validateEditProjection,
} from '../src/v2/edits/index.js';

const read = (name: string): JsonObject => readFixture(`edits/${name}.json`);
const edit = read('edit');
const del = read('delete');
const visible = read('visible');
const restricted = read('restricted');
const unknown = read('unknown');
const schema = createSchemaHarness().validators.edits;

describe('M4 edit command and projection', () => {
  it.each([
    ['edit', edit],
    ['delete', del],
    ['visible', visible],
    ['restricted', restricted],
    ['unknown', unknown],
  ])('accepts %s in strict schema and runtime', (name, value) => {
    expect(schema(value), JSON.stringify(schema.errors)).toBe(true);
    expect(
      (name === 'edit' || name === 'delete'
        ? validateEditCommand(value)
        : validateEditProjection(value)
      ).ok,
    ).toBe(true);
  });
  it('checks an optional projection version on visible and restricted readbacks', () => {
    for (const value of [visible, restricted]) {
      for (const [projectionVersion, valid] of [[3, true], [0, false], [1.5, false], ["2", false]] as const) {
        const projection = { ...value, projectionVersion };
        expect(schema(projection)).toBe(valid);
        expect(validateEditProjection(projection).ok).toBe(valid);
      }
    }
  });
  it('rejects extra principal, unsupported formats, forged fallback and restricted content', () => {
    const bad = read('invalid-extra');
    expect(schema(bad)).toBe(false);
    expect(validateEditCommand(bad).ok).toBe(false);
    expect(
      validateEditProjection({
        ...restricted,
        body: { format: 'plain', text: 'secret' },
      }).ok,
    ).toBe(false);
    expect(
      validateEditProjection({
        ...unknown,
        capabilities: {
          edit: true,
          delete: true,
          requiresDeleteReason: false,
          editableFormats: [{ format: 'plain' }],
        },
      }).ok,
    ).toBe(false);
    expect(
      validateEditProjection({
        ...unknown,
        body: { ...unknown.body, unknown: 'leak' },
      }).ok,
    ).toBe(false);
    expect(
      validateEditProjection({
        ...visible,
        capabilities: {
          edit: true,
          delete: true,
          requiresDeleteReason: false,
          editableFormats: [],
        },
      }).ok,
    ).toBe(false);
  });
  it('requires a valid UTC edited timestamp or null', () => {
    expect(
      validateEditProjection({
        ...visible,
        editedAt: '2026-12-03T12:34:56.123Z',
      }).ok,
    ).toBe(true);
    expect(
      validateEditProjection({ ...visible, editedAt: '2026-02-30T12:34:56Z' })
        .ok,
    ).toBe(false);
    expect(
      validateEditProjection({
        ...visible,
        editedAt: '2026-12-03T12:34:56+09:00',
      }).ok,
    ).toBe(false);
  });
  it('only requires a deletion reason when deletion is allowed', () => {
    expect(
      validateEditProjection({
        ...visible,
        capabilities: { ...visible.capabilities, requiresDeleteReason: true },
      }).ok,
    ).toBe(true);
    const denied = {
      ...visible,
      capabilities: {
        edit: false,
        delete: false,
        requiresDeleteReason: true,
        editableFormats: [],
      },
    };
    expect(validateEditProjection(denied).ok).toBe(false);
    expect(schema(denied)).toBe(false);
  });
  it('checks ordered mentions against code-point text and binds immutable audience', () => {
    const changed = {
      ...edit,
      mentions: [{ ...edit.mentions[0], start: 3, end: 6 }],
    };
    expect(validateEditCommand(changed).ok).toBe(false);
    const original = editFingerprintInput(edit);
    expect(original.ok).toBe(true);
    expect(editFingerprintInput({ ...edit, operationId: 'other' })).toEqual(
      original,
    );
    expect(
      editFingerprintInput({ ...edit, audience: 'participants' }),
    ).not.toEqual(original);
    expect(
      editFingerprintInput({ ...edit, expectedWriteRevision: 'w2' }),
    ).not.toEqual(original);
  });
  it('accepts the known rich format and safely displays empty unknown content', () => {
    const rich = readJson('../fixtures/rich/body.json');
    expect(validateEditCommand({ ...edit, body: rich, mentions: [] }).ok).toBe(
      true,
    );
    const projection = {
      ...visible,
      body: rich,
      mentions: [],
      capabilities: {
        edit: true,
        delete: true,
        requiresDeleteReason: false,
        editableFormats: [
          {
            format: 'structured',
            codec: 'timelinekit.richtext',
            formatVersion: 1,
          },
        ],
      },
    };
    expect(validateEditProjection(projection).ok).toBe(true);
    expect(
      validateEditProjection({
        ...projection,
        capabilities: {
          edit: true,
          delete: true,
          requiresDeleteReason: false,
          editableFormats: [{ format: 'plain' }],
        },
      }).ok,
    ).toBe(false);
    expect(
      validateEditProjection({
        ...unknown,
        body: { ...unknown.body, plainText: '' },
        attachments: [],
        mentions: [],
      }).ok,
    ).toBe(true);
  });
  it('enforces distinct refs and aggregate limits across existing and new uploads', () => {
    expect(
      validateEditCommand({
        ...edit,
        attachments: [edit.attachments[0], edit.attachments[0]],
      }).ok,
    ).toBe(false);
    const mixed = Array.from({ length: 5 }, (_, i) => ({
      ...edit.attachments[0],
      attachmentId: `a${i}`,
      size: 5 * 1024 * 1024 + 1,
    }));
    expect(validateEditCommand({ ...edit, attachments: mixed }).ok).toBe(false);
    expect(
      validateEditCommand({
        ...edit,
        body: { format: 'plain', text: '' },
        mentions: [],
        attachments: [edit.attachments[0]],
      }).ok,
    ).toBe(true);
    expect(
      validateEditCommand({
        ...edit,
        body: { format: 'plain', text: '' },
        mentions: [],
        attachments: [],
      }).ok,
    ).toBe(false);
  });
  it('returns frozen snapshots and never executes getter payloads', () => {
    let called = false;
    const input = {
      ...edit,
      get body() {
        called = true;
        return edit.body;
      },
    };
    expect(validateEditCommand(input).ok).toBe(false);
    expect(called).toBe(false);
    const output = validateEditCommand(edit);
    expect(output.ok).toBe(true);
    if (output.ok) expect(Object.isFrozen(output.value)).toBe(true);
  });
});

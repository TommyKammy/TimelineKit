import { describe, expect, it } from 'vitest';
import { createSchemaHarness, readFixture } from './contract-helpers.js';
import {
  attachmentFingerprintInput,
  validateAttachmentProjection,
  validateAttachmentSubmission,
  validateDownloadRequest,
  validateMentionCandidateRequest,
  validateMentionCandidateResponse,
  validateUploadCreate,
  validateUploadRequest,
  validateUploadState,
} from '../src/v2/attachments/index.js';

const fixtures = {
  create: readFixture('attachments/valid-create.json'),
  request: readFixture('attachments/valid-request.json'),
  awaiting: readFixture('attachments/valid-awaiting.json'),
  scanning: readFixture('attachments/valid-scanning.json'),
  ready: readFixture('attachments/valid-ready.json'),
  download: readFixture('attachments/valid-download.json'),
  candidateRequest: readFixture('attachments/valid-candidate-request.json'),
  candidateResponse: readFixture('attachments/valid-candidate-response.json'),
  submission: readFixture('attachments/valid-submission.json'),
  attachmentOnly: readFixture('attachments/valid-attachment-only.json'),
  projection: readFixture('attachments/valid-projection.json'),
};
const schema = createSchemaHarness().validators.attachments;

describe('M3 attachment and mention contracts', () => {
  it('accepts positive shapes in schema and runtime', () => {
    for (const value of Object.values(fixtures))
      expect(schema(value), JSON.stringify(schema.errors)).toBe(true);
    expect(validateUploadCreate(fixtures.create).ok).toBe(true);
    expect(validateUploadRequest(fixtures.request).ok).toBe(true);
    for (const state of [fixtures.awaiting, fixtures.scanning, fixtures.ready])
      expect(validateUploadState(state).ok).toBe(true);
    expect(validateDownloadRequest(fixtures.download).ok).toBe(true);
    expect(validateMentionCandidateRequest(fixtures.candidateRequest).ok).toBe(
      true,
    );
    expect(
      validateMentionCandidateResponse(fixtures.candidateResponse).ok,
    ).toBe(true);
    expect(validateAttachmentSubmission(fixtures.submission).ok).toBe(true);
    expect(validateAttachmentSubmission(fixtures.attachmentOnly).ok).toBe(true);
    expect(validateAttachmentProjection(fixtures.projection).ok).toBe(true);
  });
  it('rejects forbidden MIME, oversize and inline URLs in schema and runtime', () => {
    for (const name of ['executable', 'oversize', 'url-in-body']) {
      const value = readFixture(`attachments/invalid-${name}.json`);
      expect(schema(value)).toBe(false);
      expect(
        (name === 'url-in-body'
          ? validateAttachmentSubmission(value)
          : validateUploadCreate(value)
        ).ok,
      ).toBe(false);
    }
  });
  it('bounds count, per-file bytes and total, rejecting duplicate upload ids', () => {
    const file = fixtures.submission.attachments[0];
    const make = (count: number, size: number) =>
      Array.from({ length: count }, (_, i) => ({
        ...file,
        uploadId: `id-${i}`,
        size,
      }));
    expect(
      validateAttachmentSubmission({
        ...fixtures.submission,
        attachments: make(5, 5 * 1024 * 1024),
      }).ok,
    ).toBe(true);
    expect(
      validateAttachmentSubmission({
        ...fixtures.submission,
        attachments: make(5, 5 * 1024 * 1024 + 1),
      }).ok,
    ).toBe(false);
    expect(
      validateAttachmentSubmission({
        ...fixtures.submission,
        attachments: make(6, 1),
      }).ok,
    ).toBe(false);
    expect(
      validateAttachmentSubmission({
        ...fixtures.submission,
        attachments: [file, file],
      }).ok,
    ).toBe(false);
    expect(
      validateAttachmentSubmission({
        ...fixtures.attachmentOnly,
        attachments: [],
      }).ok,
    ).toBe(false);
  });
  it('binds mention spans to Unicode code points and the exact immutable label', () => {
    const mention = fixtures.submission.mentions[0];
    expect(
      validateAttachmentSubmission({
        ...fixtures.submission,
        mentions: [{ ...mention, start: 3, end: 6 }],
      }).ok,
    ).toBe(false);
    expect(
      validateAttachmentSubmission({
        ...fixtures.submission,
        mentions: [{ ...mention, label: '別名' }],
      }).ok,
    ).toBe(false);
    expect(
      validateAttachmentSubmission({
        ...fixtures.submission,
        mentions: [mention, mention],
      }).ok,
    ).toBe(false);
    expect(
      validateAttachmentProjection({
        ...fixtures.projection,
        body: { format: 'plain', text: 'changed' },
      }).ok,
    ).toBe(false);
  });
  it('allows same-name candidates with distinct IDs, and enforces current-context shape', () => {
    const value = fixtures.candidateResponse;
    expect(validateMentionCandidateResponse(value).ok).toBe(true);
    expect(
      validateMentionCandidateResponse({
        ...value,
        candidates: [value.candidates[0], value.candidates[0]],
      }).ok,
    ).toBe(false);
    expect(
      validateMentionCandidateResponse({ ...value, accessVersion: '' }).ok,
    ).toBe(false);
    expect(
      validateMentionCandidateResponse({
        ...value,
        candidates: Array.from({ length: 21 }, (_, i) => ({
          userId: `u${i}`,
          label: 'X',
        })),
      }).ok,
    ).toBe(false);
  });
  it('fingerprints scope, audience, attachment metadata and mention identity independently of submission ID', () => {
    const value = fixtures.submission;
    const original = attachmentFingerprintInput(value);
    expect(original.ok).toBe(true);
    expect(
      attachmentFingerprintInput({ ...value, submissionId: 'another' }),
    ).toEqual(original);
    expect(
      attachmentFingerprintInput({ ...value, audience: 'participants' }),
    ).not.toEqual(original);
    expect(
      attachmentFingerprintInput({
        ...value,
        attachments: [{ ...value.attachments[0], size: 101 }],
      }),
    ).not.toEqual(original);
    expect(
      attachmentFingerprintInput({
        ...value,
        mentions: [{ ...value.mentions[0], userId: 'another' }],
      }),
    ).not.toEqual(original);
  });
  it('rejects getters and does not treat upload IDs as authorization', () => {
    let called = false;
    const input = {
      ...fixtures.create,
      get file() {
        called = true;
        return fixtures.create.file;
      },
    };
    expect(validateUploadCreate(input).ok).toBe(false);
    expect(called).toBe(false);
    expect(
      validateDownloadRequest({ ...fixtures.download, token: 'untrusted' }).ok,
    ).toBe(false);
  });
});

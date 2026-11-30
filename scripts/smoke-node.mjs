#!/usr/bin/env node
/**
 * T1 Node smoke test.
 *
 * Imports the built ESM entry points (not the TypeScript sources), validates a
 * G0 fixture, runs one headless read through the controller, and confirms that
 * the pure/controller path needs no DOM globals. Run after `pnpm build`.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createTextPreview,
  toEntryDisplayView,
  validateTimelineEntry,
  validateTimelinePage,
} from '../packages/core/dist/index.js';
import { createTimelineController } from '../packages/core/dist/controller/index.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const fixture = (relativePath) =>
  JSON.parse(readFileSync(new URL(relativePath, `file://${root}/`), 'utf8'));

const entryFixture = fixture('packages/core/fixtures/entries/comment-participants.json');
const pageFixture = fixture('packages/core/fixtures/pages/first-page.json');

assert.equal(validateTimelineEntry(entryFixture).ok, true);
const validatedPage = validateTimelinePage(pageFixture);
assert.equal(validatedPage.ok, true);

const view = toEntryDisplayView(entryFixture);
assert.equal(view.id, entryFixture.id);
assert.equal(view.text, entryFixture.content.body.text);
assert.equal(createTextPreview('abcdef', 3).text, 'ab…');

const requests = [];
const controller = createTimelineController({
  provider: {
    async list(request) {
      requests.push(request);
      return pageFixture;
    },
  },
  context: {
    scope: pageFixture.scope,
    viewerKey: 'node-smoke-viewer',
  },
  createSubmissionId: () => 'node-smoke-submission',
});

assert.equal(controller.getState().phase, 'idle');
await controller.refresh();
const state = controller.getState();
assert.equal(state.phase, 'ready');
assert.equal(state.entries.length, pageFixture.entries.length);
assert.ok(Object.isFrozen(state.entries));
assert.equal(requests.length, 1);
assert.equal(requests[0].limit, 50);
assert.equal(requests[0].scope.subject.id, pageFixture.scope.subject.id);

controller.destroy();
assert.equal(controller.getState().phase, 'destroyed');
assert.equal(typeof globalThis.window, 'undefined');
assert.equal(typeof globalThis.document, 'undefined');

console.log('node smoke passed: pure validators/display + headless controller');

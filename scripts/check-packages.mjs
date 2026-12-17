#!/usr/bin/env node
/**
 * Post-build package boundary check (G0/T1/T2).
 *
 * Verifies that every public export target exists, ships a declaration file,
 * and that no package declares an external runtime dependency. `@timelinekit/core`
 * is imported in Node and its frozen constants are checked. The browser-only
 * element entry is checked statically here and exercised by `pnpm test:browser`.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const packagesDir = path.join(root, 'packages');

const rootPackageJson = JSON.parse(
  readFileSync(path.join(root, 'package.json'), 'utf8'),
);
assert.equal(rootPackageJson.license, 'MIT', 'root package: license must be MIT');
const rootLicense = readFileSync(path.join(root, 'LICENSE'));
assert.ok(rootLicense.length > 0, 'root LICENSE must not be empty');

const EXPECTED_RUNTIME_EXPORTS = {
  '@timelinekit/core': {
    '.': [
      'ACTOR_KINDS',
      'AUDIENCES',
      'BODY_FORMATS',
      'CONTENT_KINDS',
      'CONTENT_STATES',
      'DISPLAY_VALUE_STATES',
      'ENTRY_FAMILIES',
      'LIMITS',
      'SUBMISSION_PROJECTIONS',
      'SUBMISSION_STATUSES',
      'SUPPORTED_SCHEMA_VERSION',
      'VALIDATION_ISSUE_CODES',
      'createTextPreview',
      'toEntryDisplayView',
      'validateSubmissionStatus',
      'validateTimelineEntry',
      'validateTimelinePage',
    ],
    './controller': [
      'CONTROLLER_CONTRACT_VIOLATIONS',
      'CONTROLLER_UNSUPPORTED_CODES',
      'PROVIDER_ERROR_CODES',
      'SUBMISSION_PHASES',
      'TERMINAL_SUBMISSION_PHASES',
      'TIMELINE_LOAD_PHASES',
      'TimelineSubmissionUnavailableError',
      'createTimelineController',
      'accessErrorCode',
      'createEntryNavigation',
      'resolveEntryUrl',
    ],
    './controller/bookmark': ['bookmarkFeatures', 'readBookmark'],
    './controller/history': ['historyFeatures'],
    './controller/activity-summary': ['readActivitySummary'],
    './v2': [
      'validateV2Error',
      'validateV2OperationCommand',
      'validateV2OperationLookup',
      'validateV2OperationResult',
      'validateV2Page',
    ],
    './v2/rich': [
      'RICH_CODEC',
      'RICH_FORMAT_VERSION',
      'normalizeRichData',
      'readRichDisplay',
      'richFingerprintInput',
      'validateRichBody',
      'validateRichCapabilities',
      'validateRichLookup',
      'validateRichSubmission',
      'validateRichSubmissionStatus',
    ],
    './v2/attachments': [
      'ATTACHMENT_MIME_TYPES',
      'ATTACHMENT_POLICY',
      'attachmentFingerprintInput',
      'validateAttachmentProjection',
      'validateAttachmentSubmission',
      'validateDownloadRequest',
      'validateMentionCandidateRequest',
      'validateMentionCandidateResponse',
      'validateUploadCreate',
      'validateUploadCancelRequest',
      'validateUploadRequest',
      'validateUploadState',
      'validateUploadStateRequest',
    ],
    './v2/edits': [
      'editFingerprintInput',
      'validateEditCommand',
      'validateEditProjection',
    ],
    './v2/sync': [
      'applySyncFrame',
      'applySyncPage',
      'initializeSync',
      'validateSyncFrame',
      'validateSyncPage',
      'validateSyncSnapshot',
      'visibleSyncRows',
    ],
    './v2/search': [
      'matchSearchText',
      'normalizeSearchQuery',
      'searchIndexTerms',
      'validateSearchRequest',
      'validateSearchResponse',
    ],
    './v2/conversation': [
      'applyConversationFrame',
      'applyConversationPage',
      'conversationUsage',
      'initializeConversation',
      'reactionFingerprintInput',
      'readFingerprintInput',
      'replyFingerprintInput',
      'validateConversationFrame',
      'validateConversationPage',
      'validateConversationSnapshot',
      'validateMarkReadCommand',
      'validateMarkReadLookup',
      'validateMarkReadResult',
      'validateReactionCommand',
      'validateReactionLookup',
      'validateReactionResult',
      'validateReadMarkerRequest',
      'validateReadMarkerResponse',
      'validateReplyLookup',
      'validateReplyResult',
      'validateReplySubmission',
      'visibleConversation',
    ],
  },
  '@timelinekit/element': {
    '.': [
      'TIMELINE_CSS_VARIABLES',
      'TIMELINE_DOM_EVENTS',
      'TIMELINE_ELEMENT_TAG',
      'TIMELINE_PARTS',
      'TIMELINE_SLOTS',
      'TIMELINE_THEMES',
      'createTimeline',
    ],
    './define': [],
    './navigation': ['bindHostNavigation', 'captureEntryFocus'],
    './bookmark': ['bookmarkAction', 'mountBookmarkControls'],
    './history': ['mountHistoryPeriods', 'mountActivitySummary'],
    './locales/ja': ['ja'],
  },
};

/**
 * `@timelinekit/element` is a browser entry. Node import is not part of its
 * guarantee (T2), so its runtime export set is checked statically from the
 * build output; the browser suite (`pnpm test:browser`) exercises the runtime.
 */
const BROWSER_ONLY_PACKAGES = new Set(['@timelinekit/element']);

function staticValueExports(jsPath, seen = new Set()) {
  const resolved = path.resolve(jsPath);
  if (seen.has(resolved)) {
    return new Set();
  }
  seen.add(resolved);
  const source = readFileSync(resolved, 'utf8');
  const names = new Set();
  for (const match of source.matchAll(
    /\bexport\s+(?:async\s+)?(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g,
  )) {
    names.add(match[1]);
  }
  for (const match of source.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
    for (const part of match[1].split(',')) {
      const cleaned = part.trim();
      if (!cleaned) {
        continue;
      }
      const [local, exported] = cleaned.split(/\s+as\s+/);
      names.add((exported ?? local).trim());
    }
  }
  for (const match of source.matchAll(
    /\bexport\s*\*\s*from\s*['"](\.[^'"]+)['"]/g,
  )) {
    const target = path.resolve(path.dirname(resolved), match[1]);
    for (const name of staticValueExports(target, seen)) {
      names.add(name);
    }
  }
  return names;
}

const packageDirs = readdirSync(packagesDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => path.join(packagesDir, entry.name))
  .filter((dir) => existsSync(path.join(dir, 'package.json')));

assert.ok(packageDirs.length > 0, 'no workspace packages found');

for (const packageDir of packageDirs) {
  const packageJsonPath = path.join(packageDir, 'package.json');
  const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
  const name = packageJson.name;
  const label = `${name} (${path.relative(root, packageDir)})`;

  assert.equal(packageJson.license, 'MIT', `${label}: license must be MIT`);
  const packageLicensePath = path.join(packageDir, 'LICENSE');
  assert.ok(existsSync(packageLicensePath), `${label}: LICENSE is missing`);
  assert.ok(
    readFileSync(packageLicensePath).equals(rootLicense),
    `${label}: LICENSE must be byte-identical to root LICENSE`,
  );

  assert.equal(packageJson.type, 'module', `${label}: package must be ESM`);

  const externalRuntimeDependencies = Object.keys(
    packageJson.dependencies ?? {},
  ).filter((dependency) => !dependency.startsWith('@timelinekit/'));
  assert.deepEqual(
    externalRuntimeDependencies,
    [],
    `${label}: external runtime dependencies are not allowed`,
  );
  assert.deepEqual(
    packageJson.peerDependencies ?? {},
    {},
    `${label}: peer dependencies are not expected at G0`,
  );
  assert.deepEqual(
    packageJson.optionalDependencies ?? {},
    {},
    `${label}: optional dependencies are not expected at G0`,
  );

  const expectedSubpaths = EXPECTED_RUNTIME_EXPORTS[name];
  assert.ok(expectedSubpaths, `${label}: no expected export map entry`);

  for (const [subpath, target] of Object.entries(packageJson.exports ?? {})) {
    if (subpath === './package.json') {
      continue;
    }

    const importTarget = typeof target === 'string' ? target : target.import;
    const typesTarget = typeof target === 'string' ? undefined : target.types;
    assert.ok(
      importTarget,
      `${label} ${subpath}: missing import target in exports`,
    );

    const importPath = path.resolve(packageDir, importTarget);
    assert.ok(
      existsSync(importPath),
      `${label} ${subpath}: import target does not exist: ${importTarget}`,
    );

    if (importTarget.endsWith('.json')) {
      const schema = JSON.parse(readFileSync(importPath, 'utf8'));
      assert.equal(
        schema.$schema,
        'https://json-schema.org/draft/2020-12/schema',
        `${label} ${subpath}: not a 2020-12 JSON Schema`,
      );
      assert.ok(
        typeof schema.$id === 'string' &&
          schema.$id.startsWith('urn:timelinekit:schema:'),
        `${label} ${subpath}: missing stable schema $id`,
      );
      console.log(`ok ${label} ${subpath} -> ${importTarget}`);
      continue;
    }

    assert.ok(
      typesTarget,
      `${label} ${subpath}: missing types target in exports`,
    );
    const typesPath = path.resolve(packageDir, typesTarget);
    assert.ok(
      existsSync(typesPath),
      `${label} ${subpath}: declaration target does not exist: ${typesTarget}`,
    );
    assert.ok(
      readFileSync(typesPath, 'utf8').trim().length > 0,
      `${label} ${subpath}: declaration target is empty`,
    );

    const expectedExports = expectedSubpaths[subpath];
    assert.ok(
      expectedExports,
      `${label} ${subpath}: unexpected public subpath at G0`,
    );

    if (BROWSER_ONLY_PACKAGES.has(name)) {
      const actualExports = [...staticValueExports(importPath)].sort();
      assert.deepEqual(
        actualExports,
        [...expectedExports].sort(),
        `${label} ${subpath}: built export names differ from the contract (static check)`,
      );
      console.log(`ok ${label} ${subpath} -> ${importTarget} (static browser entry)`);
      continue;
    }

    const module = await import(pathToFileURL(importPath).href);
    const actualExports = Object.keys(module).sort();
    assert.deepEqual(
      actualExports,
      [...expectedExports].sort(),
      `${label} ${subpath}: runtime exports differ from the contract`,
    );

    for (const exportName of expectedExports) {
      const value = module[exportName];
      if (Array.isArray(value) || (value !== null && typeof value === 'object')) {
        assert.ok(
          Object.isFrozen(value),
          `${label} ${subpath}: ${exportName} must be frozen`,
        );
      }
    }

    console.log(`ok ${label} ${subpath} -> ${importTarget}`);
  }

  const declaredSubpaths = Object.keys(packageJson.exports ?? {});
  for (const expectedSubpath of Object.keys(expectedSubpaths)) {
    assert.ok(
      declaredSubpaths.includes(expectedSubpath),
      `${label}: missing export subpath ${expectedSubpath}`,
    );
  }
}

console.log('package boundary check passed');

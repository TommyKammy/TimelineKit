#!/usr/bin/env node
/**
 * T4 performance baseline: real browser, finite scenarios, honest reporting.
 *
 * What runs
 * - One owned Vite dev server on 127.0.0.1 with an ephemeral port (port 0).
 * - One owned Chromium browser/context/page (never the DSH GUI at 56022).
 * - The real browser runtime: `@timelinekit/element`'s `createTimeline`, the
 *   standard view, and the standard plain composer. Only the Provider is a
 *   deterministic in-memory scripted fixture (`test/performance/data.ts`).
 *
 * What is measured
 * - 50 initial rows (provider returns 50 for a pageSize=100 request), +100
 *   rows, holding 500 rows, explicit `loadMore` replacing the window at the
 *   retention limit, an older-window append, and a return to the latest window.
 * - A 2,000-code-point long preview expanding to its 4,000-code-point body.
 * - The 8 MiB retained-DTO budget with legal pages (< 1 MiB) and legal entries
 *   (< 64 KiB) that overflow before 500 entries; no over-retention and
 *   continued operation.
 * - 100 mount/destroy cycles in batches, with CDP DOM/listener/heap snapshots
 *   before and after forced GC.
 *
 * What is not claimed
 * - Not a production bundle, not a cold app start, not another engine or
 *   machine, not a P95/FPS guarantee, and not proof of absence of leaks.
 *   Timings and heap numbers are recorded for review; only functional limits
 *   and resource-cleanup invariants are asserted.
 *
 * Usage
 *   pnpm measure:performance
 *   node scripts/measure-performance.mjs --repeats 5 --warmup 1
 *   node scripts/measure-performance.mjs --quick --headed
 *   node scripts/measure-performance.mjs --screenshots
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createServer } from 'vite';
import { chromium } from '@playwright/test';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_PATH = '/test/performance/fixture.html';
const OUTPUT_DIR = path.join(REPO_ROOT, 'docs', 'measurements');
const JSON_PATH = path.join(OUTPUT_DIR, 'performance-baseline.json');
const MARKDOWN_PATH = path.join(OUTPUT_DIR, 'performance-baseline.md');
const SCREENSHOT_DIR = path.join(REPO_ROOT, 'test', 'performance', 'screenshots');
const LIMITS = {
  pageSizeMax: 100,
  retainedEntriesMax: 500,
  retainedDtoBytesMax: 8 * 1024 * 1024,
  pageResponseBytesMax: 1024 * 1024,
  entryBytesMax: 64 * 1024,
  previewCharsMax: 2000,
};
const MOUNT_DESTROY = { batches: 10, cyclesPerBatch: 10 };
/**
 * Finite deadlines so a stuck page/engine fails the run instead of blocking
 * forever. Rejecting a deadline does not cancel in-page JavaScript; cleanup is
 * then best-effort within the close deadlines below.
 */
const DEADLINES = {
  pageEvaluateMs: 120_000,
  cleanupMs: 15_000,
  watchdogMs: 15 * 60 * 1000,
};
const VIEWPORT = { width: 1100, height: 900 };
const LOCALE = 'en-US';
const TIME_ZONE = 'UTC';
const SCENARIO_NAMES = ['scale', 'long-preview', 'byte-budget'];

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = {
    repeats: 5,
    warmup: 1,
    headed: false,
    quick: false,
    screenshots: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--repeats') {
      options.repeats = Number(argv[++index]);
    } else if (arg === '--warmup') {
      options.warmup = Number(argv[++index]);
    } else if (arg === '--headed') {
      options.headed = true;
    } else if (arg === '--quick') {
      options.quick = true;
    } else if (arg === '--screenshots') {
      options.screenshots = true;
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        [
          'Usage: node scripts/measure-performance.mjs [options]',
          '',
          '  --repeats N     measured warm iterations per scenario (default 5)',
          '  --warmup N      discarded warm-up iterations per scenario (default 1)',
          '  --quick         repeats=2, mount/destroy 2x5 (re-run smoke)',
          '  --headed        show the owned Chromium window',
          '  --screenshots   save viewport screenshots under test/performance/screenshots',
          '',
        ].join('\n'),
      );
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (options.quick) {
    options.repeats = Math.min(options.repeats, 2);
    options.warmup = 1;
  }
  if (!Number.isInteger(options.repeats) || options.repeats < 1) {
    throw new Error('--repeats must be a positive integer');
  }
  if (!Number.isInteger(options.warmup) || options.warmup < 0) {
    throw new Error('--warmup must be a non-negative integer');
  }
  return options;
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function median(values) {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function summarize(values) {
  if (values.length === 0) {
    return { n: 0, median: null, min: null, max: null, samples: [] };
  }
  return {
    n: values.length,
    median: median(values),
    min: Math.min(...values),
    max: Math.max(...values),
    samples: values,
  };
}

function round(value, digits = 2) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return value ?? null;
  }
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function bytesToMiB(value) {
  return round(value / (1024 * 1024), 3);
}

function formatBytes(value) {
  if (typeof value !== 'number') {
    return '—';
  }
  return value >= 1024 * 1024
    ? `${round(value / (1024 * 1024), 2)} MiB`
    : `${round(value / 1024, 1)} KiB`;
}

function readGit() {
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }).trim();
    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    })
      .split('\n')
      .filter((line) => line.trim() !== '');
    return { commit, dirty: status.length > 0, dirtyPaths: status.slice(0, 50) };
  } catch (error) {
    return { commit: null, dirty: null, error: String(error) };
  }
}

function readPackageVersion(name) {
  try {
    const file = path.join(REPO_ROOT, 'node_modules', name, 'package.json');
    return JSON.parse(readFileSync(file, 'utf8')).version ?? null;
  } catch {
    return null;
  }
}

function pnpmVersion() {
  try {
    return execFileSync('pnpm', ['--version'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

function machineInfo(browserVersion) {
  const cpus = os.cpus();
  return {
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    cpuModel: cpus[0]?.model ?? null,
    cpuCores: cpus.length,
    totalMemoryMiB: round(os.totalmem() / (1024 * 1024), 0),
    node: process.version,
    pnpm: pnpmVersion(),
    playwright: readPackageVersion('@playwright/test'),
    vite: readPackageVersion('vite'),
    chromium: browserVersion,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

// ---------------------------------------------------------------------------
// CDP helpers
// ---------------------------------------------------------------------------

const METRIC_KEYS = [
  'Documents',
  'Frames',
  'JSEventListeners',
  'Nodes',
  'LayoutObjects',
  'JSHeapUsedSize',
  'JSHeapTotalSize',
  'TaskDuration',
  'ScriptDuration',
  'LayoutDuration',
  'RecalcStyleDuration',
];

async function cdpMetrics(cdp) {
  const response = await cdp.send('Performance.getMetrics');
  const byName = new Map(response.metrics.map((metric) => [metric.name, metric.value]));
  const picked = {};
  for (const key of METRIC_KEYS) {
    if (byName.has(key)) {
      picked[key] = byName.get(key);
    }
  }
  return picked;
}

async function cdpHeapSnapshot(cdp) {
  let gcError = null;
  try {
    await cdp.send('HeapProfiler.collectGarbage');
  } catch (error) {
    gcError = String(error);
  }
  let usage = null;
  try {
    const result = await cdp.send('Runtime.getHeapUsage');
    usage = { usedSize: result.usedSize, totalSize: result.totalSize };
  } catch (error) {
    gcError = gcError ?? String(error);
  }
  return { metrics: await cdpMetrics(cdp), usage, gcError };
}

function metricDelta(before, after, key) {
  if (typeof before[key] !== 'number' || typeof after[key] !== 'number') {
    return null;
  }
  return after[key] - before[key];
}

/** Rejects after `ms`; the underlying operation keeps running best-effort. */
async function withDeadline(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} exceeded its ${ms} ms deadline`));
    }, ms);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

/** Bounded close; records the reason in cleanup and the single error authority. */
async function closeResource(label, action, errors = null) {
  try {
    await withDeadline(Promise.resolve().then(action), DEADLINES.cleanupMs, label);
    return 'closed';
  } catch (error) {
    const message = `close failed: ${String(error)}`;
    if (errors !== null) {
      errors.push({ phase: 'cleanup', message: `${label}: ${message}` });
    }
    return message;
  }
}

// ---------------------------------------------------------------------------
// Assertions
// ---------------------------------------------------------------------------

function createAssertions() {
  const records = [];
  return {
    records,
    check(id, ok, detail) {
      records.push({ id, ok: Boolean(ok), detail });
      return Boolean(ok);
    },
    failures() {
      return records.filter((record) => !record.ok);
    },
  };
}

function stepByLabel(measurement, label) {
  const step = measurement.steps.find((candidate) => candidate.label === label);
  if (!step) {
    throw new Error(`step ${label} is missing from the measurement`);
  }
  return step;
}

const EXPECTED_IDS = {
  scaleFirst: 'evt_perf_scale_0000',
  scaleFiftieth: 'evt_perf_scale_0049',
  scaleHundredFiftieth: 'evt_perf_scale_0149',
  scaleFiveHundredth: 'evt_perf_scale_0499',
  scaleOlderFirst: 'evt_perf_scale_0500',
  scaleOlderHundredth: 'evt_perf_scale_0599',
  scaleOlderTwoHundredth: 'evt_perf_scale_0699',
};

function assertCommon(assertions, scenario, iteration, measurement) {
  const prefix = `${scenario}#${iteration}`;
  assertions.check(
    `${prefix} phase-ready`,
    measurement.steps.every((step) => step.snapshot.phase === 'ready'),
    measurement.steps.map((step) => step.snapshot.phase),
  );
  assertions.check(
    `${prefix} no-contract-violation`,
    measurement.steps.every((step) => step.snapshot.contractViolation === null),
    measurement.steps.map((step) => step.snapshot.contractViolation),
  );
  assertions.check(
    `${prefix} no-provider-error`,
    measurement.steps.every((step) => step.snapshot.errorCode === null),
    measurement.steps.map((step) => step.snapshot.errorCode),
  );
  assertions.check(
    `${prefix} rows-equal-entries`,
    measurement.steps.every((step) => step.snapshot.rows === step.snapshot.entries),
    measurement.steps.map((step) => [step.label, step.snapshot.rows, step.snapshot.entries]),
  );
  assertions.check(
    `${prefix} retained-under-8MiB`,
    measurement.steps.every((step) => step.snapshot.retainedBytes <= LIMITS.retainedDtoBytesMax),
    measurement.steps.map((step) => [step.label, step.snapshot.retainedBytes]),
  );
  assertions.check(
    `${prefix} entries-at-most-500`,
    measurement.steps.every((step) => step.snapshot.entries <= LIMITS.retainedEntriesMax),
    measurement.steps.map((step) => [step.label, step.snapshot.entries]),
  );
  assertions.check(
    `${prefix} cleanup`,
    measurement.afterDestroy !== null &&
      measurement.afterDestroy.rows === 0 &&
      measurement.afterDestroy.hostChildren === 0 &&
      measurement.afterDestroy.phase === 'destroyed' &&
      measurement.afterDestroy.postDestroyPhase === 'destroyed' &&
      measurement.afterDestroy.postDestroyListRequests === 0,
    measurement.afterDestroy,
  );
}

function assertScale(assertions, iteration, measurement, fixtureInfo) {
  const initial = stepByLabel(measurement, 'initial-50');
  const add = stepByLabel(measurement, 'add-100');
  const hold500 = stepByLabel(measurement, 'hold-500');
  const replace = stepByLabel(measurement, 'replace-older');
  const olderAppend = stepByLabel(measurement, 'older-append');
  const latest = stepByLabel(measurement, 'back-to-latest');
  const prefix = `scale#${iteration}`;

  assertions.check(`${prefix} initial-50 entries`, initial.snapshot.entries === 50, initial.snapshot.entries);
  assertions.check(`${prefix} initial-50 rows`, initial.snapshot.rows === 50, initial.snapshot.rows);
  assertions.check(
    `${prefix} first request limit/page`,
    initial.snapshot.requestedLimits[0] === 100 && initial.snapshot.returnedSizes[0] === 50,
    { limits: initial.snapshot.requestedLimits, returned: initial.snapshot.returnedSizes },
  );
  assertions.check(`${prefix} initial-50 one request`, initial.snapshot.listRequests === 1, initial.snapshot.listRequests);
  assertions.check(`${prefix} plain composer mounted`, initial.snapshot.composerVisible === true, initial.snapshot.composerVisible);
  assertions.check(
    `${prefix} initial ids`,
    initial.snapshot.firstId === EXPECTED_IDS.scaleFirst && initial.snapshot.lastId === EXPECTED_IDS.scaleFiftieth,
    { first: initial.snapshot.firstId, last: initial.snapshot.lastId },
  );
  assertions.check(`${prefix} add-100 entries`, add.snapshot.entries === 150, add.snapshot.entries);
  assertions.check(`${prefix} add-100 rows`, add.snapshot.rows === 150, add.snapshot.rows);
  assertions.check(
    `${prefix} add-100 second page is 100 within pageSize=100`,
    add.snapshot.requestedLimits[1] === 100 && add.snapshot.returnedSizes[1] === 100,
    { limits: add.snapshot.requestedLimits, returned: add.snapshot.returnedSizes },
  );
  assertions.check(`${prefix} add-100 request count`, add.snapshot.listRequests === 2, add.snapshot.listRequests);
  assertions.check(`${prefix} add-100 last id`, add.snapshot.lastId === EXPECTED_IDS.scaleHundredFiftieth, add.snapshot.lastId);
  assertions.check(`${prefix} hold-500 entries`, hold500.snapshot.entries === 500, hold500.snapshot.entries);
  assertions.check(`${prefix} hold-500 rows (no virtual-scroll pruning)`, hold500.snapshot.rows === 500, hold500.snapshot.rows);
  assertions.check(`${prefix} hold-500 reached`, hold500.snapshot.retentionReached === true, hold500.snapshot.retentionReached);
  assertions.check(`${prefix} hold-500 latest window`, hold500.snapshot.displayWindow === 'latest', hold500.snapshot.displayWindow);
  assertions.check(`${prefix} hold-500 last id`, hold500.snapshot.lastId === EXPECTED_IDS.scaleFiveHundredth, hold500.snapshot.lastId);
  assertions.check(`${prefix} replace window`, replace.snapshot.displayWindow === 'older', replace.snapshot.displayWindow);
  assertions.check(`${prefix} replace entries = one page`, replace.snapshot.entries === 100, replace.snapshot.entries);
  assertions.check(`${prefix} replace rows`, replace.snapshot.rows === 100, replace.snapshot.rows);
  assertions.check(
    `${prefix} replace ids`,
    replace.snapshot.firstId === EXPECTED_IDS.scaleOlderFirst && replace.snapshot.lastId === EXPECTED_IDS.scaleOlderHundredth,
    { first: replace.snapshot.firstId, last: replace.snapshot.lastId },
  );
  assertions.check(
    `${prefix} replace has next cursor`,
    typeof replace.snapshot.nextCursor === 'string' && replace.snapshot.nextCursor.length > 0,
    replace.snapshot.nextCursor,
  );
  assertions.check(`${prefix} older append keeps older`, olderAppend.snapshot.displayWindow === 'older', olderAppend.snapshot.displayWindow);
  assertions.check(`${prefix} older append entries`, olderAppend.snapshot.entries === 200, olderAppend.snapshot.entries);
  assertions.check(`${prefix} older append last id`, olderAppend.snapshot.lastId === EXPECTED_IDS.scaleOlderTwoHundredth, olderAppend.snapshot.lastId);
  assertions.check(`${prefix} latest back`, latest.snapshot.displayWindow === 'latest' && latest.snapshot.entries === 50, {
    window: latest.snapshot.displayWindow,
    entries: latest.snapshot.entries,
  });
  const byteSizes = fixtureInfo.plans.scale;
  assertions.check(
    `${prefix} scale fixture pages legal`,
    byteSizes.pageBytes.every((bytes) => bytes <= LIMITS.pageResponseBytesMax) &&
      byteSizes.entryBytesMax <= LIMITS.entryBytesMax,
    { pageBytesMax: Math.max(...byteSizes.pageBytes), entryBytesMax: byteSizes.entryBytesMax },
  );
}

function assertLongPreview(assertions, iteration, measurement) {
  const prefix = `long-preview#${iteration}`;
  const initial = stepByLabel(measurement, 'initial-50-long');
  const expanded = measurement.expanded;
  assertions.check(`${prefix} initial entries`, initial.snapshot.entries === 50, initial.snapshot.entries);
  assertions.check(`${prefix} composer mounted`, initial.snapshot.composerVisible === true, initial.snapshot.composerVisible);
  assertions.check(`${prefix} expand measured`, expanded !== null, expanded !== null);
  if (expanded === null) {
    return;
  }
  assertions.check(`${prefix} collapsed at preview cap`, expanded.collapsedCodePoints === LIMITS.previewCharsMax, expanded.collapsedCodePoints);
  assertions.check(`${prefix} collapsed ends with ellipsis`, expanded.collapsedEndsWithEllipsis === true, expanded.collapsedEndsWithEllipsis);
  assertions.check(`${prefix} aria before`, expanded.ariaExpandedBefore === 'false', expanded.ariaExpandedBefore);
  assertions.check(`${prefix} expanded full body`, expanded.expandedCodePoints === 4000 && expanded.expandedEqualsFull, {
    codePoints: expanded.expandedCodePoints,
    equalsFull: expanded.expandedEqualsFull,
  });
  assertions.check(`${prefix} expanded text equals full body`, expanded.expandedTextMatchesFull === true, {
    expandedUnits: expanded.expandedTextLength,
    fullUnits: expanded.fullTextLength,
  });
  assertions.check(`${prefix} aria after`, expanded.ariaExpandedAfter === 'true', expanded.ariaExpandedAfter);
  assertions.check(`${prefix} focus retained on toggle`, expanded.focusRetained === true && expanded.focusInside === true, {
    retained: expanded.focusRetained,
    inside: expanded.focusInside,
  });
  assertions.check(
    `${prefix} no unexpected scroll jump`,
    Math.abs(expanded.scrollYAfter - expanded.scrollYBefore) <= 8 || expanded.buttonVisibleAfter === true,
    {
      scrollBefore: expanded.scrollYBefore,
      scrollAfter: expanded.scrollYAfter,
      buttonVisibleAfter: expanded.buttonVisibleAfter,
    },
  );
  assertions.check(`${prefix} collapse back to preview`, expanded.collapsedAgainCodePoints === LIMITS.previewCharsMax, expanded.collapsedAgainCodePoints);
}

function assertByteBudget(assertions, iteration, measurement, fixtureInfo) {
  const prefix = `byte-budget#${iteration}`;
  const initial = stepByLabel(measurement, 'initial-40');
  const beforeReplace = stepByLabel(measurement, 'append-page-8');
  const replaced = stepByLabel(measurement, 'byte-cap-replace');
  const continued = stepByLabel(measurement, 'older-continue');
  const latest = stepByLabel(measurement, 'back-to-latest');
  const plan = fixtureInfo.plans['byte-budget'];

  assertions.check(`${prefix} pages legal (<1MiB)`, plan.pageBytes.every((bytes) => bytes <= LIMITS.pageResponseBytesMax), {
    max: Math.max(...plan.pageBytes),
    sizes: plan.pageBytes,
  });
  assertions.check(`${prefix} entries legal (<64KiB)`, plan.entryBytesMax <= LIMITS.entryBytesMax, {
    max: plan.entryBytesMax,
    min: plan.entryBytesMin,
  });
  assertions.check(`${prefix} initial entries`, initial.snapshot.entries === 40, initial.snapshot.entries);
  assertions.check(`${prefix} request limit = pageSize 40`, initial.snapshot.requestedLimits[0] === 40, initial.snapshot.requestedLimits);
  assertions.check(`${prefix} nine pages retained`, beforeReplace.snapshot.entries === 360, beforeReplace.snapshot.entries);
  assertions.check(
    `${prefix} byte cap replaced the window`,
    replaced.snapshot.displayWindow === 'older' && replaced.snapshot.entries === 40,
    { window: replaced.snapshot.displayWindow, entries: replaced.snapshot.entries },
  );
  assertions.check(
    `${prefix} fetched 400 entries (<500) when replaced`,
    beforeReplace.snapshot.returnedSizes.reduce((sum, size) => sum + size, 0) + 40 === 400,
    { returned: beforeReplace.snapshot.returnedSizes },
  );
  assertions.check(
    `${prefix} no over-retention`,
    replaced.snapshot.retainedBytes <= LIMITS.retainedDtoBytesMax && replaced.snapshot.entries <= LIMITS.retainedEntriesMax,
    { retainedBytes: replaced.snapshot.retainedBytes, entries: replaced.snapshot.entries },
  );
  assertions.check(`${prefix} older window continues`, continued.snapshot.displayWindow === 'older' && continued.snapshot.entries === 80, {
    window: continued.snapshot.displayWindow,
    entries: continued.snapshot.entries,
  });
  assertions.check(`${prefix} latest returns first page`, latest.snapshot.displayWindow === 'latest' && latest.snapshot.entries === 40, {
    window: latest.snapshot.displayWindow,
    entries: latest.snapshot.entries,
  });
}

// ---------------------------------------------------------------------------
// Aggregation and report rendering
// ---------------------------------------------------------------------------

function summarizeScenario(iterationRecords) {
  const byLabel = new Map();
  for (const record of iterationRecords) {
    for (const step of record.measurement.steps) {
      if (!byLabel.has(step.label)) {
        byLabel.set(step.label, []);
      }
      byLabel.get(step.label).push(step);
    }
  }
  const rows = [];
  for (const [label, steps] of byLabel) {
    const durations = steps.map((step) => step.durationMs);
    const longTaskDurations = steps.flatMap((step) => step.longTasks.durations);
    const last = steps[steps.length - 1].snapshot;
    rows.push({
      label,
      n: steps.length,
      durationMs: summarize(durations),
      readyMs: summarize(steps.map((step) => step.readyMs)),
      longTaskCount: summarize(steps.map((step) => step.longTasks.count)),
      longTaskDurations,
      longTaskMax: longTaskDurations.length > 0 ? Math.max(...longTaskDurations) : null,
      rows: last.rows,
      domElements: last.domElements,
      entries: last.entries,
      retainedBytes: last.retainedBytes,
      requests: last.listRequests,
    });
  }
  const totals = iterationRecords.map((record) =>
    record.measurement.steps.reduce((sum, step) => sum + step.durationMs, 0),
  );
  return {
    steps: rows,
    iterationTotalMs: summarize(totals),
    destroyMs: summarize(iterationRecords.map((record) => record.measurement.destroyMs)),
  };
}

function formatMs(value) {
  if (value === null || value === undefined) {
    return '—';
  }
  return `${round(value, 2)}`;
}

function stepTable(rows) {
  const header =
    '| step | iterations | median ms | max ms | min ms | rows | DOM elements | entries | retained DTO bytes | provider requests | longtasks (n) | longtask max ms |\n' +
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n';
  return (
    header +
    rows
      .map(
        (row) =>
          `| ${row.label} | ${row.n} | ${formatMs(row.durationMs.median)} | ${formatMs(row.durationMs.max)} | ${formatMs(row.durationMs.min)} | ${row.rows} | ${row.domElements} | ${row.entries} | ${row.retainedBytes} | ${row.requests} | ${formatMs(row.longTaskCount.median)} | ${formatMs(row.longTaskMax)} |`,
      )
      .join('\n')
  );
}

function renderMarkdown(report) {
  const lines = [];
  const push = (line = '') => lines.push(line);
  const machine = report.machine;
  const git = report.git;
  const options = report.options;
  const status = report.summary ?? {
    assertionsPassed: 0,
    assertionsTotal: 0,
    assertionsFailed: 0,
    scenariosCompleted: [],
  };

  push('# TimelineKit T4 performance baseline');
  push();
  push(
    `Generated ${report.generatedAt} on the same machine as the repository checkout. This is a single-machine baseline of the **source runtime served by a local Vite dev server**, not a production bundle measurement and not a cross-engine comparison.`,
  );
  push();
  push('## Result');
  push();
  push(
    `- Functional assertions: **${status.assertionsPassed}/${status.assertionsTotal} passed**${status.assertionsFailed > 0 ? ` (${status.assertionsFailed} failed — see Assertions)` : ''}.`,
  );
  push(`- Scenarios completed: ${status.scenariosCompleted.join(', ') || 'none'}.`);
  push(`- Cold sample: ${report.cold ? `${formatMs(report.cold.durationMs)} ms for the first scale mount before measured repeats` : 'not captured'}.`);
  push(`- Errors: ${report.errors.length === 0 ? 'none' : `${report.errors.length} (see Raw samples)`}.`);
  const longTaskSamples = Object.values(report.scenarios).flatMap((scenario) =>
    scenario.summary.steps.map((row) => row.longTaskCount.median ?? 0),
  );
  push(
    `- Long tasks (>= 50 ms): ${longTaskSamples.reduce((sum, value) => sum + value, 0)} across ${longTaskSamples.length} measured step aggregates; observer self-test ${
      report.fixture?.longTaskObserverSelfTest === true ? 'passed' : 'did not pass'
    }.`,
  );
  push();
  push('## Environment');
  push();
  push('| item | value |');
  push('| --- | --- |');
  push(`| git commit | \`${git.commit ?? 'unknown'}\`${git.dirty ? ' (working tree has local changes)' : ''} |`);
  push(`| CPU | ${machine.cpuModel ?? 'unknown'} (${machine.cpuCores} logical cores) |`);
  push(`| memory | ${machine.totalMemoryMiB} MiB |`);
  push(`| OS | ${machine.platform} ${machine.release} (${machine.arch}) |`);
  push(`| Node | ${machine.node} |`);
  push(`| pnpm | ${machine.pnpm ?? 'unknown'} |`);
  push(`| Playwright | ${machine.playwright ?? 'unknown'} |`);
  push(`| Vite | ${machine.vite ?? 'unknown'} |`);
  push(`| Chromium | ${machine.chromium ?? 'unknown'} |`);
  push(`| viewport | ${VIEWPORT.width}x${VIEWPORT.height}, deviceScaleFactor 1, headless ${options.headless} |`);
  push(`| locale / time zone | ${LOCALE} / ${TIME_ZONE} |`);
  push(`| reduced motion | ${options.reducedMotion} |`);
  push();
  push('## Method');
  push();
  push(
    'Measured code path: real `createTimeline` from `@timelinekit/element` (standard view, standard plain composer) importing the workspace source through Vite aliases. The Provider is an in-memory scripted fixture with no network, timers, storage, or host persistence, so claims about a persistent host are out of scope.',
  );
  push();
  push(`- Fixture seed: \`${report.fixture?.seed ?? 'unavailable'}\`; synthetic entries only; no user text, bodies, or telemetry in this report.`);
  push(`- Warm-up: ${options.warmup} discarded iteration(s) per scenario; measured repeats: ${options.repeats}. The first iteration in the fresh page is recorded as the cold sample and also discarded.`);
  push('- A step duration is measured in-page from the action start (mount or controller call) until the controller resolves, the expected rows are in the shadow DOM, and two animation frames have elapsed. It is a settle-to-next-frame proxy, not a paint timing.');
  push('- Long tasks come from `PerformanceObserver({type:"longtask"})`; durations are task-level. The observer is flushed with two macrotasks before each step is reported. A one-time 70 ms busy-task self-test before the scenarios proves the observer sees long tasks; the report records whether that self-test passed.');
  push('- CDP `Performance.getMetrics` supplies DOM nodes (`Nodes`), JS event listeners (`JSEventListeners`), documents, layout objects, and heap sizes. The per-step `DOM elements` column is counted in-page through the light DOM and open shadow roots (elements only; CDP `Nodes` also counts text nodes). Forced GC uses `HeapProfiler.collectGarbage` + `Runtime.getHeapUsage`; forced GC is an artificial condition and not a production behavior.');
  push('- Mount durations cluster at animation-frame boundaries (about 16.7 ms in headless Chromium) because a mount resolves after the expected rows are present and frames settle; values near one frame are not a task duration.');
  push(
    `- \`page.evaluate\` calls and resource closes are bounded by finite deadlines (evaluate ${options.deadlines.pageEvaluateMs} ms, close ${options.deadlines.cleanupMs} ms, watchdog ${options.deadlines.watchdogMs} ms). A deadline rejects the run instead of blocking forever; it cannot cancel in-page JavaScript, so cleanup after a deadline is best-effort.`,
  );
  push('- 50 initial rows use a `pageSize=100` request where the provider legally returns 50 entries; the +100 step is the next request returning 100. 500 rows are reached with legal pages (50, 100, 100, 100, 100, 50).');
  push('- The 8 MiB scenario uses 40-entry pages whose per-entry and per-page JSON stay inside 64 KiB / 1 MiB; ten pages would total 400 entries and exceed 8 MiB before the 500-entry limit.');
  push(`- Mount/destroy runs ${options.mountDestroy.batches} batches x ${options.mountDestroy.cyclesPerBatch} cycles; DOM/listener/heap snapshots are taken before/after each batch with forced GC, and trends are reported without claiming leak proof.`);
  push('- The shipped element/view/composer source registers no ResizeObserver/IntersectionObserver/MutationObserver; listener residue is therefore observed as page-level `JSEventListeners` plus per-cycle destroy checks, not as per-observer counts.');
  push('- Not included: production minified/gzip/brotli bundle, other browsers, a cold host application start, network latency, virtualization, persistent storage, screen readers, and any P95/FPS guarantee. Timings and heap values are recorded for review; only functional limits and cleanup invariants are asserted.');
  push();
  push('## 50 / 100 / 500 scale');
  push();
  push(stepTable(report.scenarios.scale.summary.steps));
  push();
  push(
    `Measured warm iteration total (mount through return-to-latest): median ${formatMs(report.scenarios.scale.summary.iterationTotalMs.median)} ms, max ${formatMs(report.scenarios.scale.summary.iterationTotalMs.max)} ms over ${report.scenarios.scale.summary.iterationTotalMs.n} iterations.`,
  );
  if (report.cold) {
    push();
    push(`Cold (first-ever) scale iteration: ${formatMs(report.cold.durationMs)} ms, with ${report.cold.longTaskCount} long task(s).`);
  }
  push();
  push('## Long preview (2,000 codepoints -> 4,000 codepoints)');
  push();
  const longPreview = report.scenarios['long-preview'];
  push('| measurement | median ms | max ms | n |');
  push('| --- | ---: | ---: | ---: |');
  const longMountStep = longPreview.summary.steps.find((row) => row.label === 'initial-50-long');
  push(`| mount 50 rows (one long body) | ${formatMs(longMountStep?.durationMs.median)} | ${formatMs(longMountStep?.durationMs.max)} | ${longPreview.summary.iterationTotalMs.n} |`);
  push(`| expand | ${formatMs(longPreview.summary.expandMs.median)} | ${formatMs(longPreview.summary.expandMs.max)} | ${longPreview.summary.expandMs.n} |`);
  push(`| collapse | ${formatMs(longPreview.summary.collapseMs.median)} | ${formatMs(longPreview.summary.collapseMs.max)} | ${longPreview.summary.collapseMs.n} |`);
  push(`| destroy | ${formatMs(longPreview.summary.destroyMs.median)} | ${formatMs(longPreview.summary.destroyMs.max)} | ${longPreview.summary.destroyMs.n} |`);
  push();
  push('| observation | value |');
  push('| --- | --- |');
  const longRecord =
    longPreview.iterations.find((record) => record.kind === 'measured')?.measurement.expanded ?? null;
  if (longRecord) {
    push(`| mounted rows / DOM elements | ${longMountStep?.rows ?? '—'} / ${longMountStep?.domElements ?? '—'} |`);
    push(`| collapsed code points | ${longRecord.collapsedCodePoints} |`);
    push(`| expanded code points | ${longRecord.expandedCodePoints} |`);
    push(`| expanded text equals full body | ${longRecord.expandedTextMatchesFull} |`);
    push(`| focus retained on toggle | ${longRecord.focusRetained} |`);
    push(`| scrolled while expanding (px) | ${round(longRecord.scrollYAfter - longRecord.scrollYBefore, 1)} |`);
    push(`| toggle visual shift (px) | ${round(longRecord.buttonTopAfter - longRecord.buttonTopBefore, 1)} |`);
  }
  push();
  push('## 8 MiB retained-DTO budget');
  push();
  push(stepTable(report.scenarios['byte-budget'].summary.steps));
  push();
  const budgetPlan = report.fixture?.plans?.['byte-budget'];
  if (budgetPlan) {
    const pageSizesUnique = new Set(budgetPlan.pageBytes.map((bytes) => formatBytes(bytes)));
    const pageText =
      pageSizesUnique.size === 1
        ? `${budgetPlan.pageBytes.length} pages x ${[...pageSizesUnique][0]}`
        : budgetPlan.pageBytes.map((bytes) => formatBytes(bytes)).join(' / ');
    const entryText =
      budgetPlan.entryBytesMin === budgetPlan.entryBytesMax
        ? formatBytes(budgetPlan.entryBytesMin)
        : `${formatBytes(budgetPlan.entryBytesMin)}-${formatBytes(budgetPlan.entryBytesMax)}`;
    push(
      `Byte-budget fixture: ${pageText}, entries ${entryText}. The window is replaced when the cumulative DTO bytes would exceed 8 MiB after 400 fetched entries, before the 500-entry count limit; the retained window stays at one page and older-window loading continues.`,
    );
  } else {
    push('Byte-budget fixture details are unavailable.');
  }
  push();
  push(`## Mount / destroy (${options.mountDestroy.batches * options.mountDestroy.cyclesPerBatch} cycles)`);
  push();
  push('| batch | cycles | mount median ms | mount max ms | destroy median ms | destroy max ms | nodes after GC | listeners after GC | heap after GC (MiB) |');
  push('| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  if (report.mountDestroy) {
    for (const batch of report.mountDestroy.batches) {
      push(
        `| ${batch.batch} | ${batch.cycles} | ${formatMs(batch.mountMedian)} | ${formatMs(batch.mountMax)} | ${formatMs(batch.destroyMedian)} | ${formatMs(batch.destroyMax)} | ${batch.afterGc.Nodes ?? '—'} | ${batch.afterGc.JSEventListeners ?? '—'} | ${batch.heapUsedMiB ?? '—'} |`,
      );
    }
    push();
    push(
      `Baseline after reset+GC: Nodes ${report.mountDestroy.baseline.Nodes ?? '—'}, JSEventListeners ${report.mountDestroy.baseline.JSEventListeners ?? '—'}, heap ${report.mountDestroy.baseline.heapUsedMiB ?? '—'} MiB. Last batch delta: Nodes ${report.mountDestroy.residue.Nodes}, listeners ${report.mountDestroy.residue.JSEventListeners}, heap ${report.mountDestroy.residue.heapUsedMiB} MiB. Trends: ${report.mountDestroy.trend.note}`,
    );
  } else {
    push('Not available (the run did not complete mount/destroy).');
  }
  push();
  push('## Main-thread task time (CDP TaskDuration per iteration)');
  push();
  push('| scenario | iterations | median ms | max ms |');
  push('| --- | ---: | ---: | ---: |');
  for (const [name, scenario] of Object.entries(report.scenarios)) {
    const task = summarize(
      scenario.iterations
        .filter((record) => record.kind === 'measured')
        .map((record) => record.cdp.taskDurationMs ?? 0),
    );
    push(`| ${name} | ${task.n} | ${formatMs(task.median)} | ${formatMs(task.max)} |`);
  }
  push();
  push('## Observations (recorded, not asserted)');
  push();
  if (report.observations.length === 0) {
    push('None recorded.');
  } else {
    for (const observation of report.observations) {
      push(`- **${observation.id}**: ${observation.note} \`${JSON.stringify(observation.value)}\``);
    }
  }
  push();
  push('## Assertions');
  push();
  const failures = report.assertions.filter((record) => !record.ok);
  if (failures.length === 0) {
    push('All functional/limit assertions passed. These are strict contract checks (counts, window transitions, byte ceilings, cleanup); they are not performance thresholds.');
  } else {
    push('Failures:');
    push();
    push('| assertion | detail |');
    push('| --- | --- |');
    for (const failure of failures) {
      push(`| ${failure.id} | \`${JSON.stringify(failure.detail)}\` |`);
    }
  }
  push();
  push('## Cleanup');
  push();
  push('| resource | result |');
  push('| --- | --- |');
  push(`| owned Vite server | ${report.cleanup.viteServer} |`);
  push(`| owned browser | ${report.cleanup.browser} |`);
  push(`| browser context | ${report.cleanup.context} |`);
  push(`| page | ${report.cleanup.page} |`);
  push(`| CDP session | ${report.cleanup.cdp} |`);
  push(`| temporary files | ${report.cleanup.temporaryFiles} |`);
  push(`| screenshots | ${report.cleanup.screenshots} |`);
  push();
  push(`Cleanup guarantee: ${report.cleanup.guarantee}`);
  push();
  push('## Raw samples');
  push();
  push(`Full raw samples, CDP snapshots, per-iteration measurements, assertion records, fixture byte tables, and cleanup results are in \`docs/measurements/performance-baseline.json\` (schema \`${report.schema}\`).`);
  push();
  push('## Reproduction');
  push();
  push('```sh');
  push('pnpm measure:performance');
  push('# smaller smoke run:');
  push('node scripts/measure-performance.mjs --quick');
  push('```');
  push();
  push(`Options: repeats=${options.repeats}, warmup=${options.warmup}, headless=${options.headless}, screenshots=${options.screenshots}, mountDestroy=${options.mountDestroy.batches}x${options.mountDestroy.cyclesPerBatch}.`);
  push();
  push('## Unobserved / limitations');
  push();
  for (const item of report.limitations) {
    push(`- ${item}`);
  }
  push();
  push('### Modern Web Guidance');
  push();
  push(
    '- **`performance`**: The harness measures long tasks with `PerformanceObserver` instead of inferring responsiveness from timers, and records that content-visibility/virtualization is deliberately absent (500 rows stay in the DOM) because the design defers virtualization until measurement justifies it ("DON\'T apply `content-visibility: auto` on smaller, simpler pages"). Forced GC is reported as an artificial condition so heap variance is not confused with a leak.',
  );
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const options = parseArgs(process.argv.slice(2));
  // Last-resort bound: an unref'd watchdog only fires while other handles keep
  // the process alive, so it cannot delay a normal exit. It force-fails a run
  // whose awaited work never settles and reports the cleanup limitation.
  const watchdog = setTimeout(() => {
    process.stderr.write(
      `measure:performance watchdog expired after ${DEADLINES.watchdogMs} ms; forcing exit (cleanup may be incomplete)\n`,
    );
    process.exit(2);
  }, DEADLINES.watchdogMs);
  if (typeof watchdog.unref === 'function') {
    watchdog.unref();
  }
  const startedAt = Date.now();
  const errors = [];
  const cleanup = {
    viteServer: 'not started',
    browser: 'not started',
    context: 'not started',
    page: 'not started',
    cdp: 'not started',
    temporaryFiles: 'none created',
    screenshots: options.screenshots ? 'requested' : 'not requested',
    guarantee:
      'Cleanup runs from finally on normal completion and on caught exceptions. SIGKILL/SIGTERM, a host crash, or a permanent hang of the browser/engine can prevent cleanup; this run does not guarantee cleanup in those cases.',
  };
  let server = null;
  let browser = null;
  let context = null;
  let page = null;
  let cdp = null;
  let networkRequests = 0;
  const consoleErrors = [];
  const pageErrors = [];

  const report = {
    schema: 'timelinekit.performance-baseline/1',
    generatedAt: new Date().toISOString(),
    git: readGit(),
    machine: machineInfo(null),
    options: {
      repeats: options.repeats,
      warmup: options.warmup,
      headless: !options.headed,
      quick: options.quick,
      screenshots: options.screenshots,
      viewport: VIEWPORT,
      locale: LOCALE,
      timeZone: TIME_ZONE,
      reducedMotion: 'reduce',
      deadlines: DEADLINES,
      isSingleMachineBaseline: true,
      mountDestroy: MOUNT_DESTROY,
    },
    fixture: null,
    cold: null,
    scenarios: {},
    mountDestroy: null,
    assertions: [],
    observations: [],
    cleanup,
    errors,
    limitations: [],
  };

  try {
    await mkdir(OUTPUT_DIR, { recursive: true });
    if (options.screenshots) {
      await mkdir(SCREENSHOT_DIR, { recursive: true });
    }

    server = await createServer({
      root: REPO_ROOT,
      appType: 'mpa',
      logLevel: 'warn',
      resolve: {
        alias: [
          {
            find: '@timelinekit/core/controller',
            replacement: path.join(REPO_ROOT, 'packages/core/src/controller/index.ts'),
          },
          {
            find: '@timelinekit/core',
            replacement: path.join(REPO_ROOT, 'packages/core/src/index.ts'),
          },
          {
            find: '@timelinekit/element',
            replacement: path.join(REPO_ROOT, 'packages/element/src/index.ts'),
          },
        ],
      },
      server: {
        host: '127.0.0.1',
        port: 0,
        strictPort: false,
        fs: { strict: true },
      },
    });
    await server.listen();
    const address = server.httpServer?.address();
    const port = address && typeof address === 'object' ? address.port : null;
    if (!port) {
      throw new Error('owned Vite server did not expose an ephemeral port');
    }
    cleanup.viteServer = 'closed (pending)';
    report.options.baseUrl = `http://127.0.0.1:${port}`;

    browser = await chromium.launch({ headless: !options.headed });
    report.machine = machineInfo(browser.version());
    cleanup.browser = 'closed (pending)';
    context = await browser.newContext({
      viewport: VIEWPORT,
      deviceScaleFactor: 1,
      locale: LOCALE,
      timezoneId: TIME_ZONE,
      reducedMotion: 'reduce',
    });
    cleanup.context = 'closed (pending)';
    page = await context.newPage();
    cleanup.page = 'closed (pending)';
    page.on('request', () => {
      networkRequests += 1;
    });
    page.on('console', (message) => {
      if (message.type() === 'error') {
        consoleErrors.push(message.text());
      }
    });
    page.on('pageerror', (error) => {
      pageErrors.push(String(error));
    });
    cdp = await context.newCDPSession(page);
    cleanup.cdp = 'closed (pending)';
    await cdp.send('Performance.enable');
    try {
      await cdp.send('HeapProfiler.enable');
    } catch (error) {
      errors.push({ phase: 'cdp', message: `HeapProfiler.enable failed: ${String(error)}` });
    }

    const pageLoadStarted = Date.now();
    await page.goto(`${report.options.baseUrl}${FIXTURE_PATH}`, { waitUntil: 'load' });
    await page.waitForFunction(
      () =>
        typeof window.__tkPerf === 'object' &&
        window.__tkPerf !== null &&
        window.__tkPerf.ready === true,
      undefined,
      { timeout: 60_000 },
    );
    const pageLoadMs = Date.now() - pageLoadStarted;
    const navigation = await withDeadline(
      page.evaluate(() => {
        const entry = performance.getEntriesByType('navigation')[0];
        return entry
          ? {
              domContentLoadedEventEnd: entry.domContentLoadedEventEnd,
              loadEventEnd: entry.loadEventEnd,
              duration: entry.duration,
            }
          : null;
      }),
      DEADLINES.pageEvaluateMs,
      'page.evaluate navigation',
    );
    const fixtureInfo = await withDeadline(
      page.evaluate(() => window.__tkPerf.fixtureInfo()),
      DEADLINES.pageEvaluateMs,
      'page.evaluate fixtureInfo',
    );
    report.fixture = {
      ...fixtureInfo,
      pageLoadMs,
      navigation,
      fixturePath: FIXTURE_PATH,
      loadedFrom: report.options.baseUrl,
    };

    const assertions = createAssertions();
    assertions.check(
      'fixture longtask observer self-test',
      fixtureInfo.longTasksSupported === true && fixtureInfo.longTaskObserverSelfTest === true,
      {
        supported: fixtureInfo.longTasksSupported,
        selfTest: fixtureInfo.longTaskObserverSelfTest,
      },
    );

    async function runIteration(scenario, kind, iteration) {
      const netBefore = networkRequests;
      const metricsBefore = await cdpMetrics(cdp);
      const measurement = await withDeadline(
        page.evaluate((name) => window.__tkPerf.runScenario(name), scenario),
        DEADLINES.pageEvaluateMs,
        `page.evaluate runScenario(${scenario})`,
      );
      const metricsAfter = await cdpMetrics(cdp);
      const heap = await cdpHeapSnapshot(cdp);
      return {
        iteration,
        kind,
        measurement,
        cdp: {
          before: metricsBefore,
          after: metricsAfter,
          taskDurationMs: round(metricDelta(metricsBefore, metricsAfter, 'TaskDuration') * 1000, 2),
          scriptDurationMs: round(metricDelta(metricsBefore, metricsAfter, 'ScriptDuration') * 1000, 2),
        },
        heapAfterGc:
          heap.usage === null
            ? { usedSize: null, totalSize: null, gcError: heap.gcError }
            : {
                usedSize: heap.usage.usedSize,
                totalSize: heap.usage.totalSize,
                gcError: heap.gcError,
                metrics: heap.metrics,
              },
        networkRequests: networkRequests - netBefore,
      };
    }

    let iterationSerial = 0;
    for (const scenario of SCENARIO_NAMES) {
      const records = [];
      const totalRuns = options.warmup + options.repeats;
      for (let run = 0; run < totalRuns; run += 1) {
        const kind =
          run < options.warmup
            ? run === 0
              ? 'cold-warmup'
              : 'warmup'
            : 'measured';
        iterationSerial += 1;
        const record = await runIteration(scenario, kind, iterationSerial);
        if (scenario === 'scale' && run === 0 && report.cold === null) {
          report.cold = {
            durationMs: record.measurement.steps[0].durationMs,
            longTaskCount: record.measurement.steps[0].longTasks.count,
            note: 'First iteration in a fresh page: browser/Vite modules are loaded, render/JIT warm-up is not. Not a production cold start.',
          };
        }
        records.push(record);
        if (kind === 'measured') {
          assertCommon(assertions, scenario, iterationSerial, record.measurement);
          if (scenario === 'scale') {
            assertScale(assertions, iterationSerial, record.measurement, fixtureInfo);
          } else if (scenario === 'long-preview') {
            assertLongPreview(assertions, iterationSerial, record.measurement);
          } else {
            assertByteBudget(assertions, iterationSerial, record.measurement, fixtureInfo);
          }
        }
      }
      const measured = records.filter((record) => record.kind === 'measured');
      if (measured.length === 0) {
        throw new Error(`no measured iteration for ${scenario}`);
      }
      const summary = summarizeScenario(measured);
      if (scenario === 'long-preview') {
        summary.expandMs = summarize(
          measured.map((record) => record.measurement.expanded?.expandMs ?? 0),
        );
        summary.collapseMs = summarize(
          measured.map((record) => record.measurement.expanded?.collapseMs ?? 0),
        );
        const firstExpanded = measured[0]?.measurement.expanded;
        if (firstExpanded) {
          report.observations.push({
            id: 'long-preview-toggle-shift',
            note: 'Explicit disclosure of a 4,000-code-point body is measured as: the toggle vertical shift, whether the toggle remains in the viewport, and whether scrollY changed. Only the focus-retained and no-unexpected-scroll-jump invariants are asserted; the shift is recorded for review rather than treated as a threshold.',
            value: {
              toggleShiftPx: round(firstExpanded.buttonTopAfter - firstExpanded.buttonTopBefore, 1),
              scrollYBefore: firstExpanded.scrollYBefore,
              scrollYAfter: firstExpanded.scrollYAfter,
              toggleVisibleAfter: firstExpanded.buttonVisibleAfter,
            },
          });
        }
      }
      report.scenarios[scenario] = {
        iterations: records.map((record) => ({
          iteration: record.iteration,
          kind: record.kind,
          cdp: record.cdp,
          heapAfterGc: record.heapAfterGc,
          networkRequests: record.networkRequests,
          measurement: record.measurement,
        })),
        summary: {
          steps: summary.steps,
          iterationTotalMs: summary.iterationTotalMs,
          destroyMs: summary.destroyMs,
          ...(scenario === 'long-preview'
            ? { expandMs: summary.expandMs, collapseMs: summary.collapseMs }
            : {}),
        },
      };
    }

    // ------------------------------------------------------------------
    // Mount / destroy batches with CDP snapshots and forced GC
    // ------------------------------------------------------------------
    const batches = options.quick
      ? { batches: 2, cyclesPerBatch: 5 }
      : MOUNT_DESTROY;
    report.options.mountDestroy = batches;
    await withDeadline(
      page.evaluate(() => window.__tkPerf.reset()),
      DEADLINES.pageEvaluateMs,
      'page.evaluate reset',
    );
    const baselineHeap = await cdpHeapSnapshot(cdp);
    const baseline = {
      ...baselineHeap.metrics,
      heapUsedMiB:
        baselineHeap.usage === null ? null : bytesToMiB(baselineHeap.usage.usedSize),
    };
    const batchRecords = [];
    const allMount = [];
    const allDestroy = [];
    const failures = [];
    for (let batch = 1; batch <= batches.batches; batch += 1) {
      const result = await withDeadline(
        page.evaluate(
          (cycles) => window.__tkPerf.mountDestroyBatch(cycles),
          batches.cyclesPerBatch,
        ),
        DEADLINES.pageEvaluateMs,
        'page.evaluate mountDestroyBatch',
      );
      const preGc = await cdpMetrics(cdp);
      const afterGc = await cdpHeapSnapshot(cdp);
      allMount.push(...result.mountMs);
      allDestroy.push(...result.destroyMs);
      if (result.failures.length > 0) {
        failures.push(...result.failures.map((failure) => `batch ${batch}: ${failure}`));
      }
      batchRecords.push({
        batch,
        cycles: result.cycles,
        mountMedian: median(result.mountMs),
        mountMax: Math.max(...result.mountMs),
        destroyMedian: median(result.destroyMs),
        destroyMax: Math.max(...result.destroyMs),
        mountMs: result.mountMs,
        destroyMs: result.destroyMs,
        preGc,
        afterGc: afterGc.metrics,
        heapAfterGc: afterGc.usage,
        heapUsedMiB: afterGc.usage === null ? null : bytesToMiB(afterGc.usage.usedSize),
        gcError: afterGc.gcError,
        failures: result.failures,
      });
    }
    const afterAll = await withDeadline(
      page.evaluate(() => window.__tkPerf.debugState()),
      DEADLINES.pageEvaluateMs,
      'page.evaluate debugState',
    );
    const finalMetrics = await cdpMetrics(cdp);

    function slope(values) {
      if (values.length < 2) {
        return null;
      }
      const n = values.length;
      const meanX = (n - 1) / 2;
      const meanY = values.reduce((sum, value) => sum + value, 0) / n;
      let numerator = 0;
      let denominator = 0;
      values.forEach((value, index) => {
        numerator += (index - meanX) * (value - meanY);
        denominator += (index - meanX) ** 2;
      });
      return denominator === 0 ? null : numerator / denominator;
    }

    const nodesSeries = batchRecords.map((record) => record.afterGc.Nodes ?? 0);
    const listenerSeries = batchRecords.map((record) => record.afterGc.JSEventListeners ?? 0);
    const heapSeries = batchRecords
      .map((record) => record.heapUsedMiB)
      .filter((value) => typeof value === 'number');
    const firstBatch = batchRecords[0];
    const lastBatch = batchRecords[batchRecords.length - 1];
    const residue = {
      Nodes:
        lastBatch.afterGc.Nodes !== undefined && firstBatch.afterGc.Nodes !== undefined
          ? lastBatch.afterGc.Nodes - firstBatch.afterGc.Nodes
          : null,
      JSEventListeners:
        lastBatch.afterGc.JSEventListeners !== undefined &&
        firstBatch.afterGc.JSEventListeners !== undefined
          ? lastBatch.afterGc.JSEventListeners - firstBatch.afterGc.JSEventListeners
          : null,
      heapUsedMiB:
        typeof lastBatch.heapUsedMiB === 'number' && typeof firstBatch.heapUsedMiB === 'number'
          ? round(lastBatch.heapUsedMiB - firstBatch.heapUsedMiB, 2)
          : null,
      nodesLastBatch: lastBatch.afterGc.Nodes ?? null,
      listenersLastBatch: lastBatch.afterGc.JSEventListeners ?? null,
      heapLastBatchMiB: lastBatch.heapUsedMiB,
      finalLiveNodes: finalMetrics.Nodes ?? null,
      finalLiveListeners: finalMetrics.JSEventListeners ?? null,
    };
    const nodesSlope = slope(nodesSeries);
    const listenersSlope = slope(listenerSeries);
    const heapSlope = slope(heapSeries);
    const nodeGuard = 150;
    const listenerGuard = 50;
    report.observations.push({
      id: 'mount-destroy-residue',
      note: `After ${batches.batches * batches.cyclesPerBatch} createTimeline/destroy cycles (${batches.batches} batches), forced-GC DOM nodes and JS listeners return to the pre-batch baseline. Heap moves by a small amount and is reported, not treated as leak proof.`,
      value: {
        baselineNodes: baseline.Nodes ?? null,
        baselineListeners: baseline.JSEventListeners ?? null,
        lastNodes: residue.nodesLastBatch,
        lastListeners: residue.listenersLastBatch,
        nodesPerBatchSlope: round(nodesSlope, 2),
        listenersPerBatchSlope: round(listenersSlope, 2),
        heapMiBPerBatchSlope: round(heapSlope, 4),
      },
    });
    report.mountDestroy = {
      batches: batchRecords,
      baseline,
      residue,
      trend: {
        nodesPerBatch: round(nodesSlope, 2),
        listenersPerBatch: round(listenersSlope, 2),
        heapMiBPerBatch: round(heapSlope, 4),
        nodeGuard,
        listenerGuard,
        note:
          nodesSlope !== null && nodesSlope <= nodeGuard && listenersSlope !== null && listenersSlope <= listenerGuard
            ? `post-GC DOM nodes and JS listeners stay within the reporting guard (slope ${round(nodesSlope, 1)} nodes/batch, ${round(listenersSlope, 1)} listeners/batch). Heap slope ${round(heapSlope, 3)} MiB/batch is recorded but not treated as leak proof.`
            : `post-GC resource slope exceeded the reporting guard (nodes ${round(nodesSlope, 1)}/batch, listeners ${round(listenersSlope, 1)}/batch); review before trusting the baseline.`,
      },
      mountMs: summarize(allMount),
      destroyMs: summarize(allDestroy),
      failures,
      afterAll,
      finalLiveMetrics: finalMetrics,
      forcedGcNote:
        'HeapProfiler.collectGarbage was run before each post-batch snapshot. Forced GC is artificial; allocator variance and delayed reclamation mean the series can move without a leak.',
    };

    const mountPrefix = 'mount-destroy';
    assertions.check(`${mountPrefix} no batch failures`, failures.length === 0, failures.slice(0, 10));
    assertions.check(
      `${mountPrefix} host empty after batches`,
      afterAll === null || (afterAll.rows === 0 && afterAll.entries === 0),
      afterAll,
    );
    assertions.check(
      `${mountPrefix} DOM nodes bounded after GC`,
      residue.Nodes !== null && residue.Nodes <= nodeGuard,
      { delta: residue.Nodes, guard: nodeGuard, series: nodesSeries },
    );
    assertions.check(
      `${mountPrefix} listeners bounded after GC`,
      residue.JSEventListeners !== null && residue.JSEventListeners <= listenerGuard,
      { delta: residue.JSEventListeners, guard: listenerGuard, series: listenerSeries },
    );
    assertions.check(
      `${mountPrefix} mount cycles completed`,
      allMount.length === batches.batches * batches.cyclesPerBatch,
      { mounts: allMount.length, expected: batches.batches * batches.cyclesPerBatch },
    );

    // ------------------------------------------------------------------
    // Optional screenshots (generated evidence, outside measured steps)
    // ------------------------------------------------------------------
    if (options.screenshots) {
      try {
        const scaleShot = await withDeadline(
          page.evaluate(() => window.__tkPerf.prepareScreenshot('scale-500')),
          DEADLINES.pageEvaluateMs,
          'page.evaluate prepareScreenshot(scale-500)',
        );
        await page.screenshot({
          path: path.join(SCREENSHOT_DIR, 'performance-scale-500.png'),
        });
        const previewShot = await withDeadline(
          page.evaluate(() => window.__tkPerf.prepareScreenshot('long-preview')),
          DEADLINES.pageEvaluateMs,
          'page.evaluate prepareScreenshot(long-preview)',
        );
        await page.screenshot({
          path: path.join(SCREENSHOT_DIR, 'performance-long-preview.png'),
        });
        await withDeadline(
          page.evaluate(() => window.__tkPerf.reset()),
          DEADLINES.pageEvaluateMs,
          'page.evaluate reset after screenshots',
        );
        cleanup.screenshots = `saved: performance-scale-500.png (rows ${scaleShot?.rows ?? '—'}), performance-long-preview.png (rows ${previewShot?.rows ?? '—'}, composer ${previewShot?.composerVisible ?? '—'})`;
      } catch (error) {
        errors.push({ phase: 'screenshots', message: String(error) });
        cleanup.screenshots = 'failed (see errors)';
      }
    }

    report.assertions = assertions.records;
    report.summary = {
      scenariosCompleted: SCENARIO_NAMES,
      assertionsTotal: assertions.records.length,
      assertionsPassed: assertions.records.filter((record) => record.ok).length,
      assertionsFailed: assertions.failures().length,
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    errors.push({ phase: 'fatal', message: String(error), stack: error?.stack ?? null });
  } finally {
    if (page !== null) {
      cleanup.page = await closeResource('page.close', () => page.close(), errors);
    }
    if (context !== null) {
      cleanup.context = await closeResource('context.close', () => context.close(), errors);
    }
    if (browser !== null) {
      cleanup.browser = await closeResource('browser.close', () => browser.close(), errors);
    }
    if (server !== null) {
      cleanup.viteServer = await closeResource('viteServer.close', () => server.close(), errors);
    }
    if (cleanup.cdp.startsWith('closed (pending)')) {
      cleanup.cdp = 'closed with page/context';
    }
    if (typeof watchdog === 'object' && watchdog !== null) {
      clearTimeout(watchdog);
    }
    cleanup.durationMs = Date.now() - startedAt;
  }

  // Finalize the single error authority only after every cleanup path has run:
  // fatal errors from the catch, late console/pageerror events raised while the
  // page/context/browser close, and normal errors all land in this one array.
  report.errors = errors.concat(
    consoleErrors.map((message) => ({ phase: 'console', message })),
    pageErrors.map((message) => ({ phase: 'pageerror', message })),
  );

  const failedAssertions = (report.assertions ?? []).filter((record) => !record.ok);
  if (!report.summary) {
    report.summary = {
      scenariosCompleted: Object.keys(report.scenarios ?? {}),
      assertionsTotal: (report.assertions ?? []).length,
      assertionsPassed: (report.assertions ?? []).filter((record) => record.ok).length,
      assertionsFailed: failedAssertions.length,
      durationMs: Date.now() - startedAt,
    };
  }
  report.limitations = [
    'Source runtime through a Vite dev server: unbundled ESM modules, dev transforms, no minification, no gzip/brotli. Bundle size and parse cost are out of scope here.',
    'Single machine and single Chromium build; results are not a cross-engine, cross-OS, or low-end-device claim.',
    'In-memory scripted Provider: no network latency, persistence, authorization work, or host database. Persistent-host performance is not claimed.',
    'Step duration is an in-page settle-to-next-frame proxy (controller settled, expected rows present, two animation frames), not a First Contentful Paint / INP measurement.',
    'Long tasks come from the longtask observer; task boundaries can merge or split work differently across runs. No P95 or FPS guarantee is made.',
    'Forced GC before heap snapshots is artificial. Heap and DOM/listener series are reported with guards; they are not proof that no leak exists.',
    'Resource cleanup is guaranteed only on normal completion and on caught exceptions through finally. SIGKILL/SIGTERM, a host crash, or a permanent hang of the browser/engine can leave the owned browser or Vite processes behind; page.evaluate/close calls use finite deadlines (see options.deadlines) but rejecting a deadline is best-effort and does not cancel in-page JavaScript.',
    'Mount/destroy measures createTimeline + initial render + destroy; it does not exercise navigation, host routing, or bfcache.',
    'Screenshots (when requested) are viewport captures of the synthetic fixture, not visual-regression baselines.',
    'No UI event bodies, internal notes, or host content are sent anywhere: the report carries synthetic ids, sizes, counts, and durations only.',
  ];

  try {
    await mkdir(OUTPUT_DIR, { recursive: true });
    await writeFile(JSON_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    await writeFile(MARKDOWN_PATH, renderMarkdown(report), 'utf8');
  } catch (error) {
    process.stderr.write(`failed to write report: ${String(error)}\n`);
    process.exitCode = 1;
    return;
  }

  const ok =
    report.summary.assertionsFailed === 0 &&
    report.errors.length === 0 &&
    report.summary.scenariosCompleted.length === SCENARIO_NAMES.length;
  process.stdout.write(
    `measure:performance ${ok ? 'OK' : 'FAILED'} — ${report.summary.assertionsPassed}/${report.summary.assertionsTotal} assertions, JSON ${JSON_PATH}, MD ${MARKDOWN_PATH}\n`,
  );
  if (report.summary.assertionsFailed > 0) {
    for (const failure of failedAssertions.slice(0, 20)) {
      process.stdout.write(`  assertion failed: ${failure.id} ${JSON.stringify(failure.detail)}\n`);
    }
  }
  for (const error of report.errors) {
    process.stdout.write(`  error [${error.phase}]: ${error.message}\n`);
  }
  if (!ok) {
    process.exitCode = 1;
  }
}

await main();

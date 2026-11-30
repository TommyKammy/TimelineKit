import { strict as assert } from 'node:assert';
import { existsSync, readFileSync, statSync } from 'node:fs';
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import * as path from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';
import * as vm from 'node:vm';

/**
 * These tests execute the *source text* of the two review runners with a small
 * dependency seam (Chromium launcher, cleanup callback, process streams). The
 * runner function bodies are not copied or reimplemented here, so a RED test on
 * the current base and a GREEN test after the fix exercise the same statements
 * the real CLI executes.
 */

const verifyConsumersPath = fileURLToPath(
  new URL('../../../scripts/verify-consumers.mjs', import.meta.url),
);
const measurePerformancePath = fileURLToPath(
  new URL('../../../scripts/measure-performance.mjs', import.meta.url),
);

function findClosingBrace(source: string, openIndex: number): number {
  let depth = 0;
  let mode: 'code' | 'single' | 'double' | 'template' | 'line' | 'block' = 'code';
  for (let index = openIndex; index < source.length; index += 1) {
    const char = source.charAt(index);
    const next = source.charAt(index + 1);
    if (mode === 'code') {
      if (char === "'") {
        mode = 'single';
      } else if (char === '"') {
        mode = 'double';
      } else if (char === '`') {
        mode = 'template';
      } else if (char === '/' && next === '/') {
        mode = 'line';
        index += 1;
      } else if (char === '/' && next === '*') {
        mode = 'block';
        index += 1;
      } else if (char === '{') {
        depth += 1;
      } else if (char === '}') {
        depth -= 1;
        if (depth === 0) {
          return index;
        }
      }
    } else if (mode === 'single' || mode === 'double') {
      if (char === '\\') {
        index += 1;
      } else if ((mode === 'single' && char === "'") || (mode === 'double' && char === '"')) {
        mode = 'code';
      }
    } else if (mode === 'template') {
      if (char === '\\') {
        index += 1;
      } else if (char === '`') {
        mode = 'code';
      }
    } else if (mode === 'line') {
      if (char === '\n') {
        mode = 'code';
      }
    } else if (char === '*' && next === '/') {
      mode = 'code';
      index += 1;
    }
  }
  throw new Error('could not find the end of the extracted function');
}

function extractConstant(source: string, name: string): string {
  const pattern = new RegExp(`(?:^|\\n)(const\\s+${name}\\s*=\\s*[^;]+;)`);
  const match = pattern.exec(source);
  const declaration = match?.[1];
  if (declaration === undefined) {
    throw new Error(`could not find constant ${name}`);
  }
  return declaration;
}

function extractFunction(source: string, name: string): string {
  const pattern = new RegExp(
    `(?:^|\\n)([ \\t]*(?:async\\s+)?function\\s+${name}\\s*\\()`,
  );
  const match = pattern.exec(source);
  if (match === null || match.index === undefined) {
    throw new Error(`could not find function ${name}`);
  }
  const signature = match[1];
  if (signature === undefined) {
    throw new Error(`could not find the signature of function ${name}`);
  }
  const leading = signature.search(/\S/);
  const start = match.index + (match[0].startsWith('\n') ? 1 : 0) + leading;
  const open = source.indexOf('{', match.index + match[0].length);
  if (open < 0) {
    throw new Error(`could not find the body of function ${name}`);
  }
  const close = findClosingBrace(source, open);
  return source.slice(start, close + 1);
}

export type StaticServerHandle = {
  server: Server;
  sockets: Set<unknown>;
  listen: () => Promise<string>;
  close: () => Promise<void>;
};

export type VerifyConsumerFunctions = {
  startStaticServer: (directory: string) => StaticServerHandle;
  runBrowserConsumer: (consumerDir: string) => Promise<Record<string, unknown>>;
};

export type VerifyConsumerHarnessOptions = {
  chromium: { launch: (options: { headless: boolean }) => Promise<unknown> };
  createServer?: (
    listener: (request: IncomingMessage, response: ServerResponse) => void,
  ) => Server;
};

export function loadVerifyConsumerFunctions(
  options: VerifyConsumerHarnessOptions,
): VerifyConsumerFunctions {
  const source = readFileSync(verifyConsumersPath, 'utf8');
  const cleanupTimeout = extractConstant(source, 'CLEANUP_TIMEOUT_MS');
  const contentType = extractFunction(source, 'contentType');
  const closeOwnedResource = extractFunction(source, 'closeOwnedResource');
  const startStaticServer = extractFunction(source, 'startStaticServer');
  const runBrowserConsumer = extractFunction(source, 'runBrowserConsumer');
  const sandbox = vm.createContext({
    assert,
    chromium: options.chromium,
    clearTimeout,
    createServer:
      options.createServer ??
      ((listener: (request: IncomingMessage, response: ServerResponse) => void) =>
        createHttpServer(listener)),
    decodeURIComponent,
    existsSync,
    path,
    process,
    readFileSync,
    setTimeout,
    statSync,
    URL,
  });
  vm.runInContext(
    [
      cleanupTimeout,
      contentType,
      closeOwnedResource,
      startStaticServer,
      runBrowserConsumer,
      'globalThis.__reviewRunnerFunctions = { startStaticServer, runBrowserConsumer };',
    ].join('\n'),
    sandbox,
    { filename: `${verifyConsumersPath}#extracted` },
  );
  const functions = (
    sandbox as unknown as { __reviewRunnerFunctions?: VerifyConsumerFunctions }
  ).__reviewRunnerFunctions;
  if (functions === undefined) {
    throw new Error('extracted verify-consumers functions were not exported');
  }
  return functions;
}

export type MeasureErrorRecord = {
  phase: string;
  message: string;
  stack?: string | null;
};

export type MeasureReportShape = {
  assertions: Array<{ id: string; ok: boolean }>;
  summary?: {
    scenariosCompleted: string[];
    assertionsTotal: number;
    assertionsPassed: number;
    assertionsFailed: number;
    durationMs: number;
  };
  errors: MeasureErrorRecord[];
  limitations: string[];
  scenarios?: Record<string, unknown>;
  cleanup?: Record<string, unknown>;
};

export type MeasureTailOptions = {
  consoleErrors?: string[];
  pageErrors?: string[];
  assertionCount?: number;
  failOnRecords?: boolean;
  lateConsoleErrorOnPageClose?: string;
  realCloseResource?: boolean;
  pageCloseError?: string;
};

export type MeasureTailResult = {
  report: MeasureReportShape;
  jsonReport: MeasureReportShape | undefined;
  markdownReport: MeasureReportShape | undefined;
  errors: MeasureErrorRecord[];
  exitCode: number | undefined;
  stdout: string;
  stderr: string;
};

export async function runMeasurePerformanceTail(
  options: MeasureTailOptions = {},
): Promise<MeasureTailResult> {
  const source = readFileSync(measurePerformancePath, 'utf8');
  const withDeadline = options.realCloseResource
    ? extractFunction(source, 'withDeadline')
    : '';
  const closeResourceSource = options.realCloseResource
    ? extractFunction(source, 'closeResource')
    : '';
  const startMarker = 'report.assertions = assertions.records;';
  const endMarker = '\n}\n\nawait main();';
  const start = source.indexOf(startMarker);
  if (start < 0) {
    throw new Error('could not find the measure-performance finalization block');
  }
  const end = source.indexOf(endMarker, start);
  if (end < 0) {
    throw new Error('could not find the end of the measure-performance main function');
  }
  // The extracted slice starts inside main's try block. Prefixing `try {`
  // reconstructs the original try/catch/finally control flow without copying
  // the measurement code that precedes it.
  const tail = source.slice(start, end);

  const consoleErrors = options.consoleErrors ?? [];
  const pageErrors = options.pageErrors ?? [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  let jsonReport: MeasureReportShape | undefined;
  let markdownReport: MeasureReportShape | undefined;
  const processMock = {
    stdout: {
      write: (chunk: unknown): boolean => {
        stdout.push(String(chunk));
        return true;
      },
    },
    stderr: {
      write: (chunk: unknown): boolean => {
        stderr.push(String(chunk));
        return true;
      },
    },
    exitCode: undefined as number | undefined,
  };
  const errors: MeasureErrorRecord[] = [];
  const report: MeasureReportShape = {
    assertions: [],
    errors,
    limitations: [],
  };
  const records = Array.from({ length: options.assertionCount ?? 351 }, (_, index) => ({
    id: `assertion-${index + 1}`,
    ok: true,
  }));
  const failures = (): Array<{ id: string; ok: boolean }> => [];
  const assertions = options.failOnRecords
    ? {
        get records(): Array<{ id: string; ok: boolean }> {
          throw new Error('records exploded before report finalization');
        },
        failures,
      }
    : { records, failures };
  const page =
    options.lateConsoleErrorOnPageClose === undefined && options.pageCloseError === undefined
      ? null
      : {
          close: async (): Promise<void> => {
            if (options.lateConsoleErrorOnPageClose !== undefined) {
              consoleErrors.push(options.lateConsoleErrorOnPageClose);
            }
            if (options.pageCloseError !== undefined) {
              throw new Error(options.pageCloseError);
            }
          },
        };
  const cleanup: Record<string, unknown> = { cdp: 'not started' };
  report.cleanup = cleanup;
  const closeResourceMock = async (
    _label: string,
    close: () => Promise<unknown>,
  ): Promise<string> => {
    try {
      await close();
      return 'closed';
    } catch (error) {
      return `close failed: ${String(error)}`;
    }
  };
  const sandbox = vm.createContext({
    assertions,
    browser: null,
    cleanup,
    ...(options.realCloseResource ? {} : { closeResource: closeResourceMock }),
    clearTimeout,
    consoleErrors,
    context: null,
    DEADLINES: { cleanupMs: 15_000 },
    errors,
    JSON_PATH: '/tmp/review-runner-performance.json',
    MARKDOWN_PATH: '/tmp/review-runner-performance.md',
    mkdir: async (): Promise<void> => undefined,
    OUTPUT_DIR: '/tmp/review-runner-performance-output',
    page,
    pageErrors,
    process: processMock,
    renderMarkdown: (value: MeasureReportShape): string => {
      markdownReport = value;
      return '';
    },
    report,
    SCENARIO_NAMES: ['scale', 'long-preview', 'byte-budget'],
    server: null,
    setTimeout,
    startedAt: Date.now() - 1,
    watchdog: null,
    writeFile: async (filePath: string, data: string): Promise<void> => {
      if (filePath === '/tmp/review-runner-performance.json') {
        jsonReport = JSON.parse(data) as MeasureReportShape;
      }
    },
  });
  const helperSource = options.realCloseResource
    ? `${withDeadline}\n${closeResourceSource}\n`
    : '';
  await vm.runInContext(
    `${helperSource}(async () => {\n  try {\n${tail}\n})()`,
    sandbox,
    { filename: `${measurePerformancePath}#extracted-tail` },
  );

  return {
    report,
    jsonReport,
    markdownReport,
    errors,
    exitCode: processMock.exitCode,
    stdout: stdout.join(''),
    stderr: stderr.join(''),
  };
}

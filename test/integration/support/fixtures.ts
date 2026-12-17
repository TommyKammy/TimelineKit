/**
 * Playwright fixtures for the T4 integration suite.
 *
 * Every test receives its own environment: a real SQLite file in a fresh
 * absolute temporary directory, two reference HTTP servers on port 0, trusted
 * control actions, and an app URL. The fixture verifies that cleanup removed
 * the database file and its directory.
 *
 * The control token is read from a 0600 state file written by the test-owned
 * server; it is never exposed to the browser page.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  expect,
  test as base,
  type APIRequestContext,
  type Page,
} from '@playwright/test';

export const SCREENSHOT_DIR = process.env.TIMELINEKIT_CAPTURE_DIR
  ? join(process.env.TIMELINEKIT_CAPTURE_DIR, 'integration')
  : 'test/integration/screenshots';

const STATE_FILE =
  process.env.TIMELINEKIT_INTEGRATION_STATE ??
  join(tmpdir(), 'timelinekit-integration-playwright-state.json');

export type RuntimeState = {
  controlUrl: string;
  controlToken: string;
  appUrl: string;
  port: number;
  tempRoot: string | null;
  managedRoot: boolean;
  databasePath: string;
};

export type EnvGrants = {
  record: 'incident' | 'purchase';
  read: string[];
  comment: string[];
  viewResults: boolean;
};

export type EnvInfo = {
  id: string;
  directory: string;
  databasePath: string;
  appUrl: string;
  seedEntryIds: Record<string, string>;
  counts: Record<string, number | null>;
  counters: { list: number; submit: number; status: number };
  business: {
    ingestCalls: number;
    externalEffects: number;
    sourceEventIds: string[];
  };
  grants: Record<'agent' | 'requester', EnvGrants[]>;
  roles: {
    id: 'agent' | 'requester';
    label: string;
    viewerKey: string;
    user: string;
    password: string;
  }[];
};

export type EnvHandle = {
  readonly info: EnvInfo;
  readonly appUrl: string;
  readonly databasePath: string;
  readonly directory: string;
  signIn(page: Page, role: 'agent' | 'requester'): Promise<void>;
  switchRole(page: Page, role: 'agent' | 'requester'): Promise<void>;
  switchRecord(page: Page, record: 'incident' | 'purchase'): Promise<void>;
  refreshInfo(): Promise<EnvInfo>;
  action(type: string, payload?: Record<string, unknown>): Promise<unknown>;
  dbQuery<T = Record<string, unknown>>(
    sql: string,
    ...params: (string | number | null)[]
  ): T[];
};

export function readRuntimeState(): RuntimeState {
  if (!existsSync(STATE_FILE)) {
    throw new Error(
      `integration runtime state file is missing: ${STATE_FILE}. Is the test web server running?`,
    );
  }
  const value = JSON.parse(readFileSync(STATE_FILE, 'utf8')) as RuntimeState;
  if (
    typeof value.controlUrl !== 'string' ||
    typeof value.controlToken !== 'string' ||
    typeof value.appUrl !== 'string'
  ) {
    throw new Error('integration runtime state file is malformed');
  }
  return value;
}

function controlHeaders(state: RuntimeState): Record<string, string> {
  return { authorization: `Bearer ${state.controlToken}` };
}

function assertManagedDatabasePath(info: EnvInfo): void {
  if (!isAbsolute(info.databasePath) || !isAbsolute(info.directory)) {
    throw new Error('integration database paths must be absolute');
  }
  const realRoot = realpathSync(tmpdir());
  if (!info.databasePath.startsWith(`${realRoot}${sep}`)) {
    throw new Error('integration database path is outside the OS temp root');
  }
  if (!info.directory.includes(`${sep}timelinekit-integration-`)) {
    throw new Error('integration directory lacks the test prefix');
  }
  if (!info.databasePath.includes(`${sep}env-`)) {
    throw new Error('integration database path lacks an environment segment');
  }
}

async function controlRequest(
  request: APIRequestContext,
  state: RuntimeState,
  path: string,
  method: 'GET' | 'POST' | 'DELETE',
  data?: unknown,
): Promise<Record<string, unknown>> {
  const response = await request.fetch(`${state.controlUrl}${path}`, {
    method,
    headers: {
      ...controlHeaders(state),
      ...(data === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(data === undefined ? {} : { data: JSON.stringify(data) }),
  });
  if (!response.ok()) {
    throw new Error(
      `control ${method} ${path} failed: ${response.status()} ${await response.text()}`,
    );
  }
  return (await response.json()) as Record<string, unknown>;
}

export async function waitForTimeline(page: Page): Promise<void> {
  await expect(page.locator('#app-panel')).toBeVisible();
  await expect(page.locator('#app-panel')).toHaveAttribute(
    'data-events',
    'ready',
  );
  await expect(
    page.locator('#app-panel [part~="entry"]').first(),
  ).toBeVisible();
}

/** Click the standard view's own refresh control (inside its shadow root). */
export async function refreshTimeline(page: Page): Promise<void> {
  await page.locator('#timeline-mount button.refresh').click();
}

export type TrackedPage = {
  entries: unknown[];
  audienceInternals: number;
  raw: string;
};

/** Capture successful GET /api/timeline page JSON for response assertions. */
export function trackTimelinePages(page: Page): { pages: TrackedPage[] } {
  const pages: TrackedPage[] = [];
  page.on('response', (response) => {
    if (
      response.request().method() !== 'GET' ||
      !response.url().includes('/api/timeline?') ||
      response.status() !== 200
    ) {
      return;
    }
    void response
      .json()
      .then((value: unknown) => {
        const record = value as {
          entries?: { audience?: unknown }[];
        };
        const entries = Array.isArray(record.entries) ? record.entries : [];
        pages.push({
          entries,
          audienceInternals: entries.filter(
            (entry) => entry.audience === 'internal',
          ).length,
          raw: JSON.stringify(value),
        });
      })
      .catch(() => {
        // Aborted/empty responses are ignored; the endpoint status is asserted
        // separately where it matters.
      });
  });
  return { pages };
}

export const test = base.extend<{ env: EnvHandle }>({
  env: async ({ request }, use) => {
    const state = readRuntimeState();
    const created = await request.fetch(`${state.controlUrl}/environments`, {
      method: 'POST',
      headers: controlHeaders(state),
    });
    expect(created.status()).toBe(201);
    const info = (await created.json()) as EnvInfo;
    assertManagedDatabasePath(info);
    expect(info.counts.entries).toBeGreaterThan(0);
    expect(info.counts.entries).toBe(
      (info.counts.visible ?? 0) + (info.counts.restricted ?? 0),
    );

    const handle: EnvHandle = {
      info,
      appUrl: info.appUrl,
      databasePath: info.databasePath,
      directory: info.directory,
      async refreshInfo(): Promise<EnvInfo> {
        return (await controlRequest(
          request,
          state,
          `/environments/${info.id}`,
          'GET',
        )) as EnvInfo;
      },
      async action(
        type: string,
        payload: Record<string, unknown> = {},
      ): Promise<unknown> {
        return controlRequest(
          request,
          state,
          `/environments/${info.id}/actions`,
          'POST',
          { ...payload, type },
        );
      },
      async signIn(page: Page, role): Promise<void> {
        await page.goto(info.appUrl);
        await page
          .locator(`#role-buttons button[data-role="${role}"]`)
          .click();
        await waitForTimeline(page);
      },
      async switchRole(page: Page, role): Promise<void> {
        await page.selectOption('#role-select', role);
        await page.locator('#switch-role-button').click();
        await expect(page.locator('#app-panel')).toHaveAttribute(
          'data-role',
          role,
        );
        await waitForTimeline(page);
      },
      async switchRecord(page: Page, record): Promise<void> {
        const expectedText =
          record === 'incident'
            ? '調査を開始しました。再現手順を確認しています。'
            : '見積書を確認してください。納期は来週を希望します。';
        await page.selectOption('#record-select', record);
        await expect(page.locator('#app-panel')).toHaveAttribute(
          'data-record-type',
          record,
        );
        await expect(page.getByText(expectedText, { exact: false })).toBeVisible();
      },
      dbQuery<T = Record<string, unknown>>(
        sql: string,
        ...params: (string | number | null)[]
      ): T[] {
        const db = new DatabaseSync(info.databasePath, { readOnly: true });
        try {
          return db.prepare(sql).all(...params) as unknown as T[];
        } finally {
          db.close();
        }
      },
    };

    try {
      await use(handle);
    } finally {
      const removed = await controlRequest(
        request,
        state,
        `/environments/${info.id}`,
        'DELETE',
      );
      expect(removed.removed).toBe(true);
      expect(removed.directoryExists).toBe(false);
      expect(existsSync(info.databasePath)).toBe(false);
      expect(existsSync(info.directory)).toBe(false);
    }
  },
});

export { expect };

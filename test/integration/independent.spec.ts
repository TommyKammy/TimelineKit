/**
 * T4 independent vertical-slice review (separate author from the integration
 * example owner; this file is the only file this author adds).
 *
 * These tests use real HTTP through the same-origin `/env/<id>/` bridge, the
 * real per-environment reference host and its real SQLite file; the browser
 * Provider is the shipped `http-provider.ts`, never a mock. Assertions prefer
 * public parts/classes, HTTP response bodies and direct SQLite reads over
 * page copy or private implementation details.
 *
 * Coverage chosen to complement (not duplicate) the owner's smoke/A04/C04/
 * C06/D09/I01-I03 specs:
 *  - A02/I01: post -> refresh -> re-login -> record switch, with the internal
 *    memo proven absent from the requester's actual HTTP response bodies while
 *    still present in the database;
 *  - C04: lost commit response -> same submission ID lookup -> one receipt and
 *    exactly one entry/submission row, proven in SQLite;
 *  - A04: access downgrade during a late list response discards draft DOM and
 *    the delayed old response cannot repopulate internal rows;
 *  - cookie/CSRF/Origin negatives: HttpOnly cookie, CSRF-only JS exposure, and
 *    no write on missing/invalid CSRF or Origin;
 *  - trusted control boundary: token never in bundle/DOM/network, control
 *    rejects browser cookies/CSRF, the demo bridge does not expose control
 *    routes;
 *  - per-environment session isolation through the same origin;
 *  - I02: three same-correlation events stay distinct and rendering/re-delivery
 *    never re-runs the business effect;
 *  - login-response delivery delay: a late login must not resurrect the UI
 *    after the user signed out (epoch/sequence guard).
 *
 * Anchors: design v0.1 sections 11.1-11.2, 12.1-12.3, 14.1, 14.3, 14.5;
 * docs/acceptance-tracking.md A02/A04/C04/I01/I02; docs/contracts.md.
 * No implementation source, config, other tests or docs are modified here.
 */

import { randomUUID } from 'node:crypto';

import { expect, test, readRuntimeState } from './support/fixtures.js';
import type { EnvHandle, RuntimeState } from './support/fixtures.js';
import { request as playwrightRequest } from '@playwright/test';
import type { Page, Request, Response } from '@playwright/test';

const TENANT = 'tenant_itsm_demo';
const INCIDENT = Object.freeze({ type: 'incident', id: 'INC-1001' });
const COOKIE = 'tk_session';

const INTERNAL_MARKERS = Object.freeze([
  'IT-INTERNAL-SECRET-1001',
  'BUDGET-SECRET-2001',
  'seed-sub-incident-agent-internal-1',
  'seed-sub-purchase-agent-internal-1',
  '資産管理の社内ID',
  '予算コード BUDGET-SECRET-2001',
]);

type JsonBody = { url: string; body: string };

function isJsonResponse(response: Response): boolean {
  const contentType = response.headers()['content-type'] ?? '';
  return contentType.includes('application/json');
}

/** Collect actual response bodies; SSE and other non-JSON are skipped. */
function collectJsonBodies(page: Page): {
  bodies: JsonBody[];
  settle: () => Promise<void>;
} {
  const bodies: JsonBody[] = [];
  const pending: Promise<void>[] = [];
  page.on('response', (response: Response) => {
    if (!isJsonResponse(response)) {
      return;
    }
    pending.push(
      response
        .text()
        .then((body) => {
          bodies.push({ url: response.url(), body });
        })
        .catch(() => {
          // A torn/aborted body is not evidence; the count assertions below
          // still require at least one usable body.
        }),
    );
  });
  return {
    bodies,
    settle: async () => {
      await Promise.all(pending);
    },
  };
}

function collectPostedComments(page: Page): {
  bodies: { submissionId: string; audience: string; text: string }[];
} {
  const bodies: { submissionId: string; audience: string; text: string }[] = [];
  page.on('request', (request: Request) => {
    if (
      request.method() !== 'POST' ||
      !request.url().includes('/api/timeline/comments')
    ) {
      return;
    }
    const parsed = request.postDataJSON() as {
      submissionId?: unknown;
      audience?: unknown;
      body?: { format?: unknown; text?: unknown };
    };
    if (
      typeof parsed.submissionId === 'string' &&
      typeof parsed.audience === 'string' &&
      parsed.body?.format === 'plain' &&
      typeof parsed.body.text === 'string'
    ) {
      bodies.push({
        submissionId: parsed.submissionId,
        audience: parsed.audience,
        text: parsed.body.text,
      });
    }
  });
  return { bodies };
}

function envBaseUrl(env: EnvHandle): URL {
  return new URL(`/env/${encodeURIComponent(env.info.id)}/`, env.appUrl);
}

function submissionIdForEntry(env: EnvHandle, entryId: string): string {
  const rows = env.dbQuery<{ submission_id: string; status: string }>(
    'SELECT submission_id, status FROM timeline_submission WHERE entry_id = ?',
    entryId,
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]!.status).toBe('committed');
  return rows[0]!.submission_id;
}

function entriesWithText(
  env: EnvHandle,
  subject: { type: string; id: string },
  marker: string,
): {
  entry_id: string;
  audience: string;
  content_state: string;
  content_json: string | null;
}[] {
  return env.dbQuery(
    `SELECT e.entry_id, e.audience, e.content_state, e.content_json
       FROM timeline_entry e
       JOIN timeline_scope s ON s.scope_key = e.scope_key
      WHERE s.tenant_id = ? AND s.subject_type = ? AND s.subject_id = ?
        AND e.content_state = 'visible' AND e.content_json LIKE ?`,
    TENANT,
    subject.type,
    subject.id,
    `%${marker}%`,
  );
}

function visibleEntries(
  env: EnvHandle,
  subject: { type: string; id: string },
): { entry_id: string; audience: string; event_type: string }[] {
  return env.dbQuery(
    `SELECT e.entry_id, e.audience, e.event_type
       FROM timeline_entry e
       JOIN timeline_scope s ON s.scope_key = e.scope_key
      WHERE s.tenant_id = ? AND s.subject_type = ? AND s.subject_id = ?
        AND e.content_state = 'visible'`,
    TENANT,
    subject.type,
    subject.id,
  );
}

function countEntries(env: EnvHandle): number {
  const rows = env.dbQuery<{ n: number }>(
    'SELECT COUNT(*) AS n FROM timeline_entry',
  );
  return Number(rows[0]!.n);
}

function countSubmissions(env: EnvHandle): number {
  const rows = env.dbQuery<{ n: number }>(
    'SELECT COUNT(*) AS n FROM timeline_submission',
  );
  return Number(rows[0]!.n);
}

function parseCookie(setCookie: string, name: string): string {
  const match = new RegExp(`(?:^|,\\s*)${name}=([^;]+)`).exec(setCookie);
  expect(match, `Set-Cookie for ${name}`).not.toBeNull();
  return decodeURIComponent(match![1]!);
}

async function rawLogin(
  request: import('@playwright/test').APIRequestContext,
  base: URL,
  user: string,
  password: string,
  origin: string | null,
): Promise<{
  status: number;
  csrf: string;
  cookie: string;
  setCookie: string;
  body: string;
  json: Record<string, unknown>;
}> {
  const response = await request.post(new URL('demo/session', base).href, {
    headers: {
      'content-type': 'application/json',
      ...(origin === null ? {} : { origin }),
    },
    data: JSON.stringify({ user, password }),
  });
  const body = await response.text();
  const headers = response.headers();
  const setCookie = headers['set-cookie'] ?? '';
  const json = JSON.parse(body) as Record<string, unknown>;
  return {
    status: response.status(),
    csrf: typeof json.csrfToken === 'string' ? json.csrfToken : '',
    cookie: setCookie === '' ? '' : parseCookie(setCookie, COOKIE),
    setCookie,
    body,
    json,
  };
}

function commentPayload(
  submissionId: string,
  text: string,
  audience: 'participants' | 'internal' = 'participants',
): string {
  return JSON.stringify({
    scope: {
      tenantId: TENANT,
      subject: { type: INCIDENT.type, id: INCIDENT.id },
    },
    submissionId,
    audience,
    body: { format: 'plain', text },
  });
}

test.describe('T4 independent real-HTTP vertical slice', () => {
  test('A02/I01: real post survives refresh/re-login and requester bodies never disclose internal rows', async ({
    env,
    page,
  }) => {
    const marker = 'TK4-INDEPENDENT-VISIBLE-1001';
    await env.signIn(page, 'agent');

    // The agent sees the internal note and can post a participants comment.
    await expect(
      page.getByText('IT-INTERNAL-SECRET-1001', { exact: false }),
    ).toBeVisible();
    await page.locator('input[type="radio"][value="participants"]').check();
    await page.locator('textarea.composer-text').fill(marker);
    await page.locator('button.composer-submit').click();

    await expect
      .poll(() => entriesWithText(env, INCIDENT, marker).length, {
        timeout: 15_000,
      })
      .toBe(1);
    const entryRows = entriesWithText(env, INCIDENT, marker);
    expect(entryRows).toHaveLength(1);
    expect(entryRows[0]!.audience).toBe('participants');
    expect(submissionIdForEntry(env, entryRows[0]!.entry_id)).toMatch(
      /^[0-9a-f-]{36}$/u,
    );

    await expect(page.locator('textarea.composer-text')).toHaveValue('');
    await expect(
      page.locator('#app-panel [part~="entry"]').filter({ hasText: marker }),
    ).toHaveCount(1);

    // Refresh + explicit re-login: the committed row comes back from SQLite.
    await page.reload();
    await page.locator('#role-buttons button[data-role="agent"]').click();
    await expect(page.locator('#app-panel')).toHaveAttribute(
      'data-viewer-key',
      'viewer_agent_a',
    );
    await expect(
      page.getByText(marker, { exact: false }),
    ).toBeVisible();
    await expect(
      page.getByText('IT-INTERNAL-SECRET-1001', { exact: false }),
    ).toBeVisible();

    // Record switch must not carry the incident row into the purchase record.
    await env.switchRecord(page, 'purchase');
    await expect(page.getByText(marker, { exact: false })).toHaveCount(0);
    await expect(
      page.getByText('PR-PARTICIPANT-VISIBLE-2001', { exact: false }),
    ).toBeVisible();
    await expect(
      page.getByText('BUDGET-SECRET-2001', { exact: false }),
    ).toBeVisible();

    // Switch viewer, then inspect every actual JSON body from the requester's
    // sessions (purchase list + incident list after the record switch).
    const requesterBodies = collectJsonBodies(page);
    await env.switchRole(page, 'requester');
    await env.switchRecord(page, 'incident');
    await expect(
      page.getByText(marker, { exact: false }),
    ).toBeVisible();
    await expect(
      page.getByText('IT-INTERNAL-SECRET-1001', { exact: false }),
    ).toHaveCount(0);
    await requesterBodies.settle();

    expect(requesterBodies.bodies.length).toBeGreaterThanOrEqual(2);
    let sawParticipantsBody = false;
    for (const { url, body } of requesterBodies.bodies) {
      if (!url.includes('/api/timeline')) {
        continue;
      }
      for (const markerText of INTERNAL_MARKERS) {
        expect(body, `${url} leaked ${markerText}`).not.toContain(markerText);
      }
      expect(body, `${url} leaked an internal audience field`).not.toContain(
        '"audience":"internal"',
      );
      if (body.includes('INC-PARTICIPANT-VISIBLE-1001')) {
        sawParticipantsBody = true;
      }
    }
    expect(sawParticipantsBody).toBe(true);

    // The internal rows still exist in SQLite; the requester's absence of them
    // is an authorization result, not missing data.
    const internalRows = visibleEntries(env, INCIDENT).filter(
      (row) => row.audience === 'internal',
    );
    expect(internalRows.length).toBeGreaterThanOrEqual(1);
  });

  test('C04: a lost commit response resolves to the same ID and exactly one DB row', async ({
    env,
    page,
  }) => {
    const marker = 'TK4-INDEPENDENT-LOST-RESPONSE-2001';
    const posted = collectPostedComments(page);
    const statusResponses: { url: string; body: string }[] = [];
    page.on('response', (response: Response) => {
      if (
        response.url().includes('/api/timeline/submissions/') &&
        isJsonResponse(response)
      ) {
        void response
          .text()
          .then((body) => statusResponses.push({ url: response.url(), body }))
          .catch(() => {});
      }
    });

    await env.signIn(page, 'agent');
    await page.locator('input[type="radio"][value="participants"]').check();
    const armed = (await env.action('arm-drop-response')) as { armed: boolean };
    expect(armed.armed).toBe(true);

    await page.locator('textarea.composer-text').fill(marker);
    await page.locator('button.composer-submit').click();

    // The reference host committed and then dropped the HTTP response: the
    // composer must enter unknown (retry is only offered for unknown).
    await expect(page.locator('button.composer-retry')).toBeVisible({
      timeout: 15_000,
    });

    const rows = entriesWithText(env, INCIDENT, marker);
    expect(rows).toHaveLength(1);
    const entryId = rows[0]!.entry_id;
    const submissionId = submissionIdForEntry(env, entryId);
    expect(submissionId).toMatch(/^[0-9a-f-]{36}$/u);

    // The browser must resolve the original ID, not mint a new one.
    await expect
      .poll(() => posted.bodies.length, { timeout: 15_000 })
      .toBe(1);
    expect(posted.bodies[0]!.submissionId).toBe(submissionId);
    expect(posted.bodies[0]!.text).toBe(marker);
    expect(posted.bodies[0]!.audience).toBe('participants');

    // Automatic follow-up or the explicit button; both use the same ID.
    const sawLookup = (): boolean =>
      statusResponses.some(({ url }) =>
        url.includes(`/submissions/${encodeURIComponent(submissionId)}`),
      );
    if (!sawLookup()) {
      const resolveButton = page.locator('button.composer-resolve');
      try {
        if (await resolveButton.isVisible()) {
          await resolveButton.click({ timeout: 2_000 });
        }
      } catch {
        // The automatic follow-up may have hidden the button first.
      }
    }
    await expect.poll(sawLookup, { timeout: 15_000 }).toBe(true);
    const lookup = statusResponses.find(({ url }) =>
      url.includes(`/submissions/${encodeURIComponent(submissionId)}`),
    )!;
    const status = JSON.parse(lookup.body) as {
      status: string;
      receipt?: {
        submissionId?: string;
        entryId?: string;
        scope?: { tenantId?: string; subject?: { type?: string; id?: string } };
      };
    };
    expect(status.status).toBe('committed');
    expect(status.receipt?.submissionId).toBe(submissionId);
    expect(status.receipt?.entryId).toBe(entryId);
    expect(status.receipt?.scope?.tenantId).toBe(TENANT);
    expect(status.receipt?.scope?.subject?.type).toBe(INCIDENT.type);
    expect(status.receipt?.scope?.subject?.id).toBe(INCIDENT.id);

    // One logical commit: one entry, one submission row, no second ID.
    expect(entriesWithText(env, INCIDENT, marker)).toHaveLength(1);
    expect(
      env.dbQuery<{ n: number }>(
        'SELECT COUNT(*) AS n FROM timeline_submission WHERE submission_id = ?',
        submissionId,
      )[0]!.n,
    ).toBe(1);
    expect(
      env.dbQuery<{ n: number }>(
        'SELECT COUNT(*) AS n FROM timeline_submission WHERE entry_id = ?',
        entryId,
      )[0]!.n,
    ).toBe(1);
    // Committed clears the frozen editor and the entry is refreshed in.
    await expect(page.locator('textarea.composer-text')).toHaveValue('', {
      timeout: 15_000,
    });
    await expect(
      page.locator('#app-panel [part~="entry"]').filter({ hasText: marker }),
    ).toHaveCount(1);
  });

  test('A04: access downgrade discards the draft and a late old list cannot restore old rows', async ({
    env,
    page,
  }) => {
    const draft = 'TK4-INDEPENDENT-DRAFT-MUST-VANISH-3001';
    const sseRequest = page.waitForRequest((request) =>
      request.url().includes('/events'),
    );
    await env.signIn(page, 'agent');
    await sseRequest;
    await page.waitForTimeout(200);

    await expect(
      page.getByText('IT-INTERNAL-SECRET-1001', { exact: false }),
    ).toBeVisible({ timeout: 10_000 });
    await page.locator('input[type="radio"][value="participants"]').check();
    await page.locator('textarea.composer-text').fill(draft);
    await expect(page.locator('textarea.composer-text')).toHaveValue(draft);

    const listBodies = collectJsonBodies(page);
    const downgradedRequestStarted = page.waitForRequest(
      (request) =>
        request.method() === 'GET' &&
        request.url().includes('/api/timeline?') &&
        !request.url().includes('/submissions/'),
    );
    await env.action('delay-next-list', { delayMs: 2_000 });
    // Downgrade: participants only. SSE triggers invalidate + refresh; the
    // bridge buffers that refresh response and delivers it late.
    await env.action('set-access', {
      role: 'agent',
      record: 'incident',
      read: ['participants'],
      comment: ['participants'],
    });
    await downgradedRequestStarted;

    // The old DOM/draft is discarded immediately, before the late response.
    await expect(page.locator('textarea.composer-text')).toHaveValue('', {
      timeout: 5_000,
    });
    await expect(
      page.getByText('IT-INTERNAL-SECRET-1001', { exact: false }),
    ).toHaveCount(0);
    // Let the upstream compute the downgraded projection before re-granting.
    await page.waitForTimeout(400);

    // Re-grant while the first list is still in flight; this response is fast.
    await env.action('set-access', {
      role: 'agent',
      record: 'incident',
      read: ['participants', 'internal'],
      comment: ['participants', 'internal'],
    });
    await expect(
      page.getByText('IT-INTERNAL-SECRET-1001', { exact: false }),
    ).toBeVisible({ timeout: 10_000 });

    // After the delayed downgraded response has arrived, the accessVersion
    // check must have discarded it: internal rows stay visible, draft stays
    // gone and no old response body floods the page back in.
    await page.waitForTimeout(2_600);
    await expect(
      page.getByText('IT-INTERNAL-SECRET-1001', { exact: false }),
    ).toBeVisible();
    await expect(page.locator('textarea.composer-text')).toHaveValue('');
    await expect(page.getByText(draft, { exact: false })).toHaveCount(0);
    await listBodies.settle();

    const listBodiesSeen = listBodies.bodies.filter(
      ({ url, body }) =>
        url.includes('/api/timeline?') && body.includes('"entries"'),
    );
    expect(listBodiesSeen.length).toBeGreaterThanOrEqual(2);
    // At least one real response was computed under the downgraded ACL and
    // contains no internal row: the late delivery is the one we discarded.
    expect(
      listBodiesSeen.some(
        ({ body }) => !body.includes('IT-INTERNAL-SECRET-1001'),
      ),
    ).toBe(true);
    expect(
      listBodiesSeen.some(({ body }) =>
        body.includes('IT-INTERNAL-SECRET-1001'),
      ),
    ).toBe(true);
  });

  test('CSRF/Origin/cookie: HttpOnly cookie never reaches JS and no failed write lands in SQLite', async ({
    env,
    page,
  }) => {
    await env.signIn(page, 'agent');
    const base = envBaseUrl(env);
    const origin = new URL(env.appUrl).origin;

    // The session cookie is HttpOnly + SameSite=Strict; only CSRF is in JS.
    const cookies = await page.context().cookies();
    const sessionCookie = cookies.find((cookie) => cookie.name === COOKIE);
    expect(sessionCookie).toBeDefined();
    expect(sessionCookie!.httpOnly).toBe(true);
    expect(sessionCookie!.sameSite).toBe('Strict');
    expect(sessionCookie!.path).toBe('/');
    const documentCookie = await page.evaluate(() => document.cookie);
    expect(documentCookie).not.toContain(COOKIE);
    expect(documentCookie).not.toContain(sessionCookie!.value);

    // Login uses a disposable context: its cookie must not leak into the
    // negative-request jar below. Only the explicit Cookie header is used
    // there, so the "no cookie" case is a true no-cookie request.
    const loginApi = await playwrightRequest.newContext();
    let login: Awaited<ReturnType<typeof rawLogin>>;
    try {
      login = await rawLogin(
        loginApi,
        base,
        'agent-a',
        'demo-agent-a',
        origin,
      );
    } finally {
      await loginApi.dispose();
    }
    expect(login.status).toBe(200);
    expect(login.setCookie).toContain('HttpOnly');
    expect(login.setCookie).toContain('SameSite=Strict');
    expect(login.setCookie).toContain('Path=/');
    expect(login.csrf.length).toBeGreaterThan(16);
    expect(login.cookie.length).toBeGreaterThan(16);
    expect(login.csrf).not.toBe(login.cookie);
    expect(login.body).not.toContain(login.cookie);
    expect(login.body).not.toContain(COOKIE);
    expect(Object.keys(login.json).sort()).toEqual(['csrfToken', 'viewer']);

    const entriesBefore = countEntries(env);
    const submissionsBefore = countSubmissions(env);
    const marker = 'TK4-INDEPENDENT-CSRF-MUST-NOT-WRITE-4001';
    const submissionId = randomUUID();
    const payload = commentPayload(submissionId, marker);
    const url = new URL('api/timeline/comments', base).href;
    const jsonHeaders = {
      'content-type': 'application/json',
      origin,
      cookie: `${COOKIE}=${encodeURIComponent(login.cookie)}`,
    };

    // A jar that never performed a login: only explicit headers are sent.
    const api = await playwrightRequest.newContext();
    try {
      // Read endpoint: origin is not required but the response is private.
      const list = await api.get(
        `${new URL('api/timeline', base).href}?tenantId=${TENANT}&subjectType=${INCIDENT.type}&subjectId=${INCIDENT.id}&limit=10`,
        {
          headers: {
            cookie: `${COOKIE}=${encodeURIComponent(login.cookie)}`,
          },
        },
      );
      expect(list.status()).toBe(200);
      expect(list.headers()['cache-control']).toBe('no-store');
      expect(list.headers()['x-content-type-options']).toBe('nosniff');

      const noCsrf = await api.post(url, {
        headers: jsonHeaders,
        data: payload,
      });
      expect(noCsrf.status()).toBe(403);
      const noCsrfBody = await noCsrf.text();
      expect(JSON.parse(noCsrfBody).error.code).toBe('ACCESS_DENIED');
      expect(noCsrfBody).not.toContain(login.cookie);

      const wrongCsrf = await api.post(url, {
        headers: { ...jsonHeaders, 'x-timeline-csrf': 'not-the-token' },
        data: payload,
      });
      expect(wrongCsrf.status()).toBe(403);
      expect((await wrongCsrf.json()).error.code).toBe('ACCESS_DENIED');

      const wrongOrigin = await api.post(url, {
        headers: {
          'content-type': 'application/json',
          origin: 'http://127.0.0.1:9',
          cookie: `${COOKIE}=${encodeURIComponent(login.cookie)}`,
          'x-timeline-csrf': login.csrf,
        },
        data: payload,
      });
      expect(wrongOrigin.status()).toBe(403);
      expect((await wrongOrigin.json()).error.code).toBe('ACCESS_DENIED');

      // No Cookie header and no cookie in this context's jar.
      const noCookie = await api.post(url, {
        headers: {
          'content-type': 'application/json',
          origin,
          'x-timeline-csrf': login.csrf,
        },
        data: payload,
      });
      expect(noCookie.status()).toBe(401);
      expect((await noCookie.json()).error.code).toBe('SESSION_EXPIRED');

      // None of the rejected requests wrote anything.
      expect(countEntries(env)).toBe(entriesBefore);
      expect(countSubmissions(env)).toBe(submissionsBefore);
      expect(entriesWithText(env, INCIDENT, marker)).toHaveLength(0);

      // Positive control proves the endpoint itself works with all checks.
      const accepted = await api.post(url, {
        headers: { ...jsonHeaders, 'x-timeline-csrf': login.csrf },
        data: payload,
      });
      expect(accepted.status()).toBe(200);
      const status = (await accepted.json()) as {
        status: string;
        receipt?: { submissionId?: string };
      };
      expect(status.status).toBe('committed');
      expect(status.receipt?.submissionId).toBe(submissionId);
      expect(countEntries(env)).toBe(entriesBefore + 1);
      expect(countSubmissions(env)).toBe(submissionsBefore + 1);
      expect(entriesWithText(env, INCIDENT, marker)).toHaveLength(1);
    } finally {
      await api.dispose();
    }
  });

  test('control token/URL never reach browser assets, DOM or normal responses; only bearer drives control', async ({
    env,
    page,
    request,
  }) => {
    const state: RuntimeState = readRuntimeState();
    const controlOrigin = new URL(state.controlUrl).origin;
    const controlHostPort = new URL(state.controlUrl).host;

    const requestUrls: string[] = [];
    const responseBodies = collectJsonBodies(page);
    page.on('request', (req: Request) => requestUrls.push(req.url()));

    await env.signIn(page, 'agent');
    await expect(page.locator('#timeline-mount [part~="entry"]').first()).toBeVisible();

    const bundle = await page.evaluate(async () => {
      const response = await fetch('/apps/integration/main.ts');
      return await response.text();
    });
    const dom = await page.content();
    const resources = await page.evaluate(() =>
      performance
        .getEntriesByType('resource')
        .map((entry) => entry.name),
    );
    await responseBodies.settle();
    const allNetworkText = [
      ...responseBodies.bodies.map(({ url, body }) => `${url}\n${body}`),
      ...requestUrls,
      ...resources,
      bundle,
      dom,
    ].join('\n');
    expect(allNetworkText).not.toContain(state.controlToken);
    expect(allNetworkText).not.toContain(state.controlUrl);
    expect(allNetworkText).not.toContain(controlOrigin);
    expect(
      requestUrls.some((url) => url.includes(controlHostPort)),
    ).toBe(false);
    // The trusted token is not embedded in the page or its scripts.
    const scripts = await page.evaluate(() =>
      [...document.scripts].map((script) => script.src || script.textContent || ''),
    );
    expect(scripts.join('\n')).not.toContain(state.controlToken);

    // Control requires its bearer token, never a browser session/CSRF.
    const noAuth = await request.get(`${state.controlUrl}/health`);
    expect(noAuth.status()).toBe(401);
    expect((await noAuth.json()).error.code).toBe('ACCESS_DENIED');
    const wrongToken = await request.get(`${state.controlUrl}/health`, {
      headers: { authorization: 'Bearer wrong-token' },
    });
    expect(wrongToken.status()).toBe(401);

    const cookies = await page.context().cookies();
    const sessionCookie = cookies.find((cookie) => cookie.name === COOKIE)!;
    const withCookieOnly = await request.get(`${state.controlUrl}/health`, {
      headers: {
        cookie: `${COOKIE}=${encodeURIComponent(sessionCookie.value)}`,
        'x-timeline-csrf': 'any',
        origin: new URL(env.appUrl).origin,
      },
    });
    expect(withCookieOnly.status()).toBe(401);
    expect((await withCookieOnly.json()).error.code).toBe('ACCESS_DENIED');

    // The environment list is shared by the whole parallel run, so its count
    // must not be compared across tests. Prove the boundary on this test's own
    // environment resource instead: a cookie-only or anonymous POST must be
    // rejected and must not replace/alter that environment.
    const ownPath = `${state.controlUrl}/environments/${encodeURIComponent(env.info.id)}`;
    const auth = { authorization: `Bearer ${state.controlToken}` };
    const ownBefore = await request.get(ownPath, { headers: auth });
    expect(ownBefore.status()).toBe(200);
    const ownBeforeBody = (await ownBefore.json()) as {
      id: string;
      databasePath: string;
    };
    expect(ownBeforeBody.id).toBe(env.info.id);
    expect(ownBeforeBody.databasePath).toBe(env.databasePath);

    const anonymousPost = await request.post(
      `${state.controlUrl}/environments`,
    );
    expect(anonymousPost.status()).toBe(401);
    expect((await anonymousPost.json()).error.code).toBe('ACCESS_DENIED');
    const cookiePost = await request.post(
      `${state.controlUrl}/environments`,
      {
        headers: {
          cookie: `${COOKIE}=${encodeURIComponent(sessionCookie.value)}`,
        },
      },
    );
    expect(cookiePost.status()).toBe(401);
    expect((await cookiePost.json()).error.code).toBe('ACCESS_DENIED');

    const ownAfter = await request.get(ownPath, { headers: auth });
    expect(ownAfter.status()).toBe(200);
    const ownAfterBody = (await ownAfter.json()) as {
      id: string;
      databasePath: string;
    };
    expect(ownAfterBody.id).toBe(ownBeforeBody.id);
    expect(ownAfterBody.databasePath).toBe(ownBeforeBody.databasePath);
    const health = await request.get(`${state.controlUrl}/health`, {
      headers: { authorization: `Bearer ${state.controlToken}` },
    });
    expect(health.status()).toBe(200);
    expect((await health.json()).ok).toBe(true);

    // The demo bridge exposes only the reference host, not control routes.
    const base = envBaseUrl(env);
    const forged = await request.get(new URL('health', base).href, {
      headers: { authorization: `Bearer ${state.controlToken}` },
    });
    expect(forged.status()).not.toBe(200);
    expect(await forged.text()).not.toContain('environments');
    const forgedList = await request.get(new URL('environments', base).href, {
      headers: { authorization: `Bearer ${state.controlToken}` },
    });
    expect(forgedList.status()).not.toBe(200);
    expect(await forgedList.text()).not.toContain('"environments"');

    // Page JS cannot read the cross-origin control endpoint.
    const crossOrigin = await page.evaluate(async (url) => {
      try {
        const response = await fetch(url, { credentials: 'omit' });
        return { ok: true, status: response.status };
      } catch (error) {
        return { ok: false, name: (error as { name?: string }).name };
      }
    }, `${state.controlUrl}/health`);
    expect(crossOrigin.ok).toBe(false);

    // Demo login is a distinct Origin-gated route; it is not a control API.
    const noOrigin = await request.post(new URL('demo/session', base).href, {
      headers: { 'content-type': 'application/json' },
      data: JSON.stringify({ user: 'agent-a', password: 'demo-agent-a' }),
    });
    expect(noOrigin.status()).toBe(403);
    const evilOrigin = await request.post(new URL('demo/session', base).href, {
      headers: {
        'content-type': 'application/json',
        origin: 'http://127.0.0.1:9',
      },
      data: JSON.stringify({ user: 'agent-a', password: 'demo-agent-a' }),
    });
    expect(evilOrigin.status()).toBe(403);
    const allowed = await request.post(new URL('demo/session', base).href, {
      headers: {
        'content-type': 'application/json',
        origin: new URL(env.appUrl).origin,
      },
      data: JSON.stringify({ user: 'agent-a', password: 'demo-agent-a' }),
    });
    expect(allowed.status()).toBe(200);
    expect(await allowed.text()).not.toContain(state.controlToken);
  });

  test('same-origin per-environment sessions do not cross the /env/<id>/ boundary', async ({
    env,
    page,
    request,
  }) => {
    const state = readRuntimeState();
    const auth = { authorization: `Bearer ${state.controlToken}` };
    const created = await request.post(`${state.controlUrl}/environments`, {
      headers: auth,
    });
    expect(created.status()).toBe(201);
    const second = (await created.json()) as {
      id: string;
      appUrl: string;
      databasePath: string;
      counts: Record<string, number | null>;
    };
    try {
      expect(second.id).not.toBe(env.info.id);
      expect(second.counts.entries).toBeGreaterThan(0);

      await env.signIn(page, 'agent');
      const cookies = await page.context().cookies();
      const sessionCookie = cookies.find((cookie) => cookie.name === COOKIE)!;
      const cookieHeader = `${COOKIE}=${encodeURIComponent(sessionCookie.value)}`;

      const ownBase = envBaseUrl(env);
      const own = await request.get(
        `${new URL('api/timeline', ownBase).href}?tenantId=${TENANT}&subjectType=${INCIDENT.type}&subjectId=${INCIDENT.id}&limit=10`,
        { headers: { cookie: cookieHeader } },
      );
      expect(own.status()).toBe(200);

      const secondBase = new URL(
        `/env/${encodeURIComponent(second.id)}/`,
        env.appUrl,
      );
      const crossEnv = await request.get(
        `${new URL('api/timeline', secondBase).href}?tenantId=${TENANT}&subjectType=${INCIDENT.type}&subjectId=${INCIDENT.id}&limit=10`,
        { headers: { cookie: cookieHeader } },
      );
      expect(crossEnv.status()).toBe(401);
      expect((await crossEnv.json()).error.code).toBe('SESSION_EXPIRED');

      // A wrong environment id is rejected explicitly and never falls back to
      // another environment or to the Vite page.
      const unknown = await request.get(
        `${new URL('/env/does-not-exist/api/timeline', env.appUrl).href}?tenantId=${TENANT}&subjectType=${INCIDENT.type}&subjectId=${INCIDENT.id}&limit=10`,
        { headers: { cookie: cookieHeader } },
      );
      expect(unknown.status()).toBe(404);
      expect((await unknown.json()).error.code).toBe('CONTRACT_INVALID');
    } finally {
      const removed = await request.delete(
        `${state.controlUrl}/environments/${encodeURIComponent(second.id)}`,
        { headers: auth },
      );
      expect(removed.status()).toBe(200);
      expect((await removed.json()).removed).toBe(true);
    }
  });

  test('I02: three same-correlation events stay distinct and rendering/re-delivery never re-runs the effect', async ({
    env,
    page,
  }) => {
    const first = (await env.action('ingest-business-trio')) as {
      entryIds: string[];
      deduped: boolean[];
      correlationId: string;
      externalEffects: number;
    };
    expect(first.entryIds).toHaveLength(3);
    expect(new Set(first.entryIds).size).toBe(3);
    expect(first.deduped).toEqual([false, false, false]);
    expect(first.externalEffects).toBe(1);
    expect(first.correlationId.length).toBeGreaterThan(0);

    const businessRows = visibleEntries(env, INCIDENT).filter((row) =>
      first.entryIds.includes(row.entry_id),
    );
    expect(businessRows).toHaveLength(3);
    expect(new Set(businessRows.map((row) => row.event_type))).toEqual(
      new Set([
        'approval.decided',
        'operation.committed',
        'fulfillment.completed',
      ]),
    );

    const beforeRender = await env.refreshInfo();
    await env.signIn(page, 'agent');
    // Three distinct semantic labels/rows, not one merged correlation row.
    await expect(
      page.getByText('承認者Dが申請を承認しました。', { exact: false }),
    ).toBeVisible();
    await expect(
      page.getByText('業務システムで申請の確定処理が完了しました。', {
        exact: false,
      }),
    ).toBeVisible();
    await expect(
      page.getByText('外部購買処理の完了を確認しました。', { exact: false }),
    ).toBeVisible();
    await expect(
      page
        .locator('#app-panel [part~="entry"]')
        .filter({ hasText: '承認者Dが申請を承認しました。' }),
    ).toHaveCount(1);
    await expect(
      page
        .locator('#app-panel [part~="entry"]')
        .filter({ hasText: '業務システムで申請の確定処理が完了しました。' }),
    ).toHaveCount(1);
    await expect(
      page
        .locator('#app-panel [part~="entry"]')
        .filter({ hasText: '外部購買処理の完了を確認しました。' }),
    ).toHaveCount(1);

    const afterRender = await env.refreshInfo();
    expect(afterRender.business.ingestCalls).toBe(
      beforeRender.business.ingestCalls,
    );
    expect(afterRender.business.externalEffects).toBe(
      beforeRender.business.externalEffects,
    );

    // A second render (reload + re-login) still does not re-execute anything.
    await page.reload();
    await page.locator('#role-buttons button[data-role="agent"]').click();
    await expect(
      page.getByText('外部購買処理の完了を確認しました。', { exact: false }),
    ).toBeVisible();
    const afterReload = await env.refreshInfo();
    expect(afterReload.business.ingestCalls).toBe(
      beforeRender.business.ingestCalls,
    );
    expect(afterReload.business.externalEffects).toBe(
      beforeRender.business.externalEffects,
    );

    // Re-delivering the same source events dedupes all three and adds no row
    // and no second external effect.
    const again = (await env.action('ingest-business-trio')) as {
      entryIds: string[];
      deduped: boolean[];
    };
    expect(again.deduped).toEqual([true, true, true]);
    expect(again.entryIds).toEqual(first.entryIds);
    const afterDedupe = await env.refreshInfo();
    expect(afterDedupe.business.externalEffects).toBe(
      first.externalEffects,
    );
    const dedupRows = env.dbQuery<{ n: number }>(
      `SELECT COUNT(*) AS n
         FROM timeline_source_dedup d
         JOIN timeline_scope s ON s.scope_key = d.scope_key
        WHERE s.tenant_id = ? AND s.subject_type = ? AND s.subject_id = ?
          AND d.source_name = 'timelinekit-integration-business'`,
      TENANT,
      INCIDENT.type,
      INCIDENT.id,
    );
    expect(Number(dedupRows[0]!.n)).toBe(3);
    expect(visibleEntries(env, INCIDENT).filter(
      (row) => row.event_type === 'fulfillment.completed',
    )).toHaveLength(1);
  });

  test('late privileged login keeps auth busy until it settles and cannot overwrite the next session', async ({
    env,
    page,
  }) => {
    let loginPosts = 0;
    page.on('request', (request: Request) => {
      if (
        request.method() === 'POST' &&
        request.url().includes('/demo/session')
      ) {
        loginPosts += 1;
      }
    });

    // Requester is signed in first so the app panel is visible.
    await env.signIn(page, 'requester');
    await expect(page.locator('#app-panel')).toHaveAttribute(
      'data-viewer-key',
      'viewer_requester_b',
    );
    const postsBeforeSwitch = loginPosts;

    let releaseAgentLogin!: () => void;
    const agentLoginGate = new Promise<void>((resolve) => {
      releaseAgentLogin = resolve;
    });
    let agentResponseReady = false;
    await page.route('**/demo/session', async (route) => {
      const body = route.request().postDataJSON() as { user?: string };
      if (body.user !== 'agent-a') {
        await route.continue();
        return;
      }
      // Real server response; only its delivery to the page is delayed.
      const response = await route.fetch();
      agentResponseReady = true;
      await agentLoginGate;
      await route.fulfill({ response });
    });

    await page.selectOption('#role-select', 'agent');
    await page.locator('#switch-role-button').click();
    await expect.poll(() => agentResponseReady, { timeout: 10_000 }).toBe(true);
    expect(loginPosts).toBe(postsBeforeSwitch + 1);

    // Sign out while the privileged login is still in flight.
    await page.locator('#signout-button').click();
    await expect(page.locator('#signin-panel')).toBeVisible();
    await expect(page.locator('#app-panel')).toBeHidden();

    // The old network request is still unsettled: no new login may start and
    // the controls that could start one must stay disabled. Releasing only the
    // UI epoch is not enough because the Set-Cookie side effect is not
    // cancellable.
    const requesterButton = page.locator(
      '#role-buttons button[data-role="requester"]',
    );
    await expect(requesterButton).toBeDisabled();
    await expect(page.locator('#role-select')).toBeDisabled();
    await expect(page.locator('#switch-role-button')).toBeDisabled();
    await page.waitForTimeout(300);
    expect(loginPosts).toBe(postsBeforeSwitch + 1);
    await expect(page.locator('#app-panel')).toBeHidden();

    // Let the real delayed login response settle. It must not resurrect the
    // signed-out UI, and after settle a fresh login is allowed again.
    releaseAgentLogin();
    await expect(requesterButton).toBeEnabled({ timeout: 10_000 });
    await expect(page.locator('#switch-role-button')).toBeEnabled();
    await expect(page.locator('#app-panel')).toBeHidden();
    await expect(page.locator('#signin-panel')).toBeVisible();

    // The deliberately later requester login must be the effective session:
    // no internal rows may appear in the UI or in any JSON response body.
    const requesterBodies = collectJsonBodies(page);
    await requesterButton.click();
    await expect(page.locator('#app-panel')).toHaveAttribute(
      'data-role',
      'requester',
    );
    await expect(page.locator('#app-panel')).toHaveAttribute(
      'data-viewer-key',
      'viewer_requester_b',
    );
    await expect(
      page.getByText('IT-INTERNAL-SECRET-1001', { exact: false }),
    ).toHaveCount(0);
    await expect(
      page.getByText('INC-PARTICIPANT-VISIBLE-1001', { exact: false }),
    ).toBeVisible();
    await requesterBodies.settle();
    expect(requesterBodies.bodies.length).toBeGreaterThan(0);
    let sawParticipantBody = false;
    for (const { url, body } of requesterBodies.bodies) {
      if (!url.includes('/api/timeline')) {
        continue;
      }
      for (const markerText of INTERNAL_MARKERS) {
        expect(body, `${url} leaked ${markerText}`).not.toContain(markerText);
      }
      expect(body, `${url} leaked an internal audience field`).not.toContain(
        '"audience":"internal"',
      );
      if (body.includes('INC-PARTICIPANT-VISIBLE-1001')) {
        sawParticipantBody = true;
      }
    }
    expect(sawParticipantBody).toBe(true);
    expect(loginPosts).toBe(postsBeforeSwitch + 2);
  });
});

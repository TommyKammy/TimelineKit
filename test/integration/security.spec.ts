import { statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { test, expect, readRuntimeState } from './support/fixtures.js';

type LoginBody = {
  viewer?: { viewerKey?: string; actor?: { label?: string } };
  csrfToken?: string;
  token?: string;
  [key: string]: unknown;
};

test.describe('trusted boundaries', () => {
  test('HttpOnly cookie, CSRF-only login JSON, and no session/token in the DOM', async ({
    env,
    page,
  }) => {
    const loginResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.url().endsWith('/demo/session'),
    );
    await env.signIn(page, 'agent');
    const body = (await (await loginResponse).json()) as LoginBody;

    expect(body.viewer?.viewerKey).toBe('viewer_agent_a');
    expect(typeof body.csrfToken).toBe('string');
    expect(body.token).toBeUndefined();
    expect(Object.keys(body).sort()).toEqual(['csrfToken', 'viewer']);

    // The browser cannot read the session cookie from script.
    const cookies = await page.evaluate(() => document.cookie);
    expect(cookies).not.toContain('tk_session');
    expect(await page.evaluate(() => localStorage.length)).toBe(0);
    expect(await page.evaluate(() => sessionStorage.length)).toBe(0);

    // The control token and state file location are never in the page markup.
    const html = await page.content();
    const state = readRuntimeState();
    expect(html).not.toContain(state.controlToken);
    expect(html).not.toContain(state.controlUrl);

    const statePath =
      process.env.TIMELINEKIT_INTEGRATION_STATE ??
      join(tmpdir(), 'timelinekit-integration-playwright-state.json');
    const mode = statSync(statePath).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  test('the browser cannot mint business events or mutate normal host routes', async ({
    env,
    page,
  }) => {
    await env.signIn(page, 'agent');
    const before = await env.refreshInfo();

    const attempts = await page.evaluate(async () => {
      const id = new URLSearchParams(location.search).get('env') ?? 'dev';
      const base = `/env/${encodeURIComponent(id)}`;
      const results: { path: string; status: number }[] = [];
      for (const path of [
        '/api/timeline/events',
        '/api/integration/ingest',
        '/api/timeline/business',
      ]) {
        const response = await fetch(`${base}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ eventType: 'approval.decided' }),
        });
        results.push({ path, status: response.status });
      }
      return results;
    });

    for (const attempt of attempts) {
      expect(attempt.status).toBeGreaterThanOrEqual(400);
    }

    // Demo login is closed: an access payload is rejected, not applied.
    const escalated = await page.evaluate(async () => {
      const id = new URLSearchParams(location.search).get('env') ?? 'dev';
      const response = await fetch(
        `/env/${encodeURIComponent(id)}/demo/session`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            user: 'requester-b',
            password: 'demo-requester-b',
            access: {
              scopes: [
                {
                  subject: { type: 'incident', id: 'INC-1001' },
                  read: ['participants', 'internal'],
                },
              ],
            },
          }),
        },
      );
      return response.status;
    });
    expect(escalated).toBe(422);

    const after = await env.refreshInfo();
    expect(after.counts.entries).toBe(before.counts.entries);
    expect(after.business.ingestCalls).toBe(before.business.ingestCalls);
    expect(after.business.externalEffects).toBe(before.business.externalEffects);
  });

  test('the reference API derives the actor from the session, not the payload or headers', async ({
    env,
    page,
  }) => {
    const loginResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.url().endsWith('/demo/session'),
    );
    await env.signIn(page, 'requester');
    const login = (await (await loginResponse).json()) as LoginBody;
    const csrf = login.csrfToken!;
    const before = await env.refreshInfo();

    // A forged actor property in the closed DTO is rejected outright.
    const forged = await page.evaluate(
      async ({ csrfToken }) => {
        const id = new URLSearchParams(location.search).get('env') ?? 'dev';
        const response = await fetch(
          `/env/${encodeURIComponent(id)}/api/timeline/comments`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-timeline-csrf': csrfToken,
              'x-actor': 'attacker',
            },
            body: JSON.stringify({
              scope: {
                tenantId: 'tenant_itsm_demo',
                subject: { type: 'incident', id: 'INC-1001' },
              },
              submissionId: 'security-forged-actor',
              audience: 'participants',
              body: { format: 'plain', text: 'forged actor' },
              actor: { kind: 'user', label: '攻撃者' },
            }),
          },
        );
        return response.status;
      },
      { csrfToken: csrf },
    );
    expect(forged).toBe(422);
    expect((await env.refreshInfo()).counts.submissions).toBe(
      before.counts.submissions,
    );

    // An X-Actor header is ignored; the server uses the requester identity.
    const accepted = await page.evaluate(
      async ({ csrfToken }) => {
        const id = new URLSearchParams(location.search).get('env') ?? 'dev';
        const response = await fetch(
          `/env/${encodeURIComponent(id)}/api/timeline/comments`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-timeline-csrf': csrfToken,
              'x-actor': 'attacker',
            },
            body: JSON.stringify({
              scope: {
                tenantId: 'tenant_itsm_demo',
                subject: { type: 'incident', id: 'INC-1001' },
              },
              submissionId: 'security-header-ignored',
              audience: 'participants',
              body: { format: 'plain', text: 'header actor must be ignored' },
            }),
          },
        );
        return response.status;
      },
      { csrfToken: csrf },
    );
    expect(accepted).toBe(200);
    const rows = env.dbQuery<{ actor_json: string }>(
      'SELECT actor_json FROM timeline_entry WHERE content_json LIKE ?',
      '%header actor must be ignored%',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actor_json).toContain('利用者B');
    expect(rows[0]?.actor_json).not.toContain('attacker');
    expect(rows[0]?.actor_json).not.toContain('攻撃者');
  });

  test('control actions require the bearer token and another tenant returns no rows', async ({
    env,
    page,
    request,
  }) => {
    const state = readRuntimeState();
    const unauthenticated = await request.post(
      `${state.controlUrl}/environments`,
    );
    expect(unauthenticated.status()).toBe(401);
    const wrongToken = await request.post(`${state.controlUrl}/environments`, {
      headers: { authorization: 'Bearer not-the-token' },
    });
    expect(wrongToken.status()).toBe(401);

    await env.signIn(page, 'agent');
    const otherTenant = await page.evaluate(async () => {
      const id = new URLSearchParams(location.search).get('env') ?? 'dev';
      const response = await fetch(
        `/env/${encodeURIComponent(id)}/api/timeline?tenantId=tenant_other&subjectType=incident&subjectId=INC-1001&limit=10`,
      );
      return { status: response.status, body: await response.text() };
    });
    expect(otherTenant.status).toBe(403);
    expect(otherTenant.body).not.toContain('INC-1001 が利用者ポータル');
    expect(otherTenant.body).not.toContain('画面が固まって操作できません');
  });

});

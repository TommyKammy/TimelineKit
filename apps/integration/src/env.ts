/**
 * Per-environment integration host.
 *
 * Each environment owns one dedicated temporary directory, one real SQLite
 * file, one reference host, and (for the C04/C06 fault) two reference HTTP
 * servers that share the same host and database:
 *
 * - the normal server handles every request except an explicitly armed one;
 * - the "drop" server is constructed with the reference host's
 *   `dropResponseAfterCommitOnce` fault, so the first committed submission it
 *   receives is persisted and then loses its HTTP response at the socket.
 *
 * Nothing here is part of the SDK or of the reference host's regular HTTP
 * surface. It is a trusted, loopback-only test/dev control layer.
 */

import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// @ts-ignore Allow explicit .ts specifiers for Node type stripping.
import { createReferenceTimelineHost } from '../../../examples/host/src/host.ts';
// @ts-ignore
import { createReferenceHostServer } from '../../../examples/host/src/http.ts';
// @ts-ignore
import type {
  DemoLoginUser,
  HostAccess,
  HostScopeAccess,
  HostSession,
  ReferenceTimelineHost,
  ReferenceHostServer,
} from '../../../examples/host/src/types.ts';

import type { Audience } from '@timelinekit/core';
// @ts-ignore
import {
  BUSINESS_EVENTS,
  CORRELATION_ID,
  MARKERS,
  RECORDS,
  RECORD_IDS,
  ROLES,
  ROLE_IDS,
  SEED_EVENT_IDS,
  SEED_SUBMISSION_IDS,
  SOURCE_NAME_BUSINESS,
  SOURCE_NAME_SEED,
  TENANT_ID,
  scopeFor,
  type RecordId,
  type RoleDescriptor,
  type RoleId,
} from './domain.ts';

export const COOKIE_NAME = 'tk_session';
export const APP_ORIGIN = 'http://127.0.0.1:4183';

const TEMP_PREFIX = 'timelinekit-integration-';
const ENV_DIR_PREFIX = 'env-';
const FIXED_START_MS = Date.parse('2026-11-30T00:00:00.000Z');

export function assertIntegrationTempRoot(directory: string): string {
  const real = realpathSync(directory);
  const root = realpathSync(tmpdir());
  if (!real.startsWith(`${root}${sep}`)) {
    throw new Error('integration directory escaped the OS temp root');
  }
  if (!real.slice(real.lastIndexOf(sep) + 1).startsWith(TEMP_PREFIX)) {
    throw new Error('integration directory does not carry the test prefix');
  }
  if (!statSync(real).isDirectory()) {
    throw new Error('integration path is not a directory');
  }
  return real;
}

export function createIntegrationTempRoot(): string {
  const created = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
  return assertIntegrationTempRoot(created);
}

export function createEnvironmentDirectory(
  root: string,
  environmentId: string,
): string {
  const parent = assertIntegrationTempRoot(root);
  const directory = join(parent, `${ENV_DIR_PREFIX}${environmentId}`);
  mkdirSync(directory, { recursive: false, mode: 0o700 });
  return directory;
}

function assertEnvironmentDirectory(root: string, directory: string): string {
  const parent = assertIntegrationTempRoot(root);
  const real = realpathSync(directory);
  if (!real.startsWith(`${parent}${sep}${ENV_DIR_PREFIX}`)) {
    throw new Error('refusing to remove a non-environment directory');
  }
  if (!statSync(real).isDirectory()) {
    throw new Error('refusing to remove a non-directory');
  }
  return real;
}

type ScopeGrant = {
  record: RecordId;
  read: readonly Audience[];
  comment: readonly Audience[];
  viewResults: boolean;
};

function grantsFor(role: RoleDescriptor): ScopeGrant[] {
  return role.grants.map((grant) => ({
    record: grant.record,
    read: [...grant.read],
    comment: [...grant.comment],
    viewResults: grant.viewResults,
  }));
}

function accessFromGrants(grants: readonly ScopeGrant[]): HostAccess {
  const scopes: HostScopeAccess[] = grants.map((grant) => ({
    subject: {
      type: RECORDS[grant.record].subjectType,
      id: RECORDS[grant.record].subjectId,
    },
    read: [...grant.read],
    comment: [...grant.comment],
    viewResults: grant.viewResults,
  }));
  return { scopes };
}

function demoUsers(): DemoLoginUser[] {
  return ROLE_IDS.map((roleId) => {
    const role = ROLES[roleId];
    return {
      user: role.user,
      password: role.password,
      viewer: {
        tenantId: TENANT_ID,
        viewerKey: role.viewerKey,
        actor: { ...role.actor },
      },
      access: accessFromGrants(role.grants.map((grant) => ({ ...grant }))),
    };
  });
}

function dbCounts(databasePath: string): Record<string, number | null> {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(databasePath, { readOnly: true });
    const one = (sql: string): number | null => {
      const row = db!.prepare(sql).get() as
        | { value?: unknown }
        | undefined;
      const value = row?.value;
      return typeof value === 'number' || typeof value === 'bigint'
        ? Number(value)
        : null;
    };
    const entries = one('SELECT COUNT(*) AS value FROM timeline_entry');
    const submissions = one('SELECT COUNT(*) AS value FROM timeline_submission');
    const notifications = one('SELECT COUNT(*) AS value FROM timeline_outbox');
    const visible = one(
      "SELECT COUNT(*) AS value FROM timeline_entry WHERE content_state = 'visible'",
    );
    const restricted = one(
      "SELECT COUNT(*) AS value FROM timeline_entry WHERE content_state <> 'visible'",
    );
    return {
      entries,
      submissions,
      notifications,
      visible,
      restricted,
    };
  } catch {
    return {
      entries: null,
      submissions: null,
      notifications: null,
      visible: null,
      restricted: null,
    };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close failure: counts are informational only.
    }
  }
}

export type EnvironmentInfo = {
  readonly id: string;
  readonly directory: string;
  readonly databasePath: string;
  readonly appUrl: string;
  readonly seedEntryIds: Readonly<Record<string, string>>;
  readonly counts: Record<string, number | null>;
  readonly counters: {
    readonly list: number;
    readonly submit: number;
    readonly status: number;
  };
  readonly business: {
    readonly ingestCalls: number;
    readonly externalEffects: number;
    readonly sourceEventIds: readonly string[];
  };
  readonly grants: Readonly<Record<RoleId, readonly ScopeGrant[]>>;
  readonly roles: readonly {
    readonly id: RoleId;
    readonly label: string;
    readonly viewerKey: string;
    readonly user: string;
    readonly password: string;
  }[];
};

type SseClient = {
  readonly response: import('node:http').ServerResponse;
  readonly viewerKey: string;
  readonly tenantId: string;
};

export type IntegrationEnvironment = {
  readonly id: string;
  readonly directory: string;
  readonly databasePath: string;
  readonly appUrl: string;
  info(): EnvironmentInfo;
  action(input: unknown): Promise<unknown>;
  handleSse(
    request: import('node:http').IncomingMessage,
    response: import('node:http').ServerResponse,
  ): void;
  targetFor(method: string, path: string): 'normal' | 'drop';
  takeResponseDelay(method: string, path: string): number;
  noteRequest(method: string, path: string): void;
  trackTimer(timer: ReturnType<typeof setTimeout>): void;
  serverUrl(): string;
  dispose(): Promise<{ readonly removed: boolean; readonly directoryExists: boolean }>;
};

type EnvironmentOptions = {
  id: string;
  root: string;
  databasePath?: string;
  directory?: string;
  managedDirectory?: boolean;
  appUrlBase?: string;
  origin?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function own(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

function readRecordId(value: unknown): RecordId {
  if (value === 'incident' || value === 'purchase') {
    return value;
  }
  throw new TypeError('record must be incident or purchase');
}

function readRoleId(value: unknown): RoleId {
  if (value === 'agent' || value === 'requester') {
    return value;
  }
  throw new TypeError('role must be agent or requester');
}

function readAudiences(value: unknown, name: string): Audience[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new TypeError(`${name} must be an array`);
  }
  const result: Audience[] = [];
  for (const item of value) {
    if (item !== 'participants' && item !== 'internal') {
      throw new TypeError(`${name} contains an unknown audience`);
    }
    if (!result.includes(item)) {
      result.push(item);
    }
  }
  return result;
}

function readDelay(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > 10_000
  ) {
    throw new TypeError('delayMs must be an integer between 0 and 10000');
  }
  return value;
}

export async function createIntegrationEnvironment(
  options: EnvironmentOptions,
): Promise<IntegrationEnvironment> {
  const id = options.id;
  const root = options.root;
  const managedDirectory = options.managedDirectory !== false;
  const directory =
    options.directory ??
    (managedDirectory ? createEnvironmentDirectory(options.root, id) : options.root);
  const databasePath = options.databasePath ?? join(directory, 'timeline.db');
  const origin = options.origin ?? APP_ORIGIN;
  const appUrlBase = options.appUrlBase ?? origin;
  const appUrl = `${appUrlBase}/apps/integration/?env=${encodeURIComponent(id)}`;

  let clock = FIXED_START_MS;
  const now = (): number => {
    clock += 1_000;
    return clock;
  };

  // The demo grants personal bookmarks separately from posting/editing.
  const bookmarks = { canChange: (viewer: string) => viewer === ROLES.agent.viewerKey };
  let host: ReferenceTimelineHost = createReferenceTimelineHost({
    databasePath, bookmarks,
    now,
  });
  let normalServer: ReferenceHostServer | null = null;
  let closed = false;

  const controlSessions = new Map<RoleId, HostSession>();
  const currentGrants = new Map<RoleId, ScopeGrant[]>();
  for (const roleId of ROLE_IDS) {
    currentGrants.set(roleId, grantsFor(ROLES[roleId]));
  }

  const seedEntryIds: Record<string, string> = {};
  const sourceEventIds: string[] = [];
  let ingestCalls = 0;
  let externalEffects = 0;
  let redactions = 0;
  const counters = { list: 0, submit: 0, status: 0 };
  let listDelayNextMs = 0;
  let loginDelayNextMs = 0;
  let dropArmed = false;
  const sseClients = new Set<SseClient>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let heartbeat: ReturnType<typeof setTimeout> | null = null;

  function loginControlSessions(): void {
    controlSessions.clear();
    for (const roleId of ROLE_IDS) {
      const role = ROLES[roleId];
      controlSessions.set(
        roleId,
        host.createSession({
          viewer: {
            tenantId: TENANT_ID,
            viewerKey: role.viewerKey,
            actor: { ...role.actor },
          },
          access: accessFromGrants(currentGrants.get(roleId) ?? []),
        }),
      );
    }
  }

  function seedActivity(
    recordId: RecordId,
    input: {
      sourceEventId: string;
      family: 'activity' | 'change';
      eventType: string;
      summary: string;
      actor: import('@timelinekit/core').ActorView;
      content: import('../../../examples/host/src/types.ts').HostActivityContent;
      occurredAt?: string;
    },
  ): void {
    const delivered = host.ingestSourceEvent({
      scope: scopeFor(RECORDS[recordId]),
      sourceName: SOURCE_NAME_SEED,
      sourceEventId: input.sourceEventId,
      family: input.family,
      eventType: input.eventType,
      audience: 'participants',
      actor: input.actor,
      summary: input.summary,
      content: input.content,
      ...(input.occurredAt === undefined ? {} : { occurredAt: input.occurredAt }),
    });
    seedEntryIds[input.sourceEventId] = delivered.entryId;
  }

  function seedComment(
    key: keyof typeof SEED_SUBMISSION_IDS,
    roleId: RoleId,
    recordId: RecordId,
    audience: Audience,
    text: string,
  ): void {
    const session = controlSessions.get(roleId);
    if (session === undefined) {
      throw new Error('seed session missing');
    }
    const result = host.submitComment(session.token, {
      scope: scopeFor(RECORDS[recordId]),
      submissionId: SEED_SUBMISSION_IDS[key],
      audience,
      body: { format: 'plain', text },
    });
    if (result.status !== 'committed') {
      throw new Error(`seed comment was not committed: ${result.status}`);
    }
    seedEntryIds[key] = result.receipt.entryId;
  }

  function seed(): void {
    const incident = RECORDS.incident;
    const purchase = RECORDS.purchase;

    seedActivity('incident', {
      sourceEventId: SEED_EVENT_IDS.incidentCreated,
      family: 'activity',
      eventType: 'record.created',
      summary: `${incident.subjectId} が利用者ポータルから登録されました。`,
      actor: { kind: 'service', id: 'system_itsm', label: 'ITSM基盤' },
      occurredAt: '2026-11-30T00:02:00.000Z',
      content: {
        kind: 'activity',
        body: { format: 'plain', text: 'お問い合わせ種別: 不具合' },
      },
    });
    seedActivity('incident', {
      sourceEventId: SEED_EVENT_IDS.incidentFieldsChanged,
      family: 'change',
      eventType: 'record.fieldsChanged',
      summary: '状態・優先度・担当者を変更しました。',
      actor: { kind: 'user', id: 'user_agent_a', label: '担当者A' },
      occurredAt: '2026-11-30T00:10:00.000Z',
      content: {
        kind: 'change',
        changes: [
          {
            fieldId: 'status',
            label: '状態',
            before: { state: 'value', value: '新規' },
            after: { state: 'value', value: '対応中' },
          },
          {
            fieldId: 'priority',
            label: '優先度',
            before: { state: 'value', value: '中' },
            after: { state: 'value', value: '高' },
          },
          {
            fieldId: 'assignee',
            label: '担当者',
            before: { state: 'absent' },
            after: { state: 'value', value: '担当者A' },
          },
        ],
      },
    });
    seedComment(
      'incidentRequesterComment',
      'requester',
      'incident',
      'participants',
      `画面が固まって操作できません。再起動しても同じです。\n端末は Windows 11、社内ネットワークです。\n${MARKERS.participantsIncident}`,
    );
    seedComment(
      'incidentAgentInternal',
      'agent',
      'incident',
      'internal',
      `内部メモ: 再現環境で確認中です。資産管理の社内ID ${MARKERS.internalIncident} は関係者へ共有しないでください。`,
    );
    seedComment(
      'incidentAgentComment',
      'agent',
      'incident',
      'participants',
      '調査を開始しました。再現手順を確認しています。',
    );

    seedActivity('purchase', {
      sourceEventId: SEED_EVENT_IDS.purchaseCreated,
      family: 'activity',
      eventType: 'record.created',
      summary: `${purchase.subjectId} が購買ポータルから登録されました。`,
      actor: { kind: 'service', id: 'system_purchase', label: '購買基盤' },
      occurredAt: '2026-11-30T01:00:00.000Z',
      content: {
        kind: 'activity',
        body: { format: 'plain', text: '申請区分: 備品購入' },
      },
    });
    seedActivity('purchase', {
      sourceEventId: SEED_EVENT_IDS.purchaseFieldsChanged,
      family: 'change',
      eventType: 'record.fieldsChanged',
      summary: '希望納期と見積金額を変更しました。',
      actor: { kind: 'user', id: 'user_requester_b', label: '利用者B' },
      occurredAt: '2026-11-30T01:05:00.000Z',
      content: {
        kind: 'change',
        changes: [
          {
            fieldId: 'dueDate',
            label: '希望納期',
            before: { state: 'absent' },
            after: { state: 'value', value: '2026-12-05' },
          },
          {
            fieldId: 'amount',
            label: '見積金額',
            before: { state: 'absent' },
            after: { state: 'value', value: 480000 },
          },
        ],
      },
    });
    seedComment(
      'purchaseRequesterComment',
      'requester',
      'purchase',
      'participants',
      `見積書を確認してください。納期は来週を希望します。\n${MARKERS.participantsPurchase}`,
    );
    seedComment(
      'purchaseAgentInternal',
      'agent',
      'purchase',
      'internal',
      `内部メモ: 予算コード ${MARKERS.internalPurchase} の残額確認待ちです。申請者には非開示です。`,
    );
  }

  async function startServers(): Promise<void> {
    normalServer = await createReferenceHostServer({
      host,
      hostname: '127.0.0.1',
      port: 0,
      cookieName: COOKIE_NAME,
      allowedOrigins: [origin],
      demoLogin: { users: demoUsers() },
    });
  }

  loginControlSessions();
  seed();
  await startServers();

  function requireAppServer(): ReferenceHostServer {
    if (normalServer === null) {
      throw new Error('normal server is not running');
    }
    return normalServer;
  }

  function info(): EnvironmentInfo {
    const grants: Record<RoleId, ScopeGrant[]> = {
      agent: (currentGrants.get('agent') ?? []).map((grant) => ({
        ...grant,
        read: [...grant.read],
        comment: [...grant.comment],
      })),
      requester: (currentGrants.get('requester') ?? []).map((grant) => ({
        ...grant,
        read: [...grant.read],
        comment: [...grant.comment],
      })),
    };
    return {
      id,
      directory,
      databasePath,
      appUrl,
      seedEntryIds: { ...seedEntryIds },
      counts: dbCounts(databasePath),
      counters: { ...counters },
      business: {
        ingestCalls,
        externalEffects,
        sourceEventIds: [...sourceEventIds],
      },
      grants,
      roles: ROLE_IDS.map((roleId) => ({
        id: roleId,
        label: ROLES[roleId].label,
        viewerKey: ROLES[roleId].viewerKey,
        user: ROLES[roleId].user,
        password: ROLES[roleId].password,
      })),
    };
  }

  function normalizeGrants(
    roleId: RoleId,
    payload: Record<string, unknown>,
  ): ScopeGrant[] {
    const recordId = readRecordId(own(payload, 'record'));
    const base = currentGrants.get(roleId) ?? grantsFor(ROLES[roleId]);
    return base.map((grant) => {
      if (grant.record !== recordId) {
        return {
          ...grant,
          read: [...grant.read],
          comment: [...grant.comment],
        };
      }
      const read = own(payload, 'read');
      const comment = own(payload, 'comment');
      const viewResults = own(payload, 'viewResults');
      return {
        record: grant.record,
        read:
          read === undefined
            ? [...grant.read]
            : readAudiences(read, 'read'),
        comment:
          comment === undefined
            ? [...grant.comment]
            : readAudiences(comment, 'comment'),
        viewResults:
          viewResults === undefined
            ? grant.viewResults
            : viewResults === true,
      };
    });
  }

  function broadcastAccessChange(viewerKey: string): void {
    const payload = JSON.stringify({ type: 'access-changed', audience: 'all' });
    for (const client of sseClients) {
      if (client.viewerKey !== viewerKey) {
        continue;
      }
      try {
        client.response.write(
          `event: access-changed\ndata: ${payload}\n\n`,
        );
      } catch {
        sseClients.delete(client);
      }
    }
  }

  async function restart(): Promise<void> {
    for (const client of sseClients) {
      try {
        client.response.end();
      } catch {
        // Ignore close failure during restart.
      }
    }
    sseClients.clear();
    await normalServer?.close();
    normalServer = null;
    host.close();
    host = createReferenceTimelineHost({ databasePath, now, bookmarks });
    loginControlSessions();
    await startServers();
    listDelayNextMs = 0;
    loginDelayNextMs = 0;
    dropArmed = false;
  }

  async function action(input: unknown): Promise<unknown> {
    if (closed) {
      throw new Error('environment is disposed');
    }
    if (!isRecord(input)) {
      throw new TypeError('action must be an object');
    }
    const type = own(input, 'type');
    switch (type) {
      case 'ingest-business-trio': {
        const scope = scopeFor(RECORDS.incident);
        const entryIds: string[] = [];
        const deduped: boolean[] = [];
        for (const event of BUSINESS_EVENTS) {
          ingestCalls += 1;
          const delivered = host.ingestSourceEvent({
            scope,
            sourceName: SOURCE_NAME_BUSINESS,
            sourceEventId: event.sourceEventId,
            correlationId: CORRELATION_ID,
            family: 'activity',
            eventType: event.eventType,
            audience: 'participants',
            actor: { ...event.actor },
            summary: event.summary,
            occurredAt: event.occurredAt,
            content: {
              kind: 'activity',
              body: { format: 'plain', text: event.body },
            },
          });
          entryIds.push(delivered.entryId);
          deduped.push(delivered.deduped);
          if (!sourceEventIds.includes(event.sourceEventId)) {
            sourceEventIds.push(event.sourceEventId);
          }
          if (!delivered.deduped && event.eventType === 'fulfillment.completed') {
            externalEffects += 1;
          }
        }
        return {
          entryIds,
          deduped,
          externalEffects,
          correlationId: CORRELATION_ID,
        };
      }
      case 'redact-entry': {
        const recordId = readRecordId(own(input, 'record'));
        const entryId = own(input, 'entryId');
        if (typeof entryId !== 'string' || entryId.length === 0) {
          throw new TypeError('entryId is required');
        }
        const mode = own(input, 'mode');
        if (mode !== 'redacted' && mode !== 'deleted') {
          throw new TypeError('mode must be redacted or deleted');
        }
        const result = host.redactEntry({
          scope: scopeFor(RECORDS[recordId]),
          entryId,
          mode,
        });
        redactions += 1;
        return { ...result, redactions };
      }
      case 'set-access': {
        const roleId = readRoleId(own(input, 'role'));
        const role = ROLES[roleId];
        const grants = normalizeGrants(roleId, input);
        const session = controlSessions.get(roleId);
        if (session === undefined) {
          throw new Error('control session missing');
        }
        host.updateAccess(session.token, accessFromGrants(grants));
        currentGrants.set(roleId, grants);
        if (own(input, 'notify') !== false) {
          broadcastAccessChange(role.viewerKey);
        }
        return {
          role: roleId,
          viewerKey: role.viewerKey,
          grants: grants.map((grant) => ({
            ...grant,
            read: [...grant.read],
            comment: [...grant.comment],
          })),
        };
      }
      case 'delay-next-list': {
        listDelayNextMs = readDelay(own(input, 'delayMs'));
        return { armed: listDelayNextMs > 0, delayMs: listDelayNextMs };
      }
      case 'delay-next-login': {
        loginDelayNextMs = readDelay(own(input, 'delayMs'));
        return { armed: loginDelayNextMs > 0, delayMs: loginDelayNextMs };
      }
      case 'arm-drop-response': {
        dropArmed = own(input, 'armed') !== false;
        return { armed: dropArmed };
      }
      case 'restart': {
        await restart();
        return { restarted: true, info: info() };
      }
      default:
        throw new TypeError('unknown action type');
    }
  }

  function parseSessionToken(request: import('node:http').IncomingMessage): string | null {
    const header = request.headers.cookie;
    if (typeof header !== 'string') {
      return null;
    }
    for (const part of header.split(';')) {
      const index = part.indexOf('=');
      if (index < 0) {
        continue;
      }
      if (part.slice(0, index).trim() !== COOKIE_NAME) {
        continue;
      }
      try {
        return decodeURIComponent(part.slice(index + 1).trim());
      } catch {
        return null;
      }
    }
    return null;
  }

  function handleSse(
    request: import('node:http').IncomingMessage,
    response: import('node:http').ServerResponse,
  ): void {
    if (request.method !== 'GET') {
      response.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
      response.end('{"error":{"code":"CONTRACT_INVALID","message":"method not allowed"}}');
      return;
    }
    const token = parseSessionToken(request);
    const session = token === null ? null : host.getSession(token);
    if (session === null) {
      response.writeHead(401, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      response.end('{"error":{"code":"SESSION_EXPIRED","message":"session required"}}');
      return;
    }
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-content-type-options': 'nosniff',
    });
    response.write('retry: 3000\n\n');
    response.write(
      `event: ready\ndata: ${JSON.stringify({
        type: 'ready',
        viewerKey: session.viewerKey,
      })}\n\n`,
    );
    const client: SseClient = {
      response,
      viewerKey: session.viewerKey,
      tenantId: session.tenantId,
    };
    sseClients.add(client);
    if (heartbeat === null) {
      heartbeat = setInterval(() => {
        for (const entry of sseClients) {
          try {
            entry.response.write(': keep-alive\n\n');
          } catch {
            sseClients.delete(entry);
          }
        }
      }, 15_000);
      heartbeat.unref();
    }
    response.on('close', () => {
      sseClients.delete(client);
      if (sseClients.size === 0 && heartbeat !== null) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
    });
  }

  function targetFor(method: string, path: string): 'normal' | 'drop' {
    if (
      dropArmed &&
      method === 'POST' &&
      path === '/api/timeline/comments'
    ) {
      dropArmed = false;
      return 'drop';
    }
    return 'normal';
  }

  function takeResponseDelay(method: string, path: string): number {
    if (method === 'GET' && path === '/api/timeline' && listDelayNextMs > 0) {
      const value = listDelayNextMs;
      listDelayNextMs = 0;
      return value;
    }
    if (method === 'POST' && path === '/demo/session' && loginDelayNextMs > 0) {
      const value = loginDelayNextMs;
      loginDelayNextMs = 0;
      return value;
    }
    return 0;
  }

  function noteRequest(method: string, path: string): void {
    if (method === 'GET' && path === '/api/timeline') {
      counters.list += 1;
    } else if (method === 'POST' && path === '/api/timeline/comments') {
      counters.submit += 1;
    } else if (method === 'GET' && path.startsWith('/api/timeline/submissions/')) {
      counters.status += 1;
    }
  }

  function trackTimer(timer: ReturnType<typeof setTimeout>): void {
    timers.add(timer);
    timer.unref();
    setTimeout(() => {
      timers.delete(timer);
    }, 20_000).unref();
  }

  function serverUrl(): string {
    return requireAppServer().url;
  }

  async function dispose(): Promise<{
    removed: boolean;
    directoryExists: boolean;
  }> {
    if (closed) {
      return { removed: false, directoryExists: existsSync(directory) };
    }
    closed = true;
    for (const timer of timers) {
      clearTimeout(timer);
    }
    timers.clear();
    if (heartbeat !== null) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    for (const client of sseClients) {
      try {
        client.response.end();
      } catch {
        // Ignore close failure during disposal.
      }
    }
    sseClients.clear();
    await normalServer?.close();
    normalServer = null;
    host.close();
    if (!managedDirectory) {
      return { removed: false, directoryExists: existsSync(directory) };
    }
    // The signal-time cleanup may already have removed the whole temp root,
    // including this environment directory. That is still a successful
    // disposal, not an error that should keep the control server open.
    if (!existsSync(directory)) {
      return { removed: true, directoryExists: false };
    }
    const safe = assertEnvironmentDirectory(root, directory);
    rmSync(safe, { recursive: true, force: true });
    return { removed: true, directoryExists: existsSync(safe) };
  }

  return {
    id,
    directory,
    databasePath,
    appUrl,
    info,
    action,
    handleSse,
    targetFor,
    takeResponseDelay,
    noteRequest,
    trackTimer,
    serverUrl,
    dispose,
  };
}

/** Random environment identifier that cannot collide with another test. */
export function createEnvironmentId(): string {
  return randomBytes(8).toString('hex');
}

/** Data needed by the browser page for one role switch; never includes a token. */
export function demoPasswordFor(roleId: RoleId): string {
  return ROLES[roleId].password;
}

export const INTEGRATION_RECORD_IDS = RECORD_IDS;

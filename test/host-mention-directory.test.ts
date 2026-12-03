import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { openHostDatabase } from '../examples/host/src/sqlite.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  enqueueMentionNotifications,
  listEligibleMentionNotifications,
  markMentionHandedOff,
  provisionMentionUser,
  searchMentionCandidates,
  validateMentionTargets,
} from '../examples/host/src/mention-directory.js';

const directories: string[] = [];
const scope = { tenantId: 't1', subject: { type: 'case', id: 'one' } };
const ctx = { scope, actorViewerKey: 'author', audience: 'internal' as const };
const now = '2026-12-03T00:00:00.000Z';
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'timeline-mentions-'));
  directories.push(dir);
  const path = join(dir, 'db.sqlite');
  const db = openHostDatabase(path);
  const addScope = db.prepare(
    'INSERT INTO timeline_scope(scope_key,tenant_id,subject_type,subject_id,created_at,updated_at) VALUES (?,?,?,?,?,?)',
  );
  addScope.run('scope-1', 't1', 'case', 'one', now, now);
  addScope.run('scope-2', 't1', 'case', 'two', now, now);
  addScope.run('scope-other', 't2', 'case', 'one', now, now);
  const grant = db.prepare(
    'INSERT INTO timeline_acl(scope_key,viewer_key,read_participants,read_internal,comment_participants,comment_internal,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
  );
  grant.run('scope-1', 'author', 1, 1, 1, 1, now, now);
  grant.run('scope-1', 'u1', 1, 1, 0, 0, now, now);
  grant.run('scope-1', 'u2', 1, 1, 0, 0, now, now);
  grant.run('scope-1', 'participant', 1, 0, 0, 0, now, now);
  grant.run('scope-1', 'internal-only', 0, 1, 0, 0, now, now);
  for (const [tenantId, viewerKey, label] of [
    ['t1', 'u1', '田中'],
    ['t1', 'u2', '田中'],
    ['t1', 'participant', '外部'],
    ['t1', 'internal-only', '内部'],
    ['t2', 'outsider', '田中'],
  ] as const)
    provisionMentionUser(db, { tenantId, viewerKey, label, active: true });
  db.prepare(
    `INSERT INTO timeline_entry(scope_key,entry_id,position,schema_version,family,event_type,recorded_at,audience,actor_json,summary,source_json,content_state,content_json,projection_version,created_at,updated_at)
    VALUES ('scope-1','e1',1,1,'comment','comment.created',?,'internal','{}','s','{}','visible','{}',1,?,?)`,
  ).run(now, now, now);
  db.prepare('INSERT INTO timeline_attachment_projection VALUES (?, ?, ?)').run('scope-1','e1',JSON.stringify([{userId:'u1',label:'田中',start:0,end:3}]));
  return { db, path };
}
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('host mention directory and transactional outbox', () => {
  it('does not hand off a reply mention after its root is restricted',()=>{
    const {db}=setup();
    try {
      db.prepare(`INSERT INTO timeline_entry SELECT scope_key,'root',2,schema_version,family,event_type,recorded_at,occurred_at,audience,actor_json,initiated_by_json,summary,source_json,content_state,content_json,projection_version,created_at,updated_at FROM timeline_entry WHERE scope_key='scope-1' AND entry_id='e1'`).run();
      db.prepare("INSERT INTO timeline_reply VALUES ('scope-1','e1','root','internal')").run();
      enqueueMentionNotifications(db,{...ctx,entryId:'e1',mentions:[{userId:'u1',label:'田中'}],createdAt:now});
      expect(listEligibleMentionNotifications(db,{limit:10})).toHaveLength(1);
      db.prepare("UPDATE timeline_entry SET content_state='deleted',content_json=NULL WHERE scope_key='scope-1' AND entry_id='root'").run();
      expect(listEligibleMentionNotifications(db,{limit:10})).toHaveLength(1);
      db.prepare("UPDATE timeline_entry SET content_state='redacted' WHERE scope_key='scope-1' AND entry_id='root'").run();
      expect(listEligibleMentionNotifications(db,{limit:10})).toEqual([]);
      expect(markMentionHandedOff(db,{scopeKey:'scope-1',entryId:'e1',targetViewerKey:'u1',at:now})).toBe(false);
    } finally {db.close();}
  });
  it('bounds candidates and enforces actor, target, tenant, scope and both audiences', () => {
    const { db } = setup();
    try {
      expect(searchMentionCandidates(db, { ...ctx, query: '田' })).toEqual([
        { userId: 'u1', label: '田中' },
        { userId: 'u2', label: '田中' },
      ]);
      expect(
        searchMentionCandidates(db, {
          ...ctx,
          audience: 'participants',
          query: '外',
        }),
      ).toEqual([{ userId: 'participant', label: '外部' }]);
      expect(searchMentionCandidates(db, { ...ctx, query: '外' })).toEqual([]);
      expect(
        searchMentionCandidates(db, {
          ...ctx,
          audience: 'participants',
          query: '内部',
        }),
      ).toEqual([]);
      expect(() =>
        validateMentionTargets(db, {
          ...ctx,
          audience: 'participants',
          mentions: [{ userId: 'internal-only', label: '内部' }],
        }),
      ).toThrow();
      expect(() =>
        searchMentionCandidates(db, {
          ...ctx,
          audience: 'participants',
          actorViewerKey: 'participant',
          query: '',
        }),
      ).toThrow();
      expect(() =>
        searchMentionCandidates(db, {
          ...ctx,
          actorViewerKey: 'participant',
          query: '',
        }),
      ).toThrow();
      expect(() =>
        searchMentionCandidates(db, {
          ...ctx,
          scope: { ...scope, subject: { type: 'case', id: 'two' } },
          query: '',
        }),
      ).toThrow();
      expect(() =>
        searchMentionCandidates(db, {
          ...ctx,
          scope: { ...scope, tenantId: 't2' },
          query: '',
        }),
      ).toThrow();
      expect(() =>
        validateMentionTargets(db, {
          ...ctx,
          mentions: [{ userId: 'participant', label: '外部' }],
        }),
      ).toThrow();
      expect(
        validateMentionTargets(db, {
          ...ctx,
          audience: 'participants',
          mentions: [{ userId: 'participant', label: '外部' }],
        }),
      ).toEqual(['participant']);
      for (let i = 0; i < 23; i++) {
        const user = `x${i}`;
        provisionMentionUser(db, {
          tenantId: 't1',
          viewerKey: user,
          label: 'match',
          active: true,
        });
        db.prepare(
          'INSERT INTO timeline_acl(scope_key,viewer_key,read_internal,created_at,updated_at) VALUES (?,?,?,?,?)',
        ).run('scope-1', user, 1, now, now);
      }
      expect(
        searchMentionCandidates(db, { ...ctx, query: 'match' }),
      ).toHaveLength(20);
    } finally {
      db.close();
    }
  });
  it('rejects renamed, inactive or revoked recipients and never echoes their data', () => {
    const { db } = setup();
    try {
      const input = { ...ctx, mentions: [{ userId: 'u1', label: '田中' }] };
      provisionMentionUser(db, {
        tenantId: 't1',
        viewerKey: 'u1',
        label: '新姓',
        active: true,
      });
      expect(() => validateMentionTargets(db, input)).toThrow(
        'access context has changed',
      );
      provisionMentionUser(db, {
        tenantId: 't1',
        viewerKey: 'u1',
        label: '田中',
        active: false,
      });
      expect(() => validateMentionTargets(db, input)).toThrow();
      provisionMentionUser(db, {
        tenantId: 't1',
        viewerKey: 'u1',
        label: '田中',
        active: true,
      });
      db.prepare(
        "UPDATE timeline_acl SET read_internal=0 WHERE scope_key='scope-1' AND viewer_key='u1'",
      ).run();
      expect(() => validateMentionTargets(db, input)).toThrow();
    } finally {
      db.close();
    }
  });
  it('persists one body-free intent across retry/reopen, rechecking eligibility before handoff', () => {
    const { db, path } = setup();
    const input = {
      ...ctx,
      entryId: 'e1',
      mentions: [
        { userId: 'u1', label: '田中' },
        { userId: 'u1', label: '田中' },
      ],
      createdAt: now,
    };
    db.exec('BEGIN IMMEDIATE');
    enqueueMentionNotifications(db, input);
    enqueueMentionNotifications(db, input);
    db.exec('COMMIT');
    expect(
      db
        .prepare('SELECT count(*) AS n FROM timeline_mention_notification')
        .get(),
    ).toEqual({ n: 1 });
    expect(
      db
        .prepare('PRAGMA table_info(timeline_mention_notification)')
        .all()
        .map((row) => row.name),
    ).not.toContain('body');
    db.close();
    const reopened = new DatabaseSync(path);
    try {
      const key = { scopeKey: 'scope-1', entryId: 'e1', targetViewerKey: 'u1' };
      expect(listEligibleMentionNotifications(reopened, { limit: 10 })).toEqual(
        [key],
      );
      provisionMentionUser(reopened, {
        tenantId: 't1',
        viewerKey: 'u1',
        label: '田中',
        active: false,
      });
      expect(listEligibleMentionNotifications(reopened, { limit: 10 })).toEqual(
        [],
      );
      expect(markMentionHandedOff(reopened, { ...key, at: now })).toBe(false);
      provisionMentionUser(reopened, {
        tenantId: 't1',
        viewerKey: 'u1',
        label: '田中',
        active: true,
      });
      reopened
        .prepare(
          "UPDATE timeline_acl SET read_internal=0 WHERE scope_key='scope-1' AND viewer_key='u1'",
        )
        .run();
      expect(listEligibleMentionNotifications(reopened, { limit: 10 })).toEqual(
        [],
      );
      expect(markMentionHandedOff(reopened, { ...key, at: now })).toBe(false);
      reopened
        .prepare(
          "UPDATE timeline_acl SET read_internal=1 WHERE scope_key='scope-1' AND viewer_key='u1'",
        )
        .run();
      expect(markMentionHandedOff(reopened, { ...key, at: now })).toBe(true);
      expect(markMentionHandedOff(reopened, { ...key, at: now })).toBe(false);
      expect(listEligibleMentionNotifications(reopened, { limit: 10 })).toEqual(
        [],
      );
    } finally {
      reopened.close();
    }
  });
  it('rolls intents back with the caller transaction and hides deleted entries', () => {
    const { db } = setup();
    try {
      const input = {
        ...ctx,
        entryId: 'e1',
        mentions: [{ userId: 'u1', label: '田中' }],
        createdAt: now,
      };
      db.exec('BEGIN IMMEDIATE');
      enqueueMentionNotifications(db, input);
      db.exec('ROLLBACK');
      expect(listEligibleMentionNotifications(db, { limit: 10 })).toEqual([]);
      db.exec('BEGIN IMMEDIATE');
      enqueueMentionNotifications(db, input);
      db.exec('COMMIT');
      db.prepare(
        "UPDATE timeline_entry SET content_state='deleted',content_json=NULL WHERE entry_id='e1'",
      ).run();
      expect(listEligibleMentionNotifications(db, { limit: 10 })).toEqual([]);
      expect(
        markMentionHandedOff(db, {
          scopeKey: 'scope-1',
          entryId: 'e1',
          targetViewerKey: 'u1',
          at: now,
        }),
      ).toBe(false);
    } finally {
      db.close();
    }
  });
});

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { openHostDatabase } from '../examples/host/src/sqlite.js';
import { createReferenceTimelineHost } from '../examples/host/src/host.js';

const schema = readFileSync(new URL('../examples/host/schema.sql', import.meta.url), 'utf8');
const t3 = readFileSync(new URL('../examples/host/migrations/002-t3-host.sql', import.meta.url), 'utf8');
const m1 = readFileSync(new URL('../examples/host/migrations/003-v02-m1.sql', import.meta.url), 'utf8');
const m2 = readFileSync(new URL('../examples/host/migrations/004-v02-rich.sql', import.meta.url), 'utf8');
const m3 = readFileSync(new URL('../examples/host/migrations/005-v02-attachments.sql', import.meta.url), 'utf8');
const mentions = readFileSync(new URL('../examples/host/migrations/006-v02-mentions.sql', import.meta.url), 'utf8');
const m4 = readFileSync(new URL('../examples/host/migrations/007-v02-edits.sql', import.meta.url), 'utf8');
const m5 = readFileSync(new URL('../examples/host/migrations/008-v02-sync.sql', import.meta.url), 'utf8');
const m6 = readFileSync(new URL('../examples/host/migrations/009-v02-search.sql', import.meta.url), 'utf8');

describe('M1 host migration', () => {
  it('migrates v10 read state using only the audience proven by an old marker',()=>{
    const dir=mkdtempSync(join(tmpdir(),'timeline-read-audience-'));
    const path=join(dir,'host.sqlite');
    try {
      let db=new DatabaseSync(path);
      for (const migration of [schema,t3,m1,m2,m3,mentions,m4,m5,m6]) db.exec(migration);
      db.exec(readFileSync(new URL('../examples/host/migrations/010-v02-conversation.sql',import.meta.url),'utf8'));
      db.exec(`INSERT INTO timeline_scope VALUES ('scope','tenant','ticket','1',2,'t','t');
        INSERT INTO timeline_entry VALUES
        ('scope','target',2,1,'comment','comment.created','t',NULL,'participants','{}',NULL,'summary','{}','visible','{}',1,'t','t');
        INSERT INTO timeline_read_marker VALUES ('known','tenant','alice','scope','main','','','old','target',2,1,2);
        INSERT INTO timeline_self_read VALUES
        ('tenant','alice','scope','main','','',2,2,'known','t'),
        ('tenant','bob','scope','main','','',2,2,'missing','t'),
        ('tenant','alice','scope','thread','target','participants',2,2,'thread-marker','t');`);
      db.close();
      db=openHostDatabase(path);
      try {
        expect(db.prepare('PRAGMA user_version').get()).toMatchObject({user_version:11});
        expect(db.prepare(`SELECT marker_id,position,participants_position,internal_position FROM timeline_self_read ORDER BY marker_id`).all())
          .toEqual([
            {marker_id:'known',position:2,participants_position:2,internal_position:0},
            {marker_id:'missing',position:2,participants_position:0,internal_position:0},
            {marker_id:'thread-marker',position:2,participants_position:0,internal_position:0},
          ]);
      } finally {db.close();}
    } finally {rmSync(dir,{recursive:true,force:true});}
  });
  it('rolls back a failed conversation upgrade and retries from version 9', () => {
    const dir=mkdtempSync(join(tmpdir(),'timeline-m7-'));
    const path=join(dir,'host.sqlite');
    try {
      let db=new DatabaseSync(path);
      db.exec(schema); db.exec(t3); db.exec(m1); db.exec(m2); db.exec(m3); db.exec(mentions); db.exec(m4); db.exec(m5); db.exec(m6);
      db.exec('CREATE TABLE timeline_reaction (collision TEXT) STRICT');
      db.close();
      expect(()=>openHostDatabase(path)).toThrow();
      db=new DatabaseSync(path);
      expect(db.prepare('PRAGMA user_version').get()).toMatchObject({user_version:9});
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='timeline_reply'").get()).toBeUndefined();
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='timeline_search_posting'").get()).toBeDefined();
      db.exec('DROP TABLE timeline_reaction'); db.close();
      db=openHostDatabase(path);
      expect(db.prepare('PRAGMA user_version').get()).toMatchObject({user_version:11});
      db.close();
    } finally {rmSync(dir,{recursive:true,force:true});}
  });
  it('rolls back a failed search migration and retries without changing the journal', () => {
    const dir=mkdtempSync(join(tmpdir(),'timeline-m6-'));
    const path=join(dir,'host.sqlite');
    try {
      let db=new DatabaseSync(path);
      db.exec(schema); db.exec(t3); db.exec(m1); db.exec(m2); db.exec(m3); db.exec(mentions); db.exec(m4); db.exec(m5);
      db.exec('CREATE TABLE timeline_search_posting (collision TEXT) STRICT;'); db.close();
      expect(()=>openHostDatabase(path)).toThrow();
      db=new DatabaseSync(path);
      expect(db.prepare('PRAGMA user_version').get()).toMatchObject({user_version:8});
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='timeline_search_partition'").get()).toBeUndefined();
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='timeline_sync_journal'").get()).toBeDefined();
      db.exec('DROP TABLE timeline_search_posting'); db.close();
      db=openHostDatabase(path);
      expect(db.prepare('PRAGMA user_version').get()).toMatchObject({user_version:11}); db.close();
    } finally {rmSync(dir,{recursive:true,force:true});}
  });
  it('rolls back a failed journal upgrade and leaves the M4 schema intact', () => {
    const dir=mkdtempSync(join(tmpdir(),'timeline-m5-'));
    const path=join(dir,'host.sqlite');
    try {
      let db=new DatabaseSync(path);
      db.exec(schema); db.exec(t3); db.exec(m1); db.exec(m2); db.exec(m3); db.exec(mentions); db.exec(m4);
      db.exec('CREATE TABLE timeline_sync_checkpoint (collision TEXT) STRICT;'); db.close();
      expect(()=>openHostDatabase(path)).toThrow();
      db=new DatabaseSync(path);
      expect(db.prepare('PRAGMA user_version').get()).toMatchObject({user_version:7});
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='timeline_sync_journal'").get()).toBeUndefined();
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='timeline_edit_reservation'").get()).toBeDefined();
      db.exec('DROP TABLE timeline_sync_checkpoint'); db.close();
      db=openHostDatabase(path);
      expect(db.prepare('PRAGMA user_version').get()).toMatchObject({user_version:11}); db.close();
    } finally {rmSync(dir,{recursive:true,force:true});}
  });
  it('rolls back a failed M4 upgrade and preserves M3 state', () => {
    const dir=mkdtempSync(join(tmpdir(),'timeline-m4-'));
    const path=join(dir,'host.sqlite');
    try {
      let db=new DatabaseSync(path);
      db.exec(schema); db.exec(t3); db.exec(m1); db.exec(m2); db.exec(m3); db.exec(mentions);
      db.exec('CREATE TABLE timeline_edit_reservation (collision TEXT) STRICT;'); db.close();
      expect(()=>openHostDatabase(path)).toThrow();
      db=new DatabaseSync(path);
      expect(db.prepare('PRAGMA user_version').get()).toMatchObject({user_version:6});
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='timeline_edit_metadata'").get()).toBeUndefined();
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='timeline_upload'").get()).toBeDefined();
      db.exec('DROP TABLE timeline_edit_reservation'); db.close();
      db=openHostDatabase(path);
      expect(db.prepare('PRAGMA user_version').get()).toMatchObject({user_version:11}); db.close();
    } finally {rmSync(dir,{recursive:true,force:true});}
  });
  it('rolls back 005 when 006 fails and restarts the complete upgrade', () => {
    const dir = mkdtempSync(join(tmpdir(), 'timeline-m3-'));
    const path = join(dir, 'host.sqlite');
    try {
      let db = new DatabaseSync(path);
      db.exec(schema); db.exec(t3); db.exec(m1); db.exec(m2);
      db.exec('CREATE TABLE timeline_mention_user (collision TEXT) STRICT;');
      db.close();
      expect(() => openHostDatabase(path)).toThrow();
      db = new DatabaseSync(path);
      expect(db.prepare('PRAGMA user_version').get()).toMatchObject({user_version:4});
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='timeline_upload'").get()).toBeUndefined();
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='timeline_rich_submission'").get()).toBeDefined();
      db.exec('DROP TABLE timeline_mention_user'); db.close();
      db = openHostDatabase(path);
      expect(db.prepare('PRAGMA user_version').get()).toMatchObject({user_version:11});
      db.close();
    } finally { rmSync(dir,{recursive:true,force:true}); }
  });
  it('rolls back a failed 003 to 004 upgrade and retries without altering M1 tables', () => {
    const dir = mkdtempSync(join(tmpdir(), 'timeline-m2-'));
    const path = join(dir, 'host.sqlite');
    try {
      let db = new DatabaseSync(path);
      db.exec(schema);
      db.exec(t3);
      db.exec(m1);
      db.exec('CREATE TABLE timeline_rich_submission (collision TEXT) STRICT;');
      db.close();
      expect(() => openHostDatabase(path)).toThrow();
      db = new DatabaseSync(path);
      expect(db.prepare('PRAGMA user_version').get()).toMatchObject({user_version:3});
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='timeline_operation'").get()).toMatchObject({name:'timeline_operation'});
      db.exec('DROP TABLE timeline_rich_submission');
      db.close();
      db = openHostDatabase(path);
      expect(db.prepare('PRAGMA user_version').get()).toMatchObject({user_version:11});
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='timeline_rich_submission'").get()).toMatchObject({name:'timeline_rich_submission'});
      db.close();
    } finally { rmSync(dir, {recursive:true,force:true}); }
  });
  it('upgrades a populated v1-wire database, survives restart, and preserves ledger independently', () => {
    const dir = mkdtempSync(join(tmpdir(), 'timeline-m1-'));
    const path = join(dir, 'host.sqlite');
    try {
      let db = new DatabaseSync(path);
      db.exec(schema); db.exec(t3);
      const scopeKey = 'tenant\u001fticket\u001f1';
      db.prepare('INSERT INTO timeline_scope VALUES (?, ?, ?, ?, 1, ?, ?)').run(scopeKey, 'tenant', 'ticket', '1', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
      db.prepare(`INSERT INTO timeline_entry VALUES (?, 'entry', 1, 1, 'comment', 'comment.created', ?, NULL, 'internal', ?, NULL, 'summary', ?, 'visible', ?, 1, ?, ?)`)
        .run(scopeKey, '2026-12-01T00:00:00.000Z', JSON.stringify({kind:'user',id:'alice',label:'Alice'}), JSON.stringify({name:'timeline-host'}), JSON.stringify({kind:'comment',body:{format:'plain',text:'private'}}), '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
      const before = db.prepare('SELECT * FROM timeline_entry').get();
      db.close();
      db = openHostDatabase(path);
      expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 11 });
      expect(db.prepare('SELECT * FROM timeline_entry').get()).toEqual(before);
      expect(db.prepare('SELECT * FROM timeline_write_revision').all()).toEqual([]);
      // A v1 insertion after migration also implicitly starts at revision 1.
      db.prepare(`INSERT INTO timeline_entry SELECT scope_key,'new',2,schema_version,family,event_type,recorded_at,occurred_at,audience,actor_json,initiated_by_json,summary,source_json,content_state,content_json,projection_version,created_at,updated_at FROM timeline_entry WHERE scope_key=? AND entry_id='entry'`).run(scopeKey);
      expect(db.prepare("SELECT COALESCE((SELECT revision FROM timeline_write_revision WHERE scope_key=? AND entry_id='new'),1) AS revision").get(scopeKey)).toMatchObject({revision: 1});
      db.prepare('INSERT INTO timeline_write_revision VALUES (?, ?, 2, ?)').run(scopeKey, 'entry', 't');
      db.prepare(`INSERT INTO timeline_operation VALUES ('tenant','actor','op',?,'edit','entry',?,'committed',2,2,NULL,'t','t')`).run(scopeKey, 'a'.repeat(64));
      db.prepare(`INSERT INTO timeline_operation_audit (tenant_id,subject_key,operation_id,scope_key,target_entry_id,operation_type,outcome,revision,created_at) VALUES ('tenant','actor','op',?,'entry','edit','committed',2,'t')`).run(scopeKey);
      db.prepare(`INSERT INTO timeline_operation_outbox (tenant_id,scope_key,target_entry_id,operation_type,revision,created_at) VALUES ('tenant',?,'entry','edit',2,'t')`).run(scopeKey);
      db.exec(`
        DELETE FROM timeline_operation_audit; DELETE FROM timeline_operation_outbox;`);
      expect(() => db.prepare(`INSERT INTO timeline_operation VALUES ('tenant','actor','op',?,'edit','entry',?,'pending',NULL,NULL,NULL,'t','t')`).run(scopeKey, 'b'.repeat(64))).toThrow();
      db.close();
      db = openHostDatabase(path);
      expect(db.prepare('SELECT revision FROM timeline_write_revision').get()).toMatchObject({ revision: 2 });
      expect(db.prepare('SELECT status FROM timeline_operation').get()).toMatchObject({ status: 'committed' });
      expect(db.prepare("SELECT * FROM timeline_entry WHERE entry_id='entry'").get()).toEqual(before);
      db.close();
      const host = createReferenceTimelineHost({databasePath:path});
      const session = host.createSession({viewer:{tenantId:'tenant',viewerKey:'alice',actor:{kind:'user',id:'alice',label:'Alice'}},access:{scopes:[{subject:{type:'ticket',id:'1'},read:['internal']} ]}});
      expect(host.listPage(session,{scope:{tenantId:'tenant',subject:{type:'ticket',id:'1'}},limit:10}).entries.map(entry => entry.id)).toContain('entry');
      host.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rolls back a failed migration and refuses future versions without downgrading', () => {
    const dir = mkdtempSync(join(tmpdir(), 'timeline-m1-'));
    const path = join(dir, 'host.sqlite');
    try {
      let db = new DatabaseSync(path); db.exec(schema); db.exec(t3);
      db.exec('CREATE TABLE timeline_operation (collision TEXT) STRICT;'); db.close();
      expect(() => openHostDatabase(path)).toThrow();
      db = new DatabaseSync(path);
      expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 2 });
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='timeline_write_revision'").get()).toBeUndefined();
      db.exec('DROP TABLE timeline_operation;'); db.close();
      db = openHostDatabase(path);
      expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 11 }); db.close();
      db = new DatabaseSync(path); db.exec('PRAGMA user_version = 99;'); db.close();
      expect(() => openHostDatabase(path)).toThrow(/Unsupported/);
      db = new DatabaseSync(path);
      expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 99 }); db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('upgrades the standalone G0 v1 database through both migrations', () => {
    const dir = mkdtempSync(join(tmpdir(), 'timeline-m1-'));
    const path = join(dir, 'host.sqlite');
    try {
      let db = new DatabaseSync(path); db.exec(schema);
      db.exec("INSERT INTO timeline_scope VALUES ('s','tenant','ticket','1',0,'t','t')"); db.close();
      db = openHostDatabase(path);
      expect(db.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 11 });
      expect(db.prepare('SELECT scope_key FROM timeline_scope').get()).toMatchObject({ scope_key: 's' });
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='timeline_acl'").get()).toMatchObject({name:'timeline_acl'});
      db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { createSyncCheckpointInTransaction, pruneSyncInTransaction, readSyncFrameInTransaction, type SyncIdentity } from '../examples/host/src/sync-journal.js';
import { validateSyncFrame } from '../packages/core/src/v2/sync/index.js';

function setup() {
  const db=new DatabaseSync(':memory:');
  for (const path of ['schema.sql','migrations/002-t3-host.sql','migrations/003-v02-m1.sql','migrations/004-v02-rich.sql','migrations/005-v02-attachments.sql','migrations/006-v02-mentions.sql','migrations/007-v02-edits.sql','migrations/008-v02-sync.sql','migrations/009-v02-search.sql','migrations/010-v02-conversation.sql']) db.exec(readFileSync(new URL(`../examples/host/${path}`,import.meta.url),'utf8'));
  const scope={tenantId:'tenant',subject:{type:'ticket',id:'1'}};
  db.exec("INSERT INTO timeline_scope VALUES ('scope','tenant','ticket','1',0,'t','t')");
  const id:SyncIdentity={tenantId:'tenant',viewerKey:'alice',scopeKey:'scope',scope,viewId:'view',accessVersion:'access',upperPosition:0,audiences:['participants'],eventTypes:[],now:Date.now()};
  const tx=<T>(fn:()=>T):T=>{db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}};
  const insert=(entryId:string,position:number,audience:'participants'|'internal',text:string)=>db.prepare(`INSERT INTO timeline_entry VALUES ('scope',?,?,1,'comment','comment.created','2026-12-03T00:00:00.000Z',NULL,?,'{"kind":"user","id":"a","label":"A"}',NULL,'summary','{"name":"host"}','visible',?,1,'t','t')`).run(entryId,position,audience,JSON.stringify({kind:'comment',body:{format:'plain',text}}));
  const resolve=(entryId:string)=>{
    const row=db.prepare('SELECT * FROM timeline_entry WHERE scope_key=? AND entry_id=?').get('scope',entryId) as Record<string,unknown>|undefined;
    if (!row) return null;
    const base={schemaVersion:1 as const,id:entryId,scope,projectionVersion:Number(row.projection_version),family:'comment' as const,eventType:'comment.created',recordedAt:'2026-12-03T00:00:00.000Z',audience:row.audience as 'participants'|'internal',actor:{kind:'user' as const,id:'a',label:'A'},summary:'summary',source:{name:'host'}};
    const entry=row.content_state === 'visible' ? {...base,contentState:'visible' as const,content:JSON.parse(String(row.content_json))} : {...base,contentState:'deleted' as const};
    return {position:Number(row.position),entry:{entry,writeRevision:row.content_state === 'visible' ? String(row.projection_version) : null,capabilities:{edit:false,delete:false}}};
  };
  return {db,id,tx,insert,resolve};
}

describe('sync checkpoint journal',()=>{
  it('does not advance or create retention gaps for reply-only events',()=>{
    const {db,id,tx,insert,resolve}=setup();
    try {
      tx(()=>insert('root',1,'participants','root'));
      const base=tx(()=>createSyncCheckpointInTransaction(db,{...id,upperPosition:1}));
      tx(()=>{
        insert('reply',2,'participants','reply');
        db.prepare("INSERT INTO timeline_reply VALUES ('scope','reply','root','participants')").run();
      });
      const count=db.prepare('SELECT COUNT(*) AS n FROM timeline_sync_checkpoint').get();
      expect(tx(()=>readSyncFrameInTransaction(db,{...id,upperPosition:1},base,resolve))).toBeNull();
      expect(db.prepare('SELECT COUNT(*) AS n FROM timeline_sync_checkpoint').get()).toEqual(count);
      db.prepare("UPDATE timeline_sync_journal SET created_at_ms=0 WHERE entry_id='reply'").run();
      tx(()=>pruneSyncInTransaction(db,id.now));
      expect(tx(()=>readSyncFrameInTransaction(db,{...id,upperPosition:1},base,resolve))).toBeNull();
      expect(db.prepare('SELECT * FROM timeline_sync_floor').all()).toEqual([]);
    } finally {db.close();}
  });
  it('suppresses hidden-only activity and binds opaque tokens to viewer and context',()=>{
    const {db,id,tx,insert,resolve}=setup();
    try {
      const base=tx(()=>createSyncCheckpointInTransaction(db,id));
      tx(()=>insert('secret',1,'internal','SECRET'));
      const before=db.prepare('SELECT COUNT(*) AS n FROM timeline_sync_checkpoint').get();
      expect(tx(()=>readSyncFrameInTransaction(db,id,base,resolve))).toBeNull();
      expect(db.prepare('SELECT COUNT(*) AS n FROM timeline_sync_checkpoint').get()).toEqual(before);
      expect(tx(()=>readSyncFrameInTransaction(db,{...id,viewerKey:'bob'},base,resolve))).toEqual({schemaVersion:2,kind:'reset',reason:'expired'});
      expect(tx(()=>readSyncFrameInTransaction(db,{...id,accessVersion:'changed'},base,resolve))).toEqual({schemaVersion:2,kind:'reset',reason:'access_changed'});
      expect(JSON.stringify(db.prepare('SELECT * FROM timeline_sync_journal').all())).not.toContain('SECRET');
    } finally {db.close();}
  });
  it('replays stable edges, never returns a historic body, and preserves placement',()=>{
    const {db,id,tx,insert,resolve}=setup();
    try {
      const base=tx(()=>createSyncCheckpointInTransaction(db,id));
      tx(()=>insert('public',1,'participants','original'));
      const first=tx(()=>readSyncFrameInTransaction(db,id,base,resolve)) as any;
      expect(validateSyncFrame(first).ok).toBe(true);
      expect(first.changes[0]).toMatchObject({type:'upsert',placement:'new',entry:{entry:{id:'public'}}});
      expect(tx(()=>readSyncFrameInTransaction(db,id,base,resolve))).toEqual(first);
      tx(()=>db.prepare("UPDATE timeline_entry SET content_state='deleted',content_json=NULL,projection_version=2 WHERE entry_id='public'").run());
      const replay=tx(()=>readSyncFrameInTransaction(db,id,base,resolve));
      expect(replay).toEqual({schemaVersion:2,kind:'reset',reason:'gap'});
      expect(JSON.stringify(replay)).not.toContain('original');
      const next=tx(()=>readSyncFrameInTransaction(db,id,first.next,resolve)) as any;
      expect(next.changes[0].entry.entry.contentState).toBe('deleted');
      expect(JSON.stringify(next)).not.toContain('original');
    } finally {db.close();}
  });
  it('does not prune any event required by an unexpired checkpoint',()=>{
    const {db,id,tx,insert,resolve}=setup();
    try {
      const base=tx(()=>createSyncCheckpointInTransaction(db,id));
      tx(()=>insert('public',1,'participants','text'));
      db.exec('UPDATE timeline_sync_journal SET created_at_ms=0');
      tx(()=>pruneSyncInTransaction(db,id.now));
      expect(db.prepare('SELECT COUNT(*) AS n FROM timeline_sync_journal').get()).toMatchObject({n:1});
      expect(tx(()=>readSyncFrameInTransaction(db,id,base,resolve))).toMatchObject({kind:'delta'});
    } finally {db.close();}
  });
  it('uses a durable high watermark after every retained event is pruned',()=>{
    const {db,id,tx,insert,resolve}=setup();
    try {
      tx(()=>insert('old',1,'participants','old'));
      db.exec('UPDATE timeline_sync_journal SET created_at_ms=0');
      tx(()=>pruneSyncInTransaction(db,id.now));
      expect(db.prepare('SELECT COUNT(*) AS n FROM timeline_sync_journal').get()).toMatchObject({n:0});
      const checkpoint=tx(()=>createSyncCheckpointInTransaction(db,{...id,upperPosition:1}));
      expect(tx(()=>readSyncFrameInTransaction(db,{...id,upperPosition:1},checkpoint,resolve))).toBeNull();
      tx(()=>insert('new',2,'participants','new'));
      expect(tx(()=>readSyncFrameInTransaction(db,{...id,upperPosition:1},checkpoint,resolve))).toMatchObject({kind:'delta'});
    } finally {db.close();}
  });
  it('gives a newly issued checkpoint a rolling 24-hour replay window',()=>{
    const {db,id,tx,insert,resolve}=setup();
    try {
      const base=tx(()=>createSyncCheckpointInTransaction(db,id));
      tx(()=>insert('public',1,'participants','text'));
      const nearExpiry={...id,now:id.now+24*60*60*1000-1000};
      const frame=tx(()=>readSyncFrameInTransaction(db,nearExpiry,base,resolve)) as {next:string};
      const row=db.prepare('SELECT expires_at_ms FROM timeline_sync_checkpoint WHERE token=?').get(frame.next) as {expires_at_ms:number};
      expect(row.expires_at_ms).toBe(nearExpiry.now+24*60*60*1000);
      expect(tx(()=>readSyncFrameInTransaction(db,{...id,now:id.now+24*60*60*1000+1},frame.next,resolve))).toBeNull();
    } finally {db.close();}
  });
  it('retires excess tokens only within the requesting viewer scope',()=>{
    const {db,id,tx}=setup();
    try {
      const insert=db.prepare('INSERT INTO timeline_sync_checkpoint VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)');
      for(let i=0;i<1002;i+=1) insert.run(`a${i}`,'tenant','alice','scope','view','access','[]',0,0,id.now,id.now+100000);
      insert.run('bob-token','tenant','bob','scope','view','access','[]',0,0,id.now,id.now+100000);
      tx(()=>createSyncCheckpointInTransaction(db,id));
      expect(db.prepare("SELECT token FROM timeline_sync_checkpoint WHERE token='bob-token'").get()).toMatchObject({token:'bob-token'});
      expect(Number((db.prepare("SELECT COUNT(*) AS n FROM timeline_sync_checkpoint WHERE viewer_key='alice'").get() as {n:number}).n)).toBeLessThanOrEqual(1000);
    } finally {db.close();}
  });
});

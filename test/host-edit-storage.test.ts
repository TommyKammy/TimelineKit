import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { EditCommand } from '../packages/core/src/v2/edits/index.js';
import { applyEditInTransaction, expireEditReservationsInTransaction, reserveEditInTransaction, type EditContext } from '../examples/host/src/edit-storage.js';
import { listEligibleMentionNotifications } from '../examples/host/src/mention-directory.js';

function fixture() {
  const db=new DatabaseSync(':memory:');
  for (const path of ['schema.sql','migrations/002-t3-host.sql','migrations/003-v02-m1.sql','migrations/004-v02-rich.sql','migrations/005-v02-attachments.sql','migrations/006-v02-mentions.sql','migrations/007-v02-edits.sql','migrations/008-v02-sync.sql','migrations/009-v02-search.sql','migrations/010-v02-conversation.sql']) db.exec(readFileSync(new URL(`../examples/host/${path}`,import.meta.url),'utf8'));
  const scope={tenantId:'tenant',subject:{type:'ticket',id:'1'}};
  const key='tenant\u001fticket\u001f1';
  const time='2026-12-03T00:00:00.000Z';
  db.prepare('INSERT INTO timeline_scope VALUES (?, ?, ?, ?, 1, ?, ?)').run(key,'tenant','ticket','1',time,time);
  db.prepare('INSERT INTO timeline_acl VALUES (?, ?, 1,1,1,1,1,1,?,?)').run(key,'alice',time,time);
  db.prepare(`INSERT INTO timeline_entry VALUES (?, 'entry',1,1,'comment','comment.created',?,NULL,'internal',?,NULL,'summary',?,'visible',?,1,?,?)`)
    .run(key,time,JSON.stringify({kind:'user',id:'a',label:'Alice'}),JSON.stringify({name:'timeline-host'}),JSON.stringify({kind:'comment',body:{format:'plain',text:'before'}}),time,time);
  db.prepare(`INSERT INTO timeline_submission (tenant_id,actor_key,submission_id,scope_key,payload_fingerprint,status,entry_id,committed_at,projection,created_at,updated_at) VALUES ('tenant','alice','sub',?,?,'committed','entry',?,'ready',?,?)`).run(key,'a'.repeat(64),time,time,time);
  const ctx:EditContext={db,tenantId:'tenant',subjectKey:'alice',scopeKey:key,now:Date.parse(time)+1000,fingerprint:'b'.repeat(64)};
  const command:EditCommand={schemaVersion:2,scope,operationId:'op',targetId:'entry',expectedWriteRevision:'1',audience:'internal',action:'edit',body:{format:'plain',text:'after'},attachments:[],mentions:[]};
  const tx=<T>(run:()=>T):T=>{db.exec('BEGIN IMMEDIATE');try{const result=run();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}};
  return {db,ctx,command,tx};
}

describe('M4 transactional edit foundation',()=>{
  it('allows an author edit after posting permission is removed',()=>{
    const {db,ctx,command,tx}=fixture();
    try {
      db.exec("UPDATE timeline_acl SET comment_internal=0,revision=revision+1 WHERE viewer_key='alice'");
      expect(tx(()=>reserveEditInTransaction(ctx,command))).toMatchObject({status:'pending'});
      expect(tx(()=>applyEditInTransaction(ctx,command))).toMatchObject({status:'committed'});
    } finally {db.close();}
  });
  it('atomically reconciles attachments and current mention recipients',()=>{
    const {db,ctx,command,tx}=fixture();
    const time='2026-12-03T00:00:00.000Z';
    try {
      for (const [id,label] of [['bob','Bob'],['carol','Carol']]) {
        db.prepare('INSERT INTO timeline_acl VALUES (?, ?, 1,1,1,1,1,1,?,?)').run(ctx.scopeKey,id!,time,time);
        db.prepare('INSERT INTO timeline_mention_user VALUES (?, ?, ?, 1)').run('tenant',id!,label!);
      }
      const insert=db.prepare(`INSERT INTO timeline_upload (upload_id,tenant_id,scope_key,owner_key,audience,grant_revision,file_name,mime_type,file_size,status,generation,blob_key,content_sha256,inflight,created_at,expires_at,updated_at) VALUES (?, 'tenant',?, 'alice','internal',1,?,'text/plain',1,'ready',1,?,?,0,?,?,?)`);
      for (const id of ['old','keep','new']) insert.run(id,ctx.scopeKey,`${id}.txt`,`blob_${id}`,'a'.repeat(64),ctx.now,ctx.now+100000,ctx.now);
      for (const id of ['old','keep']) db.prepare('INSERT INTO timeline_attachment_commit VALUES (?, ?, ?, ?)').run(id,ctx.scopeKey,'entry',ctx.now);
      db.prepare('INSERT INTO timeline_attachment_projection VALUES (?, ?, ?)').run(ctx.scopeKey,'entry',JSON.stringify([{userId:'bob',label:'Bob',start:0,end:4}]));
      db.prepare('INSERT INTO timeline_mention_notification VALUES (?, ?, ?, ?, ?, NULL)').run(ctx.scopeKey,'entry','bob','internal',time);
      const next:EditCommand={...command,action:'edit',body:{format:'plain',text:'@Carol'},attachments:[{kind:'existing',attachmentId:'keep',name:'keep.txt',mimeType:'text/plain',size:1},{kind:'upload',uploadId:'new',name:'new.txt',mimeType:'text/plain',size:1}],mentions:[{userId:'carol',label:'Carol',start:0,end:6}]};
      tx(()=>reserveEditInTransaction(ctx,next));
      expect(tx(()=>applyEditInTransaction(ctx,next))).toMatchObject({status:'committed'});
      expect(db.prepare('SELECT upload_id FROM timeline_attachment_commit ORDER BY upload_id').all()).toEqual([{upload_id:'keep'},{upload_id:'new'}]);
      expect(db.prepare('SELECT upload_id FROM timeline_attachment_detachment').all()).toEqual([{upload_id:'old'}]);
      expect(db.prepare('SELECT upload_id FROM timeline_blob_delete_job').all()).toEqual([{upload_id:'old'}]);
      expect(listEligibleMentionNotifications(db,{limit:10}).map(row=>row.targetViewerKey)).toEqual(['carol']);
      expect(db.prepare('SELECT target_viewer_key FROM timeline_mention_notification ORDER BY target_viewer_key').all()).toEqual([{target_viewer_key:'bob'},{target_viewer_key:'carol'}]);
    } finally {db.close();}
  });
  it('commits once, preserves registration time/order, and replays immutable result',()=>{
    const {db,ctx,command,tx}=fixture();
    try {
      expect(tx(()=>reserveEditInTransaction(ctx,command))).toMatchObject({status:'pending'});
      const result=tx(()=>applyEditInTransaction(ctx,command));
      expect(result).toMatchObject({status:'committed',writeRevision:'2',projectionVersion:2});
      expect(tx(()=>applyEditInTransaction({...ctx,now:ctx.now+2*86400000},command))).toEqual(result);
      expect(db.prepare("SELECT position,recorded_at FROM timeline_entry WHERE entry_id='entry'").get()).toMatchObject({position:1,recorded_at:'2026-12-03T00:00:00.000Z'});
      expect(db.prepare('SELECT edited_at FROM timeline_edit_metadata').get()).toMatchObject({edited_at:'2026-12-03T00:00:01.000Z'});
      expect(JSON.stringify(db.prepare('SELECT * FROM timeline_operation_audit').all())).not.toContain('after');
    } finally {db.close();}
  });
  it('terminalizes expired reservations and releases holds',()=>{
    const {db,ctx,command,tx}=fixture();
    try {
      tx(()=>reserveEditInTransaction(ctx,command));
      tx(()=>expireEditReservationsInTransaction(db,ctx.now+15*60*1000));
      expect(tx(()=>applyEditInTransaction({...ctx,now:ctx.now+15*60*1000},command))).toMatchObject({status:'expired'});
      expect(db.prepare('SELECT * FROM timeline_edit_reservation').all()).toHaveLength(0);
    } finally {db.close();}
  });
});

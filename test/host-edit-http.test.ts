import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import * as editValidators from '../packages/core/src/v2/edits/index.js';
import * as richValidators from '../packages/core/src/v2/rich/index.js';
import * as v2Validators from '../packages/core/src/v2/index.js';
import { createServer } from '../examples/host/src/index.js';
import { cookieHeader, createHost, databasePath, makeTempDir, openSession, removeTempDir, scopeA, viewerB } from './fixtures/host-test-helpers.js';

describe('M4 HTTP edit and delete',()=>{
  it('keeps unsupported structured bodies read-only with plain fallback',()=>{
    const dir=makeTempDir();
    const host=createHost({databasePath:databasePath(dir),editValidators,richValidators,v2Validators});
    try {
      const alice=openSession(host);
      const created=host.submitComment(alice,{scope:scopeA,submissionId:'initial',audience:'participants',body:{format:'plain',text:'before'}});
      if (created.status !== 'committed') throw new Error('submit failed');
      const db=new DatabaseSync(databasePath(dir));
      try {
        db.prepare('UPDATE timeline_entry SET content_json=? WHERE entry_id=?').run(JSON.stringify({kind:'comment',body:{format:'structured',codec:'future',formatVersion:9,data:{secret:'internal'},plainText:'fallback'}}),created.receipt.entryId);
      } finally {db.close();}
      const projection=host.editProjection(alice,scopeA,created.receipt.entryId);
      expect(projection).toMatchObject({contentState:'visible',body:{format:'unsupported',codec:'future',formatVersion:9,plainText:'fallback'},capabilities:{edit:false,editableFormats:[]}});
      expect(JSON.stringify(projection)).not.toContain('internal');
      expect(()=>host.reserveEdit(alice,{schemaVersion:2,scope:scopeA,operationId:'overwrite',targetId:created.receipt.entryId,expectedWriteRevision:'1',audience:'participants',action:'edit',body:{format:'plain',text:'overwrite'},attachments:[],mentions:[]})).toThrow();
    } finally {host.close();removeTempDir(dir);}
  });
  it('recovers a lost edit receipt after host restart',async()=>{
    const dir=makeTempDir();
    let host=createHost({databasePath:databasePath(dir),editValidators,richValidators,v2Validators});
    let alice=openSession(host);
    let server=await createServer({host,port:0,faults:{dropResponseAfterCommitOnce:true}});
    try {
      const created=host.submitComment(alice,{scope:scopeA,submissionId:'initial',audience:'participants',body:{format:'plain',text:'before'}});
      if (created.status !== 'committed') throw new Error('submit failed');
      const command={schemaVersion:2,scope:scopeA,operationId:'lost',targetId:created.receipt.entryId,expectedWriteRevision:'1',audience:'participants',action:'edit',body:{format:'plain',text:'after'},attachments:[],mentions:[]};
      const post=(route:string)=>fetch(`${server.url}/api/v2/timeline/${route}`,{method:'POST',headers:{cookie:cookieHeader(alice),origin:server.url,'x-timeline-csrf':alice.csrfToken,'content-type':'application/json'},body:JSON.stringify(command)});
      await post('edit-reservations');
      await expect(post('edit-commands')).rejects.toThrow();
      await server.close(); host.close();
      host=createHost({databasePath:databasePath(dir),editValidators,richValidators,v2Validators});
      alice=openSession(host);
      server=await createServer({host,port:0});
      const status=await (await fetch(`${server.url}/api/v2/timeline/operations/lost?tenantId=tenant_a&subjectType=incident&subjectId=INC-1`,{headers:{cookie:cookieHeader(alice)}})).json();
      expect(status).toMatchObject({status:'committed',writeRevision:'2'});
      expect(await (await post('edit-commands')).json()).toEqual(status);
      expect(host.listPage(alice,{scope:scopeA,limit:10}).entries).toHaveLength(1);
    } finally {await server.close(); host.close(); removeTempDir(dir);}
  });
  it('requires an explicit scoped admin grant and records its deletion reason',()=>{
    const dir=makeTempDir();
    const host=createHost({databasePath:databasePath(dir),editValidators,richValidators,v2Validators});
    try {
      const alice=openSession(host);
      const bob=openSession(host,viewerB,{scopes:[{subject:scopeA.subject,read:['participants'],viewResults:true,administerComments:true}]});
      const created=host.submitComment(alice,{scope:scopeA,submissionId:'initial',audience:'participants',body:{format:'plain',text:'private body'}});
      if (created.status !== 'committed') throw new Error('submit failed');
      expect(host.editProjection(bob,scopeA,created.receipt.entryId).capabilities).toMatchObject({delete:true,requiresDeleteReason:true});
      const command={schemaVersion:2,scope:scopeA,operationId:'admin-delete',targetId:created.receipt.entryId,expectedWriteRevision:'1',audience:'participants',action:'delete'};
      expect(()=>host.reserveEdit(bob,command)).toThrow();
      const withReason={...command,reason:'Duplicate'};
      host.reserveEdit(bob,withReason);
      expect(host.commitEdit(bob,withReason)).toMatchObject({status:'committed'});
      const db=new DatabaseSync(databasePath(dir));
      try {
        const audit=db.prepare('SELECT moderation_reason FROM timeline_operation_audit').get();
        expect(audit).toMatchObject({moderation_reason:'Duplicate'});
        expect(JSON.stringify(audit)).not.toContain('private body');
      } finally {db.close();}
    } finally {host.close(); removeTempDir(dir);}
  });
  it('prunes old audit records without removing a receipt or outbox',async()=>{
    const dir=makeTempDir();
    let clock=Date.parse('2026-08-01T00:00:00.000Z');
    let host=createHost({databasePath:databasePath(dir),now:()=>clock,editValidators,richValidators,v2Validators});
    try {
      let alice=openSession(host);
      const created=host.submitComment(alice,{scope:scopeA,submissionId:'initial',audience:'participants',body:{format:'plain',text:'before'}});
      if (created.status !== 'committed') throw new Error('submit failed');
      const command={schemaVersion:2,scope:scopeA,operationId:'audit',targetId:created.receipt.entryId,expectedWriteRevision:'1',audience:'participants',action:'edit',body:{format:'plain',text:'after'},attachments:[],mentions:[]};
      host.reserveEdit(alice,command);
      const receipt=host.commitEdit(alice,command);
      host.close();
      clock+=91*24*60*60*1000;
      host=createHost({databasePath:databasePath(dir),now:()=>clock,editValidators,richValidators,v2Validators});
      alice=openSession(host);
      await Promise.resolve();
      expect(host.lookupV2(alice,{schemaVersion:2,scope:scopeA,operationId:'audit'})).toEqual(receipt);
      const db=new DatabaseSync(databasePath(dir));
      try {
        expect(db.prepare('SELECT * FROM timeline_operation_audit').all()).toHaveLength(0);
        expect(db.prepare('SELECT * FROM timeline_operation').all()).toHaveLength(1);
        expect(db.prepare('SELECT * FROM timeline_operation_outbox').all()).toHaveLength(1);
      } finally {db.close();}
    } finally {host.close(); removeTempDir(dir);}
  });
  it.each(['edit-first','delete-first'])('returns a durable conflict in the losing %s ordering',async ordering=>{
    const dir=makeTempDir();
    const host=createHost({databasePath:databasePath(dir),editValidators,richValidators,v2Validators});
    const alice=openSession(host);
    const server=await createServer({host,port:0,faults:{dropResponseAfterCommitOnce:true}});
    const scopeQuery='tenantId=tenant_a&subjectType=incident&subjectId=INC-1';
    const headers={cookie:cookieHeader(alice),origin:server.url,'x-timeline-csrf':alice.csrfToken,'content-type':'application/json'};
    try {
      const created=host.submitComment(alice,{scope:scopeA,submissionId:'original',audience:'participants',body:{format:'plain',text:'before'}});
      if (created.status !== 'committed') throw new Error('submit failed');
      const targetId=created.receipt.entryId;
      const projection=await (await fetch(`${server.url}/api/v2/timeline/edit-projections/${targetId}?${scopeQuery}`,{headers:{cookie:headers.cookie}})).json() as any;
      expect(projection).toMatchObject({contentState:'visible',editedAt:null,writeRevision:'1',capabilities:{edit:true,delete:true,requiresDeleteReason:false}});
      const edit={schemaVersion:2,scope:scopeA,operationId:'edit',targetId,expectedWriteRevision:'1',audience:'participants',action:'edit',body:{format:'plain',text:'after'},attachments:[],mentions:[]};
      const remove={schemaVersion:2,scope:scopeA,operationId:'delete',targetId,expectedWriteRevision:'1',audience:'participants',action:'delete'};
      const post=(route:string,input:unknown)=>fetch(`${server.url}/api/v2/timeline/${route}`,{method:'POST',headers,body:JSON.stringify(input)});
      expect((await (await post('edit-reservations',edit)).json() as any).status).toBe('pending');
      expect((await (await post('edit-reservations',remove)).json() as any).status).toBe('pending');
      const winner=ordering === 'edit-first' ? edit : remove;
      const loser=ordering === 'edit-first' ? remove : edit;
      await expect(post('edit-commands',winner)).rejects.toThrow();
      const receipt=await (await fetch(`${server.url}/api/v2/timeline/operations/${winner.operationId}?${scopeQuery}`,{headers:{cookie:headers.cookie}})).json() as any;
      expect(receipt).toMatchObject({status:'committed',writeRevision:'2'});
      expect(await (await post('edit-commands',winner)).json()).toEqual(receipt);
      const conflict=await (await post('edit-commands',loser)).json() as any;
      expect(conflict).toMatchObject({status:'rejected',code:'REVISION_CONFLICT'});
      expect(await (await fetch(`${server.url}/api/v2/timeline/operations/${loser.operationId}?${scopeQuery}`,{headers:{cookie:headers.cookie}})).json()).toEqual(conflict);
    } finally { await server.close(); host.close(); removeTempDir(dir); }
  });
});

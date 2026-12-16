import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import * as searchValidators from '../packages/core/src/v2/search/index.js';
import { backfillSearchBatchInTransaction, ensureSearchPartitionInTransaction, indexEntryInTransaction } from '../examples/host/src/search-index.js';
import { searchWorkerRead } from '../examples/host/src/search-worker-core.js';
import { createServer } from '../examples/host/src/index.js';
import { cookieHeader, createHost, databasePath, makeTempDir, openSession, removeTempDir, scopeA, viewerB } from './fixtures/host-test-helpers.js';

const sourceWorker:NonNullable<Parameters<typeof createHost>[0]['searchWorker']>=(path,request)=>{
  const db=new DatabaseSync(path,{readOnly:true});
  db.exec('BEGIN');
  const output=searchWorkerRead(db,request,searchValidators.matchSearchText);
  db.exec('COMMIT'); db.close();
  return {result:Promise.resolve(output),drained:new Promise<void>(resolve=>setTimeout(resolve,5))};
};

describe('M6 search HTTP',()=>{
  it('returns authorized replies and hides them when the root becomes restricted',async()=>{
    const dir=makeTempDir();
    const path=databasePath(dir);
    const host=createHost({databasePath:path,searchValidators,searchWorker:sourceWorker});
    const alice=openSession(host,{tenantId:'tenant_a',viewerKey:'conversation_search',actor:{kind:'user',id:'conversation_search',label:'Search'}},{scopes:[{subject:scopeA.subject,read:['participants'],comment:['participants'],viewResults:true}]});
    const server=await createServer({host,port:0});
    const headers={cookie:cookieHeader(alice),origin:server.url,'x-timeline-csrf':alice.csrfToken,'content-type':'application/json'};
    const search=async()=>await (await fetch(`${server.url}/api/v2/timeline/search`,{method:'POST',headers,body:JSON.stringify({schemaVersion:2,scope:scopeA,query:'approval',cursor:null})})).json() as searchValidators.SearchResponse;
    try {
      const root=host.submitComment(alice,{scope:scopeA,submissionId:'search-root',audience:'participants',body:{format:'plain',text:'root'}});
      const reply=host.submitComment(alice,{scope:scopeA,submissionId:'search-reply',audience:'participants',body:{format:'plain',text:'approval reply'}});
      if(root.status!=='committed' || reply.status!=='committed') throw new Error('submission failed');
      const db=new DatabaseSync(path);
      try {
        const key='tenant_a\u001fincident\u001fINC-1';
        db.prepare('INSERT INTO timeline_reply VALUES (?, ?, ?, ?)').run(key,reply.receipt.entryId,root.receipt.entryId,'participants');
        db.exec('BEGIN IMMEDIATE');
        ensureSearchPartitionInTransaction(db,key,'participants');
        while(!backfillSearchBatchInTransaction(db,key,'participants',searchValidators.searchIndexTerms,128).ready) { /* batch */ }
        db.exec('COMMIT');
      } finally {db.close();}
      const first=await search();
      if(first.status!=='ok') throw new Error('search unavailable');
      expect(first.results).toMatchObject([{entryId:reply.receipt.entryId,parentEntryId:root.receipt.entryId}]);
      host.redactEntry({scope:scopeA,entryId:root.receipt.entryId,mode:'deleted'});
      const deleted=await search();
      if(deleted.status!=='ok') throw new Error('search unavailable');
      expect(deleted.results).toHaveLength(1);
      host.redactEntry({scope:scopeA,entryId:root.receipt.entryId,mode:'redacted'});
      const restricted=await search();
      if(restricted.status!=='ok') throw new Error('search unavailable');
      expect(restricted.results).toEqual([]);
    } finally {await server.close();host.close();removeTempDir(dir);}
  });
  it('opens activity and change search hits at authorized main-timeline anchors', async()=>{
    const dir=makeTempDir();
    const path=databasePath(dir);
    const host=createHost({databasePath:path,searchValidators,searchWorker:sourceWorker});
    const reader=openSession(host,{...viewerB,viewerKey:'anchor-reader'},{scopes:[{subject:scopeA.subject,read:['participants'],viewResults:true}]});
    const server=await createServer({host,port:0});
    const cookie=cookieHeader(reader);
    try {
      const event={scope:scopeA,sourceName:'trusted-source',audience:'participants' as const,
        actor:{kind:'service' as const,label:'Automation'},summary:'approval test'};
      const activity=host.ingestSourceEvent({...event,sourceEventId:'activity',family:'activity',
        eventType:'approval.decided',content:{kind:'activity'}});
      const change=host.ingestSourceEvent({...event,sourceEventId:'change',family:'change',
        eventType:'record.fieldsChanged',content:{kind:'change',changes:[
          {fieldId:'status',label:'Status',before:{state:'value',value:'new'},after:{state:'value',value:'approved'}},
        ]}});
      const internal=host.ingestSourceEvent({...event,sourceEventId:'internal',audience:'internal',
        family:'activity',eventType:'approval.decided',content:{kind:'activity'}});
      const db=new DatabaseSync(path);
      try {
        const key='tenant_a\u001fincident\u001fINC-1';
        db.exec('BEGIN IMMEDIATE');
        ensureSearchPartitionInTransaction(db,key,'participants');
        while(!backfillSearchBatchInTransaction(db,key,'participants',searchValidators.searchIndexTerms,128).ready) { /* batch */ }
        db.exec('COMMIT');
      } finally {db.close();}
      const response=await fetch(`${server.url}/api/v2/timeline/search`,{
        method:'POST',headers:{cookie,origin:server.url,'x-timeline-csrf':reader.csrfToken,'content-type':'application/json'},
        body:JSON.stringify({schemaVersion:2,scope:scopeA,query:'approval',cursor:null}),
      });
      const found=searchValidators.validateSearchResponse(await response.json());
      if(!found.ok || found.value.status!=='ok') throw Error('search unavailable');
      expect(found.value.results.map(hit=>hit.entryId)).toEqual([change.entryId,activity.entryId]);
      const snapshot=(anchorId:string)=>fetch(`${server.url}/api/v2/timeline/conversation-snapshot?tenantId=tenant_a&subjectType=incident&subjectId=INC-1&surface=main&limit=1&anchorId=${encodeURIComponent(anchorId)}`,{headers:{cookie}});
      for (const [anchorId,family] of [[activity.entryId,'activity'],[change.entryId,'change']]) {
        const anchored=await snapshot(anchorId!);
        expect(anchored.status).toBe(200);
        expect(await anchored.json()).toMatchObject({anchorId,sync:{page:{entries:[{entry:{id:anchorId,family}}]}}});
        expect(()=>host.issueReadMarker(reader,{schemaVersion:2,scope:scopeA,surface:{kind:'main'},targetId:anchorId}))
          .toThrow(expect.objectContaining({code:'ACCESS_DENIED'}));
      }
      host.redactEntry({scope:scopeA,entryId:change.entryId,mode:'redacted'});
      for (const target of [internal.entryId, change.entryId, 'absent']) {
        const miss = await snapshot(target);
        expect(miss.status).toBe(404);
        expect(await miss.json()).toEqual({schemaVersion:2, code:'UNAVAILABLE'});
      }
      host.updateAccess(reader, {scopes:[]});
      expect((await snapshot(activity.entryId)).status).toBe(403);
    } finally {await server.close();host.close();removeTempDir(dir);}
  });
  it('reconciles authorized pages across appends and rejects in-range raw writes',async()=>{
    const dir=makeTempDir();
    const host=createHost({databasePath:databasePath(dir),searchValidators,searchWorker:sourceWorker});
    const alice=openSession(host,undefined,{scopes:[{subject:scopeA.subject,read:['participants'],comment:['participants'],viewResults:true}]});
    const server=await createServer({host,port:0});
    const headers={cookie:cookieHeader(alice),origin:server.url,'x-timeline-csrf':alice.csrfToken,'content-type':'application/json'};
    const post=(cursor:string|null)=>fetch(`${server.url}/api/v2/timeline/search`,{method:'POST',headers,body:JSON.stringify({schemaVersion:2,scope:scopeA,query:'承認',cursor})});
    try {
      for(let i=0;i<40;i+=1) host.submitComment(alice,{scope:scopeA,submissionId:`s${i}`,audience:'participants',body:{format:'plain',text:`承認 ${i}`}});
      const db=new DatabaseSync(databasePath(dir));
      const scopeKey='tenant_a\u001fincident\u001fINC-1';
      try {
        db.exec('BEGIN IMMEDIATE'); ensureSearchPartitionInTransaction(db,scopeKey,'participants');
        while(!backfillSearchBatchInTransaction(db,scopeKey,'participants',searchValidators.searchIndexTerms,128).ready) { /* batch */ }
        db.prepare('UPDATE timeline_scope SET last_position=50 WHERE scope_key=?').run(scopeKey); db.exec('COMMIT');
        const first=await (await post(null)).json() as searchValidators.SearchResponse;
        expect(first.status).toBe('ok');
        if(first.status!=='ok') throw new Error('missing page');
        expect(first.results).toHaveLength(30);
        host.submitComment(alice,{scope:scopeA,submissionId:'later',audience:'participants',body:{format:'plain',text:'承認 new'}});
        const second=await (await post(first.nextCursor)).json() as searchValidators.SearchResponse;
        expect(second.status).toBe('ok');
        if(second.status!=='ok') throw new Error('missing continuation');
        expect(second.results).toHaveLength(10);
        db.prepare(`INSERT INTO timeline_entry VALUES (?, 'historical',45,1,'comment','comment.created','2026-12-03T00:00:00.000Z',NULL,'participants','{"kind":"user","id":"a","label":"A"}',NULL,'summary','{"name":"host"}','visible',?,1,'t','t')`).run(scopeKey,JSON.stringify({kind:'comment',body:{format:'plain',text:'承認 historical'}}));
        expect((await (await post(first.nextCursor)).json() as searchValidators.SearchResponse).status).toBe('restart');
        db.exec('BEGIN IMMEDIATE'); indexEntryInTransaction(db,scopeKey,'historical',searchValidators.searchIndexTerms); db.exec('COMMIT');
        expect((await (await post(first.nextCursor)).json() as searchValidators.SearchResponse).status).toBe('restart');
      } finally {db.close();}
    } finally {await server.close();host.close();removeTempDir(dir);}
  });
  it('accepts five sequential completed queries and throttles the sixth',async()=>{
    const dir=makeTempDir();
    const host=createHost({databasePath:databasePath(dir),searchValidators,searchWorker:sourceWorker});
    const viewer=openSession(host,viewerB,{scopes:[{subject:scopeA.subject,read:['participants'],comment:['participants'],viewResults:true}]});
    const server=await createServer({host,port:0});
    try {
      const headers={cookie:cookieHeader(viewer),origin:server.url,'x-timeline-csrf':viewer.csrfToken,'content-type':'application/json'};
      for(let i=0;i<6;i+=1) {
        const response=await fetch(`${server.url}/api/v2/timeline/search`,{method:'POST',headers,body:JSON.stringify({schemaVersion:2,scope:scopeA,query:'approval',cursor:null})});
        expect(response.status).toBe(i<5 ? 200 : 429);
        await response.json();
      }
    } finally {await server.close();host.close();removeTempDir(dir);}
  });
});

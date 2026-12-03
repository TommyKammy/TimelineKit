import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import * as syncValidators from '../packages/core/src/v2/sync/index.js';
import * as richValidators from '../packages/core/src/v2/rich/index.js';
import * as v2Validators from '../packages/core/src/v2/index.js';
import * as editValidators from '../packages/core/src/v2/edits/index.js';
import { createServer } from '../examples/host/src/index.js';
import { cookieHeader, createHost, databasePath, makeTempDir, openSession, removeTempDir, scopeA, viewerB } from './fixtures/host-test-helpers.js';

async function nextEvent(reader:ReadableStreamDefaultReader<Uint8Array>):Promise<string> {
  const decoder=new TextDecoder();
  let text='';
  while (!text.includes('\n\n')) {
    let timeout:ReturnType<typeof setTimeout>|undefined;
    const part=await Promise.race([reader.read(),new Promise<never>((_,reject)=>{timeout=setTimeout(()=>reject(new Error('stream timeout')),5000);})]).finally(()=>{if(timeout) clearTimeout(timeout);});
    if (part.done) throw new Error('stream ended');
    text+=decoder.decode(part.value,{stream:true});
  }
  return text;
}

describe('M5 long-lived HTTP stream',()=>{
  it('does not rotate a compact checkpoint when an unseen reply is redacted',()=>{
    const dir=makeTempDir();
    const path=databasePath(dir);
    const host=createHost({databasePath:path,syncValidators,richValidators,v2Validators,editValidators});
    try {
      const alice=openSession(host);
      const root=host.submitComment(alice,{scope:scopeA,submissionId:'root',audience:'participants',body:{format:'plain',text:'root'}});
      if (root.status !== 'committed') throw new Error('root submission failed');
      const snapshot=host.syncSnapshot(alice,{scope:scopeA,limit:10});
      const reply=host.submitComment(alice,{scope:scopeA,submissionId:'reply',audience:'participants',body:{format:'plain',text:'reply'}});
      if (reply.status !== 'committed') throw new Error('reply submission failed');
      const db=new DatabaseSync(path);
      try {
        const scope=db.prepare('SELECT scope_key FROM timeline_entry WHERE entry_id=?').get(root.receipt.entryId) as {scope_key:string};
        db.prepare('INSERT INTO timeline_reply VALUES (?, ?, ?, ?)').run(scope.scope_key,reply.receipt.entryId,root.receipt.entryId,'participants');
      } finally {db.close();}
      expect(host.publishSync(alice,scopeA,snapshot.checkpoint,()=>{})).toBeNull();
      host.redactEntry({scope:scopeA,entryId:reply.receipt.entryId,mode:'redacted'});
      expect(host.publishSync(alice,scopeA,snapshot.checkpoint,()=>{})).toBeNull();
      expect(host.syncSnapshot(alice,{scope:scopeA,limit:10}).page.accessVersion).toBe(snapshot.page.accessVersion);
    } finally {host.close();removeTempDir(dir);}
  });
  it('denies reply projections and old receipts when the root is restricted',()=>{
    const dir=makeTempDir();
    const path=databasePath(dir);
    const host=createHost({databasePath:path,syncValidators,richValidators,v2Validators,editValidators});
    try {
      const alice=openSession(host);
      const root=host.submitComment(alice,{scope:scopeA,submissionId:'hidden-root',audience:'participants',body:{format:'plain',text:'root'}});
      const reply=host.submitComment(alice,{scope:scopeA,submissionId:'hidden-reply',audience:'participants',body:{format:'plain',text:'private reply'}});
      if(root.status!=='committed' || reply.status!=='committed') throw new Error('submission failed');
      const db=new DatabaseSync(path);
      try {
        const scope=db.prepare('SELECT scope_key FROM timeline_entry WHERE entry_id=?').get(root.receipt.entryId) as {scope_key:string};
        db.prepare('INSERT INTO timeline_reply VALUES (?, ?, ?, ?)').run(scope.scope_key,reply.receipt.entryId,root.receipt.entryId,'participants');
      } finally {db.close();}
      expect(host.editProjection(alice,scopeA,reply.receipt.entryId).contentState).toBe('visible');
      host.redactEntry({scope:scopeA,entryId:root.receipt.entryId,mode:'redacted'});
      expect(()=>host.editProjection(alice,scopeA,reply.receipt.entryId)).toThrow();
      expect(()=>host.getSubmissionStatus(alice,{scope:scopeA,submissionId:'hidden-reply'})).toThrow();
    } finally {host.close();removeTempDir(dir);}
  });
  it('delivers one committed update to ten active sessions within the initial latency target',async()=>{
    const dir=makeTempDir();
    const host=createHost({databasePath:databasePath(dir),syncValidators,richValidators,v2Validators,editValidators});
    const server=await createServer({host,port:0});
    const controllers:AbortController[]=[];
    try {
      const readers:ReadableStreamDefaultReader<Uint8Array>[]=[];
      for(let i=0;i<10;i+=1) {
        const session=host.createSession({viewer:{tenantId:'tenant_a',viewerKey:`viewer_${i}`,actor:{kind:'user',id:`u${i}`,label:`User ${i}`}},access:{scopes:[{subject:scopeA.subject,read:['participants'],comment:['participants'],viewResults:true}]}});
        const snapshot=host.syncSnapshot(session,{scope:scopeA,limit:10});
        const controller=new AbortController(); controllers.push(controller);
        const query=`tenantId=tenant_a&subjectType=incident&subjectId=INC-1&checkpoint=${encodeURIComponent(snapshot.checkpoint)}`;
        const response=await fetch(`${server.url}/api/v2/timeline/sync-stream?${query}`,{headers:{cookie:cookieHeader(session)},signal:controller.signal});
        readers.push(response.body!.getReader());
      }
      const author=openSession(host);
      const started=performance.now();
      host.submitComment(author,{scope:scopeA,submissionId:'ten',audience:'participants',body:{format:'plain',text:'ten-viewer-update'}});
      const timings=await Promise.all(readers.map(async reader=>{const value=await nextEvent(reader); expect(value).toContain('ten-viewer-update'); return performance.now()-started;}));
      expect(Math.max(...timings)).toBeLessThan(1000);
    } finally {controllers.forEach(controller=>controller.abort()); await server.close(); host.close(); removeTempDir(dir);}
  },15000);
  it('resumes an opaque applied checkpoint after host restart',()=>{
    const dir=makeTempDir();
    let host=createHost({databasePath:databasePath(dir),syncValidators,richValidators,v2Validators,editValidators});
    try {
      let alice=openSession(host);
      const snapshot=host.syncSnapshot(alice,{scope:scopeA,limit:10});
      host.submitComment(alice,{scope:scopeA,submissionId:'first',audience:'participants',body:{format:'plain',text:'one'}});
      const first=host.publishSync(alice,scopeA,snapshot.checkpoint,()=>{});
      if (!first || first.kind !== 'delta') throw new Error('missing first delta');
      host.close();
      host=createHost({databasePath:databasePath(dir),syncValidators,richValidators,v2Validators,editValidators});
      alice=openSession(host);
      host.submitComment(alice,{scope:scopeA,submissionId:'second',audience:'participants',body:{format:'plain',text:'two'}});
      const second=host.publishSync(alice,scopeA,first.next,()=>{});
      expect(second).toMatchObject({kind:'delta',base:first.next});
      expect(JSON.stringify(second)).toContain('two');
      expect(JSON.stringify(second)).not.toContain('"text":"one"');
    } finally {host.close();removeTempDir(dir);}
  });
  it('fences a continuation newer than an applied delta and converges',()=>{
    const dir=makeTempDir();
    const host=createHost({databasePath:databasePath(dir),syncValidators,richValidators,v2Validators,editValidators});
    try {
      const alice=openSession(host);
      const one=host.submitComment(alice,{scope:scopeA,submissionId:'old',audience:'participants',body:{format:'plain',text:'old'}});
      host.submitComment(alice,{scope:scopeA,submissionId:'new',audience:'participants',body:{format:'plain',text:'new'}});
      if (one.status !== 'committed') throw new Error('submit failed');
      const snapshot=host.syncSnapshot(alice,{scope:scopeA,limit:1});
      const initial=syncValidators.initializeSync(snapshot,1);
      if (!initial.ok) throw new Error('invalid snapshot');
      host.commandV2(alice,{schemaVersion:2,scope:scopeA,operationId:'edit-old',targetId:one.receipt.entryId,expectedWriteRevision:'1',kind:'edit',body:{format:'plain',text:'edited'}});
      const delta=host.publishSync(alice,scopeA,snapshot.checkpoint,()=>{});
      if (!delta || delta.kind !== 'delta') throw new Error('missing delta');
      const afterDelta=syncValidators.applySyncFrame(initial.value,delta,1);
      expect(afterDelta.phase).toBe('live');
      host.commandV2(alice,{schemaVersion:2,scope:scopeA,operationId:'delete-old',targetId:one.receipt.entryId,expectedWriteRevision:'2',kind:'delete'});
      const cursor=snapshot.page.nextCursor!;
      const page=host.syncPage(alice,{scope:scopeA,limit:1,cursor});
      const fenced=syncValidators.applySyncPage(afterDelta,page,1,cursor);
      expect(fenced.phase).toBe('live');
      expect(JSON.stringify(syncValidators.visibleSyncRows(fenced))).not.toContain('"text":"edited"');
      const deletion=host.publishSync(alice,scopeA,delta.next,()=>{});
      if (!deletion || deletion.kind !== 'delta') throw new Error('missing delete delta');
      const converged=syncValidators.applySyncFrame(fenced,deletion,1);
      expect(converged.phase).toBe('live');
      expect(JSON.stringify(syncValidators.visibleSyncRows(converged))).not.toContain('"text":"edited"');
    } finally {host.close();removeTempDir(dir);}
  });
  it('honors a 30-row request for small entries',()=>{
    const dir=makeTempDir();
    const host=createHost({databasePath:databasePath(dir),syncValidators,richValidators,v2Validators,editValidators});
    try {
      const alice=openSession(host);
      for(let i=0;i<31;i+=1) host.submitComment(alice,{scope:scopeA,submissionId:`s${i}`,audience:'participants',body:{format:'plain',text:`message ${i}`}});
      const first=host.syncSnapshot(alice,{scope:scopeA,limit:30});
      expect(first.page.entries).toHaveLength(30);
      expect(first.companions).toHaveLength(30);
      const next=host.syncPage(alice,{scope:scopeA,limit:30,cursor:first.page.nextCursor!});
      expect(next.page.entries).toHaveLength(1);
    } finally {host.close();removeTempDir(dir);}
  });
  it('stops at the combined page and companion byte budget without skipping rows',()=>{
    const dir=makeTempDir();
    const host=createHost({databasePath:databasePath(dir),syncValidators,richValidators,v2Validators,editValidators});
    try {
      const alice=openSession(host);
      for(let i=0;i<40;i+=1) host.submitComment(alice,{scope:scopeA,submissionId:`large${i}`,audience:'participants',body:{format:'plain',text:'x'.repeat(15000)}});
      const first=host.syncSnapshot(alice,{scope:scopeA,limit:100});
      expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(1024*1024);
      expect(first.page.entries.length).toBeLessThan(40);
      expect(first.page.nextCursor).toBeTruthy();
      const second=host.syncPage(alice,{scope:scopeA,limit:100,cursor:first.page.nextCursor!});
      expect(first.page.entries.length+second.page.entries.length).toBe(40);
      expect(Buffer.byteLength(JSON.stringify(second))).toBeLessThanOrEqual(1024*1024);
    } finally {host.close();removeTempDir(dir);}
  });
  it('publishes large frames to two sessions, hides internal changes and rechecks revocation',async()=>{
    const dir=makeTempDir();
    const host=createHost({databasePath:databasePath(dir),syncValidators,richValidators,v2Validators,editValidators});
    const alice=openSession(host,undefined,{scopes:[{subject:scopeA.subject,read:['participants'],comment:['participants'],viewResults:true}]});
    const bob=openSession(host,viewerB);
    const server=await createServer({host,port:0});
    const controllers=[new AbortController(),new AbortController()];
    const query='tenantId=tenant_a&subjectType=incident&subjectId=INC-1';
    try {
      const snapshot=async (session:typeof alice)=>{
        const response=await fetch(`${server.url}/api/v2/timeline/sync-snapshot?${query}&limit=30`,{headers:{cookie:cookieHeader(session)}});
        const data=await response.json();
        expect(syncValidators.validateSyncSnapshot(data).ok).toBe(true);
        return data as syncValidators.SyncSnapshot;
      };
      const first=await snapshot(alice); const second=await snapshot(bob);
      const open=async (session:typeof alice,checkpoint:string,signal:AbortSignal)=>fetch(`${server.url}/api/v2/timeline/sync-stream?${query}&checkpoint=${encodeURIComponent(checkpoint)}`,{headers:{cookie:cookieHeader(session)},signal});
      const deniedOrigin=await fetch(`${server.url}/api/v2/timeline/sync-snapshot?${query}`,{headers:{cookie:cookieHeader(alice),origin:'http://evil.example'}});
      expect(deniedOrigin.status).toBe(403);
      for (let i=0;i<3;i+=1) {
        const deniedSite=await fetch(`${server.url}/api/v2/timeline/sync-stream?${query}&checkpoint=${encodeURIComponent(first.checkpoint)}`,{headers:{cookie:cookieHeader(alice),'sec-fetch-site':'same-site'}});
        expect(deniedSite.status).toBe(403);
      }
      const streamA=await open(alice,first.checkpoint,controllers[0]!.signal);
      const streamB=await open(bob,second.checkpoint,controllers[1]!.signal);
      expect(streamA.headers.get('content-type')).toContain('text/event-stream');
      const readA=streamA.body!.getReader(); const readB=streamB.body!.getReader();
      host.submitComment(bob,{scope:scopeA,submissionId:'secret',audience:'internal',body:{format:'plain',text:'SECRET INTERNAL'}});
      const huge='x'.repeat(12000);
      host.submitComment(alice,{scope:scopeA,submissionId:'big',audience:'participants',body:{format:'plain',text:huge}});
      for (let i=0;i<3;i+=1) host.submitComment(alice,{scope:scopeA,submissionId:`big${i}`,audience:'participants',body:{format:'plain',text:huge}});
      const firstA=await nextEvent(readA);
      expect(firstA).toContain('event: delta');
      expect(firstA).toContain(huge);
      expect(Buffer.byteLength(firstA)).toBeGreaterThan(64*1024);
      expect(firstA).not.toContain('SECRET INTERNAL');
      const firstB=await nextEvent(readB);
      expect(firstB).toContain('event: delta');
      host.submitComment(alice,{scope:scopeA,submissionId:'later',audience:'participants',body:{format:'plain',text:'later'}});
      expect(await nextEvent(readA)).toContain('later');
      host.updateAccess(alice,{scopes:[]});
      const reset=await nextEvent(readA);
      expect(reset).toContain('event: reset');
      expect(reset).toContain('access_changed');
      expect(reset).not.toContain('SECRET INTERNAL');
    } finally {controllers.forEach(controller=>controller.abort()); await server.close(); host.close(); removeTempDir(dir);}
  },15000);
});

import { describe, expect, it } from 'vitest';
import * as conversationValidators from '../packages/core/src/v2/conversation/index.js';
import * as v2Validators from '../packages/core/src/v2/index.js';
import * as editValidators from '../packages/core/src/v2/edits/index.js';
import { createServer } from '../examples/host/src/index.js';
import { accessFor, adminAccess, cookieHeader, createHost, databasePath, makeTempDir, openSession, removeTempDir, scopeA, viewerB } from './fixtures/host-test-helpers.js';

describe('reply reservation',()=>{
  it('does not advance another viewer on private read activity',()=>{
    const dir=makeTempDir();
    const host=createHost({databasePath:databasePath(dir),conversationValidators,v2Validators,editValidators});
    try {
      const alice=openSession(host);
      const bob=host.createSession({viewer:{tenantId:'tenant_a',viewerKey:'bob-private',actor:{kind:'user',id:'bob-private',label:'Bob'}},access:{scopes:[{subject:scopeA.subject,read:['participants'],comment:['participants'],viewResults:true}]}});
      const root=host.submitComment(alice,{scope:scopeA,submissionId:'private-root',audience:'participants',body:{format:'plain',text:'root'}});
      if(root.status!=='committed') throw new Error('root failed');
      const surface={kind:'main' as const};
      const a=host.conversationSnapshot(alice,{scope:scopeA,surface,limit:30});
      const b=host.conversationSnapshot(bob,{scope:scopeA,surface,limit:30});
      const marker=host.issueReadMarker(alice,{schemaVersion:2,scope:scopeA,surface,targetId:root.receipt.entryId});
      host.markRead(alice,{schemaVersion:2,scope:scopeA,surface,operationId:'private-read',marker:marker.marker});
      expect(host.publishConversation(bob,scopeA,surface,b.sync.checkpoint,()=>{})).toBeNull();
      const own=host.publishConversation(alice,scopeA,surface,a.sync.checkpoint,()=>{});
      expect(own).toMatchObject({kind:'conversation_delta',changes:[],read:{unread:0}});
    } finally {host.close();removeTempDir(dir);}
  });
  it('applies the first reply to an already-open empty thread',()=>{
    const dir=makeTempDir();
    const host=createHost({databasePath:databasePath(dir),conversationValidators,v2Validators,editValidators});
    try {
      const alice=openSession(host);
      const root=host.submitComment(alice,{scope:scopeA,submissionId:'empty-root',audience:'participants',body:{format:'plain',text:'root'}});
      if(root.status!=='committed') throw new Error('root failed');
      const surface={kind:'thread' as const,rootId:root.receipt.entryId,audience:'participants' as const};
      const snapshot=host.conversationSnapshot(alice,{scope:scopeA,surface,limit:30});
      const state=conversationValidators.initializeConversation(snapshot,1);
      if(!state.ok) throw new Error('snapshot failed');
      const reply={schemaVersion:2,scope:scopeA,rootId:root.receipt.entryId,audience:'participants',submissionId:'first-thread-reply',body:{format:'plain',text:'hello'},attachments:[],mentions:[]};
      host.reserveReply(alice,reply);host.commitReply(alice,reply);
      const frame=host.publishConversation(alice,scopeA,surface,snapshot.sync.checkpoint,()=>{});
      expect(frame?.kind).toBe('conversation_delta');
      if(!frame) throw new Error('missing delta');
      expect(conversationValidators.applyConversationFrame(state.value,frame,1).phase).toBe('live');
    } finally {host.close();removeTempDir(dir);}
  });
  it('provides separate root and anchored thread snapshots',()=>{
    const dir=makeTempDir();
    const host=createHost({databasePath:databasePath(dir),conversationValidators,v2Validators,editValidators});
    try {
      const alice=openSession(host);
      const root=host.submitComment(alice,{scope:scopeA,submissionId:'snapshot-root',audience:'participants',body:{format:'plain',text:'root'}});
      if(root.status!=='committed') throw new Error('root failed');
      const ids:string[]=[];
      for(let i=0;i<3;i+=1) {
        const input={schemaVersion:2,scope:scopeA,rootId:root.receipt.entryId,audience:'participants',submissionId:`snapshot-${i}`,body:{format:'plain',text:`reply ${i}`},attachments:[],mentions:[]};
        host.reserveReply(alice,input);
        const result=host.commitReply(alice,input);
        if(result.status.status!=='committed') throw new Error('reply failed');
        ids.push(result.status.receipt.entryId);
      }
      const main=host.conversationSnapshot(alice,{scope:scopeA,surface:{kind:'main'},limit:10});
      expect(main.sync.page.entries.map(row=>row.entry.id)).toEqual([root.receipt.entryId]);
      expect(main.summaries).toMatchObject([{rootId:root.receipt.entryId,replyCount:3}]);
      const surface={kind:'thread' as const,rootId:root.receipt.entryId,audience:'participants' as const};
      const thread=host.conversationSnapshot(alice,{scope:scopeA,surface,limit:2});
      expect(thread.sync.page.entries.map(row=>row.entry.id)).toEqual(ids.slice(1));
      const next=host.conversationPage(alice,{scope:scopeA,surface,limit:2,cursor:thread.sync.page.nextCursor!});
      expect(next.page.page.entries.map(row=>row.entry.id)).toEqual(ids.slice(0,1));
      const anchored=host.conversationSnapshot(alice,{scope:scopeA,surface,limit:2,anchorId:ids[0]!});
      expect(anchored.anchorId).toBe(ids[0]);
      expect(anchored.sync.page.entries.map(row=>row.entry.id)).toContain(ids[0]);
      expect(()=>host.conversationSnapshot(alice,{scope:scopeA,surface:{kind:'main'},limit:2,anchorId:ids[0]!}))
        .toThrow(expect.objectContaining({code:'UNAVAILABLE',targetUnavailable:true}));
      expect(()=>host.conversationSnapshot(alice,{scope:scopeA,surface,limit:2,anchorId:root.receipt.entryId}))
        .toThrow(expect.objectContaining({code:'UNAVAILABLE',targetUnavailable:true}));
    } finally {host.close();removeTempDir(dir);}
  });
  it('replays conversation pages with a stable next cursor and checks current access',()=>{
    const dir=makeTempDir();
    const host=createHost({databasePath:databasePath(dir),conversationValidators,v2Validators});
    try {
      const alice=openSession(host);
      const surface={kind:'main' as const};
      for (let i=0;i<36;i++) {
        expect(host.submitComment(alice,{scope:scopeA,submissionId:`page-${i}`,audience:'participants',body:{format:'plain',text:`page ${i}`}}).status).toBe('committed');
      }
      const input={scope:scopeA,surface,limit:1};
      const first=host.conversationSnapshot(alice,input);
      const cursor=first.sync.page.nextCursor!;
      const next=host.conversationPage(alice,{...input,cursor});
      expect(next.page.page.nextCursor).toBeTruthy();
      expect(host.conversationPage(alice,{...input,cursor})).toEqual(next);
      let boundary=next.page.page.nextCursor!;
      for (let i=0;i<33;i++) {
        const page=host.conversationPage(alice,{...input,cursor:boundary});
        expect(page.page.page.entries).toHaveLength(1);
        expect(host.conversationPage(alice,{...input,cursor:boundary})).toEqual(page);
        boundary=page.page.page.nextCursor ?? boundary;
      }
      expect(()=>host.conversationPage(alice,{...input,cursor})).toThrow(expect.objectContaining({code:'CURSOR_EXPIRED'}));
      host.updateAccess(alice,accessFor(scopeA.subject,{read:['participants'],comment:['participants']}));
      expect(()=>host.conversationPage(alice,{...input,cursor:boundary})).toThrow(expect.objectContaining({code:'CURSOR_EXPIRED'}));
    } finally {host.close();removeTempDir(dir);}
  });
  it('serves reaction and explicit read operations over authenticated HTTP',async()=>{
    const dir=makeTempDir();
    const host=createHost({databasePath:databasePath(dir),conversationValidators,v2Validators});
    const server=await createServer({host,port:0});
    try {
      const alice=openSession(host);
      const root=host.submitComment(alice,{scope:scopeA,submissionId:'http-interaction',audience:'participants',body:{format:'plain',text:'root'}});
      if(root.status!=='committed') throw new Error('submission failed');
      const surface={kind:'main' as const};
      const headers={cookie:cookieHeader(alice),origin:server.url,'x-timeline-csrf':alice.csrfToken,'content-type':'application/json'};
      const post=async(path:string,input:unknown)=>fetch(`${server.url}/api/v2/timeline/${path}`,{method:'POST',headers,body:JSON.stringify(input)});
      const reacted=await post('reaction-commands',{schemaVersion:2,scope:scopeA,surface,operationId:'http-reaction',targetId:root.receipt.entryId,emoji:'👍',active:true});
      expect((await reacted.json()).status).toBe('committed');
      const markerResponse=await post('read-markers',{schemaVersion:2,scope:scopeA,surface,targetId:root.receipt.entryId});
      const marker=await markerResponse.json() as {marker:string};
      const marked=await post('read-commands',{schemaVersion:2,scope:scopeA,surface,operationId:'http-read',marker:marker.marker});
      expect((await marked.json()).status).toBe('committed');
      const query=new URLSearchParams({tenantId:'tenant_a',subjectType:'incident',subjectId:'INC-1',surface:'main'});
      const lookup=await fetch(`${server.url}/api/v2/timeline/read-operations/http-read?${query}`,{headers:{cookie:cookieHeader(alice)}});
      expect((await lookup.json()).status).toBe('committed');
    } finally {await server.close();host.close();removeTempDir(dir);}
  });
  it('advances explicit read state monotonically and keeps it viewer-bound',()=>{
    const dir=makeTempDir();
    const host=createHost({databasePath:databasePath(dir),conversationValidators,v2Validators});
    try {
      const alice=openSession(host);
      const one=host.submitComment(alice,{scope:scopeA,submissionId:'read-1',audience:'participants',body:{format:'plain',text:'one'}});
      const two=host.submitComment(alice,{scope:scopeA,submissionId:'read-2',audience:'participants',body:{format:'plain',text:'two'}});
      if(one.status!=='committed' || two.status!=='committed') throw new Error('submission failed');
      const surface={kind:'main' as const};
      const first=host.issueReadMarker(alice,{schemaVersion:2,scope:scopeA,surface,targetId:one.receipt.entryId});
      const second=host.issueReadMarker(alice,{schemaVersion:2,scope:scopeA,surface,targetId:two.receipt.entryId});
      const latest={schemaVersion:2,scope:scopeA,surface,operationId:'read-new',marker:second.marker};
      const receipt=host.markRead(alice,latest);
      expect(receipt).toMatchObject({status:'committed',read:{revision:1,unread:0,marker:second.marker}});
      const stale=host.markRead(alice,{...latest,operationId:'read-old',marker:first.marker});
      expect(stale).toMatchObject({status:'committed',read:{revision:1,unread:0,marker:second.marker}});
      expect(host.markRead(alice,latest)).toEqual(receipt);
      const three=host.submitComment(alice,{scope:scopeA,submissionId:'read-3',audience:'participants',body:{format:'plain',text:'three'}});
      if(three.status!=='committed') throw new Error('submission failed');
      const changed=host.markRead(alice,{...latest,operationId:'read-observe',marker:first.marker});
      expect(changed).toMatchObject({status:'committed',read:{revision:2,unread:1,firstUnreadEntryId:three.receipt.entryId}});
      const bob=host.createSession({viewer:{tenantId:'tenant_a',viewerKey:'other',actor:{kind:'user',id:'other',label:'Other'}},access:{scopes:[{subject:scopeA.subject,read:['participants'],comment:['participants'],viewResults:true}]}});
      expect(()=>host.markRead(bob,{...latest,operationId:'other'})).toThrow();
    } finally {host.close();removeTempDir(dir);}
  });
  it('only marks audiences visible when the viewer submits the read command',()=>{
    const dir=makeTempDir();
    const host=createHost({databasePath:databasePath(dir),conversationValidators,v2Validators});
    try {
      const author=openSession(host);
      const participantsOnly=accessFor(scopeA.subject,{read:['participants']});
      const reader=openSession(host,viewerB,participantsOnly);
      const submit=(id:string,audience:'internal'|'participants')=>{
        const result=host.submitComment(author,{scope:scopeA,submissionId:id,audience,body:{format:'plain',text:id}});
        if (result.status!=='committed') throw Error('submission failed');
        return result.receipt.entryId;
      };
      const hidden=submit('internal-first','internal');
      const visible=submit('participant-later','participants');
      const surface={kind:'main' as const};
      const input={scope:scopeA,surface,limit:1};
      const mark=(targetId:string,operationId:string)=>{
        const marker=host.issueReadMarker(reader,{schemaVersion:2,scope:scopeA,surface,targetId}).marker;
        return host.markRead(reader,{schemaVersion:2,scope:scopeA,surface,marker,operationId});
      };
      expect(()=>host.conversationSnapshot(reader,{...input,anchorId:hidden})).toThrow(expect.objectContaining({code:'UNAVAILABLE',targetUnavailable:true}));
      expect(mark(visible,'read-participants')).toMatchObject({read:{unread:0}});
      host.updateAccess(reader,adminAccess(scopeA.subject));
      const expanded=host.conversationSnapshot(reader,input);
      expect(expanded.sync.page.entries.map(item=>item.entry.id)).toEqual([visible]);
      expect(expanded.read).toMatchObject({unread:1,firstUnreadEntryId:hidden});
      const anchor=host.conversationSnapshot(reader,{...input,anchorId:hidden});
      expect(anchor.anchorId).toBe(hidden);
      expect(anchor.sync.page.entries.map(item=>item.entry.id)).toEqual([hidden]);
      expect(mark(hidden,'read-internal')).toMatchObject({read:{unread:0,firstUnreadEntryId:null}});
      host.updateAccess(reader,participantsOnly);
      submit('internal-while-hidden','internal');
      const latest=submit('participant-latest','participants');
      expect(mark(latest,'read-participants-again')).toMatchObject({read:{unread:0}});
      host.updateAccess(reader,adminAccess(scopeA.subject));
      expect(host.conversationSnapshot(reader,input).read.unread).toBe(1);
    } finally {host.close();removeTempDir(dir);}
  });
  it('uses explicit, idempotent reactions and preserves the original receipt',()=>{
    const dir=makeTempDir();
    const path=databasePath(dir);
    let host=createHost({databasePath:path,conversationValidators,v2Validators});
    try {
      let alice=openSession(host);
      const root=host.submitComment(alice,{scope:scopeA,submissionId:'react-root',audience:'participants',body:{format:'plain',text:'root'}});
      if(root.status!=='committed') throw new Error('root failed');
      const command={schemaVersion:2 as const,scope:scopeA,surface:{kind:'main' as const},operationId:'reaction-1',targetId:root.receipt.entryId,emoji:'👍' as const,active:true};
      const first=host.setReaction(alice,command);
      expect(first).toMatchObject({status:'committed',aggregate:{revision:2}});
      const second=host.setReaction(alice,{...command,operationId:'reaction-2',active:false});
      expect(second).toMatchObject({status:'committed',aggregate:{revision:3}});
      host.close();
      host=createHost({databasePath:path,conversationValidators,v2Validators});
      alice=openSession(host);
      expect(host.setReaction(alice,command)).toEqual(first);
      expect(()=>host.setReaction(alice,{...command,active:false})).toThrow();
      expect(host.lookupReaction(alice,{schemaVersion:2,scope:scopeA,surface:command.surface,operationId:command.operationId,targetId:command.targetId})).toEqual(first);
      expect(()=>host.commandV2(alice,{schemaVersion:2,scope:scopeA,operationId:command.operationId,targetId:command.targetId,expectedWriteRevision:'1',kind:'delete'})).toThrow();
    } finally {host.close();removeTempDir(dir);}
  });
  it('recovers a reply after its committed HTTP response is lost',async()=>{
    const dir=makeTempDir();
    const host=createHost({databasePath:databasePath(dir),conversationValidators,v2Validators});
    const server=await createServer({host,port:0,faults:{dropResponseAfterCommitOnce:true}});
    try {
      const alice=openSession(host);
      const root=host.submitComment(alice,{scope:scopeA,submissionId:'http-root',audience:'participants',body:{format:'plain',text:'root'}});
      if(root.status!=='committed') throw new Error('root failed');
      const input={schemaVersion:2,scope:scopeA,rootId:root.receipt.entryId,audience:'participants',submissionId:'http-reply',body:{format:'plain',text:'hello'},attachments:[],mentions:[]};
      const headers={cookie:cookieHeader(alice),origin:server.url,'x-timeline-csrf':alice.csrfToken,'content-type':'application/json'};
      const post=(path:string)=>fetch(`${server.url}/api/v2/timeline/${path}`,{method:'POST',headers,body:JSON.stringify(input)});
      expect((await post('reply-reservations')).status).toBe(200);
      await expect(post('replies')).rejects.toThrow();
      const query=new URLSearchParams({tenantId:'tenant_a',subjectType:'incident',subjectId:'INC-1',rootId:root.receipt.entryId,audience:'participants'});
      const response=await fetch(`${server.url}/api/v2/timeline/reply-submissions/http-reply?${query}`,{headers:{cookie:cookieHeader(alice)}});
      expect((await response.json()).status.status).toBe('committed');
      expect((await (await post('replies')).json()).status.status).toBe('committed');
    } finally {await server.close();host.close();removeTempDir(dir);}
  });
  it('commits a plain reply without storage and recovers the receipt after restart',()=>{
    const dir=makeTempDir();
    const path=databasePath(dir);
    let host=createHost({databasePath:path,conversationValidators,v2Validators});
    try {
      let alice=openSession(host);
      const root=host.submitComment(alice,{scope:scopeA,submissionId:'root',audience:'participants',body:{format:'plain',text:'root'}});
      if(root.status!=='committed') throw new Error('root failed');
      const request={schemaVersion:2 as const,scope:scopeA,rootId:root.receipt.entryId,audience:'participants' as const,submissionId:'reply',body:{format:'plain' as const,text:'reply'},attachments:[],mentions:[]};
      const lookup={schemaVersion:2 as const,scope:scopeA,rootId:request.rootId,audience:request.audience,submissionId:request.submissionId};
      expect(host.reserveReply(alice,request).status.status).toBe('pending');
      expect(host.reserveReply(alice,request).status.status).toBe('pending');
      const committed=host.commitReply(alice,request);
      expect(committed.status.status).toBe('committed');
      host.close();
      host=createHost({databasePath:path,conversationValidators,v2Validators});
      alice=openSession(host);
      expect(host.lookupReply(alice,lookup)).toEqual(committed);
      expect(host.commitReply(alice,request)).toEqual(committed);
      expect(()=>host.reserveReply(alice,{...request,body:{format:'plain',text:'changed'}})).toThrow();
      expect(()=>host.commitReply(alice,{...request,body:{format:'plain',text:'changed'}})).toThrow();
      host.redactEntry({scope:scopeA,entryId:request.rootId,mode:'deleted'});
      expect(host.lookupReply(alice,lookup).status.status).toBe('committed');
      expect(()=>host.reserveReply(alice,{...request,submissionId:'after-delete'})).toThrow();
      host.redactEntry({scope:scopeA,entryId:request.rootId,mode:'redacted'});
      expect(()=>host.lookupReply(alice,lookup)).toThrow();
    } finally {host.close();removeTempDir(dir);}
  });
});

import { describe, expect, it } from 'vitest';
import * as conversationValidators from '../packages/core/src/v2/conversation/index.js';
import * as v2Validators from '../packages/core/src/v2/index.js';
import * as editValidators from '../packages/core/src/v2/edits/index.js';
import { createServer } from '../examples/host/src/index.js';
import { cookieHeader, createHost, databasePath, makeTempDir, openSession, removeTempDir, scopeA } from './fixtures/host-test-helpers.js';

async function frame(reader:ReadableStreamDefaultReader<Uint8Array>):Promise<string> {
  const decoder=new TextDecoder();let text='';
  while(!text.includes('\n\n')) {
    let timeout:ReturnType<typeof setTimeout>|undefined;
    const value=await Promise.race([reader.read(),new Promise<never>((_,reject)=>{timeout=setTimeout(()=>reject(new Error('stream timeout')),4000);})]).finally(()=>{if(timeout) clearTimeout(timeout);});
    if(value.done) throw new Error('stream ended');
    text+=decoder.decode(value.value,{stream:true});
  }
  return text;
}

describe('conversation HTTP stream',()=>{
  it('delivers a reply to an open thread without leaking its body into main',async()=>{
    const dir=makeTempDir();
    const host=createHost({databasePath:databasePath(dir),conversationValidators,v2Validators,editValidators});
    const server=await createServer({host,port:0});
    const controllers:AbortController[]=[];
    try {
      const alice=openSession(host);
      const root=host.submitComment(alice,{scope:scopeA,submissionId:'stream-root',audience:'participants',body:{format:'plain',text:'root'}});
      if(root.status!=='committed') throw new Error('root failed');
      const surface={kind:'thread' as const,rootId:root.receipt.entryId,audience:'participants' as const};
      const main=host.conversationSnapshot(alice,{scope:scopeA,surface:{kind:'main'},limit:30});
      const thread=host.conversationSnapshot(alice,{scope:scopeA,surface,limit:30});
      const open=async(kind:'main'|'thread',checkpoint:string)=>{
        const query=new URLSearchParams({tenantId:'tenant_a',subjectType:'incident',subjectId:'INC-1',surface:kind,checkpoint});
        if(kind==='thread') {query.set('rootId',surface.rootId);query.set('audience',surface.audience);}
        const controller=new AbortController();controllers.push(controller);
        const response=await fetch(`${server.url}/api/v2/timeline/conversation-stream?${query}`,{headers:{cookie:cookieHeader(alice)},signal:controller.signal});
        expect(response.status).toBe(200);
        return response.body!.getReader();
      };
      const mainStream=await open('main',main.sync.checkpoint),threadStream=await open('thread',thread.sync.checkpoint);
      const reply={schemaVersion:2,scope:scopeA,rootId:surface.rootId,audience:surface.audience,submissionId:'stream-reply',body:{format:'plain',text:'unique reply body'},attachments:[],mentions:[]};
      host.reserveReply(alice,reply);host.commitReply(alice,reply);
      const [mainEvent,threadEvent]=await Promise.all([frame(mainStream),frame(threadStream)]);
      expect(mainEvent).toContain('conversation_delta');
      expect(mainEvent).not.toContain('unique reply body');
      expect(threadEvent).toContain('unique reply body');
      expect(threadEvent).toContain('event: delta');
    } finally {controllers.forEach(controller=>controller.abort());await server.close();host.close();removeTempDir(dir);}
  });
});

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

it('replaces a main or thread range without consuming the live checkpoint, read marker or overlay', () => {
  const dir = makeTempDir();
  const host = createHost({databasePath: databasePath(dir), conversationValidators, v2Validators, editValidators});
  try {
    const user = openSession(host);
    const post = (submissionId: string) => {
      const result = host.submitComment(user, {scope: scopeA, submissionId, audience: 'participants',
        body: {format: 'plain', text: 'same text'}});
      if (result.status !== 'committed') throw Error('post failed');
      return result.receipt.entryId;
    };
    const main = {kind: 'main'} as const;
    const roots = [post('a'), post('b'), post('c'), post('d')];
    const thread = {kind: 'thread', rootId: roots[0]!, audience: 'participants'} as const;
    const replies = ['one', 'two', 'three', 'four'].map(submissionId => {
      const command = {schemaVersion: 2, scope: scopeA, rootId: thread.rootId, audience: thread.audience,
        submissionId, body: {format: 'plain', text: 'reply'}, attachments: [], mentions: []};
      host.reserveReply(user, command);
      const result = host.commitReply(user, command);
      if (result.status.status !== 'committed') throw Error('reply failed');
      return result.status.receipt.entryId;
    });
    for (const [surface, ids] of [[thread, replies], [main, roots]] as const) {
      const request = {scope: scopeA, surface, limit: 3, anchorId: ids[1]!};
      const snapshot = host.conversationSnapshot(user, request);
      const initialized = conversationValidators.initializeConversation(snapshot, 1);
      if (!initialized.ok || initialized.value.phase !== 'live') throw Error('invalid fixture');
      const state = initialized.value;
      const checkpoint = state.sync.checkpoint;
      const after = surface.kind === 'main' ? post('after-snapshot') : undefined;
      const result = host.conversationNewer(user, {...request, checkpoint});
      expect(result.hasNewer).toBe(false);
      expect(result.page.page.page.entries.map(row => row.entry.id)).toEqual(ids.slice(1).reverse());
      const params = {newerFrom: request.anchorId, limit: 3, hasNewer: false};
      const apply = (page: unknown) => conversationValidators.applyConversationPage(state, page, 1, params);
      const next = apply(result.page);
      if (next.phase !== 'live') throw Error('unexpected reset');
      expect(next.sync.checkpoint).toBe(checkpoint);
      expect(next.read).toEqual(state.read);
      expect(next.sync.baseline.map(row => row.entry.id)).toEqual(
        surface.kind === 'thread' ? ids.slice(1) : ids.slice(1).reverse());
      expect(next.sync.nextCursor).toBeTruthy();
      const end = host.conversationNewer(user, {...request, checkpoint, anchorId: ids[3]!});
      expect(end.hasNewer).toBe(false);
      const atEnd = { ...params, newerFrom: ids[3]! };
      expect(conversationValidators.applyConversationPage(next, end.page, 1, atEnd)).toBe(next);
      expect(conversationValidators.applyConversationPage(next, end.page, 1, {...atEnd, hasNewer: true}).phase)
        .toBe('reset_required');
      const older = host.conversationPage(user, {scope: scopeA, surface, limit: 3, cursor: next.sync.nextCursor!});
      expect(older.page.page.entries.map(row => row.entry.id)).toEqual([ids[0]]);
      const wrong = {...result.page, parents: result.page.parents.map(p => ({...p, parentId: 'wrong'}))};
      expect(apply(wrong).phase).toBe('reset_required');
      const denied = {...result.page, page: {...result.page.page,
        companions: result.page.page.companions.map(item => ({...item, accessVersion: 'changed'})), page: {...result.page.page.page, accessVersion: 'changed'}}};
      expect(apply(denied).phase).toBe('revoked');
      expect(() => host.conversationNewer(user, {...request, checkpoint, anchorId:
        surface.kind === 'main' ? replies[0]! : roots[0]!})).toThrow();
      expect(() => host.conversationNewer(user, {...request, checkpoint, surface:
        surface.kind === 'main' ? thread : main})).toThrow();
      if (surface.kind === 'thread') expect(() => host.conversationNewer(user, {...request, checkpoint, limit: 31})).toThrow();
      if (after) {
        const frame = host.publishConversation(user, scopeA, surface, checkpoint, () => {});
        const live = conversationValidators.applyConversationFrame(next, frame, 1);
        expect(conversationValidators.visibleConversation(live)?.newEntries.map(row => row.entry.id)).toEqual([after]);
        // A pre-existing overlay must also survive the same range change.
        const updated = conversationValidators.applyConversationFrame(state, frame, 1);
        const moved = conversationValidators.applyConversationPage(updated, result.page, 1, params);
        expect(conversationValidators.visibleConversation(moved)?.newEntries.map(row => row.entry.id)).toEqual([after]);
      }
    }
  } finally {
    host.close();
    removeTempDir(dir);
  }
});

it('keeps reply targets separate, enforces parent disclosure and rejects filter or period overrides', async () => {
  const dir = makeTempDir();
  let now = Date.now();
  const host = createHost({ databasePath: databasePath(dir), conversationValidators, v2Validators, editValidators, now: () => now });
  const server = await createServer({ host, port: 0 });
  try {
    const user = openSession(host);
    const root = host.submitComment(user, { scope: scopeA, submissionId: 'root', audience: 'participants',
      body: { format: 'plain', text: 'private root' } });
    if (root.status !== 'committed') throw Error('post failed');
    const rootId = root.receipt.entryId;
    const reply = { schemaVersion: 2, scope: scopeA, rootId, audience: 'participants',
      submissionId: 'reply', body: { format: 'plain', text: 'private reply' }, attachments: [], mentions: [] };
    host.reserveReply(user, reply);
    const { status } = host.commitReply(user, reply);
    if (status.status !== 'committed') throw Error('reply failed');
    now++;
    const input = { scope: scopeA, periodHours: 24 } as const;
    const target = { family: 'reply', count: 1, first: { parentEntryId: rootId, entryId: status.receipt.entryId } };
    const query = new URLSearchParams({ tenantId: scopeA.tenantId, subjectId: scopeA.subject.id,
      subjectType: scopeA.subject.type, periodHours: '24' });
    for (const v2 of [false, true]) {
      const url = new URL((v2 ? '/api/v2' : '/api') + '/timeline/summary?' + query, server.url);
      const headers = { cookie: cookieHeader(user) };
      const response = await fetch(url, { headers });
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const summary = await response.json();
      expect(summary).toEqual(v2 ? host.conversationSummary(user, input) : host.getActivitySummary(user, input));
      expect(summary.buckets[0].count).toBe(1);
      expect(summary.buckets[3]).toEqual(v2 ? target : undefined);
      expect(JSON.stringify(summary)).not.toContain('private');
      for (const extra of ['&eventType=secret', '&periodHours=168', '0'])
        expect((await fetch(url + extra, { headers })).status).toBeGreaterThanOrEqual(400);
      expect((await fetch(url)).status).toBe(401);
    }
    host.redactEntry({ scope: scopeA, entryId: rootId, mode: 'deleted' });
    expect(host.conversationSummary(user, input).buckets[3]).toEqual(target);
    host.redactEntry({ scope: scopeA, entryId: rootId, mode: 'redacted' });
    expect(host.conversationSummary(user, input).buckets[3]).toEqual({ family: 'reply', count: 0, first: null });
  } finally {
    await server.close();
    host.close();
    removeTempDir(dir);
  }
});

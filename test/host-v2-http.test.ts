import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import * as v2Validators from '../packages/core/src/v2/index.js';
import { createServer } from '../examples/host/src/index.js';
import { cookieHeader, createHost as createHostBase, databasePath, makeTempDir, openSession, removeTempDir, scopeA, scopeB, viewerA, viewerB } from './fixtures/host-test-helpers.js';

const createHost = (options: Parameters<typeof createHostBase>[0]) =>
  createHostBase({...options, v2Validators});

describe('v2 reference host HTTP', () => {
  it('only reports an alternate-target conflict when both targets are disclosable', () => {
    const dir = makeTempDir();
    const host = createHost({databasePath:databasePath(dir)});
    try {
      const alice = openSession(host);
      const submit = (id: string, audience: 'participants' | 'internal') => {
        const result = host.submitComment(alice, {scope:scopeA,submissionId:id,audience,body:{format:'plain',text:id}});
        if (result.status !== 'committed') throw new Error('submit failed');
        return result.receipt.entryId;
      };
      const internal = submit('private-target', 'internal');
      const visible = submit('public-target', 'participants');
      const original = {schemaVersion:2,scope:scopeA,operationId:'shared',targetId:internal,expectedWriteRevision:'1',kind:'edit',body:{format:'plain',text:'edited'}};
      expect(host.commandV2(alice, original)).toMatchObject({status:'committed'});
      try {
        host.commandV2(alice, {...original,targetId:visible});
        throw new Error('expected conflict');
      } catch (error) {
        expect(error).toMatchObject({code:'IDEMPOTENCY_CONFLICT'});
      }
      host.updateAccess(alice, {scopes:[{subject:scopeA.subject,read:['participants'],comment:['participants'],viewResults:true}]});
      try {
        host.commandV2(alice, {...original,targetId:visible});
        throw new Error('expected denial');
      } catch (error) {
        expect(error).toMatchObject({code:'ACCESS_DENIED'});
      }
    } finally {
      host.close();
      removeTempDir(dir);
    }
  });
  it('enforces the write revision across two host connections', () => {
    const dir = makeTempDir();
    const first = createHost({databasePath:databasePath(dir)});
    const second = createHost({databasePath:databasePath(dir)});
    try {
      const one = openSession(first);
      const two = openSession(second);
      const created = first.submitComment(one,{scope:scopeA,submissionId:'initial',audience:'participants',body:{format:'plain',text:'before'}});
      if (created.status !== 'committed') throw new Error('submit failed');
      const base = {schemaVersion:2,scope:scopeA,targetId:created.receipt.entryId,expectedWriteRevision:'1',kind:'edit',body:{format:'plain',text:'after'}};
      expect(first.commandV2(one,{...base,operationId:'first'})).toMatchObject({status:'committed',writeRevision:'2'});
      expect(second.commandV2(two,{...base,operationId:'second'})).toMatchObject({status:'rejected',code:'REVISION_CONFLICT'});
      expect(second.lookupV2(two,{schemaVersion:2,scope:scopeA,operationId:'second'})).toMatchObject({status:'rejected',code:'REVISION_CONFLICT'});
    } finally { first.close(); second.close(); removeTempDir(dir); }
  });
  it('recovers a committed edit after the HTTP response is dropped', async () => {
    const dir = makeTempDir();
    const host = createHost({databasePath:databasePath(dir)});
    const alice = openSession(host);
    const created = host.submitComment(alice,{scope:scopeA,submissionId:'initial',audience:'participants',body:{format:'plain',text:'before'}});
    if (created.status !== 'committed') throw new Error('submit failed');
    const server = await createServer({host,port:0,faults:{dropResponseAfterCommitOnce:true}});
    try {
      const command = {schemaVersion:2,scope:scopeA,operationId:'lost',targetId:created.receipt.entryId,expectedWriteRevision:'1',kind:'edit',body:{format:'plain',text:'after'}};
      const post = () => fetch(`${server.url}/api/v2/timeline/operations`,{method:'POST',headers:{cookie:cookieHeader(alice),origin:server.url,'x-timeline-csrf':alice.csrfToken,'content-type':'application/json'},body:JSON.stringify(command)});
      await expect(post()).rejects.toThrow();
      const lookup = await fetch(`${server.url}/api/v2/timeline/operations/lost?tenantId=tenant_a&subjectType=incident&subjectId=INC-1`,{headers:{cookie:cookieHeader(alice)}});
      const receipt = await lookup.json();
      expect(receipt).toMatchObject({status:'committed',writeRevision:'2'});
      expect(await (await post()).json()).toEqual(receipt);
      const page = host.listV2(alice,{scope:scopeA,limit:10}) as any;
      expect(page.entries[0].writeRevision).toBe('2');
      expect(page.entries[0].entry.content.body.text).toBe('after');
    } finally { await server.close(); host.close(); removeTempDir(dir); }
  });
  it('withholds entries at the page byte limit without skipping them', () => {
    const dir = makeTempDir();
    const host = createHost({databasePath:databasePath(dir),pageBytesMax:4096,entryBytesMax:4096});
    try {
      const alice = openSession(host);
      for (const id of ['one','two']) {
        expect(host.submitComment(alice,{scope:scopeA,submissionId:id,audience:'participants',body:{format:'plain',text:'x'.repeat(2300)}}).status).toBe('committed');
      }
      const first = host.listV2(alice,{scope:scopeA,limit:10}) as any;
      expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(4096);
      expect(first.entries).toHaveLength(1);
      expect(first.nextCursor).toBeTruthy();
      const second = host.listV2(alice,{scope:scopeA,limit:10,cursor:first.nextCursor}) as any;
      expect(second.entries).toHaveLength(1);
      expect(second.entries[0].entry.id).not.toBe(first.entries[0].entry.id);
    } finally { host.close(); removeTempDir(dir); }
  });
  it('rolls back a fault atomically and enforces lookup access and scope', () => {
    const dir = makeTempDir();
    let fail = true;
    const host = createHost({databasePath:databasePath(dir),faults:{beforeCommit(operation) { if (operation === 'v2' && fail) throw new Error('fault'); }}});
    try {
      const access = {scopes:[{subject:scopeA.subject,read:['participants'] as const,comment:['participants'] as const,viewResults:true},{subject:scopeB.subject,read:['participants'] as const,viewResults:true}]};
      const alice = host.createSession({viewer:viewerA,access});
      const created = host.submitComment(alice,{scope:scopeA,submissionId:'original',audience:'participants',body:{format:'plain',text:'before'}});
      if (created.status !== 'committed') throw new Error('submit failed');
      const command = {schemaVersion:2,scope:scopeA,operationId:'op',targetId:created.receipt.entryId,expectedWriteRevision:'1',kind:'edit',body:{format:'plain',text:'after'}};
      expect(() => host.commandV2(alice,command)).toThrow();
      expect(host.lookupV2(alice,{schemaVersion:2,scope:scopeA,operationId:'op'})).toMatchObject({status:'unknown'});
      expect((host.listV2(alice,{scope:scopeA,limit:10}) as any).entries[0].writeRevision).toBe('1');
      fail = false;
      expect(host.commandV2(alice,command)).toMatchObject({status:'committed',writeRevision:'2'});
      expect(() => host.commandV2(alice,{...command,body:{format:'plain',text:'different'}})).toThrow();
      expect(host.lookupV2(alice,{schemaVersion:2,scope:scopeB,operationId:'op'})).toMatchObject({status:'unknown'});
      host.updateAccess(alice,{scopes:[{subject:scopeA.subject,read:['participants'],viewResults:false}]});
      expect(() => host.lookupV2(alice,{schemaVersion:2,scope:scopeA,operationId:'op'})).toThrow();
    } finally { host.close(); removeTempDir(dir); }
  });
  it('pages across edits, isolates disclosure epochs, and requires trusted admin reason', () => {
    const dir = makeTempDir();
    const host = createHost({databasePath:databasePath(dir)});
    try {
      const alice = openSession(host);
      const bob = openSession(host, viewerB, {scopes:[{subject:scopeA.subject,read:['participants'],viewResults:true,administerComments:true}]});
      const submit = (submissionId:string, audience:'internal'|'participants') => {
        const result = host.submitComment(alice,{scope:scopeA,submissionId,audience,body:{format:'plain',text:submissionId}});
        if (result.status !== 'committed') throw new Error('submit failed');
        return result.receipt.entryId;
      };
      const visible = submit('visible','participants');
      const hidden = submit('hidden','internal');
      const first = host.listV2(bob,{scope:scopeA,limit:1}) as any;
      expect(first.entries[0].entry.id).toBe(visible);
      host.redactEntry({scope:scopeA,entryId:hidden,mode:'redacted'});
      expect((host.listV2(bob,{scope:scopeA,limit:1}) as any).accessVersion).toBe(first.accessVersion);
      expect(() => host.commandV2(bob,{schemaVersion:2,scope:scopeA,operationId:'admin-no-reason',targetId:visible,expectedWriteRevision:'1',kind:'delete'})).toThrow();
      expect(host.commandV2(bob,{schemaVersion:2,scope:scopeA,operationId:'admin-delete',targetId:visible,expectedWriteRevision:'1',kind:'delete',reason:'duplicate'})).toMatchObject({status:'committed'});
      expect((host.listV2(bob,{scope:scopeA,limit:1}) as any).accessVersion).toBe(first.accessVersion);
      host.redactEntry({scope:scopeA,entryId:visible,mode:'redacted'});
      expect((host.listV2(bob,{scope:scopeA,limit:1}) as any).accessVersion).not.toBe(first.accessVersion);
      const a = submit('next-a','participants');
      const b = submit('next-b','participants');
      const page = host.listV2(alice,{scope:scopeA,limit:1}) as any;
      expect(page.entries[0].entry.id).toBe(b);
      expect((host.listV2(alice,{scope:scopeA,limit:1,cursor:page.nextCursor}) as any).entries[0].entry.id).toBe(a);
    } finally { host.close(); removeTempDir(dir); }
  });
  it('edits with durable idempotency, stable access epoch, and scoped authorization', async () => {
    const dir = makeTempDir();
    let host = createHost({ databasePath: databasePath(dir) });
    let server = await createServer({ host, port: 0 });
    try {
      let alice = openSession(host);
      const receipt = host.submitComment(alice, {scope:scopeA, submissionId:'first', audience:'participants', body:{format:'plain',text:'original'}});
      if (receipt.status !== 'committed') throw new Error('submission failed');
      const targetId = receipt.receipt.entryId;
      const query = '?tenantId=tenant_a&subjectType=incident&subjectId=INC-1&limit=1';
      const getPage = async () => (await fetch(`${server.url}/api/v2/timeline${query}`, {headers:{cookie:cookieHeader(alice)}})).json() as Promise<any>;
      const first = await getPage();
      expect(first.entries[0].writeRevision).toBe('1');
      expect(first.entries[0].capabilities).toEqual({edit:true,delete:true});
      const command = {schemaVersion:2,scope:scopeA,operationId:'edit-1',targetId,expectedWriteRevision:'1',kind:'edit',body:{format:'plain',text:'changed\r\nbody'}};
      const post = () => fetch(`${server.url}/api/v2/timeline/operations`, {method:'POST',headers:{cookie:cookieHeader(alice),origin:server.url,'x-timeline-csrf':alice.csrfToken,'content-type':'application/json'},body:JSON.stringify(command)});
      const committed = await (await post()).json();
      expect(committed).toMatchObject({status:'committed',writeRevision:'2',projectionVersion:2});
      expect(await (await post()).json()).toEqual(committed);
      const second = await getPage();
      expect(second.accessVersion).toBe(first.accessVersion);
      expect(second.entries[0].entry.content.body.text).toBe('changed\nbody');
      const stale = {...command, operationId:'stale'};
      expect(host.commandV2(alice, stale)).toMatchObject({status:'rejected',code:'REVISION_CONFLICT'});
      expect(host.lookupV2(alice, {schemaVersion:2,scope:scopeA,operationId:'stale'})).toMatchObject({status:'rejected',code:'REVISION_CONFLICT'});
      expect(() => host.commandV2(alice, {...stale,expectedWriteRevision:'2'})).toThrow();
      const bob = openSession(host, viewerB);
      expect(() => host.commandV2(bob, {...command,operationId:'bob'})).toThrow();
      expect(host.lookupV2(bob, {schemaVersion:2,scope:scopeA,operationId:'edit-1'})).toMatchObject({status:'unknown'});
      await server.close(); host.close();
      host = createHost({ databasePath: databasePath(dir) });
      alice = openSession(host);
      server = await createServer({ host, port: 0 });
      expect(await (await post()).json()).toEqual(committed);
      const status = await fetch(`${server.url}/api/v2/timeline/operations/edit-1?tenantId=tenant_a&subjectType=incident&subjectId=INC-1`, {headers:{cookie:cookieHeader(alice)}});
      expect(await status.json()).toEqual(committed);
      const invalidCursor = await fetch(`${server.url}/api/v2/timeline${query}&cursor=missing`, {headers:{cookie:cookieHeader(alice)}});
      expect(invalidCursor.status).toBe(410);
      expect(await invalidCursor.json()).toEqual({schemaVersion:2,code:'CURSOR_EXPIRED'});
      const badType = await fetch(`${server.url}/api/v2/timeline/operations`, {method:'POST',headers:{cookie:cookieHeader(alice),origin:server.url,'x-timeline-csrf':alice.csrfToken,'content-type':'application/jsonx'},body:JSON.stringify(command)});
      expect(await badType.json()).toEqual({schemaVersion:2,code:'INVALID_REQUEST'});
      const deletion = host.commandV2(alice, {schemaVersion:2,scope:scopeA,operationId:'delete',targetId,expectedWriteRevision:'2',kind:'delete'});
      expect(deletion).toMatchObject({status:'committed',writeRevision:'3'});
      expect((await getPage()).accessVersion).toBe(second.accessVersion);
      expect(host.lookupV2(alice,{schemaVersion:2,scope:scopeA,operationId:'edit-1'})).toEqual(committed);
      const db = new DatabaseSync(databasePath(dir));
      try {
        const rows = JSON.stringify([db.prepare('SELECT * FROM timeline_operation').all(),db.prepare('SELECT * FROM timeline_operation_audit').all(),db.prepare('SELECT * FROM timeline_operation_outbox').all()]);
        expect(rows).not.toContain('changed');
        expect(rows).not.toContain('original');
      } finally { db.close(); }
    } finally {
      await server.close(); host.close(); removeTempDir(dir);
    }
  });
});

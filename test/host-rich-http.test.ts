import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import * as richValidators from '../packages/core/src/v2/rich/index.js';
import { createServer } from '../examples/host/src/index.js';
import { createRichHttpClient } from '../examples/host/src/rich-http-client.js';
import { createHost, databasePath, makeTempDir, openSession, removeTempDir, scopeA } from './fixtures/host-test-helpers.js';

function body(text = '日本語') {
  const result = richValidators.normalizeRichData({blocks:[{type:'paragraph',children:[{type:'text',text,marks:[{type:'bold'}]},{type:'break'},{type:'text',text:'English',marks:[]}]}]});
  if (!result.ok) throw new Error('invalid fixture');
  return result.value;
}

describe('rich reference-host integration', () => {
  it('reports authentication denial even when an upstream sends non-JSON', async () => {
    for (const status of [401,403]) {
      const client = createRichHttpClient({baseUrl:'http://localhost',scope:scopeA,csrfToken:'token',fetchImpl:async () => new Response('<html>denied</html>',{status})});
      await expect(client.capabilities()).rejects.toMatchObject({code:status === 401 ? 'UNAUTHENTICATED' : 'FORBIDDEN'});
    }
  });
  it('rolls back entry, ledger and rich marker together on a failed commit', () => {
    const dir = makeTempDir();
    const host = createHost({databasePath:databasePath(dir),richValidators,faults:{throwAfterSubmissionInsert:true}});
    try {
      const alice = openSession(host);
      expect(() => host.submitRich(alice,{schemaVersion:2,scope:scopeA,submissionId:'rollback',audience:'internal',body:body()})).toThrow();
      const db = new DatabaseSync(databasePath(dir));
      try {
        expect(db.prepare('SELECT * FROM timeline_entry').all()).toHaveLength(0);
        expect(db.prepare('SELECT * FROM timeline_submission').all()).toHaveLength(0);
        expect(db.prepare('SELECT * FROM timeline_rich_submission').all()).toHaveLength(0);
      } finally { db.close(); }
    } finally { host.close(); removeTempDir(dir); }
  });

  it('retains disclosure checks for rejected rich submissions without an entry', () => {
    const dir = makeTempDir();
    const host = createHost({databasePath:databasePath(dir),richValidators,evaluateSubmission:()=>({code:'POLICY',message:'Denied'})});
    try {
      const alice = openSession(host);
      const request = {schemaVersion:2,scope:scopeA,submissionId:'rejected',audience:'internal',body:body()};
      expect(host.submitRich(alice,request).status.status).toBe('rejected');
      host.updateAccess(alice,{scopes:[{subject:scopeA.subject,read:['participants'],comment:['participants'],viewResults:true}]});
      expect(() => host.richSubmissionStatus(alice,{scope:scopeA,submissionId:'rejected'})).toThrow();
      expect(() => host.getSubmissionStatus(alice,{scope:scopeA,submissionId:'rejected'})).toThrow();
      expect(() => host.submitComment(alice,{scope:scopeA,submissionId:'rejected',audience:'participants',body:{format:'plain',text:'different'}})).toThrow();
      expect(() => host.submitRich(alice,request)).toThrow();
    } finally { host.close(); removeTempDir(dir); }
  });
  it('recovers a lost HTTP response, preserves structured projection, and protects format identity across restart', async () => {
    const dir = makeTempDir();
    let host = createHost({databasePath:databasePath(dir),richValidators});
    let alice = openSession(host);
    let server = await createServer({host,port:0,faults:{dropResponseAfterCommitOnce:true}});
    try {
      let client = createRichHttpClient({baseUrl:server.url,scope:scopeA,csrfToken:alice.csrfToken,sessionToken:alice.token});
      const cap = await client.capabilities();
      expect(cap.audiences.find(a => a.audience === 'internal')?.writable).toEqual([{codec:'timelinekit.richtext',formatVersion:1}]);
      const input = {submissionId:'rich-one',audience:'internal' as const,body:body()};
      const invalid = await fetch(`${server.url}/api/v2/timeline/rich-comments`,{method:'POST',headers:{cookie:`tk_session=${encodeURIComponent(alice.token)}`,origin:server.url,'x-timeline-csrf':alice.csrfToken,'content-type':'application/json'},body:JSON.stringify({schemaVersion:2,scope:scopeA,...input,body:{...input.body,plainText:'forged'}})});
      expect(invalid.status).toBe(422);
      await expect(client.submit(input)).rejects.toThrow();
      const receipt = await client.lookup('rich-one');
      expect(receipt.status).toBe('committed');
      expect(await client.submit(input)).toEqual(receipt);
      const page = host.listPage(alice,{scope:scopeA,limit:10});
      const entry = page.entries[0]!;
      expect(entry.contentState === 'visible' && entry.content.kind === 'comment' && entry.content.body).toEqual(input.body);
      const v2 = host.listV2(alice,{scope:scopeA,limit:10});
      expect(v2.entries[0]?.capabilities.edit).toBe(false);
      expect(() => host.commandV2(alice,{schemaVersion:2,scope:scopeA,operationId:'bad-edit',targetId:entry.id,expectedWriteRevision:'1',kind:'edit',body:{format:'plain',text:'overwrite'}})).toThrow();
      expect(() => host.submitComment(alice,{scope:scopeA,submissionId:'rich-one',audience:'internal',body:{format:'plain',text:input.body.plainText}})).toThrow();
      host.submitComment(alice,{scope:scopeA,submissionId:'plain-one',audience:'internal',body:{format:'plain',text:'plain'}});
      expect(() => host.submitRich(alice,{schemaVersion:2,scope:scopeA,submissionId:'plain-one',audience:'internal',body:body('plain')})).toThrow();
      await server.close(); host.close();
      host = createHost({databasePath:databasePath(dir),richValidators});
      alice = openSession(host);
      server = await createServer({host,port:0});
      client = createRichHttpClient({baseUrl:server.url,scope:scopeA,csrfToken:alice.csrfToken,sessionToken:alice.token});
      expect(await client.lookup('rich-one')).toEqual(receipt);
      expect(await client.submit(input)).toEqual(receipt);
      host.updateAccess(alice,{scopes:[{subject:scopeA.subject,read:['participants'],comment:['participants'],viewResults:true}]});
      await expect(client.lookup('rich-one')).rejects.toMatchObject({code:'FORBIDDEN'});
      expect(() => host.getSubmissionStatus(alice,{scope:scopeA,submissionId:'rich-one'})).toThrow();
      expect(() => host.submitComment(alice,{scope:scopeA,submissionId:'rich-one',audience:'participants',body:{format:'plain',text:'guess'}})).toThrow();
      await expect(client.submit(input)).rejects.toMatchObject({code:'FORBIDDEN'});
      const db = new DatabaseSync(databasePath(dir));
      try { expect(db.prepare('SELECT audience FROM timeline_rich_submission').get()).toMatchObject({audience:'internal'}); }
      finally { db.close(); }
    } finally { await server.close(); host.close(); removeTempDir(dir); }
  });
});

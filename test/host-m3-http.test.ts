import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import * as attachmentValidators from '../packages/core/src/v2/attachments/index.js';
import { createServer } from '../examples/host/src/index.js';
import { adminAccess, cookieHeader, createHost, databasePath, makeTempDir, openSession, removeTempDir, scopeA, viewerB } from './fixtures/host-test-helpers.js';

describe('M3 HTTP attachment flow', () => {
  it('reports invalid file bytes, rejected scans, cancellation and expiry', async () => {
    const dir=makeTempDir();
    const blobs=new Map<string,Uint8Array>();
    const storage={acquire(key:string){const token=new Uint8Array(); blobs.set(key,token); return {async writeAndSync(bytes:Uint8Array){if(blobs.get(key)===token) blobs.set(key,bytes);},async close(){}};},async read(key:string){const bytes=blobs.get(key); if(!bytes) throw new Error('missing'); return bytes;},async delete(key:string){blobs.delete(key);}};
    let time=Date.now();
    const host=createHost({databasePath:databasePath(dir),now:()=>time,attachmentStorage:storage,attachmentScanner:{async scan(){return 'rejected';}},attachmentValidators});
    const alice=openSession(host);
    const server=await createServer({host,port:0});
    const query='tenantId=tenant_a&subjectType=incident&subjectId=INC-1&audience=participants';
    const headers={cookie:cookieHeader(alice),origin:server.url,'x-timeline-csrf':alice.csrfToken,'content-type':'application/json'};
    const create=async (name:string,mimeType:string,size:number) => (await (await fetch(`${server.url}/api/v2/timeline/uploads`,{method:'POST',headers,body:JSON.stringify({schemaVersion:2,scope:scopeA,audience:'participants',file:{name,mimeType,size}})})).json()) as {uploadId:string};
    try {
      const png=await create('a.png','image/png',1);
      const invalid=await fetch(`${server.url}/api/v2/timeline/uploads/${png.uploadId}?${query}`,{method:'PUT',headers,body:'x'});
      expect(invalid.status).toBe(422);
      const cancelled=await fetch(`${server.url}/api/v2/timeline/uploads/${png.uploadId}?${query}`,{method:'DELETE',headers});
      expect((await cancelled.json() as {status:string}).status).toBe('cancelled');
      const text=await create('a.txt','text/plain',1);
      const rejected=await fetch(`${server.url}/api/v2/timeline/uploads/${text.uploadId}?${query}`,{method:'PUT',headers,body:'x'});
      expect((await rejected.json() as {status:string}).status).toBe('rejected');
      const stale=await create('b.txt','text/plain',1);
      time+=24*60*60*1000+1;
      const refreshed=openSession(host);
      const expired=await fetch(`${server.url}/api/v2/timeline/uploads/${stale.uploadId}?${query}`,{headers:{cookie:cookieHeader(refreshed)}});
      expect((await expired.json() as {status:string}).status).toBe('expired');
    } finally { await server.close(); host.close(); removeTempDir(dir); }
  });
  it('rejects a stale mention durably and releases reserved files', async () => {
    const dir=makeTempDir();
    const blobs=new Map<string,Uint8Array>();
    const storage={acquire(key:string){const token=new Uint8Array(); blobs.set(key,token); return {async writeAndSync(bytes:Uint8Array){if(blobs.get(key)===token) blobs.set(key,bytes);},async close(){}};},async read(key:string){const bytes=blobs.get(key); if(!bytes) throw new Error('missing'); return bytes;},async delete(key:string){blobs.delete(key);}};
    const host=createHost({databasePath:databasePath(dir),attachmentStorage:storage,attachmentScanner:{async scan(){return 'clean';}},attachmentValidators});
    try {
      const alice=openSession(host); openSession(host,viewerB);
      host.provisionMentionUser({tenantId:'tenant_a',viewerKey:'viewer_b',label:'Bob',active:true});
      const created=host.createUpload(alice,{schemaVersion:2,scope:scopeA,audience:'participants',file:{name:'x.txt',mimeType:'text/plain',size:1}});
      const input={schemaVersion:2,scope:scopeA,audience:'participants',uploadId:created.uploadId};
      await host.uploadBytes(alice,input,new TextEncoder().encode('x'));
      const submission={schemaVersion:2,scope:scopeA,submissionId:'stale',audience:'participants',body:{format:'plain',text:'@Bob'},attachments:[{uploadId:created.uploadId,name:'x.txt',mimeType:'text/plain',size:1}],mentions:[{userId:'viewer_b',label:'Bob',start:0,end:4}]};
      expect(host.reserveAttachments(alice,submission).status.status).toBe('pending');
      host.provisionMentionUser({tenantId:'tenant_a',viewerKey:'viewer_b',label:'Robert',active:true});
      expect(host.commitAttachments(alice,submission).status).toMatchObject({status:'rejected',code:'MENTION_CHANGED'});
      expect(host.richSubmissionStatus(alice,{scope:scopeA,submissionId:'stale'}).status).toMatchObject({status:'rejected',code:'MENTION_CHANGED'});
      expect(host.cancelUpload(alice,input).status).toBe('cancelled');
    } finally { host.close(); removeTempDir(dir); }
  });
  it.each(['command','trusted'] as const)('round-trips a scanned attachment and reclaims it after %s deletion', async (route) => {
    const dir=makeTempDir();
    const blobs=new Map<string,Uint8Array>();
    const storage={
      acquire(key:string) {
        if (blobs.has(key)) throw new Error('duplicate');
        const token=new Uint8Array(); blobs.set(key,token);
        return {async writeAndSync(bytes:Uint8Array){if(blobs.get(key)===token) blobs.set(key,bytes);},async close(){}};
      },
      async read(key:string){const value=blobs.get(key); if(!value) throw new Error('missing'); return value;},
      async delete(key:string){blobs.delete(key);},
    };
    let failTrustedDelete=false;
    const options={databasePath:databasePath(dir),attachmentStorage:storage,
      attachmentScanner:{async scan(){return 'clean' as const;}},attachmentValidators,
      faults:{beforeCommit(operation:string){
        if (operation==='redact' && failTrustedDelete) throw Error('injected deletion failure');
      }},
    };
    const host=createHost(options);
    let restarted:ReturnType<typeof createHost>|undefined;
    const alice=openSession(host);
    openSession(host,viewerB);
    host.provisionMentionUser({tenantId:'tenant_a',viewerKey:'viewer_b',label:'Bob',active:true});
    const server=await createServer({host,port:0,faults:{dropResponseAfterCommitOnce:true}});
    const scopeQuery='tenantId=tenant_a&subjectType=incident&subjectId=INC-1';
    const headers={cookie:cookieHeader(alice),origin:server.url,'x-timeline-csrf':alice.csrfToken,'content-type':'application/json'};
    try {
      const file={name:'a.txt',mimeType:'text/plain',size:4};
      const created=await (await fetch(`${server.url}/api/v2/timeline/uploads`,{method:'POST',headers,body:JSON.stringify({schemaVersion:2,scope:scopeA,audience:'participants',file})})).json() as any;
      expect(created.status).toBe('awaiting_upload');
      const uploaded=await (await fetch(`${server.url}/api/v2/timeline/uploads/${created.uploadId}?${scopeQuery}&audience=participants`,{method:'PUT',headers:{cookie:headers.cookie,origin:headers.origin,'x-timeline-csrf':headers['x-timeline-csrf']},body:'file'})).json() as any;
      expect(uploaded.status).toBe('ready');
      const candidates=await (await fetch(`${server.url}/api/v2/timeline/mention-candidates?${scopeQuery}&audience=participants&query=Bob`,{headers:{cookie:headers.cookie}})).json() as any;
      expect(candidates.candidates).toContainEqual({userId:'viewer_b',label:'Bob'});
      const input={schemaVersion:2,scope:scopeA,submissionId:'m3',audience:'participants',body:{format:'plain',text:'hello @Bob'},attachments:[{uploadId:created.uploadId,...file}],mentions:[{userId:'viewer_b',label:'Bob',start:6,end:10}]};
      const send=(route:string) => fetch(`${server.url}/api/v2/timeline/${route}`,{method:'POST',headers,body:JSON.stringify(input)});
      expect((await (await send('attachment-reservations')).json() as any).status.status).toBe('pending');
      expect((await (await send('attachment-reservations')).json() as any).status.status).toBe('pending');
      await expect(send('attachment-comments')).rejects.toThrow();
      const committed=await (await fetch(`${server.url}/api/v2/timeline/attachment-submissions/m3?${scopeQuery}`,{headers:{cookie:headers.cookie}})).json() as any;
      expect(committed.status.status).toBe('committed');
      expect(await (await send('attachment-comments')).json()).toEqual(committed);
      const entryId=committed.status.receipt.entryId;
      expect(host.listV2(alice,{scope:scopeA,limit:10}).entries[0]?.capabilities.edit).toBe(false);
      expect(()=>host.commandV2(alice,{schemaVersion:2,scope:scopeA,operationId:'bad-edit',targetId:entryId,expectedWriteRevision:'1',kind:'edit',body:{format:'plain',text:'overwrite'}})).toThrow();
      const projection=await (await fetch(`${server.url}/api/v2/timeline/attachment-projections/${entryId}?${scopeQuery}`,{headers:{cookie:headers.cookie}})).json() as any;
      expect(projection.attachments).toEqual([{attachmentId:created.uploadId,...file}]);
      const downloaded=await fetch(`${server.url}/api/v2/timeline/attachments/${created.uploadId}?${scopeQuery}&entryId=${entryId}`,{headers:{cookie:headers.cookie}});
      expect(await downloaded.text()).toBe('file');
      host.updateAccess(alice,{scopes:[{subject:scopeA.subject,read:['internal'],comment:['internal'],viewResults:true}]});
      expect((await fetch(`${server.url}/api/v2/timeline/attachments/${created.uploadId}?${scopeQuery}&entryId=${entryId}`,{headers:{cookie:headers.cookie}})).status).toBe(403);
      host.updateAccess(alice,adminAccess(scopeA.subject));
      const deletion={schemaVersion:2,scope:scopeA,operationId:'delete-with-attachment',targetId:entryId,expectedWriteRevision:'1',kind:'delete'};
      if (route==='command') {
        const remove=()=>fetch(`${server.url}/api/v2/timeline/operations`,{method:'POST',headers,body:JSON.stringify(deletion)});
        const receipt=await (await remove()).json();
        expect(receipt).toMatchObject({status:'committed'});
        expect(await (await remove()).json()).toEqual(receipt);
      } else {
        const target={scope:scopeA,entryId};
        const db=new DatabaseSync(databasePath(dir));
        try {
          failTrustedDelete=true;
          expect(()=>host.redactEntry({...target,mode:'deleted'})).toThrow('injected deletion failure');
          expect(db.prepare('SELECT content_state FROM timeline_entry WHERE entry_id=?').get(entryId))
            .toMatchObject({content_state:'visible'});
          expect(db.prepare('SELECT upload_id FROM timeline_attachment_commit').all()).toEqual([{upload_id:created.uploadId}]);
          expect(db.prepare('SELECT upload_id FROM timeline_blob_delete_job').all()).toEqual([]);
          failTrustedDelete=false;
          expect(host.redactEntry({...target,mode:'redacted'})).toMatchObject({updated:true,mode:'redacted'});
          expect(db.prepare('SELECT upload_id FROM timeline_attachment_commit').all()).toEqual([{upload_id:created.uploadId}]);
          expect(db.prepare('SELECT upload_id FROM timeline_blob_delete_job').all()).toEqual([]);
        } finally {db.close();}
        expect((await fetch(`${server.url}/api/v2/timeline/attachments/${created.uploadId}?${scopeQuery}&entryId=${entryId}`,{headers:{cookie:headers.cookie}})).status).toBe(403);
        expect(host.redactEntry({...target,mode:'deleted'})).toMatchObject({updated:true,mode:'deleted'});
        expect(host.redactEntry({...target,mode:'deleted'})).toMatchObject({updated:false,mode:'deleted'});
      }
      expect((await fetch(`${server.url}/api/v2/timeline/attachments/${created.uploadId}?${scopeQuery}&entryId=${entryId}`,{headers:{cookie:headers.cookie}})).status).toBe(403);
      const db=new DatabaseSync(databasePath(dir));
      try {
        expect(db.prepare('SELECT upload_id FROM timeline_attachment_commit').all()).toEqual([]);
        expect(db.prepare('SELECT entry_id FROM timeline_attachment_projection').all()).toEqual([]);
        expect(db.prepare('SELECT entry_id,upload_id,operation_id FROM timeline_attachment_detachment').all()).toEqual([
          {entry_id:entryId,upload_id:created.uploadId,operation_id:route==='command' ? deletion.operationId : expect.stringMatching(/^host_delete_/u)},
        ]);
        expect(db.prepare('SELECT upload_id FROM timeline_blob_delete_job').all()).toEqual([{upload_id:created.uploadId}]);
      } finally {db.close();}
      expect(blobs.size).toBe(1);
      host.close();
      restarted=createHost(options);
      await vi.waitFor(()=>expect(blobs.size).toBe(0));
    } finally { await server.close(); host.close(); restarted?.close(); removeTempDir(dir); }
  });
});

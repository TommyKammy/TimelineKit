import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { createAttachmentStorage, validateAttachmentBytes } from '../examples/host/src/attachment-storage.js';
import { createPrivateFileStorage } from '../examples/host/src/private-file-storage.js';

function setup() {
  const db = new DatabaseSync(':memory:');
  for (const path of ['schema.sql','migrations/002-t3-host.sql','migrations/003-v02-m1.sql','migrations/004-v02-rich.sql','migrations/005-v02-attachments.sql','migrations/006-v02-mentions.sql','migrations/007-v02-edits.sql']) {
    db.exec(readFileSync(new URL(`../examples/host/${path}`,import.meta.url),'utf8'));
  }
  db.exec("INSERT INTO timeline_scope VALUES ('scope','tenant','ticket','1',0,'t','t')");
  db.exec("INSERT INTO timeline_acl VALUES ('scope','alice',1,1,1,1,1,1,'t','t')");
  const blobs=new Map<string,Uint8Array>();
  let time=1000;
  const storage={
    acquire(key:string) {
      if (blobs.has(key)) throw new Error('duplicate key');
      const token=new Uint8Array();
      blobs.set(key,token);
      return {async writeAndSync(bytes:Uint8Array){if (blobs.get(key) === token) blobs.set(key,bytes);},async close(){}};
    },
    async read(key:string){const bytes=blobs.get(key); if (!bytes) throw new Error('missing'); return bytes;},
    async delete(key:string){blobs.delete(key);},
  };
  const scanner={async scan(){return 'clean' as const;}};
  const owner={tenantId:'tenant',scopeKey:'scope',ownerKey:'alice',audience:'internal' as const};
  const service=createAttachmentStorage({db,storage,scanner,now:()=>time});
  return {db,blobs,storage,scanner,owner,service,advance(ms:number){time+=ms;}};
}

describe('attachment foundation', () => {
  it('rolls back the pending ledger when the reservation binding fails',()=>{
    const {db,owner,service}=setup();
    try {
      expect(()=>service.reserve(owner,'bound','a'.repeat(64),[],()=>{throw new Error('binding failed');})).toThrow('binding failed');
      expect(db.prepare("SELECT 1 FROM timeline_submission WHERE submission_id='bound'").get()).toBeUndefined();
      expect(db.prepare("SELECT 1 FROM timeline_upload_reservation_set WHERE submission_id='bound'").get()).toBeUndefined();
    } finally {db.close();}
  });
  it('validates actual signatures, UTF-8, declared length and names', () => {
    expect(() => validateAttachmentBytes({name:'a.png',mimeType:'image/png',size:1},new Uint8Array([0]))).toThrow();
    expect(() => validateAttachmentBytes({name:'a.txt',mimeType:'text/plain',size:1},new Uint8Array([0xff]))).toThrow();
    expect(() => validateAttachmentBytes({name:'../a',mimeType:'text/plain',size:0},new Uint8Array())).toThrow();
    expect(() => validateAttachmentBytes({name:'a.pdf',mimeType:'application/pdf',size:5},new TextEncoder().encode('%PDF-'))).not.toThrow();
    expect(() => validateAttachmentBytes({name:'a.txt',mimeType:'text/plain',size:0},new Uint8Array())).not.toThrow();
  });

  it('prevents cross-context use and holds unresolved references through expiry', async () => {
    const {db,blobs,owner,service,advance}=setup();
    try {
      const data=new TextEncoder().encode('file');
      const file={name:'note.txt',mimeType:'text/plain' as const,size:data.byteLength};
      const id=service.create(owner,file);
      expect(() => service.state({...owner,ownerKey:'mallory'},id)).toThrow();
      await service.upload(owner,id,data);
      expect(service.state(owner,id)).toMatchObject({status:'ready',file});
      const ref={uploadId:id,...file};
      service.reserve(owner,'sub','a'.repeat(64),[ref]);
      service.reserve(owner,'sub','a'.repeat(64),[ref]);
      expect(()=>service.reserve(owner,'sub','b'.repeat(64),[ref])).toThrow();
      expect(()=>service.cancel(owner,id)).toThrow();
      expect(()=>service.releaseTerminal(owner,'sub')).toThrow();
      advance(10*60*1000);
      await service.cleanup();
      expect(blobs.size).toBe(1);
      expect(service.state(owner,id).status).toBe('ready');
      advance(24*60*60*1000);
      await service.cleanup();
      expect(db.prepare("SELECT status FROM timeline_submission WHERE submission_id='sub'").get()).toMatchObject({status:'expired'});
      expect(service.state(owner,id).status).toBe('expired');
      expect(blobs.size).toBe(0);
    } finally { db.close(); }
  });

  it('does not let a delayed upload or scan revive cancellation', async () => {
    const {db,blobs,storage,owner}=setup();
    let complete!:()=>void;
    let started!:()=>void;
    const gate=new Promise<void>(resolve=>{complete=resolve;});
    const scanning=new Promise<void>(resolve=>{started=resolve;});
    const service=createAttachmentStorage({db,storage,scanner:{async scan(){started(); await gate; return 'clean';}},now:()=>1000});
    try {
      const bytes=new TextEncoder().encode('secret');
      const id=service.create(owner,{name:'a.txt',mimeType:'text/plain',size:bytes.length});
      const pending=service.upload(owner,id,bytes);
      await scanning;
      service.cancel(owner,id);
      await service.cleanup();
      expect(blobs.size).toBe(0);
      complete();
      await pending;
      expect(service.state(owner,id).status).toBe('cancelled');
      await service.cleanup();
      expect(blobs.size).toBe(0);
    } finally { db.close(); }
  });

  it('releases shared upload capacity on cancellation and scan timeout even when the scanner stalls',async()=>{
    const {db,blobs,storage,owner}=setup();
    const signals:AbortSignal[]=[];
    let startAll!:()=>void;
    const allStarted=new Promise<void>(resolve=>{startAll=resolve;});
    let finish!: (result:'clean')=>void;
    const stalled=new Promise<'clean'>(resolve=>{finish=resolve;});
    const service=createAttachmentStorage({db,storage,now:()=>1000,scanner:{
      async scan({signal}) {
        signals.push(signal);
        if (signals.length===8) startAll();
        return signals.length<=8 ? stalled : 'clean';
      },
    }});
    vi.useFakeTimers();
    try {
      const file={name:'note.txt',mimeType:'text/plain' as const,size:1};
      const bytes=Uint8Array.of(65);
      const ids=Array.from({length:8},()=>service.create(owner,file));
      const pending=ids.map(id=>service.upload(owner,id,bytes));
      await allStarted;
      const afterCancel=service.create(owner,file);
      await expect(service.upload(owner,afterCancel,bytes)).rejects.toThrow('Upload capacity exceeded');
      service.cancel(owner,ids[0]!);
      await pending[0];
      expect(signals[0]!.aborted).toBe(true);
      await service.upload(owner,afterCancel,bytes);
      expect(service.state(owner,afterCancel).status).toBe('ready');
      await vi.advanceTimersByTimeAsync(30_000);
      await Promise.all(pending);
      expect(signals.slice(0,8).every(signal=>signal.aborted)).toBe(true);
      finish('clean');
      await service.cleanup();
      expect(blobs.size).toBe(1);
      expect(ids.map(id=>service.state(owner,id).status)).toEqual(['cancelled',...Array(7).fill('rejected')]);
      const afterTimeout=service.create(owner,file);
      await service.upload(owner,afterTimeout,bytes);
      expect(service.state(owner,afterTimeout).status).toBe('ready');
    } finally {
      finish('clean');
      vi.useRealTimers();
      db.close();
    }
  });

  it('fences a scan when access is revoked and later regranted', async () => {
    const {db,storage,owner}=setup();
    let complete!:()=>void;
    const gate=new Promise<void>(resolve=>{complete=resolve;});
    const service=createAttachmentStorage({db,storage,scanner:{async scan(){await gate; return 'clean';}},now:()=>1000});
    try {
      const bytes=new TextEncoder().encode('secret');
      const id=service.create(owner,{name:'a.txt',mimeType:'text/plain',size:bytes.length});
      const pending=service.upload(owner,id,bytes);
      await Promise.resolve();
      db.exec("UPDATE timeline_acl SET read_internal=0,revision=revision+1 WHERE viewer_key='alice'");
      db.exec("UPDATE timeline_acl SET read_internal=1,revision=revision+1 WHERE viewer_key='alice'");
      complete();
      await pending;
      expect(() => service.state(owner,id)).toThrow();
      expect(db.prepare('SELECT status FROM timeline_upload WHERE upload_id=?').get(id)).toMatchObject({status:'rejected'});
      await service.cleanup();
    } finally { db.close(); }
  });

  it('cannot recreate an unlinked POSIX key from a delayed open file descriptor', async () => {
    const {db,owner}=setup();
    const dir=mkdtempSync(join(tmpdir(),'timeline-private-'));
    const disk=createPrivateFileStorage(dir);
    let release!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    const storage={...disk,acquire(key:string) {
      const writer=disk.acquire(key);
      return {...writer,async writeAndSync(bytes:Uint8Array){await gate; await writer.writeAndSync(bytes);}};
    }};
    const service=createAttachmentStorage({db,storage,scanner:{async scan(){return 'clean';}},now:()=>1000});
    try {
      const data=new TextEncoder().encode('late');
      const id=service.create(owner,{name:'late.txt',mimeType:'text/plain',size:data.length});
      const pending=service.upload(owner,id,data);
      expect(readdirSync(dir)).toHaveLength(1);
      service.cancel(owner,id);
      await service.cleanup();
      expect(readdirSync(dir)).toHaveLength(0);
      release();
      await expect(pending).rejects.toThrow();
      await service.cleanup();
      expect(readdirSync(dir)).toHaveLength(0);
      expect(service.state(owner,id).status).toBe('cancelled');
    } finally { db.close(); rmSync(dir,{recursive:true,force:true}); }
  });
  it('cleans a key acquired before an interrupted database transition', async () => {
    const {db,owner,advance}=setup();
    const dir=mkdtempSync(join(tmpdir(),'timeline-private-'));
    const disk=createPrivateFileStorage(dir);
    let time=1000;
    const service=createAttachmentStorage({db,storage:disk,scanner:{async scan(){return 'clean';}},now:()=>time});
    try {
      const id=service.create(owner,{name:'orphan.txt',mimeType:'text/plain',size:0});
      const row=db.prepare('SELECT blob_key FROM timeline_upload WHERE upload_id=?').get(id) as {blob_key:string};
      const lost=disk.acquire(row.blob_key);
      await lost.close();
      expect(readdirSync(dir)).toHaveLength(1);
      time+=24*60*60*1000+1;
      advance(24*60*60*1000+1);
      const restarted=createAttachmentStorage({db,storage:disk,scanner:{async scan(){return 'clean';}},now:()=>time});
      await restarted.cleanup();
      expect(readdirSync(dir)).toHaveLength(0);
      expect(restarted.state(owner,id).status).toBe('expired');
    } finally { db.close(); rmSync(dir,{recursive:true,force:true}); }
  });
});

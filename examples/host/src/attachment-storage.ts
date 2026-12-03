/**
 * Standalone M3 reference foundation. All context values must be supplied by
 * an authenticated, authorized host, never trusted directly from HTTP.
 * Storage keys are host-generated and are never returned to clients.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export type AttachmentMime = 'application/pdf' | 'image/png' | 'image/jpeg' | 'text/plain';
export type AttachmentOwner = {tenantId:string; scopeKey:string; ownerKey:string; audience:'participants'|'internal'};
export type AttachmentMetadata = {name:string; mimeType:AttachmentMime; size:number};
export type AttachmentRef = AttachmentMetadata & {uploadId:string};
export interface PrivateBlobStorage {
  /** Synchronous, exclusive private acquisition under the database write lock.
   * A writer must never recreate, rename, or relink its key after acquisition;
   * unlinking the key must fence all subsequent writes through that handle. */
  acquire(key:string): {writeAndSync(bytes:Uint8Array):Promise<void>; close():Promise<void>};
  read(key:string): Promise<Uint8Array>;
  /** Delete is idempotent, including for missing keys. */
  delete(key:string): Promise<void>;
}
export interface AttachmentScanner {
  scan(input:{bytes:Uint8Array; mimeType:AttachmentMime; sha256:string; signal:AbortSignal}): Promise<'clean'|'rejected'>;
}
type UploadRow = {
  upload_id:string; tenant_id:string; scope_key:string; owner_key:string;
  audience:'participants'|'internal'; file_name:string; mime_type:AttachmentMime;
  file_size:number; status:'awaiting_upload'|'scanning'|'ready'|'rejected'|'cancelled'|'expired';
  generation:number; grant_revision:number; blob_key:string; content_sha256:string|null; inflight:number; expires_at:number;
};
const MAX_FILE = 10 * 1024 * 1024;
const MAX_TOTAL = 25 * 1024 * 1024;
const TTL = 24 * 60 * 60 * 1000;
const RESERVATION_TTL = 15 * 60 * 1000;
const MAX_OUTSTANDING_UPLOADS = 50;
const MAX_OUTSTANDING_BYTES = 100 * 1024 * 1024;
const CLEANUP_BATCH = 100;
const MAX_CONCURRENT_UPLOADS = 8;
const SCAN_TIMEOUT_MS = 30_000;
let activeUploads = 0;
export class AttachmentUnavailableError extends Error {}
export class AttachmentQuotaError extends Error {}
export class AttachmentConflictError extends Error {}
const MIME = new Set(['application/pdf','image/png','image/jpeg','text/plain']);
function validName(name:unknown):name is string {
  if (typeof name !== 'string' || !name || [...name].length > 255 || /[\u0000-\u001f\u007f-\u009f/\\]/u.test(name) || name === '.' || name === '..') return false;
  return !Array.from(name).some(character => character.length === 1 && character.charCodeAt(0) >= 0xd800 && character.charCodeAt(0) <= 0xdfff);
}

export function validateAttachmentBytes(meta:AttachmentMetadata, bytes:Uint8Array): void {
  if (!Number.isSafeInteger(meta.size) || meta.size < 0 || meta.size > MAX_FILE || bytes.byteLength !== meta.size) throw new TypeError('invalid file size');
  if (!validName(meta.name)) throw new TypeError('invalid file name');
  if (!MIME.has(meta.mimeType)) throw new TypeError('unsupported file type');
  const starts = (signature:number[]) => signature.every((value,index) => bytes[index] === value);
  if (meta.mimeType === 'application/pdf' && !starts([0x25,0x50,0x44,0x46,0x2d])) throw new TypeError('invalid PDF signature');
  if (meta.mimeType === 'image/png' && !starts([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a])) throw new TypeError('invalid PNG signature');
  if (meta.mimeType === 'image/jpeg' && !starts([0xff,0xd8,0xff])) throw new TypeError('invalid JPEG signature');
  if (meta.mimeType === 'text/plain') {
    new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    if (bytes.includes(0)) throw new TypeError('invalid text');
  }
}

/** Create a private upload service around an already-migrated SQLite handle. */
export function createAttachmentStorage(options:{db:DatabaseSync; storage:PrivateBlobStorage; scanner:AttachmentScanner; now?:()=>number}) {
  const {db,storage,scanner} = options;
  const now = options.now ?? Date.now;
  const activeScans = new Map<string,AbortController>();

  async function scanBlob(input:{bytes:Uint8Array; mimeType:AttachmentMime; sha256:string}, controller:AbortController):Promise<boolean> {
    const {signal}=controller;
    if (signal.aborted) return false;
    const aborted=new Promise<false>(resolve=>signal.addEventListener('abort',()=>resolve(false),{once:true}));
    const deadline=setTimeout(()=>controller.abort(),SCAN_TIMEOUT_MS);
    try {
      const clean=scanner.scan({...input,signal}).then(result=>result==='clean');
      return await Promise.race([clean,aborted]) && !signal.aborted;
    } finally { clearTimeout(deadline); }
  }
  function transaction<T>(work:()=>T):T {
    db.exec('BEGIN IMMEDIATE');
    try { const result=work(); db.exec('COMMIT'); return result; }
    catch (error) { try { db.exec('ROLLBACK'); } catch { /* preserve original */ } throw error; }
  }
  function grant(owner:AttachmentOwner):number | null {
    const row=db.prepare('SELECT revision,read_participants,read_internal,comment_participants,comment_internal,view_results FROM timeline_acl WHERE scope_key=? AND viewer_key=?').get(owner.scopeKey,owner.ownerKey) as {revision:number;read_participants:number;read_internal:number;comment_participants:number;comment_internal:number;view_results:number}|undefined;
    if (!row || row.view_results !== 1) return null;
    const allowed=owner.audience === 'participants' ? row.read_participants && row.comment_participants : row.read_internal && row.comment_internal;
    return allowed ? Number(row.revision) : null;
  }
  function getRaw(owner:AttachmentOwner, id:string):UploadRow {
    const row=db.prepare('SELECT * FROM timeline_upload WHERE upload_id=? AND tenant_id=? AND scope_key=? AND owner_key=? AND audience=?')
      .get(id,owner.tenantId,owner.scopeKey,owner.ownerKey,owner.audience) as UploadRow|undefined;
    if (!row) throw new AttachmentUnavailableError('Upload unavailable');
    return row;
  }
  function get(owner:AttachmentOwner, id:string):UploadRow {
    const row=getRaw(owner,id);
    if (grant(owner) !== Number(row.grant_revision)) throw new AttachmentUnavailableError('Upload unavailable');
    return row;
  }
  function job(row:UploadRow, time:number):void {
    db.prepare('INSERT OR IGNORE INTO timeline_blob_delete_job (upload_id,blob_key,created_at,next_attempt_at) VALUES (?, ?, ?, ?)').run(row.upload_id,row.blob_key,time,time);
  }
  function create(owner:AttachmentOwner, file:AttachmentMetadata):string {
    // Validate metadata without allocating a file-sized dummy buffer.
    if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_FILE || !MIME.has(file.mimeType) || !validName(file.name)) throw new TypeError('invalid file metadata');
    const id=`up_${randomBytes(24).toString('base64url')}`;
    const key=`blob_${randomBytes(32).toString('base64url')}`;
    const time=now();
    transaction(()=>{
      if (!db.prepare('SELECT 1 FROM timeline_scope WHERE scope_key=? AND tenant_id=?').get(owner.scopeKey,owner.tenantId)) throw new AttachmentUnavailableError('Scope unavailable');
      const revision=grant(owner);
      if (revision === null) throw new AttachmentUnavailableError('Upload unavailable');
      const usage = db.prepare(`SELECT COUNT(*) AS count,COALESCE(SUM(file_size),0) AS bytes FROM timeline_upload u
        WHERE tenant_id=? AND scope_key=? AND owner_key=?
        AND NOT EXISTS (SELECT 1 FROM timeline_attachment_commit c WHERE c.upload_id=u.upload_id)
        AND (status IN ('awaiting_upload','scanning','ready') OR EXISTS (SELECT 1 FROM timeline_blob_delete_job j WHERE j.upload_id=u.upload_id))`)
        .get(owner.tenantId,owner.scopeKey,owner.ownerKey) as {count:number;bytes:number};
      if (Number(usage.count) >= MAX_OUTSTANDING_UPLOADS || Number(usage.bytes) + file.size > MAX_OUTSTANDING_BYTES) throw new AttachmentQuotaError('Upload quota exceeded');
      db.prepare(`INSERT INTO timeline_upload
      (upload_id,tenant_id,scope_key,owner_key,audience,grant_revision,file_name,mime_type,file_size,status,generation,blob_key,created_at,expires_at,updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_upload', 1, ?, ?, ?, ?)`)
      .run(id,owner.tenantId,owner.scopeKey,owner.ownerKey,owner.audience,revision,file.name,file.mimeType,file.size,key,time,time+TTL,time);
    });
    return id;
  }
  async function uploadUnchecked(owner:AttachmentOwner, id:string, bytes:Uint8Array):Promise<void> {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_FILE) throw new TypeError('invalid file size');
    const snapshot = Uint8Array.from(bytes);
    let writer: ReturnType<PrivateBlobStorage['acquire']> | undefined;
    let acquiredKey: string | undefined;
    let started: {row:UploadRow;generation:number};
    try { started=transaction(()=>{
      const row=get(owner,id);
      if (row.status !== 'awaiting_upload' || row.expires_at <= now()) throw new Error('Upload unavailable');
      validateAttachmentBytes({name:row.file_name,mimeType:row.mime_type,size:Number(row.file_size)},snapshot);
      const generation=Number(row.generation)+1;
      // The key was committed at creation. A crash after open but before this
      // transaction commits must still leave a durable key for cleanup.
      const blobKey=row.blob_key;
      writer=storage.acquire(blobKey);
      acquiredKey=blobKey;
      db.prepare("UPDATE timeline_upload SET status='scanning',generation=?,blob_key=?,inflight=1,updated_at=? WHERE upload_id=?").run(generation,blobKey,now(),id);
      return {row:{...row,blob_key:blobKey},generation};
    }); } catch (error) {
      if (writer && acquiredKey) {
        await writer.close();
        transaction(()=>{
          const current=getRaw(owner,id);
          if (current.status === 'awaiting_upload') db.prepare("UPDATE timeline_upload SET status='rejected',generation=generation+1,updated_at=? WHERE upload_id=?").run(now(),id);
          job({...current,blob_key:acquiredKey!},now());
        });
        try { await storage.delete(acquiredKey); }
        catch { /* durable deletion job will retry */ }
      }
      throw error;
    }
    const {row,generation}=started;
    const sha256=createHash('sha256').update(snapshot).digest('hex');
    const controller=new AbortController();
    activeScans.set(id,controller);
    let clean=false;
    try {
      await writer!.writeAndSync(snapshot);
      await writer!.close();
      const stored=await storage.read(row.blob_key);
      if (stored.byteLength !== snapshot.byteLength || createHash('sha256').update(stored).digest('hex') !== sha256) throw new Error('Stored blob mismatch');
      clean=await scanBlob({bytes:Uint8Array.from(stored),mimeType:row.mime_type,sha256},controller);
    }
    finally {
      activeScans.delete(id);
      try { await writer!.close(); }
      finally {
        transaction(()=>{
          const current=getRaw(owner,id);
          if (current.status === 'scanning' && Number(current.generation) === generation && current.expires_at > now() && clean && grant(owner) === Number(current.grant_revision)) {
            db.prepare("UPDATE timeline_upload SET status='ready',content_sha256=?,inflight=0,updated_at=? WHERE upload_id=?").run(sha256,now(),id);
          } else {
            if (current.status === 'scanning' && Number(current.generation) === generation) {
              db.prepare("UPDATE timeline_upload SET status=?,generation=generation+1,inflight=0,updated_at=? WHERE upload_id=?").run(current.expires_at <= now() ? 'expired' : 'rejected',now(),id);
            } else db.prepare('UPDATE timeline_upload SET inflight=0,updated_at=? WHERE upload_id=?').run(now(),id);
            job(current,now());
          }
        });
      }
    }
  }
  async function upload(owner:AttachmentOwner,id:string,bytes:Uint8Array):Promise<void> {
    if (activeUploads >= MAX_CONCURRENT_UPLOADS) throw new AttachmentQuotaError('Upload capacity exceeded');
    activeUploads += 1;
    try { await uploadUnchecked(owner,id,bytes); }
    finally { activeUploads -= 1; }
  }
  function cancel(owner:AttachmentOwner,id:string):void {
    transaction(()=>{
      const row=get(owner,id);
      if (db.prepare('SELECT 1 FROM timeline_upload_reservation WHERE upload_id=?').get(id) || db.prepare('SELECT 1 FROM timeline_edit_upload_hold WHERE upload_id=?').get(id) || db.prepare('SELECT 1 FROM timeline_attachment_commit WHERE upload_id=?').get(id)) throw new Error('Upload is reserved');
      if (row.status === 'cancelled' || row.status === 'expired' || row.status === 'rejected') return;
      db.prepare("UPDATE timeline_upload SET status='cancelled',generation=generation+1,updated_at=? WHERE upload_id=?").run(now(),id);
      job(row,now());
    });
    activeScans.get(id)?.abort();
  }
  function reserve(owner:AttachmentOwner,submissionId:string,fingerprint:string,refs:readonly AttachmentRef[],onNew?:()=>void):'pending'|'expired' {
    if (!submissionId || !/^[0-9a-f]{64}$/.test(fingerprint) || refs.length > 5 || new Set(refs.map(r=>r.uploadId)).size !== refs.length || refs.reduce((sum,r)=>sum+r.size,0) > MAX_TOTAL) throw new TypeError('invalid reservation');
    return transaction(()=>{
      const currentGrant=grant(owner);
      if (currentGrant === null) throw new AttachmentUnavailableError('Upload unavailable');
      const prior=db.prepare('SELECT * FROM timeline_upload_reservation_set WHERE tenant_id=? AND owner_key=? AND submission_id=?').get(owner.tenantId,owner.ownerKey,submissionId) as {scope_key:string;audience:string;grant_revision:number;fingerprint:string;lease_expires_at:number}|undefined;
      if (prior) {
        const ids=db.prepare('SELECT upload_id FROM timeline_upload_reservation WHERE tenant_id=? AND owner_key=? AND submission_id=? ORDER BY upload_id').all(owner.tenantId,owner.ownerKey,submissionId) as Array<{upload_id:string}>;
        if (prior.scope_key !== owner.scopeKey || prior.audience !== owner.audience) throw new AttachmentUnavailableError('Reservation unavailable');
        if (prior.fingerprint !== fingerprint || JSON.stringify(ids.map(x=>x.upload_id)) !== JSON.stringify(refs.map(x=>x.uploadId).sort())) throw new AttachmentConflictError('Reservation conflict');
        if (Number(prior.grant_revision) !== currentGrant) throw new AttachmentUnavailableError('Upload unavailable');
        if (Number(prior.lease_expires_at) <= now()) {
          db.prepare("UPDATE timeline_submission SET status='expired',updated_at=? WHERE tenant_id=? AND actor_key=? AND submission_id=? AND status='pending'").run(new Date(now()).toISOString(),owner.tenantId,owner.ownerKey,submissionId);
          db.prepare('DELETE FROM timeline_upload_reservation WHERE tenant_id=? AND owner_key=? AND submission_id=?').run(owner.tenantId,owner.ownerKey,submissionId);
          db.prepare('DELETE FROM timeline_upload_reservation_set WHERE tenant_id=? AND owner_key=? AND submission_id=?').run(owner.tenantId,owner.ownerKey,submissionId);
          return 'expired';
        }
        for (const ref of refs) {
          const row=get(owner,ref.uploadId);
          if (row.file_name !== ref.name || row.mime_type !== ref.mimeType || row.file_size !== ref.size) throw new AttachmentConflictError('Reservation conflict');
        }
        return 'pending';
      }
      if (db.prepare('SELECT 1 FROM timeline_submission WHERE tenant_id=? AND actor_key=? AND submission_id=?').get(owner.tenantId,owner.ownerKey,submissionId)) throw new AttachmentConflictError('Submission already exists');
      for (const ref of refs) {
        const row=get(owner,ref.uploadId);
        if (db.prepare('SELECT 1 FROM timeline_edit_upload_hold WHERE upload_id=?').get(ref.uploadId)) throw new AttachmentConflictError('Upload is reserved');
        if (row.status !== 'ready' || row.expires_at <= now() || row.file_name !== ref.name || row.mime_type !== ref.mimeType || row.file_size !== ref.size || !row.content_sha256) throw new Error('Upload unavailable');
      }
      const timestamp=new Date(now()).toISOString();
      db.prepare(`INSERT INTO timeline_submission (tenant_id,actor_key,submission_id,scope_key,payload_fingerprint,status,created_at,updated_at)
        VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`).run(owner.tenantId,owner.ownerKey,submissionId,owner.scopeKey,fingerprint,timestamp,timestamp);
      db.prepare('INSERT INTO timeline_attachment_submission VALUES (?, ?, ?, ?)').run(owner.tenantId,owner.ownerKey,submissionId,owner.audience);
      // Optional parent binding is installed under the same lock as the ledger.
      onNew?.();
      db.prepare('INSERT INTO timeline_upload_reservation_set VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(owner.tenantId,owner.ownerKey,submissionId,owner.scopeKey,owner.audience,currentGrant,fingerprint,now()+RESERVATION_TTL);
      for (const ref of refs) db.prepare('INSERT INTO timeline_upload_reservation VALUES (?, ?, ?, ?)').run(owner.tenantId,owner.ownerKey,submissionId,ref.uploadId);
      return 'pending';
    });
  }
  function releaseTerminal(owner:AttachmentOwner,submissionId:string):void {
    transaction(()=>{
      const ledger=db.prepare('SELECT status,scope_key FROM timeline_submission WHERE tenant_id=? AND actor_key=? AND submission_id=?').get(owner.tenantId,owner.ownerKey,submissionId) as {status:string;scope_key:string}|undefined;
      if (!ledger || ledger.scope_key !== owner.scopeKey || !['rejected','expired'].includes(ledger.status)) throw new Error('Submission is unresolved');
      const set=db.prepare('SELECT scope_key,audience FROM timeline_upload_reservation_set WHERE tenant_id=? AND owner_key=? AND submission_id=?').get(owner.tenantId,owner.ownerKey,submissionId) as {scope_key:string;audience:string}|undefined;
      if (!set || set.scope_key !== owner.scopeKey || set.audience !== owner.audience) throw new Error('Reservation unavailable');
      db.prepare('DELETE FROM timeline_upload_reservation WHERE tenant_id=? AND owner_key=? AND submission_id=?').run(owner.tenantId,owner.ownerKey,submissionId);
      db.prepare('DELETE FROM timeline_upload_reservation_set WHERE tenant_id=? AND owner_key=? AND submission_id=?').run(owner.tenantId,owner.ownerKey,submissionId);
    });
  }
  function expireSubmission(tenantId:string,ownerKey:string,scopeKey:string,submissionId:string):void {
    transaction(()=>{
      const set=db.prepare('SELECT lease_expires_at FROM timeline_upload_reservation_set WHERE tenant_id=? AND owner_key=? AND scope_key=? AND submission_id=?')
        .get(tenantId,ownerKey,scopeKey,submissionId) as {lease_expires_at:number}|undefined;
      if (!set || Number(set.lease_expires_at)>now()) return;
      const update=db.prepare("UPDATE timeline_submission SET status='expired',updated_at=? WHERE tenant_id=? AND actor_key=? AND submission_id=? AND status='pending'")
        .run(new Date(now()).toISOString(),tenantId,ownerKey,submissionId);
      if (Number(update.changes) === 1) {
        db.prepare('DELETE FROM timeline_upload_reservation WHERE tenant_id=? AND owner_key=? AND submission_id=?').run(tenantId,ownerKey,submissionId);
        db.prepare('DELETE FROM timeline_upload_reservation_set WHERE tenant_id=? AND owner_key=? AND submission_id=?').run(tenantId,ownerKey,submissionId);
      }
    });
  }
  function commit(owner:AttachmentOwner,submissionId:string,fingerprint:string,work:()=>{entryId:string;committedAt:string}|{rejectionCode:string;rejectionMessage:string}): {status:'committed';entryId:string;committedAt:string}|{status:'expired'}|{status:'rejected';code:string;message:string} {
    return transaction(()=>{
      const ledger=db.prepare('SELECT status,scope_key,payload_fingerprint,entry_id,committed_at,rejection_code,rejection_message FROM timeline_submission WHERE tenant_id=? AND actor_key=? AND submission_id=?')
        .get(owner.tenantId,owner.ownerKey,submissionId) as {status:string;scope_key:string;payload_fingerprint:string;entry_id:string|null;committed_at:string|null;rejection_code:string|null;rejection_message:string|null}|undefined;
      if (!ledger || ledger.scope_key !== owner.scopeKey || ledger.payload_fingerprint !== fingerprint) throw new Error('Reservation conflict');
      if (ledger.status === 'committed' && ledger.entry_id && ledger.committed_at) return {status:'committed',entryId:ledger.entry_id,committedAt:ledger.committed_at};
      if (ledger.status === 'expired') return {status:'expired'};
      if (ledger.status === 'rejected' && ledger.rejection_code && ledger.rejection_message) return {status:'rejected',code:ledger.rejection_code,message:ledger.rejection_message};
      if (ledger.status !== 'pending') throw new Error('Reservation unavailable');
      const set=db.prepare('SELECT * FROM timeline_upload_reservation_set WHERE tenant_id=? AND owner_key=? AND submission_id=?')
        .get(owner.tenantId,owner.ownerKey,submissionId) as {scope_key:string;audience:string;grant_revision:number;fingerprint:string;lease_expires_at:number}|undefined;
      if (!set || set.scope_key !== owner.scopeKey || set.audience !== owner.audience || set.fingerprint !== fingerprint) throw new Error('Reservation unavailable');
      if (set.lease_expires_at <= now()) {
        db.prepare("UPDATE timeline_submission SET status='expired',updated_at=? WHERE tenant_id=? AND actor_key=? AND submission_id=? AND status='pending'").run(new Date(now()).toISOString(),owner.tenantId,owner.ownerKey,submissionId);
        db.prepare('DELETE FROM timeline_upload_reservation WHERE tenant_id=? AND owner_key=? AND submission_id=?').run(owner.tenantId,owner.ownerKey,submissionId);
        db.prepare('DELETE FROM timeline_upload_reservation_set WHERE tenant_id=? AND owner_key=? AND submission_id=?').run(owner.tenantId,owner.ownerKey,submissionId);
        return {status:'expired'};
      }
      if (grant(owner) !== Number(set.grant_revision)) throw new AttachmentUnavailableError('Upload unavailable');
      const refs=db.prepare('SELECT upload_id FROM timeline_upload_reservation WHERE tenant_id=? AND owner_key=? AND submission_id=?').all(owner.tenantId,owner.ownerKey,submissionId) as Array<{upload_id:string}>;
      for (const ref of refs) {
        const row=get(owner,ref.upload_id);
        if (row.status !== 'ready' || !row.content_sha256) throw new Error('Upload unavailable');
      }
      const result=work();
      if ('rejectionCode' in result) {
        db.prepare("UPDATE timeline_submission SET status='rejected',rejection_code=?,rejection_message=?,updated_at=? WHERE tenant_id=? AND actor_key=? AND submission_id=? AND status='pending'")
          .run(result.rejectionCode,result.rejectionMessage,new Date(now()).toISOString(),owner.tenantId,owner.ownerKey,submissionId);
        db.prepare('DELETE FROM timeline_upload_reservation WHERE tenant_id=? AND owner_key=? AND submission_id=?').run(owner.tenantId,owner.ownerKey,submissionId);
        db.prepare('DELETE FROM timeline_upload_reservation_set WHERE tenant_id=? AND owner_key=? AND submission_id=?').run(owner.tenantId,owner.ownerKey,submissionId);
        return {status:'rejected',code:result.rejectionCode,message:result.rejectionMessage};
      }
      for (const ref of refs) db.prepare('INSERT INTO timeline_attachment_commit VALUES (?, ?, ?, ?)').run(ref.upload_id,owner.scopeKey,result.entryId,now());
      db.prepare("UPDATE timeline_submission SET status='committed',entry_id=?,committed_at=?,projection='ready',updated_at=? WHERE tenant_id=? AND actor_key=? AND submission_id=? AND status='pending'")
        .run(result.entryId,result.committedAt,result.committedAt,owner.tenantId,owner.ownerKey,submissionId);
      db.prepare('DELETE FROM timeline_upload_reservation WHERE tenant_id=? AND owner_key=? AND submission_id=?').run(owner.tenantId,owner.ownerKey,submissionId);
      db.prepare('DELETE FROM timeline_upload_reservation_set WHERE tenant_id=? AND owner_key=? AND submission_id=?').run(owner.tenantId,owner.ownerKey,submissionId);
      return {status:'committed',...result};
    });
  }
  async function cleanup():Promise<void> {
    const jobs=transaction(()=>{
      const leases=db.prepare(`SELECT tenant_id,owner_key,submission_id FROM timeline_upload_reservation_set WHERE lease_expires_at<=? ORDER BY lease_expires_at LIMIT ?`).all(now(),CLEANUP_BATCH) as Array<{tenant_id:string;owner_key:string;submission_id:string}>;
      for (const lease of leases) {
        const update=db.prepare("UPDATE timeline_submission SET status='expired',updated_at=? WHERE tenant_id=? AND actor_key=? AND submission_id=? AND status='pending'")
          .run(new Date(now()).toISOString(),lease.tenant_id,lease.owner_key,lease.submission_id);
        if (Number(update.changes) === 1) {
          db.prepare('DELETE FROM timeline_upload_reservation WHERE tenant_id=? AND owner_key=? AND submission_id=?').run(lease.tenant_id,lease.owner_key,lease.submission_id);
          db.prepare('DELETE FROM timeline_upload_reservation_set WHERE tenant_id=? AND owner_key=? AND submission_id=?').run(lease.tenant_id,lease.owner_key,lease.submission_id);
        }
      }
      const expired=db.prepare(`SELECT * FROM timeline_upload u WHERE expires_at<=? AND status IN ('awaiting_upload','ready','scanning')
        AND NOT EXISTS (SELECT 1 FROM timeline_upload_reservation r WHERE r.upload_id=u.upload_id)
        AND NOT EXISTS (SELECT 1 FROM timeline_edit_upload_hold h WHERE h.upload_id=u.upload_id)
        AND NOT EXISTS (SELECT 1 FROM timeline_attachment_commit c WHERE c.upload_id=u.upload_id) ORDER BY expires_at LIMIT ?`).all(now(),CLEANUP_BATCH) as UploadRow[];
      for (const row of expired) {
        db.prepare("UPDATE timeline_upload SET status='expired',generation=generation+1,updated_at=? WHERE upload_id=?").run(now(),row.upload_id);
        job(row,now());
      }
      return db.prepare('SELECT j.upload_id,j.blob_key,j.attempts FROM timeline_blob_delete_job j JOIN timeline_upload u USING(upload_id) WHERE j.next_attempt_at<=? ORDER BY j.next_attempt_at,j.created_at,j.upload_id LIMIT ?').all(now(),CLEANUP_BATCH) as Array<{upload_id:string;blob_key:string;attempts:number}>;
    });
    const failures:unknown[] = [];
    for (const item of jobs) {
      try {
        await storage.delete(item.blob_key);
        transaction(()=>db.prepare('DELETE FROM timeline_blob_delete_job WHERE upload_id=? AND blob_key=?').run(item.upload_id,item.blob_key));
      } catch (error) {
        transaction(()=>db.prepare('UPDATE timeline_blob_delete_job SET attempts=attempts+1,next_attempt_at=? WHERE blob_key=?').run(now()+Math.min(3600000,1000*2**Math.min(item.attempts,12)),item.blob_key));
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures,'Some blob deletions failed');
  }
  function state(owner:AttachmentOwner,id:string) {
    const row=transaction(()=>{
      let current=get(owner,id);
      if (current.expires_at <= now() && ['awaiting_upload','scanning','ready'].includes(current.status)
        && !db.prepare('SELECT 1 FROM timeline_upload_reservation WHERE upload_id=?').get(id)
        && !db.prepare('SELECT 1 FROM timeline_edit_upload_hold WHERE upload_id=?').get(id)
        && !db.prepare('SELECT 1 FROM timeline_attachment_commit WHERE upload_id=?').get(id)) {
        db.prepare("UPDATE timeline_upload SET status='expired',generation=generation+1,updated_at=? WHERE upload_id=?").run(now(),id);
        job(current,now());
        current=get(owner,id);
      }
      return current;
    });
    return row.status === 'ready'
      ? {uploadId:id,status:row.status,file:{name:row.file_name,mimeType:row.mime_type,size:Number(row.file_size)}}
      : {uploadId:id,status:row.status};
  }
  return {create,upload,cancel,reserve,releaseTerminal,expireSubmission,commit,cleanup,state};
}

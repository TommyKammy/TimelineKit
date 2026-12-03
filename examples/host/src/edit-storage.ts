/** M4 SQLite operations. Call each function inside the caller's write transaction. */
import type { DatabaseSync } from 'node:sqlite';
import type { EditCommand } from '../../../packages/core/src/v2/edits/index.js';
import type { V2OperationResult } from '../../../packages/core/src/v2/index.js';
// @ts-ignore Node's source-mode TypeScript requires explicit extension.
import { HostError } from './errors.ts';
// @ts-ignore Node's source-mode TypeScript requires explicit extension.
import { validateMentionTargets, enqueueMentionNotifications } from './mention-directory.ts';

export type EditContext = {db:DatabaseSync;tenantId:string;subjectKey:string;scopeKey:string;now:number;fingerprint:string};
type Target = {entry_id:string;audience:'internal'|'participants';family:string;content_state:string;content_json:string|null;recorded_at:string;projection_version:number;owner:string|null;write_revision:number};
type Operation = {scope_key:string;target_entry_id:string;payload_fingerprint:string;status:string;result_revision:number|null;result_projection_version:number|null;rejection_code:string|null};
const LEASE=15*60*1000;

function auth(ctx:EditContext, audience:'participants'|'internal') {
  const scope=ctx.db.prepare('SELECT tenant_id FROM timeline_scope WHERE scope_key=?').get(ctx.scopeKey) as {tenant_id:string}|undefined;
  const acl=ctx.db.prepare('SELECT * FROM timeline_acl WHERE scope_key=? AND viewer_key=?').get(ctx.scopeKey,ctx.subjectKey) as {revision:number;view_results:number;read_participants:number;read_internal:number}|undefined;
  if (!scope || scope.tenant_id !== ctx.tenantId || !acl || (audience === 'internal' ? !acl.read_internal : !acl.read_participants)) throw new HostError('ACCESS_DENIED');
  const admin=ctx.db.prepare('SELECT allowed,revision FROM timeline_v2_admin WHERE scope_key=? AND viewer_key=?').get(ctx.scopeKey,ctx.subjectKey) as {allowed:number;revision:number}|undefined;
  return {revision:Number(acl.revision),adminRevision:Number(admin?.revision ?? 0),viewResults:acl.view_results === 1,admin:admin?.allowed === 1};
}
function target(ctx:EditContext,id:string):Target {
  const row=ctx.db.prepare(`SELECT e.entry_id,e.audience,e.family,e.content_state,e.content_json,e.recorded_at,e.projection_version,
    COALESCE(r.revision,1) AS write_revision,
    (SELECT s.actor_key FROM timeline_submission s WHERE s.scope_key=e.scope_key AND s.entry_id=e.entry_id AND s.status='committed' LIMIT 1) AS owner
    FROM timeline_entry e LEFT JOIN timeline_write_revision r ON r.scope_key=e.scope_key AND r.entry_id=e.entry_id
    WHERE e.scope_key=? AND e.entry_id=?
      AND NOT EXISTS (SELECT 1 FROM timeline_reply reply LEFT JOIN timeline_entry parent
        ON parent.scope_key=reply.scope_key AND parent.entry_id=reply.root_id AND parent.audience=reply.audience
        WHERE reply.scope_key=e.scope_key AND reply.entry_id=e.entry_id
          AND (parent.entry_id IS NULL OR parent.content_state NOT IN ('visible','deleted')))`).get(ctx.scopeKey,id) as Target|undefined;
  if (!row) throw new HostError('ACCESS_DENIED');
  auth(ctx,row.audience);
  return row;
}
function prior(ctx:EditContext,command:EditCommand):V2OperationResult|null {
  const row=ctx.db.prepare('SELECT * FROM timeline_operation WHERE tenant_id=? AND subject_key=? AND operation_id=?')
    .get(ctx.tenantId,ctx.subjectKey,command.operationId) as Operation|undefined;
  if (!row) return null;
  if (row.scope_key !== ctx.scopeKey) throw new HostError('ACCESS_DENIED');
  const old=target(ctx,row.target_entry_id);
  if (!auth(ctx,old.audience).viewResults) throw new HostError('ACCESS_DENIED');
  if (row.payload_fingerprint !== ctx.fingerprint) throw new HostError('IDEMPOTENCY_CONFLICT');
  if (row.status === 'committed' && row.result_revision !== null && row.result_projection_version !== null) return {schemaVersion:2,status:'committed',scope:command.scope,operationId:command.operationId,targetId:row.target_entry_id,writeRevision:String(row.result_revision),projectionVersion:Number(row.result_projection_version)};
  if (row.status === 'pending' || row.status === 'expired') return {schemaVersion:2,status:row.status,operationId:command.operationId};
  if (row.status === 'rejected' && (row.rejection_code === 'NOT_ALLOWED' || row.rejection_code === 'REVISION_CONFLICT' || row.rejection_code === 'INVALID_OPERATION')) return {schemaVersion:2,status:'rejected',operationId:command.operationId,code:row.rejection_code};
  throw new HostError('UNAVAILABLE');
}
function currentPermission(ctx:EditContext,command:EditCommand,row:Target) {
  const access=auth(ctx,row.audience);
  if (row.audience !== command.audience || row.family !== 'comment' || row.content_state !== 'visible') throw new HostError('ACCESS_DENIED');
  if (command.action === 'edit') {
    if (row.owner !== ctx.subjectKey || !Number.isFinite(Date.parse(row.recorded_at)) || ctx.now < Date.parse(row.recorded_at) || ctx.now-Date.parse(row.recorded_at)>86400000) throw new HostError('ACCESS_DENIED');
    const body=JSON.parse(row.content_json ?? 'null') as {body?:{format?:string;codec?:string;formatVersion?:number}}|null;
    if (body?.body?.format !== 'plain' && !(body?.body?.format === 'structured' && body.body.codec === 'timelinekit.richtext' && body.body.formatVersion === 1)) throw new HostError('ACCESS_DENIED');
    if (body.body.format !== command.body.format) throw new HostError('CONTRACT_INVALID');
  } else if (row.owner !== ctx.subjectKey && (!access.admin || !command.reason)) throw new HostError('ACCESS_DENIED');
  return access;
}
function release(ctx:EditContext,operationId:string) {
  ctx.db.prepare('DELETE FROM timeline_edit_upload_hold WHERE tenant_id=? AND subject_key=? AND operation_id=?').run(ctx.tenantId,ctx.subjectKey,operationId);
  ctx.db.prepare('DELETE FROM timeline_edit_reservation WHERE tenant_id=? AND subject_key=? AND operation_id=?').run(ctx.tenantId,ctx.subjectKey,operationId);
}
function reject(ctx:EditContext,command:EditCommand,code:'REVISION_CONFLICT'|'INVALID_OPERATION'):V2OperationResult {
  const time=new Date(ctx.now).toISOString();
  ctx.db.prepare("UPDATE timeline_operation SET status='rejected',rejection_code=?,updated_at=? WHERE tenant_id=? AND subject_key=? AND operation_id=? AND status='pending'").run(code,time,ctx.tenantId,ctx.subjectKey,command.operationId);
  ctx.db.prepare(`INSERT INTO timeline_operation_audit (tenant_id,subject_key,operation_id,scope_key,target_entry_id,operation_type,outcome,created_at) VALUES (?, ?, ?, ?, ?, ?, 'rejected', ?)`).run(ctx.tenantId,ctx.subjectKey,command.operationId,ctx.scopeKey,command.targetId,command.action,time);
  release(ctx,command.operationId);
  return {schemaVersion:2,status:'rejected',operationId:command.operationId,code};
}
function validateRefs(ctx:EditContext,command:EditCommand,row:Target,grantRevision:number,held:boolean):string[] {
  if (command.action !== 'edit') return [];
  const ids:string[]=[];
  for (const ref of command.attachments) {
    const id=ref.kind === 'existing' ? ref.attachmentId : ref.uploadId;
    if (ids.includes(id)) throw new HostError('CONTRACT_INVALID');
    ids.push(id);
    const upload=ctx.db.prepare('SELECT * FROM timeline_upload WHERE upload_id=?').get(id) as {tenant_id:string;scope_key:string;owner_key:string;audience:string;grant_revision:number;file_name:string;mime_type:string;file_size:number;status:string;content_sha256:string|null;expires_at:number}|undefined;
    if (!upload || upload.tenant_id !== ctx.tenantId || upload.scope_key !== ctx.scopeKey || upload.audience !== row.audience || upload.file_name !== ref.name || upload.mime_type !== ref.mimeType || Number(upload.file_size) !== ref.size || upload.status !== 'ready' || !upload.content_sha256) throw new HostError('CONTRACT_INVALID');
    if (ref.kind === 'existing') {
      if (!ctx.db.prepare('SELECT 1 FROM timeline_attachment_commit WHERE upload_id=? AND scope_key=? AND entry_id=?').get(id,ctx.scopeKey,row.entry_id)) throw new HostError('ACCESS_DENIED');
    } else {
      if (upload.owner_key !== ctx.subjectKey || Number(upload.grant_revision) !== grantRevision || (!held && upload.expires_at <= ctx.now)) throw new HostError('ACCESS_DENIED');
      if (ctx.db.prepare('SELECT 1 FROM timeline_attachment_commit WHERE upload_id=?').get(id) || ctx.db.prepare('SELECT 1 FROM timeline_upload_reservation WHERE upload_id=?').get(id)) throw new HostError('CONTRACT_INVALID');
      const hold=ctx.db.prepare('SELECT operation_id,tenant_id,subject_key FROM timeline_edit_upload_hold WHERE upload_id=?').get(id) as {operation_id:string;tenant_id:string;subject_key:string}|undefined;
      if (hold && (hold.operation_id !== command.operationId || hold.tenant_id !== ctx.tenantId || hold.subject_key !== ctx.subjectKey)) throw new HostError('CONTRACT_INVALID');
      if (held && !hold) throw new HostError('CONTRACT_INVALID');
    }
  }
  return ids;
}

/** Snapshot and hold new uploads; duplicates return the prior operation result. */
export function reserveEditInTransaction(ctx:EditContext,command:EditCommand):V2OperationResult {
  const requested=target(ctx,command.targetId);
  const interaction=ctx.db.prepare('SELECT scope_key,target_id FROM timeline_interaction_operation WHERE tenant_id=? AND subject_key=? AND operation_id=?').get(ctx.tenantId,ctx.subjectKey,command.operationId) as {scope_key:string;target_id:string}|undefined;
  if (interaction) {
    if (interaction.scope_key!==ctx.scopeKey) throw new HostError('ACCESS_DENIED');
    target(ctx,interaction.target_id);
    throw new HostError('IDEMPOTENCY_CONFLICT');
  }
  const existing=prior(ctx,command);
  if (existing) return existing;
  const access=currentPermission(ctx,command,requested);
  validateRefs(ctx,command,requested,access.revision,false);
  const time=new Date(ctx.now).toISOString();
  ctx.db.prepare(`INSERT INTO timeline_operation (tenant_id,subject_key,operation_id,scope_key,operation_type,target_entry_id,payload_fingerprint,status,created_at,updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
    .run(ctx.tenantId,ctx.subjectKey,command.operationId,ctx.scopeKey,command.action,command.targetId,ctx.fingerprint,time,time);
  ctx.db.prepare('INSERT INTO timeline_edit_reservation VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(ctx.tenantId,ctx.subjectKey,command.operationId,ctx.scopeKey,command.targetId,command.audience,access.revision,access.adminRevision,ctx.fingerprint,ctx.now+LEASE);
  if (command.action === 'edit') for (const ref of command.attachments) if (ref.kind === 'upload') ctx.db.prepare('INSERT INTO timeline_edit_upload_hold VALUES (?, ?, ?, ?)').run(ctx.tenantId,ctx.subjectKey,command.operationId,ref.uploadId);
  return {schemaVersion:2,status:'pending',operationId:command.operationId};
}

/** Commit a previously reserved command and all dependent effects atomically. */
export function applyEditInTransaction(ctx:EditContext,command:EditCommand):V2OperationResult {
  const row=target(ctx,command.targetId);
  const old=prior(ctx,command);
  if (!old) return {schemaVersion:2,status:'unknown',operationId:command.operationId};
  if (old.status !== 'pending') return old;
  const reservation=ctx.db.prepare('SELECT * FROM timeline_edit_reservation WHERE tenant_id=? AND subject_key=? AND operation_id=?')
    .get(ctx.tenantId,ctx.subjectKey,command.operationId) as {scope_key:string;target_entry_id:string;audience:string;grant_revision:number;admin_revision:number;fingerprint:string;lease_expires_at:number}|undefined;
  if (!reservation || reservation.scope_key !== ctx.scopeKey || reservation.target_entry_id !== command.targetId || reservation.audience !== command.audience || reservation.fingerprint !== ctx.fingerprint) throw new HostError('UNAVAILABLE');
  if (Number(reservation.lease_expires_at) <= ctx.now) {
    ctx.db.prepare("UPDATE timeline_operation SET status='expired',updated_at=? WHERE tenant_id=? AND subject_key=? AND operation_id=? AND status='pending'").run(new Date(ctx.now).toISOString(),ctx.tenantId,ctx.subjectKey,command.operationId);
    release(ctx,command.operationId);
    return {schemaVersion:2,status:'expired',operationId:command.operationId};
  }
  const access=auth(ctx,row.audience);
  if (row.audience !== command.audience || access.revision !== Number(reservation.grant_revision) || access.adminRevision !== Number(reservation.admin_revision)) throw new HostError('ACCESS_DENIED');
  if (command.expectedWriteRevision !== String(row.write_revision)) return reject(ctx,command,'REVISION_CONFLICT');
  currentPermission(ctx,command,row);
  const ids=validateRefs(ctx,command,row,access.revision,true);
  if (command.action === 'edit') {
    try { validateMentionTargets(ctx.db,{scope:command.scope,actorViewerKey:ctx.subjectKey,audience:command.audience,mentions:command.mentions},{authorizedEdit:true}); }
    catch (error) { if (error instanceof HostError && error.code === 'VIEW_CHANGED') return reject(ctx,command,'INVALID_OPERATION'); throw error; }
  }
  const time=new Date(ctx.now).toISOString();
  detachAttachmentsInTransaction(ctx.db,ctx.scopeKey,command.targetId,command.operationId,ctx.now,ids);
  const revision=Number(row.write_revision)+1;
  const projection=Number(row.projection_version)+1;
  if (command.action === 'edit') {
    ctx.db.prepare('UPDATE timeline_entry SET content_json=?,projection_version=?,updated_at=? WHERE scope_key=? AND entry_id=?')
      .run(JSON.stringify({kind:'comment',body:command.body}),projection,time,ctx.scopeKey,command.targetId);
    ctx.db.prepare(`INSERT INTO timeline_attachment_projection VALUES (?, ?, ?) ON CONFLICT(scope_key,entry_id) DO UPDATE SET mentions_json=excluded.mentions_json`)
      .run(ctx.scopeKey,command.targetId,JSON.stringify(command.mentions));
    ctx.db.prepare(`INSERT INTO timeline_edit_metadata VALUES (?, ?, ?) ON CONFLICT(scope_key,entry_id) DO UPDATE SET edited_at=excluded.edited_at`).run(ctx.scopeKey,command.targetId,time);
    for (const ref of command.attachments) if (ref.kind === 'upload') ctx.db.prepare('INSERT INTO timeline_attachment_commit VALUES (?, ?, ?, ?)').run(ref.uploadId,ctx.scopeKey,command.targetId,ctx.now);
    enqueueMentionNotifications(ctx.db,{scope:command.scope,actorViewerKey:ctx.subjectKey,audience:command.audience,entryId:command.targetId,mentions:command.mentions,createdAt:time},{authorizedEdit:true});
  } else {
    ctx.db.prepare(`UPDATE timeline_entry SET content_state='deleted',content_json=NULL,summary='この活動は削除されました。',actor_json='{"kind":"system","label":"非公開"}',initiated_by_json=NULL,source_json='{"name":"redacted"}',occurred_at=NULL,projection_version=?,updated_at=? WHERE scope_key=? AND entry_id=?`).run(projection,time,ctx.scopeKey,command.targetId);
    ctx.db.prepare('DELETE FROM timeline_attachment_projection WHERE scope_key=? AND entry_id=?').run(ctx.scopeKey,command.targetId);
  }
  ctx.db.prepare(`INSERT INTO timeline_write_revision VALUES (?, ?, ?, ?) ON CONFLICT(scope_key,entry_id) DO UPDATE SET revision=excluded.revision,updated_at=excluded.updated_at`).run(ctx.scopeKey,command.targetId,revision,time);
  ctx.db.prepare("UPDATE timeline_operation SET status='committed',result_revision=?,result_projection_version=?,updated_at=? WHERE tenant_id=? AND subject_key=? AND operation_id=? AND status='pending'").run(revision,projection,time,ctx.tenantId,ctx.subjectKey,command.operationId);
  ctx.db.prepare(`INSERT INTO timeline_operation_audit (tenant_id,subject_key,operation_id,scope_key,target_entry_id,operation_type,outcome,revision,moderation_reason,created_at) VALUES (?, ?, ?, ?, ?, ?, 'committed', ?, ?, ?)`)
    .run(ctx.tenantId,ctx.subjectKey,command.operationId,ctx.scopeKey,command.targetId,command.action,revision,command.action === 'delete' && row.owner !== ctx.subjectKey ? command.reason ?? null : null,time);
  ctx.db.prepare('INSERT INTO timeline_operation_outbox (tenant_id,scope_key,target_entry_id,operation_type,revision,created_at) VALUES (?, ?, ?, ?, ?, ?)').run(ctx.tenantId,ctx.scopeKey,command.targetId,command.action,revision,time);
  release(ctx,command.operationId);
  return {schemaVersion:2,status:'committed',scope:command.scope,operationId:command.operationId,targetId:command.targetId,writeRevision:String(revision),projectionVersion:projection};
}

/** Unlink removed attachments and queue blob cleanup in the same transaction. */
export function detachAttachmentsInTransaction(
  db:DatabaseSync,scopeKey:string,entryId:string,operationId:string,now:number,retainedIds:readonly string[]=[],
):void {
  const previous=db.prepare(`SELECT c.upload_id,u.blob_key FROM timeline_attachment_commit c
    LEFT JOIN timeline_upload u ON u.upload_id=c.upload_id WHERE c.scope_key=? AND c.entry_id=?`)
    .all(scopeKey,entryId) as Array<{upload_id:string;blob_key:string|null}>;
  const time=new Date(now).toISOString();
  for (const {upload_id:id,blob_key:key} of previous) {
    if (retainedIds.includes(id)) continue;
    if (key === null) throw new HostError('UNAVAILABLE');
    db.prepare('DELETE FROM timeline_attachment_commit WHERE upload_id=? AND scope_key=? AND entry_id=?').run(id,scopeKey,entryId);
    db.prepare('INSERT INTO timeline_attachment_detachment VALUES (?, ?, ?, ?, ?)').run(scopeKey,entryId,id,operationId,time);
    db.prepare("UPDATE timeline_upload SET status='expired',generation=generation+1,updated_at=? WHERE upload_id=?").run(now,id);
    db.prepare('INSERT OR IGNORE INTO timeline_blob_delete_job (upload_id,blob_key,created_at,next_attempt_at) VALUES (?, ?, ?, ?)').run(id,key,now,now);
  }
}

/** Expire a bounded batch, terminalizing each operation before releasing holds. */
export function expireEditReservationsInTransaction(db:DatabaseSync,now:number,limit=100):void {
  const rows=db.prepare('SELECT tenant_id,subject_key,operation_id FROM timeline_edit_reservation WHERE lease_expires_at<=? ORDER BY lease_expires_at LIMIT ?').all(now,limit) as Array<{tenant_id:string;subject_key:string;operation_id:string}>;
  for (const row of rows) {
    const result=db.prepare("UPDATE timeline_operation SET status='expired',updated_at=? WHERE tenant_id=? AND subject_key=? AND operation_id=? AND status='pending'").run(new Date(now).toISOString(),row.tenant_id,row.subject_key,row.operation_id);
    if (Number(result.changes) === 1) {
      db.prepare('DELETE FROM timeline_edit_upload_hold WHERE tenant_id=? AND subject_key=? AND operation_id=?').run(row.tenant_id,row.subject_key,row.operation_id);
      db.prepare('DELETE FROM timeline_edit_reservation WHERE tenant_id=? AND subject_key=? AND operation_id=?').run(row.tenant_id,row.subject_key,row.operation_id);
    }
  }
}

/** Expire the one authenticated subject's operation before reporting status. */
export function expireEditOperationInTransaction(db:DatabaseSync,now:number,tenantId:string,subjectKey:string,scopeKey:string,operationId:string):void {
  const row=db.prepare('SELECT lease_expires_at FROM timeline_edit_reservation WHERE tenant_id=? AND subject_key=? AND scope_key=? AND operation_id=?')
    .get(tenantId,subjectKey,scopeKey,operationId) as {lease_expires_at:number}|undefined;
  if (!row || Number(row.lease_expires_at)>now) return;
  const result=db.prepare("UPDATE timeline_operation SET status='expired',updated_at=? WHERE tenant_id=? AND subject_key=? AND operation_id=? AND status='pending'").run(new Date(now).toISOString(),tenantId,subjectKey,operationId);
  if (Number(result.changes) === 1) {
    db.prepare('DELETE FROM timeline_edit_upload_hold WHERE tenant_id=? AND subject_key=? AND operation_id=?').run(tenantId,subjectKey,operationId);
    db.prepare('DELETE FROM timeline_edit_reservation WHERE tenant_id=? AND subject_key=? AND operation_id=?').run(tenantId,subjectKey,operationId);
  }
}

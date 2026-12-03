/** Transaction-only identifier journal and opaque resumable checkpoints. */
import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ReadonlyScope } from '@timelinekit/core';
import type { SyncChange, SyncDelta, SyncEntry, SyncFrame } from '../../../packages/core/src/v2/sync/index.js';
import type { EditProjection } from '../../../packages/core/src/v2/edits/index.js';

export type SyncIdentity = {
  tenantId:string; viewerKey:string; scopeKey:string; scope:ReadonlyScope;
  viewId:string; accessVersion:string; upperPosition:number;
  audiences:readonly ('participants'|'internal')[]; eventTypes:readonly string[]; now:number;
};
export type ResolvedSyncEntry = {entry:SyncEntry; position:number; companion?:EditProjection};
export type SyncResetFrame = {schemaVersion:2;kind:'reset';reason:'gap'|'expired'|'overflow'|'access_changed'};
type Checkpoint = {token:string;tenant_id:string;viewer_key:string;scope_key:string;view_id:string;access_version:string;filter_key:string;upper_position:number;sequence:number;created_at_ms:number;expires_at_ms:number;next_token:string|null;edge_digest:string|null};
type JournalRow = {seq:number;entry_id:string};
const TTL=24*60*60*1000;
const MAX_FRAME=1024*1024;
const MAX_JOURNAL_ROWS=100;
const MAX_USER_TOKENS=1000;
const MAX_GLOBAL_TOKENS=100_000;
const reset=(reason:SyncResetFrame['reason']):SyncResetFrame=>({schemaVersion:2,kind:'reset',reason});
const filterKey=(types:readonly string[])=>JSON.stringify([...new Set(types)].sort());
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

function token(db:DatabaseSync):string {
  for (let i=0;i<8;i+=1) {
    const candidate=`sc_${randomBytes(32).toString('base64url')}`;
    if (!db.prepare('SELECT 1 FROM timeline_sync_checkpoint WHERE token=?').get(candidate)) return candidate;
  }
  throw new Error('Checkpoint allocation failed');
}
function insertCheckpoint(db:DatabaseSync,id:SyncIdentity,sequence:number,expires:number,keep?:string):string {
  db.prepare('DELETE FROM timeline_sync_checkpoint WHERE token IN (SELECT token FROM timeline_sync_checkpoint WHERE expires_at_ms<=? ORDER BY expires_at_ms LIMIT 500)').run(id.now);
  db.prepare(`DELETE FROM timeline_sync_checkpoint WHERE token IN (
    SELECT token FROM timeline_sync_checkpoint WHERE tenant_id=? AND viewer_key=? AND scope_key=? AND token<>?
    ORDER BY created_at_ms DESC,token DESC LIMIT -1 OFFSET ?)`)
    .run(id.tenantId,id.viewerKey,id.scopeKey,keep ?? '',MAX_USER_TOKENS-2);
  const count=db.prepare('SELECT COUNT(*) AS n FROM timeline_sync_checkpoint').get() as {n:number};
  if (Number(count.n)>=MAX_GLOBAL_TOKENS) throw new Error('Checkpoint capacity reached');
  const next=token(db);
  db.prepare('INSERT INTO timeline_sync_checkpoint VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)')
    .run(next,id.tenantId,id.viewerKey,id.scopeKey,id.viewId,id.accessVersion,filterKey(id.eventTypes),id.upperPosition,sequence,id.now,expires);
  return next;
}

/** Call in the same transaction that captures the initial authorized page. */
export function createSyncCheckpointInTransaction(db:DatabaseSync,id:SyncIdentity):string {
  if (!id.audiences.length || id.upperPosition<0 || !Number.isSafeInteger(id.now)) throw new TypeError('Invalid sync identity');
  // sqlite_sequence survives deletion of every journal row, unlike MAX(seq).
  const row=db.prepare("SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name='timeline_sync_journal'),0) AS seq").get() as {seq:number};
  return insertCheckpoint(db,id,Number(row.seq),id.now+TTL);
}

/** Server-internal lookup; never expose sequence or this metadata over HTTP. */
export function syncCheckpointContextInTransaction(db:DatabaseSync,binding:{token:string;tenantId:string;viewerKey:string;scopeKey:string;now:number}):{viewId:string;accessVersion:string;upperPosition:number;eventTypes:string[]}|null {
  const row=db.prepare('SELECT * FROM timeline_sync_checkpoint WHERE token=?').get(binding.token) as Checkpoint|undefined;
  if (!row || row.tenant_id !== binding.tenantId || row.viewer_key !== binding.viewerKey || row.scope_key !== binding.scopeKey || Number(row.expires_at_ms)<=binding.now) return null;
  const types:unknown=JSON.parse(row.filter_key);
  if (!Array.isArray(types) || !types.every(type=>typeof type === 'string')) return null;
  return {viewId:row.view_id,accessVersion:row.access_version,upperPosition:Number(row.upper_position),eventTypes:types};
}

/**
 * Caller holds a write transaction, computes current access from that same
 * snapshot, and resolves entries without I/O or leaving the transaction.
 * Caller synchronously enqueues the returned bounded frame before releasing
 * the publication fence. Null means no visible change and no token advance.
 */
export function readSyncFrameInTransaction(
  db:DatabaseSync,id:SyncIdentity,base:string,
  resolve:(entryId:string)=>ResolvedSyncEntry|null,
):SyncFrame|null {
  const checkpoint=db.prepare('SELECT * FROM timeline_sync_checkpoint WHERE token=?').get(base) as Checkpoint|undefined;
  if (!checkpoint || checkpoint.tenant_id !== id.tenantId || checkpoint.viewer_key !== id.viewerKey || checkpoint.scope_key !== id.scopeKey) return reset('expired');
  if (Number(checkpoint.expires_at_ms)<=id.now) return reset('expired');
  if (checkpoint.view_id !== id.viewId || checkpoint.filter_key !== filterKey(id.eventTypes) || Number(checkpoint.upper_position)!==id.upperPosition) return reset('gap');
  if (checkpoint.access_version !== id.accessVersion || !id.audiences.length) return reset('access_changed');
  const audienceMarks=id.audiences.map(()=>'?').join(',');
  const typeClause=id.eventTypes.length ? ` AND j.event_type IN (${id.eventTypes.map(()=>'?').join(',')})` : '';
  const typeValues=[...id.eventTypes];
  const floorClause=id.eventTypes.length ? ` AND event_type IN (${id.eventTypes.map(()=>'?').join(',')})` : '';
  const floor=db.prepare(`SELECT MAX(sequence) AS floor FROM timeline_sync_floor WHERE scope_key=? AND audience IN (${audienceMarks})${floorClause}`)
    .get(id.scopeKey,...id.audiences,...typeValues) as {floor:number|null};
  if (floor.floor !== null && Number(floor.floor)>Number(checkpoint.sequence)) return reset('gap');
  let existingNext:Checkpoint|undefined;
  if (checkpoint.next_token) {
    existingNext=db.prepare('SELECT * FROM timeline_sync_checkpoint WHERE token=?').get(checkpoint.next_token) as Checkpoint|undefined;
    if (!existingNext || Number(existingNext.expires_at_ms)<=id.now) return reset('expired');
  }
  const boundary=existingNext ? ' AND j.seq<=?' : '';
  const args:(string|number)[]=[id.scopeKey,Number(checkpoint.sequence),...id.audiences,...typeValues];
  if (existingNext) args.push(Number(existingNext.sequence));
  args.push(MAX_JOURNAL_ROWS);
  const rows=db.prepare(`SELECT j.seq,j.entry_id FROM timeline_sync_journal j
    WHERE j.scope_key=? AND j.seq>? AND j.audience IN (${audienceMarks})${typeClause}${boundary}
      AND NOT EXISTS (SELECT 1 FROM timeline_reply r WHERE r.scope_key=j.scope_key AND r.entry_id=j.entry_id)
    ORDER BY j.seq LIMIT ?`).all(...args) as JournalRow[];
  if (!rows.length) return existingNext ? reset('gap') : null;
  const cache=new Map<string,ResolvedSyncEntry|null>();
  const makeChanges=(selected:JournalRow[]):SyncChange[]|null=>{
    const unique=new Set(selected.map(row=>row.entry_id));
    const values:ResolvedSyncEntry[]=[];
    for (const entryId of unique) {
      if (!cache.has(entryId)) cache.set(entryId,resolve(entryId));
      const value=cache.get(entryId);
      if (!value) return null;
      values.push(value);
    }
    values.sort((a,b)=>a.position-b.position);
    return values.map(value=>({type:'upsert' as const,placement:value.position<=id.upperPosition ? 'existing' as const : 'new' as const,entry:value.entry,...(value.companion ? {companion:value.companion} : {})}));
  };
  let selected=rows;
  let changes=makeChanges(selected);
  if (!changes) return reset('access_changed');
  const nextToken=existingNext?.token ?? token(db);
  const frame=():SyncDelta=>({schemaVersion:2,kind:'delta',scope:id.scope,viewId:id.viewId,accessVersion:id.accessVersion,base,next:nextToken,changes:changes!});
  if (Buffer.byteLength(JSON.stringify(frame()),'utf8')>MAX_FRAME && !existingNext) {
    let low=1, high=selected.length-1, best=0;
    while (low<=high) {
      const mid=Math.floor((low+high)/2);
      const trial=makeChanges(rows.slice(0,mid));
      if (!trial) return reset('access_changed');
      changes=trial;
      if (Buffer.byteLength(JSON.stringify(frame()),'utf8')<=MAX_FRAME) { best=mid; low=mid+1; }
      else high=mid-1;
    }
    if (!best) return reset('overflow');
    selected=rows.slice(0,best);
    changes=makeChanges(selected);
    if (!changes) return reset('access_changed');
  }
  if (Buffer.byteLength(JSON.stringify(frame()),'utf8')>MAX_FRAME) return reset('overflow');
  const frameDigest=digest(frame());
  if (existingNext) return checkpoint.edge_digest === frameDigest ? frame() : reset('gap');
  // Allocate the edge with a stable token while retaining only its digest.
  db.prepare('DELETE FROM timeline_sync_checkpoint WHERE token IN (SELECT token FROM timeline_sync_checkpoint WHERE expires_at_ms<=? ORDER BY expires_at_ms LIMIT 500)').run(id.now);
  db.prepare(`DELETE FROM timeline_sync_checkpoint WHERE token IN (
    SELECT token FROM timeline_sync_checkpoint WHERE tenant_id=? AND viewer_key=? AND scope_key=? AND token<>?
    ORDER BY created_at_ms DESC,token DESC LIMIT -1 OFFSET ?)`)
    .run(id.tenantId,id.viewerKey,id.scopeKey,base,MAX_USER_TOKENS-2);
  const count=db.prepare('SELECT COUNT(*) AS n FROM timeline_sync_checkpoint').get() as {n:number};
  if (Number(count.n)>=MAX_GLOBAL_TOKENS) return reset('overflow');
  db.prepare('INSERT INTO timeline_sync_checkpoint VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)')
    .run(nextToken,id.tenantId,id.viewerKey,id.scopeKey,id.viewId,id.accessVersion,filterKey(id.eventTypes),id.upperPosition,Number(selected.at(-1)!.seq),id.now,id.now+TTL);
  db.prepare('UPDATE timeline_sync_checkpoint SET next_token=?,edge_digest=? WHERE token=? AND next_token IS NULL').run(nextToken,frameDigest,base);
  return frame();
}

/** Bounded retention never deletes an event required by an unexpired token. */
export function pruneSyncInTransaction(db:DatabaseSync,now:number,limit=500):void {
  db.prepare('DELETE FROM timeline_sync_checkpoint WHERE token IN (SELECT token FROM timeline_sync_checkpoint WHERE expires_at_ms<=? ORDER BY expires_at_ms LIMIT ?)').run(now,limit);
  // Reply-only events must never move a compact timeline's retention floor.
  db.prepare(`DELETE FROM timeline_sync_journal WHERE seq IN (SELECT j.seq FROM timeline_sync_journal j
    WHERE j.created_at_ms<=? AND EXISTS (SELECT 1 FROM timeline_reply r WHERE r.scope_key=j.scope_key AND r.entry_id=j.entry_id)
    ORDER BY j.seq LIMIT ?)`).run(now-TTL,limit);
  const rows=db.prepare(`SELECT j.seq,j.scope_key,j.audience,j.event_type FROM timeline_sync_journal j
    WHERE j.created_at_ms<=? AND NOT EXISTS (SELECT 1 FROM timeline_sync_checkpoint c WHERE c.scope_key=j.scope_key AND c.expires_at_ms>? AND c.sequence<j.seq)
      AND NOT EXISTS (SELECT 1 FROM timeline_reply r WHERE r.scope_key=j.scope_key AND r.entry_id=j.entry_id)
    ORDER BY j.seq LIMIT ?`).all(now-TTL,now,limit) as Array<{seq:number;scope_key:string;audience:string;event_type:string}>;
  for (const row of rows) {
    db.prepare(`INSERT INTO timeline_sync_floor VALUES (?, ?, ?, ?) ON CONFLICT(scope_key,audience,event_type) DO UPDATE SET sequence=MAX(sequence,excluded.sequence)`)
      .run(row.scope_key,row.audience,row.event_type,row.seq);
    db.prepare('DELETE FROM timeline_sync_journal WHERE seq=?').run(row.seq);
  }
}

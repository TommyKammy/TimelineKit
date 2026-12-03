/** SQLite search index maintenance. All write helpers require caller tx. */
import type { DatabaseSync } from 'node:sqlite';

export type SearchAudience = 'participants'|'internal';
export type SearchTerms = {bigrams:readonly string[];words:readonly string[]};
export type TermIndexer = (text:string)=>{ok:true;value:SearchTerms}|{ok:false};
export type SearchFence = {scopeKey:string;upper:number;algorithmKey:string;partitions:readonly {audience:SearchAudience;mutationGeneration:number;appendGeneration:number}[]};
type Partition = {mutation_generation:number;append_generation:number;ready:number;build_upper:number;build_cursor:number};
type Row = {entry_id:string;scope_key:string;audience:SearchAudience;position:number;family:string;content_state:string;content_json:string|null;summary:string};
const MAX_ENTRY_BYTES=64*1024;

export function currentSearchAlgorithmKey():string {
  return `timelinekit-search-v1:unicode-${process.versions.unicode}:icu-${process.versions.icu}`;
}
/** First initializer wins; a different runtime must explicitly rebuild. */
export function initializeSearchAlgorithmInTransaction(db:DatabaseSync,key=currentSearchAlgorithmKey()):void {
  if (!key || key.length>256) throw new TypeError('Invalid search algorithm key');
  db.prepare("INSERT OR IGNORE INTO timeline_search_meta VALUES (1,?,'active')").run(key);
  assertSearchAlgorithm(db,key);
}
export function assertSearchAlgorithm(db:DatabaseSync,key=currentSearchAlgorithmKey()):void {
  const row=db.prepare('SELECT algorithm_key,phase FROM timeline_search_meta WHERE singleton=1').get() as {algorithm_key:string;phase:string}|undefined;
  if (!row || row.algorithm_key !== key || row.phase !== 'active') throw new Error('Search algorithm unavailable');
}
/** Explicit maintenance switch; caller must coordinate the operator window. */
export function beginSearchRebuildInTransaction(db:DatabaseSync,key:string):void {
  if (!key || key.length>256) throw new TypeError('Invalid search algorithm key');
  db.prepare(`INSERT INTO timeline_search_meta VALUES (1,?,'purging')
    ON CONFLICT(singleton) DO UPDATE SET algorithm_key=excluded.algorithm_key,phase='purging'`).run(key);
  db.prepare('UPDATE timeline_search_partition SET ready=0,build_cursor=0,mutation_generation=mutation_generation+1').run();
}
/** Incremental purge resumes safely after interruption; no old/new tokens mix. */
export function purgeSearchRebuildBatchInTransaction(db:DatabaseSync,key:string,limit=500):boolean {
  if (!Number.isSafeInteger(limit) || limit<1 || limit>2000) throw new TypeError('Invalid purge limit');
  const row=db.prepare('SELECT algorithm_key,phase FROM timeline_search_meta WHERE singleton=1').get() as {algorithm_key:string;phase:string}|undefined;
  if (!row || row.algorithm_key !== key || row.phase !== 'purging') throw new Error('Search rebuild unavailable');
  db.prepare(`DELETE FROM timeline_search_posting WHERE (scope_key,audience,token,position) IN
    (SELECT scope_key,audience,token,position FROM timeline_search_posting LIMIT ?)`).run(limit);
  if (db.prepare('SELECT 1 FROM timeline_search_posting LIMIT 1').get()) return false;
  db.prepare(`UPDATE timeline_search_partition SET ready=0,build_cursor=0,
    build_upper=COALESCE((SELECT last_position FROM timeline_scope WHERE scope_key=timeline_search_partition.scope_key),0)`).run();
  db.prepare("UPDATE timeline_search_meta SET phase='active' WHERE singleton=1").run();
  return true;
}

/** Extract only text that the existing authorized projection may display. */
export function searchableProjection(row:Pick<Row,'family'|'content_state'|'content_json'|'summary'>):string|null {
  if (row.content_state !== 'visible') return null;
  if (typeof row.summary !== 'string' || Buffer.byteLength(row.summary,'utf8')>1024 || typeof row.content_json !== 'string' || Buffer.byteLength(row.content_json,'utf8')>MAX_ENTRY_BYTES) throw new Error('Invalid searchable projection');
  let content:unknown;
  try { content=JSON.parse(row.content_json); } catch { throw new Error('Invalid searchable projection'); }
  if (!content || typeof content !== 'object' || Array.isArray(content)) throw new Error('Invalid searchable projection');
  const record=content as Record<string,unknown>;
  if (record.kind !== row.family) throw new Error('Invalid searchable projection');
  const text:string[]=[row.summary];
  if (record.kind === 'comment') {
    const body=record.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid searchable projection');
    const value=body as Record<string,unknown>;
    const plain=value.format === 'plain' ? value.text : value.format === 'structured' ? value.plainText : undefined;
    if (typeof plain !== 'string' || Buffer.byteLength(plain,'utf8')>16*1024) throw new Error('Invalid searchable projection');
    text.push(plain);
  } else if (record.kind === 'change') {
    if (!Array.isArray(record.changes) || record.changes.length>50) throw new Error('Invalid searchable projection');
    for (const item of record.changes) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid searchable projection');
      const change=item as Record<string,unknown>;
      if (typeof change.label !== 'string') throw new Error('Invalid searchable projection');
      text.push(change.label);
      for (const value of [change.before,change.after]) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid searchable projection');
        const field=value as Record<string,unknown>;
        if (field.state === 'value') {
          if (field.value !== null && !['string','number','boolean'].includes(typeof field.value)) throw new Error('Invalid searchable projection');
          text.push(String(field.value));
        } else if (field.state !== 'absent' && field.state !== 'redacted') throw new Error('Invalid searchable projection');
      }
    }
  } else if (record.kind !== 'activity') throw new Error('Invalid searchable projection');
  return text.join('\n');
}

function partition(db:DatabaseSync,scopeKey:string,audience:SearchAudience):Partition|undefined {
  return db.prepare('SELECT * FROM timeline_search_partition WHERE scope_key=? AND audience=?').get(scopeKey,audience) as Partition|undefined;
}
/** Create an empty scope partition safely inside the caller's write tx. */
export function ensureSearchPartitionInTransaction(db:DatabaseSync,scopeKey:string,audience:SearchAudience):void {
  db.prepare(`INSERT OR IGNORE INTO timeline_search_partition(scope_key,audience,build_upper)
    SELECT scope_key,?,last_position FROM timeline_scope WHERE scope_key=?`).run(audience,scopeKey);
  if (!partition(db,scopeKey,audience)) throw new Error('Scope unavailable');
}

function replacePartitionEntry(db:DatabaseSync,scopeKey:string,audience:SearchAudience,entryId:string,index:TermIndexer):void {
  db.prepare('DELETE FROM timeline_search_posting WHERE scope_key=? AND audience=? AND entry_id=?').run(scopeKey,audience,entryId);
  const row=db.prepare('SELECT * FROM timeline_entry WHERE scope_key=? AND entry_id=?').get(scopeKey,entryId) as Row|undefined;
  if (row && row.audience === audience) {
    const text=searchableProjection(row);
    if (text !== null) {
      const terms=index(text);
      if (!terms.ok) throw new Error('Index normalization failed');
      const tokens=new Set([...terms.value.bigrams.map(x=>`b:${x}`),...terms.value.words.map(x=>`w:${x}`)]);
      const insert=db.prepare('INSERT OR IGNORE INTO timeline_search_posting VALUES (?, ?, ?, ?, ?)');
      for (const token of tokens) insert.run(scopeKey,audience,token,Number(row.position),entryId);
    }
  }
  db.prepare('DELETE FROM timeline_search_dirty WHERE scope_key=? AND audience=? AND entry_id=?').run(scopeKey,audience,entryId);
}

/** Call after every host entry mutation inside the same commit transaction. */
export function indexEntryInTransaction(db:DatabaseSync,scopeKey:string,entryId:string,index:TermIndexer,key=currentSearchAlgorithmKey()):void {
  assertSearchAlgorithm(db,key);
  const dirty=db.prepare('SELECT audience FROM timeline_search_dirty WHERE scope_key=? AND entry_id=?').all(scopeKey,entryId) as Array<{audience:SearchAudience}>;
  for (const item of dirty) replacePartitionEntry(db,scopeKey,item.audience,entryId,index);
}

/** Process a bounded number of entry rows and atomically publish readiness. */
export function backfillSearchBatchInTransaction(db:DatabaseSync,scopeKey:string,audience:SearchAudience,index:TermIndexer,limit=32,key=currentSearchAlgorithmKey()):{processed:number;ready:boolean} {
  assertSearchAlgorithm(db,key);
  if (!Number.isSafeInteger(limit) || limit<1 || limit>128) throw new TypeError('Invalid backfill batch size');
  ensureSearchPartitionInTransaction(db,scopeKey,audience);
  let state=partition(db,scopeKey,audience)!;
  let processed=0;
  if (!state.ready && Number(state.build_cursor)<Number(state.build_upper)) {
    const rows=db.prepare('SELECT entry_id,position FROM timeline_entry WHERE scope_key=? AND audience=? AND position>? AND position<=? ORDER BY position LIMIT ?')
      .all(scopeKey,audience,state.build_cursor,state.build_upper,limit) as Array<{entry_id:string;position:number}>;
    for (const row of rows) {
      replacePartitionEntry(db,scopeKey,audience,row.entry_id,index);
      db.prepare('UPDATE timeline_search_partition SET build_cursor=? WHERE scope_key=? AND audience=?').run(row.position,scopeKey,audience);
      processed+=1;
    }
    if (rows.length<limit) db.prepare('UPDATE timeline_search_partition SET build_cursor=build_upper WHERE scope_key=? AND audience=?').run(scopeKey,audience);
  }
  if (processed<limit) {
    const pending=db.prepare('SELECT entry_id FROM timeline_search_dirty WHERE scope_key=? AND audience=? ORDER BY position LIMIT ?').all(scopeKey,audience,limit-processed) as Array<{entry_id:string}>;
    for (const row of pending) {replacePartitionEntry(db,scopeKey,audience,row.entry_id,index); processed+=1;}
  }
  state=partition(db,scopeKey,audience)!;
  const dirty=db.prepare('SELECT 1 FROM timeline_search_dirty WHERE scope_key=? AND audience=? LIMIT 1').get(scopeKey,audience);
  if (!state.ready && Number(state.build_cursor)>=Number(state.build_upper) && !dirty) db.prepare('UPDATE timeline_search_partition SET ready=1 WHERE scope_key=? AND audience=?').run(scopeKey,audience);
  return {processed,ready:partition(db,scopeKey,audience)!.ready===1};
}

/** A fence contains only allowed partitions and internal values, never wire. */
function readyAtUpper(db:DatabaseSync,scopeKey:string,audience:SearchAudience,row:Partition|undefined,upper:number):boolean {
  if (!row) return !db.prepare('SELECT 1 FROM timeline_entry WHERE scope_key=? AND audience=? AND position<=? LIMIT 1').get(scopeKey,audience,upper);
  if (row.ready===1) return true;
  return !db.prepare('SELECT 1 FROM timeline_entry WHERE scope_key=? AND audience=? AND position>? AND position<=? LIMIT 1')
    .get(scopeKey,audience,row.build_cursor,Math.min(Number(row.build_upper),upper));
}
export function captureSearchFence(db:DatabaseSync,scopeKey:string,audiences:readonly SearchAudience[],upper:number,key=currentSearchAlgorithmKey()):SearchFence {
  assertSearchAlgorithm(db,key);
  if (!Number.isSafeInteger(upper) || upper<0 || audiences.length===0 || new Set(audiences).size!==audiences.length) throw new TypeError('Invalid search fence');
  const partitions=audiences.map(audience=>{
    const row=partition(db,scopeKey,audience);
    if (!readyAtUpper(db,scopeKey,audience,row,upper) || db.prepare('SELECT 1 FROM timeline_search_dirty WHERE scope_key=? AND audience=? AND position<=? LIMIT 1').get(scopeKey,audience,upper)) throw new Error('Search index unavailable');
    return {audience,mutationGeneration:Number(row?.mutation_generation ?? 0),appendGeneration:Number(row?.append_generation ?? 0)};
  });
  return {scopeKey,upper,algorithmKey:key,partitions};
}

/** Check again inside the publication fence; appends above upper do not reset. */
export function searchFenceCurrent(db:DatabaseSync,fence:SearchFence,key=currentSearchAlgorithmKey()):boolean {
  if (fence.algorithmKey !== key) return false;
  try { assertSearchAlgorithm(db,key); } catch { return false; }
  for (const expected of fence.partitions) {
    const row=partition(db,fence.scopeKey,expected.audience);
    if (!readyAtUpper(db,fence.scopeKey,expected.audience,row,fence.upper) || Number(row?.mutation_generation ?? 0)!==expected.mutationGeneration) return false;
    if (db.prepare('SELECT 1 FROM timeline_search_dirty WHERE scope_key=? AND audience=? AND position<=? LIMIT 1').get(fence.scopeKey,expected.audience,fence.upper)) return false;
    if (db.prepare('SELECT 1 FROM timeline_search_insertion WHERE scope_key=? AND audience=? AND append_generation>? AND position<=? LIMIT 1').get(fence.scopeKey,expected.audience,expected.appendGeneration,fence.upper)) return false;
  }
  return true;
}

/** Select the least-common required token; missing token proves no candidates. */
export function selectiveSearchToken(db:DatabaseSync,scopeKey:string,audience:SearchAudience,terms:SearchTerms):string|null|undefined {
  const tokens=[...new Set([...terms.bigrams.map(x=>`b:${x}`),...terms.words.map(x=>`w:${x}`)])];
  if (!tokens.length) return null; // no safe anchor: caller must use bounded scan
  let best:string|undefined; let bestCount=Number.POSITIVE_INFINITY;
  const query=db.prepare('SELECT document_count FROM timeline_search_token_stats WHERE scope_key=? AND audience=? AND token=?');
  for (const token of tokens) {
    const row=query.get(scopeKey,audience,token) as {document_count:number}|undefined;
    if (!row) return undefined;
    if (Number(row.document_count)<bestCount) {best=token;bestCount=Number(row.document_count);}
  }
  return best;
}

/** Bounded keyset candidate retrieval; exact current projection is checked later. */
export function searchCandidateBatch(db:DatabaseSync,scopeKey:string,audience:SearchAudience,token:string|null,upper:number,before:number,limit=128):readonly {entryId:string;position:number}[] {
  if (!Number.isSafeInteger(limit) || limit<1 || limit>256) throw new TypeError('Invalid candidate limit');
  if (token === null) return db.prepare(`SELECT entry_id AS entryId,position FROM timeline_entry WHERE scope_key=? AND audience=? AND position<=? AND position<? ORDER BY position DESC LIMIT ?`).all(scopeKey,audience,upper,before,limit) as Array<{entryId:string;position:number}>;
  return db.prepare(`SELECT entry_id AS entryId,position FROM timeline_search_posting WHERE scope_key=? AND audience=? AND token=? AND position<=? AND position<? ORDER BY position DESC LIMIT ?`).all(scopeKey,audience,token,upper,before,limit) as Array<{entryId:string;position:number}>;
}

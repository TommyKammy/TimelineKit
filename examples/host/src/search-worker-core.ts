/** Read-side search algorithm, run inside a read-only worker transaction. */
import type { DatabaseSync } from 'node:sqlite';
import type { SearchQuery, SearchMatch, SearchResult } from '../../../packages/core/src/v2/search/index.js';
// @ts-ignore Source-mode Node requires explicit .ts.
import { searchCandidateBatch, searchFenceCurrent, searchableProjection, selectiveSearchToken, type SearchAudience, type SearchFence } from './search-index.ts';

export type SearchWorkerRequest = {scopeKey:string;query:SearchQuery;upper:number;before:number;fence:SearchFence};
export type SearchWorkerHit = SearchResult & {position:number};
export type SearchMatcher = (query:string,text:string)=>{ok:true;value:SearchMatch}|{ok:false};

/** Caller opens a read tx; candidates, projections and fence share one snapshot. */
export function searchWorkerRead(db:DatabaseSync,input:SearchWorkerRequest,match:SearchMatcher):{status:'ok';hits:SearchWorkerHit[]}|{status:'restart'|'unavailable'} {
  if (!searchFenceCurrent(db,input.fence)) return {status:'restart'};
  const streams=input.fence.partitions.map(part=>{
    const token=selectiveSearchToken(db,input.scopeKey,part.audience,input.query);
    return {audience:part.audience,token,before:input.before,buffer:[] as Array<{entryId:string;position:number}>,done:token === undefined};
  });
  const hits:SearchWorkerHit[]=[];
  const select=db.prepare(`SELECT e.entry_id,e.position,e.audience,e.family,e.content_state,e.content_json,e.summary,e.projection_version,
    r.root_id AS parent_id,p.content_state AS parent_state FROM timeline_entry e
    LEFT JOIN timeline_reply r ON r.scope_key=e.scope_key AND r.entry_id=e.entry_id
    LEFT JOIN timeline_entry p ON p.scope_key=r.scope_key AND p.entry_id=r.root_id AND p.audience=e.audience
    WHERE e.scope_key=? AND e.entry_id=? AND e.audience=?`);
  const fill=(stream:{audience:SearchAudience;token:string|null|undefined;before:number;buffer:Array<{entryId:string;position:number}>;done:boolean})=>{
    if (stream.done || stream.buffer.length) return;
    const batch=searchCandidateBatch(db,input.scopeKey,stream.audience,stream.token!,input.upper,stream.before,128);
    stream.buffer.push(...batch);
    if (!batch.length) stream.done=true;
  };
  try {
    while (hits.length<31) {
      for (const stream of streams) fill(stream);
      const available=streams.filter(stream=>stream.buffer.length);
      if (!available.length) break;
      const stream=available.reduce((a,b)=>a.buffer[0]!.position>b.buffer[0]!.position ? a : b);
      const candidate=stream.buffer.shift()!;
      stream.before=candidate.position;
      const row=select.get(input.scopeKey,candidate.entryId,stream.audience) as {entry_id:string;position:number;audience:SearchAudience;family:string;content_state:string;content_json:string|null;summary:string;projection_version:number;parent_id:string|null;parent_state:string|null}|undefined;
      if (!row || row.position!==candidate.position) return {status:'restart'};
      if (row.parent_id && row.parent_state !== 'visible' && row.parent_state !== 'deleted') continue;
      const text=searchableProjection(row);
      if (text === null) continue;
      const result=match(input.query.normalized,text);
      if (!result.ok) return {status:'unavailable'};
      if (result.value.matched && result.value.snippet) hits.push({entryId:row.entry_id,position:Number(row.position),projectionVersion:Number(row.projection_version),...(row.parent_id ? {parentEntryId:row.parent_id} : {}),snippet:result.value.snippet});
    }
    return searchFenceCurrent(db,input.fence) ? {status:'ok',hits} : {status:'restart'};
  } catch { return {status:'unavailable'}; }
}

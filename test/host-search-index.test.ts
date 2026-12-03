import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { matchSearchText, normalizeSearchQuery, searchIndexTerms } from '../packages/core/src/v2/search/index.js';
import { backfillSearchBatchInTransaction, beginSearchRebuildInTransaction, captureSearchFence, indexEntryInTransaction, initializeSearchAlgorithmInTransaction, purgeSearchRebuildBatchInTransaction, searchCandidateBatch, searchFenceCurrent, searchableProjection, selectiveSearchToken } from '../examples/host/src/search-index.js';
import { searchWorkerRead } from '../examples/host/src/search-worker-core.js';

function setup() {
  const db=new DatabaseSync(':memory:');
  for (const path of ['schema.sql','migrations/002-t3-host.sql','migrations/003-v02-m1.sql','migrations/004-v02-rich.sql','migrations/005-v02-attachments.sql','migrations/006-v02-mentions.sql','migrations/007-v02-edits.sql','migrations/008-v02-sync.sql']) db.exec(readFileSync(new URL(`../examples/host/${path}`,import.meta.url),'utf8'));
  db.exec("INSERT INTO timeline_scope VALUES ('scope','tenant','ticket','1',3,'t','t')");
  const insert=(id:string,position:number,audience:'participants'|'internal',text:string)=>db.prepare(`INSERT INTO timeline_entry VALUES ('scope',?,?,1,'comment','comment.created','2026-12-03T00:00:00.000Z',NULL,?,'{"kind":"user","id":"a","label":"A"}',NULL,'summary','{"name":"host"}','visible',?,1,'t','t')`).run(id,position,audience,JSON.stringify({kind:'comment',body:{format:'plain',text}}));
  insert('old',1,'participants','購買申請 approval');
  insert('hidden',2,'internal','SECRET 承認');
  db.exec(readFileSync(new URL('../examples/host/migrations/009-v02-search.sql',import.meta.url),'utf8'));
  db.exec(readFileSync(new URL('../examples/host/migrations/010-v02-conversation.sql',import.meta.url),'utf8'));
  const tx=<T>(fn:()=>T):T=>{db.exec('BEGIN IMMEDIATE');try{const value=fn();db.exec('COMMIT');return value;}catch(error){db.exec('ROLLBACK');throw error;}};
  tx(()=>initializeSearchAlgorithmInTransaction(db));
  const fill=(audience:'participants'|'internal')=>{while(!tx(()=>backfillSearchBatchInTransaction(db,'scope',audience,searchIndexTerms,1)).ready) { /* bounded batches */ }};
  return {db,insert,tx,fill};
}

describe('M6 index maintenance',()=>{
  it('resumes an interrupted algorithm rebuild after reopening the database',()=>{
    const dir=mkdtempSync(join(tmpdir(),'timeline-search-rebuild-'));
    const path=join(dir,'host.sqlite');
    let db=new DatabaseSync(path);
    const tx=<T>(fn:()=>T):T=>{db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}};
    try {
      for (const file of ['schema.sql','migrations/002-t3-host.sql','migrations/003-v02-m1.sql','migrations/004-v02-rich.sql','migrations/005-v02-attachments.sql','migrations/006-v02-mentions.sql','migrations/007-v02-edits.sql','migrations/008-v02-sync.sql','migrations/009-v02-search.sql','migrations/010-v02-conversation.sql']) db.exec(readFileSync(new URL(`../examples/host/${file}`,import.meta.url),'utf8'));
      db.exec("INSERT INTO timeline_scope VALUES ('scope','tenant','ticket','1',1,'t','t')");
      db.prepare(`INSERT INTO timeline_entry VALUES ('scope','entry',1,1,'comment','comment.created','2026-12-03T00:00:00.000Z',NULL,'participants','{"kind":"user","id":"a","label":"A"}',NULL,'summary','{"name":"host"}','visible',?,1,'t','t')`).run(JSON.stringify({kind:'comment',body:{format:'plain',text:'購買申請 approval'}}));
      tx(()=>initializeSearchAlgorithmInTransaction(db,'algorithm-A'));
      while(!tx(()=>backfillSearchBatchInTransaction(db,'scope','participants',searchIndexTerms,1,'algorithm-A')).ready) { /* bounded */ }
      tx(()=>beginSearchRebuildInTransaction(db,'algorithm-B'));
      expect(tx(()=>purgeSearchRebuildBatchInTransaction(db,'algorithm-B',1))).toBe(false);
      db.close(); db=new DatabaseSync(path);
      expect(()=>captureSearchFence(db,'scope',['participants'],1,'algorithm-B')).toThrow();
      while(!tx(()=>purgeSearchRebuildBatchInTransaction(db,'algorithm-B',1))) { /* resume */ }
      while(!tx(()=>backfillSearchBatchInTransaction(db,'scope','participants',searchIndexTerms,1,'algorithm-B')).ready) { /* resume */ }
      expect(captureSearchFence(db,'scope',['participants'],1,'algorithm-B').algorithmKey).toBe('algorithm-B');
      expect(()=>captureSearchFence(db,'scope',['participants'],1,'algorithm-A')).toThrow();
    } finally {db.close();rmSync(dir,{recursive:true,force:true});}
  });
  it('scans current authorized projections and exact-checks a selective posting',()=>{
    const {db,tx,fill}=setup();
    try {
      fill('participants');
      const fence=captureSearchFence(db,'scope',['participants'],3);
      const query=normalizeSearchQuery('購買申請 approval');
      if (!query.ok) throw new Error('query fixture invalid');
      const result=tx(()=>searchWorkerRead(db,{scopeKey:'scope',query:query.value,upper:3,before:4,fence},matchSearchText));
      expect(result).toMatchObject({status:'ok',hits:[{entryId:'old',position:1}]});
      expect(JSON.stringify(result)).not.toContain('SECRET');
    } finally {db.close();}
  });
  it('backfills in bounded steps, detects concurrent dirty changes, and never indexes hidden values',()=>{
    const {db,tx,fill}=setup();
    try {
      expect(()=>captureSearchFence(db,'scope',['participants'],3)).toThrow();
      tx(()=>backfillSearchBatchInTransaction(db,'scope','participants',searchIndexTerms,1));
      db.prepare("UPDATE timeline_entry SET content_json=? WHERE entry_id='old'").run(JSON.stringify({kind:'comment',body:{format:'plain',text:'承認'}}));
      expect(()=>captureSearchFence(db,'scope',['participants'],3)).toThrow();
      fill('participants');
      const token=selectiveSearchToken(db,'scope','participants',{bigrams:['承認'],words:[]});
      expect(token).toBe('b:承認');
      expect(searchCandidateBatch(db,'scope','participants',token!,3,4)).toEqual([{entryId:'old',position:1}]);
      expect(JSON.stringify(db.prepare("SELECT token FROM timeline_search_posting WHERE audience='participants'").all())).not.toContain('SECRET');
      expect(searchableProjection({family:'change',content_state:'visible',summary:'s',content_json:JSON.stringify({kind:'change',changes:[{label:'Status',before:{state:'redacted',value:'hidden'},after:{state:'value',value:'open'}}]})})).toBe('s\nStatus\nopen');
      expect(searchableProjection({family:'comment',content_state:'deleted',summary:'hidden',content_json:null})).toBeNull();
    } finally {db.close();}
  });
  it('keeps fixed-upper cursors stable for later appends and fences old-position insertions',()=>{
    const {db,insert,tx,fill}=setup();
    try {
      fill('participants');
      const fence=captureSearchFence(db,'scope',['participants'],3);
      insert('later',4,'participants','later');
      expect(searchFenceCurrent(db,fence)).toBe(true);
      tx(()=>indexEntryInTransaction(db,'scope','later',searchIndexTerms));
      expect(searchFenceCurrent(db,fence)).toBe(true);
      insert('hidden-later',5,'internal','hidden');
      expect(searchFenceCurrent(db,fence)).toBe(true);
      insert('historical',3,'participants','old position');
      expect(searchFenceCurrent(db,fence)).toBe(false);
      tx(()=>indexEntryInTransaction(db,'scope','historical',searchIndexTerms));
      expect(searchFenceCurrent(db,fence)).toBe(false);
      const plan=JSON.stringify(db.prepare('EXPLAIN QUERY PLAN SELECT 1 FROM timeline_search_insertion WHERE scope_key=? AND audience=? AND append_generation>? AND position<=? LIMIT 1').all('scope','participants',0,3));
      expect(plan).toContain('timeline_search_insert_generation');
      expect(()=>db.prepare("UPDATE timeline_entry SET entry_id='moved' WHERE entry_id='old'").run()).toThrow();
    } finally {db.close();}
  });
  it('fences normalizer mismatch and resumes a bounded explicit rebuild',()=>{
    const {db,tx,fill}=setup();
    try {
      fill('participants');
      const old=captureSearchFence(db,'scope',['participants'],3);
      expect(()=>captureSearchFence(db,'scope',['participants'],3,'other-runtime')).toThrow();
      tx(()=>beginSearchRebuildInTransaction(db,'other-runtime'));
      expect(searchFenceCurrent(db,old)).toBe(false);
      expect(()=>tx(()=>backfillSearchBatchInTransaction(db,'scope','participants',searchIndexTerms,1))).toThrow();
      while(!tx(()=>purgeSearchRebuildBatchInTransaction(db,'other-runtime',1))) { /* restartable */ }
      while(!tx(()=>backfillSearchBatchInTransaction(db,'scope','participants',searchIndexTerms,1,'other-runtime')).ready) { /* restartable */ }
      expect(captureSearchFence(db,'scope',['participants'],3,'other-runtime').algorithmKey).toBe('other-runtime');
      expect(()=>captureSearchFence(db,'scope',['participants'],3)).toThrow();
    } finally {db.close();}
  });
});

/** Explicit operator utility: bounded, restartable search index maintenance. */
import { DatabaseSync } from 'node:sqlite';
import { statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
// @ts-ignore Source-mode Node requires explicit .ts.
import { backfillSearchBatchInTransaction, beginSearchRebuildInTransaction, currentSearchAlgorithmKey, initializeSearchAlgorithmInTransaction, purgeSearchRebuildBatchInTransaction } from './search-index.ts';

/** Call only for a local file database after configuring operator coordination. */
export async function maintainSearchIndex(path:string,options:{rebuild?:boolean;batchSize?:number}={}):Promise<{batches:number}> {
  if (!path || path === ':memory:') throw new TypeError('A persistent database path is required');
  if (!statSync(path).isFile()) throw new TypeError('An existing database file is required');
  const batch=options.batchSize ?? 128;
  if (!Number.isSafeInteger(batch) || batch<1 || batch>128) throw new TypeError('Invalid maintenance batch size');
  const core=await import('../../../packages/core/dist/v2/search/index.js');
  const db=new DatabaseSync(path);
  const tx=<T>(fn:()=>T):T=>{db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}};
  let batches=0;
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
    const version=db.prepare('PRAGMA user_version').get() as {user_version:number};
    if (version.user_version < 9) throw new Error('Search migration must be applied before maintenance');
    const key=currentSearchAlgorithmKey();
    const meta=db.prepare('SELECT algorithm_key,phase FROM timeline_search_meta WHERE singleton=1').get() as {algorithm_key:string;phase:string}|undefined;
    if (options.rebuild && !(meta?.algorithm_key === key && meta.phase === 'purging')) tx(()=>beginSearchRebuildInTransaction(db,key));
    else if (!meta) tx(()=>initializeSearchAlgorithmInTransaction(db,key));
    else if (meta.algorithm_key !== key) throw new Error('Search algorithm differs; run with --rebuild during coordinated maintenance');
    let current=db.prepare('SELECT phase FROM timeline_search_meta WHERE singleton=1').get() as {phase:string};
    while (current.phase === 'purging') {
      tx(()=>purgeSearchRebuildBatchInTransaction(db,key,500));
      batches+=1;
      await new Promise<void>(resolve=>setImmediate(resolve));
      current=db.prepare('SELECT phase FROM timeline_search_meta WHERE singleton=1').get() as {phase:string};
    }
    while (true) {
      const partition=db.prepare(`SELECT p.scope_key,p.audience FROM timeline_search_partition p
        WHERE p.ready=0 OR EXISTS (SELECT 1 FROM timeline_search_dirty d WHERE d.scope_key=p.scope_key AND d.audience=p.audience)
        ORDER BY p.scope_key,p.audience LIMIT 1`).get() as {scope_key:string;audience:'participants'|'internal'}|undefined;
      if (!partition) break;
      tx(()=>backfillSearchBatchInTransaction(db,partition.scope_key,partition.audience,core.searchIndexTerms,batch,key));
      batches+=1;
      await new Promise<void>(resolve=>setImmediate(resolve));
    }
    return {batches};
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , path, flag]=process.argv;
  if (!path || (flag !== undefined && flag !== '--rebuild')) {
    process.stderr.write('Usage: node search-maintenance.ts DATABASE [--rebuild]\n');
    process.exitCode=2;
  } else {
    maintainSearchIndex(path,{rebuild:flag === '--rebuild'}).then(
      result=>process.stdout.write(`Search maintenance completed in ${result.batches} bounded batches.\n`),
      ()=>{process.stderr.write('Search maintenance failed; the index remains gated.\n');process.exitCode=1;},
    );
  }
}

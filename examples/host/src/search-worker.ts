/** Short-lived, read-only child. Never logs query, snippets, or paths. */
import { DatabaseSync } from 'node:sqlite';
// @ts-ignore Node's TypeScript source mode requires explicit .ts.
import { searchWorkerRead, type SearchWorkerRequest } from './search-worker-core.ts';

process.once('message', async (message:unknown) => {
  let db:DatabaseSync|undefined;
  try {
    const input=message as {databasePath:string;request:SearchWorkerRequest};
    if (!input || typeof input.databasePath !== 'string' || !input.request) throw new Error('Invalid worker request');
    const core=await import('../../../packages/core/dist/v2/search/index.js');
    db=new DatabaseSync(input.databasePath,{readOnly:true});
    db.exec('PRAGMA busy_timeout=0; PRAGMA query_only=ON; BEGIN;');
    const result=searchWorkerRead(db,input.request,core.matchSearchText);
    db.exec('COMMIT;');
    process.send?.(result,()=>process.exit(0));
  } catch {
    process.send?.({status:'unavailable'},()=>process.exit(1));
  } finally {
    try {db?.close();} catch { /* process exits */ }
  }
});

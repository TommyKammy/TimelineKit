/** Killable read worker; keep admission slots until `drained` resolves. */
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// @ts-ignore Source-mode Node requires explicit .ts.
import type { SearchWorkerHit, SearchWorkerRequest } from './search-worker-core.ts';

export type SearchWorkerReply = {status:'ok';hits:SearchWorkerHit[]}|{status:'restart'|'unavailable'|'timeout'|'aborted'};
export function startSearchWorker(databasePath:string,request:SearchWorkerRequest,options:{signal?:AbortSignal;timeoutMs?:number;workerPath?:string}={}):{result:Promise<SearchWorkerReply>;drained:Promise<void>} {
  const timeout=options.timeoutMs ?? 1000;
  if (!Number.isSafeInteger(timeout) || timeout<1 || timeout>10000) throw new TypeError('Invalid search timeout');
  let finishResult!:(reply:SearchWorkerReply)=>void;
  let finishDrain!:()=>void;
  const result=new Promise<SearchWorkerReply>(resolve=>{finishResult=resolve;});
  const drained=new Promise<void>(resolve=>{finishDrain=resolve;});
  if (databasePath === ':memory:' || options.signal?.aborted) {
    finishResult({status:options.signal?.aborted ? 'aborted' : 'unavailable'}); finishDrain(); return {result,drained};
  }
  let child:ChildProcess;
  try { child=fork(options.workerPath ?? fileURLToPath(new URL('./search-worker.ts',import.meta.url)),[],{stdio:['ignore','ignore','ignore','ipc'],execArgv:[]}); }
  catch { finishResult({status:'unavailable'}); finishDrain(); return {result,drained}; }
  let settled=false;
  let timer:ReturnType<typeof setTimeout>|undefined;
  const finish=(reply:SearchWorkerReply)=>{
    if (settled) return;
    settled=true;
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener('abort',abort);
    child.removeAllListeners('message');
    try { child.kill('SIGKILL'); } catch { /* exit/close still drains */ }
    finishResult(reply);
  };
  const abort=()=>finish({status:'aborted'});
  child.once('exit',()=>{finish({status:'unavailable'});finishDrain();});
  child.once('error',()=>{finish({status:'unavailable'}); if (!child.pid) finishDrain();});
  child.on('message',(value:unknown)=>{
    if (!value || typeof value !== 'object') return finish({status:'unavailable'});
    const reply=value as {status?:unknown;hits?:unknown};
    if (reply.status === 'restart' || reply.status === 'unavailable') return finish({status:reply.status});
    if (reply.status === 'ok' && Array.isArray(reply.hits) && reply.hits.length<=31) return finish(value as SearchWorkerReply);
    return finish({status:'unavailable'});
  });
  timer=setTimeout(()=>finish({status:'timeout'}),timeout);
  timer.unref();
  options.signal?.addEventListener('abort',abort,{once:true});
  if (options.signal?.aborted) abort();
  else try { child.send({databasePath,request},error=>{if(error) finish({status:'unavailable'});}); } catch {finish({status:'unavailable'});}
  return {result,drained};
}

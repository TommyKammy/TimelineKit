import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { startSearchWorker } from '../examples/host/src/search-worker-client.js';
import type { SearchWorkerRequest } from '../examples/host/src/search-worker-core.js';

const input={} as SearchWorkerRequest;
describe('killable search child',()=>{
  it('aborts a worker, ignores a late response and drains its process',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'timeline-worker-'));
    const ready=join(dir,'pid');
    const child=join(dir,'slow.cjs');
    writeFileSync(child,`require('node:fs').writeFileSync(${JSON.stringify(ready)},String(process.pid)); process.on('message',()=>setTimeout(()=>process.send({status:'ok',hits:[]}),500));`);
    const controller=new AbortController();
    try {
      const task=startSearchWorker('unused',input,{signal:controller.signal,timeoutMs:3000,workerPath:child});
      for(let i=0;i<100 && !existsSync(ready);i+=1) await new Promise(resolve=>setTimeout(resolve,10));
      expect(existsSync(ready)).toBe(true);
      const pid=Number(readFileSync(ready,'utf8'));
      controller.abort();
      expect(await task.result).toEqual({status:'aborted'});
      await task.drained;
      expect(()=>process.kill(pid,0)).toThrow();
      await new Promise(resolve=>setTimeout(resolve,550));
      expect(await task.result).toEqual({status:'aborted'});
    } finally {rmSync(dir,{recursive:true,force:true});}
  });
  it('returns unavailable for an in-memory database',async()=>{
    const task=startSearchWorker(':memory:',input);
    expect(await task.result).toEqual({status:'unavailable'});
    await task.drained;
  });
  it('kills and drains a child that exceeds its deadline',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'timeline-timeout-'));
    const child=join(dir,'hang.cjs');
    writeFileSync(child,"process.on('message',()=>{}); setInterval(()=>{},1000);");
    try {
      const task=startSearchWorker('unused',input,{timeoutMs:50,workerPath:child});
      expect(await task.result).toEqual({status:'timeout'});
      await task.drained;
    } finally {rmSync(dir,{recursive:true,force:true});}
  });
});

/** POSIX private attachment blobs; opened keys can never be relinked. */
import { close, constants, fsync, openSync, readFile, realpathSync, unlink, writeFile } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { PrivateBlobStorage } from './attachment-storage.js';

export function createPrivateFileStorage(directory:string): PrivateBlobStorage {
  const root = realpathSync(directory);
  const closeAsync=promisify(close);
  const syncAsync=promisify(fsync);
  const writeAsync=promisify(writeFile);
  const readAsync=promisify(readFile);
  const unlinkAsync=promisify(unlink);
  function path(key:string):string {
    if (!/^blob_[A-Za-z0-9_-]{43}$/.test(key)) throw new TypeError('invalid private key');
    return join(root,key);
  }
  async function syncDirectory():Promise<void> {
    const fd=openSync(root,constants.O_RDONLY);
    try { await syncAsync(fd); } finally { await closeAsync(fd); }
  }
  return {
    acquire(key) {
      const fd=openSync(path(key),constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
      let closed=false;
      return {
        async writeAndSync(bytes) {
          if (closed) throw new Error('writer is closed');
          await writeAsync(fd,bytes);
          await syncAsync(fd);
          await syncDirectory();
        },
        async close() { if (!closed) { closed=true; await closeAsync(fd); } },
      };
    },
    async read(key) {
      const fd=openSync(path(key),constants.O_RDONLY|constants.O_NOFOLLOW);
      try { return new Uint8Array(await readAsync(fd)); } finally { await closeAsync(fd); }
    },
    async delete(key) {
      try { await unlinkAsync(path(key)); await syncDirectory(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    },
  };
}

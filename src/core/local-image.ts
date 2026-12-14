import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { logMediaMime } from './log-media.ts';
import type { LogMediaBytes } from './log-media.ts';

const HASH = /^[a-f0-9]{64}$/;
const MAX_BYTES = 8 * 1024 * 1024;
const digest = (body: Buffer | string) => createHash('sha256').update(body).digest('hex');

// Bounded, lazy content index. No URLs/metadata files are read and no files are written.
// The descriptor and each ancestor are checked; symlink/hardlink sources fail closed.
export function createGalleryLocalLoader(cacheDirectory=resolve(process.cwd(),'cache')) {
  const root=resolve(cacheDirectory);
  let indexedAt=0;
  let pending: Promise<void> | undefined;
  const index=new Map<string,string>();
  const signatures=new Map<string,{signature:string;hash:string}>();
  async function readImage(path: string): Promise<LogMediaBytes|null> {
    try {
      if (!path.startsWith(root+sep) || await realpath(root)!==root || await realpath(path)!==path) return null;
      const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      try {
        const info=await file.stat();
        if (!info.isFile() || info.nlink!==1 || info.size<12 || info.size>MAX_BYTES || await realpath('/proc/self/fd/'+file.fd)!==path) return null;
        const body=Buffer.alloc(info.size+1); let n=0;
        while(n<body.length) {const result=await file.read(body,n,body.length-n,null);if(!result.bytesRead)break;n+=result.bytesRead;}
        if(n!==info.size)return null;
        const bytes=body.subarray(0,n),mime=logMediaMime(bytes);
        return mime ? {body:bytes,mime} : null;
      } finally {await file.close();}
    } catch {return null;}
  }
  async function scan() {
    index.clear();
    const seen=new Set<string>();
    let visited=0,bytes=0;const started=Date.now();
    try {
      if(await realpath(root)!==root)return;
      for(const dir of [root,join(root,'log-media')]) {
        try {
          if(await realpath(dir)!==dir || !(await lstat(dir)).isDirectory())continue;
          const directory=await opendir(dir);
          for await(const item of directory) {
            if(++visited>8192 || Date.now()-started>3000)break;
            if(!item.isFile() || !(dir===root ? /\.(?:png|jpe?g|webp|gif)$/i : /^[a-f0-9]{64}\.bin$/).test(item.name))continue;
            const path=join(dir,item.name);seen.add(path);
            const info=await lstat(path);
            if(info.nlink!==1 || info.size>MAX_BYTES || info.size<12)continue;
            const signature=[info.dev,info.ino,info.size,info.mtimeMs,info.ctimeMs].join(':');
            let cached=signatures.get(path);
            if(cached?.signature!==signature) {
              bytes+=info.size;if(bytes>256*1024*1024 || Date.now()-started>3000)break;
              const result=await readImage(path);if(!result)continue;
              cached={signature,hash:digest(result.body)};signatures.set(path,cached);
            }
            index.set(cached.hash,path);
          }
        } catch { /* absent cache is normal */ }
      }
    } finally {for(const path of signatures.keys())if(!seen.has(path))signatures.delete(path);indexedAt=Date.now();}
  }
  return async (hash:string):Promise<LogMediaBytes|null>=>{
    if(!HASH.test(hash))return null;
    if(!indexedAt || Date.now()-indexedAt>60000) {pending ??= scan().finally(()=>{pending=undefined;});await pending;}
    const path=index.get(hash);if(!path)return null;
    const result=await readImage(path);
    return result && digest(result.body)===hash ? result : null;
  };
}

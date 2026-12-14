// File-backed isolated DB + fake download/model. No production writes, network or QQ.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, existsSync, unlinkSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createCanvas } from '@napi-rs/canvas';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/core/db.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { describeImages } from '../src/modules/llm.ts';
import { createVisionMediaStore } from '../src/core/vision-media.ts';
import { configureGalleryMedia, prepareGalleryMedia, galleryReady } from '../src/core/gallery-media.ts';
import { registerImage,saveDescription } from '../src/modules/imagebook.ts';
import { createServer } from 'node:http';
import { handleVisionGallery,listVisionGallery } from '../src/server/vision-gallery.ts';
const root=mkdtempSync(join(tmpdir(),'vision-persistence-'));
const db=openDb(root),store=createVisionMediaStore(join(root,'vision-media'));
// Configure once before successful recognition starts asynchronous preparation.
// All storage belongs to this temporary fixture; no cache scanning is allowed.
configureGalleryMedia(db,{originalStore:store,thumbnailStore:createVisionMediaStore(join(root,'gallery-thumbnails')),localLoader:null});
const canvas=createCanvas(2,2);const ctx=canvas.getContext('2d');ctx.fillStyle='red';ctx.fillRect(0,0,2,2);const red=canvas.toBuffer('image/png');ctx.fillStyle='blue';ctx.fillRect(0,0,2,2);const blue=canvas.toBuffer('image/png');
const sha=(body:Buffer)=>createHash('sha256').update(body).digest('hex');
const cfg=structuredClone(DEFAULT_CONFIG);
cfg.bot.globalAutoReply = true;cfg.vision.enabled=true;cfg.vision.useSeparateApi = true; cfg.vision.baseUrl='https://vision.invalid/v1';cfg.vision.apiKey='FAKE';cfg.vision.model='fixture';
const original=globalThis.fetch;let downloads=0,calls=0,count=0;let mode='success',color=red;
async function check(name:string,fn:()=>Promise<unknown>|unknown){await fn();console.log('ok '+(++count)+' - '+name);}
globalThis.fetch=async input=>{
 const url=String(input);if(url.startsWith('https://images.invalid/')){downloads++;return new Response(new Uint8Array(color));}
 assert(url.startsWith('https://vision.invalid/'));calls++;
 return new Response(JSON.stringify({choices:[{message:{content:mode==='failure'?'抱歉，我无法读取这张图片':'画面中央是一个红色方块，背景纯色，无可见文字。'},finish_reason:'stop'}]}));
};
try {
 const r=await describeImages(cfg,['https://images.invalid/A'],{db});
 await check('new successful recognition archives exact bytes next to real database',()=>{assert.equal(r[0]!.ok,true);assert.equal(r[0]!.cacheHit,false);assert(store.read(sha(red))!.body.equals(red));assert.equal(calls,1);});
 await check('archive survives a fresh store instance and no log cache exists',()=>{assert(!existsSync(join(root,'log-media')));assert(createVisionMediaStore(join(root,'vision-media')).read(sha(red))!.body.equals(red));});
 await check('reupload same bytes under a new URL reuses description without model call',async()=>{const before=calls;const next=await describeImages(cfg,['https://images.invalid/B'],{db});assert.equal(next[0]!.cacheHit,true);assert.equal(next[0]!.text,r[0]!.text);assert.equal(calls,before);assert.equal(downloads,2);assert.equal(readdirSync(join(root,'vision-media')).filter(n=>n.endsWith('.bin')).length,1);});
 await check('cache hit repairs a missing original without a vision request',async()=>{const path=join(root,'vision-media',sha(red)+'.bin');assert(path.startsWith(root+'/vision-media/'));unlinkSync(path);assert.equal(store.read(sha(red)),null);const before=calls;const next=await describeImages(cfg,['https://images.invalid/C'],{db});assert(next[0]!.cacheHit);assert.equal(calls,before);assert(store.read(sha(red)));});
 await check('same source URL returning different bytes never reuses old image description',async()=>{color=blue;const before=calls;const next=await describeImages(cfg,['https://images.invalid/A'],{db});assert.equal(next[0]!.cacheHit,false);assert.equal(calls,before+1);assert(store.read(sha(blue)));color=red;});
 await check('old description from another scope cannot impersonate current detailed version',async()=>{const changed=structuredClone(cfg);changed.vision.model='new-fixture-model';const before=calls;const a=await describeImages(changed,['https://images.invalid/A'],{db});const b=await describeImages(changed,['https://images.invalid/A'],{db});assert.equal(a[0]!.cacheHit,false);assert.equal(b[0]!.cacheHit,true);assert.equal(calls,before+1);});
 await check('drawing question scopes stay separate and exact repeat reuses successful answer',async()=>{const ctx={sessionKey:'g:12345',messageId:'111',imageIndex:1,question:'画了几个？',originalRequest:'画两个方块'};const before=calls;const a=await describeImages(cfg,['https://images.invalid/A'],{db,drawingContexts:[ctx]});const b=await describeImages(cfg,['https://images.invalid/A'],{db,drawingContexts:[ctx]});const c=await describeImages(cfg,['https://images.invalid/A'],{db,drawingContexts:[{...ctx,question:'颜色是什么？'}]});assert(!a[0]!.cacheHit);assert(b[0]!.cacheHit);assert(!c[0]!.cacheHit);assert.equal(calls,before+2);});
 await check('failed forced recognition cannot archive new unsuccessful bytes',async()=>{const failRoot=join(root,'failure');mkdirSync(failRoot);const failDb=openDb(failRoot);mode='failure';const next=await describeImages(cfg,['https://images.invalid/failure'],{db:failDb});assert(!next[0]!.ok);assert(!existsSync(join(failRoot,'vision-media')));failDb.close();mode='success';});
 await check('storage failure never causes another model request or marks valid description failed',async()=>{const badRoot=join(root,'bad-storage');mkdirSync(badRoot);writeFileSync(join(badRoot,'vision-media'),'not a directory');const badDb=openDb(badRoot);const before=calls;const a=await describeImages(cfg,['https://images.invalid/new'],{db:badDb});const b=await describeImages(cfg,['https://images.invalid/new'],{db:badDb});assert(a[0]!.ok);assert(b[0]!.cacheHit);assert.equal(calls,before+1);badDb.close();});
 await check('gallery description links remain display-only, not a substitute for content-scope cache',async()=>{const memory=new DatabaseSync(':memory:');memory.close();const before=calls;const a=await describeImages(cfg,['https://images.invalid/A'],{db});assert(a[0]!.cacheHit);assert.equal(calls,before);registerImage(db,{url:'https://images.invalid/A',msgId:'123',sessionKey:'g:12345',senderId:'23456'});saveDescription(db,(await import('../src/modules/imagebook.ts')).fingerprintOf('https://images.invalid/A'),a[0]!.text);});
 await check('gallery serves prepared custom database archive without remote and status reads trigger no download',async()=>{
   assert(await prepareGalleryMedia(db,sha(red),red),'background preparation must finish before HTTP gallery reads');
   assert(galleryReady(db,sha(red)));
   const beforeDownloads=downloads,beforeCalls=calls;
   const server=createServer((req,res)=>{void handleVisionGallery(req,res,new URL(req.url!,'http://localhost'),db).catch(()=>{res.statusCode=500;res.end();});});
   await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const port=(server.address() as {port:number}).port;
   try {
     const projection=listVisionGallery(db,new URLSearchParams());assert.equal(projection.total,1);
     const item=projection.items[0]!;assert(item.imageUrl);assert(item.thumbnailUrl);
     const response=await original('http://127.0.0.1:'+port+item.imageUrl);assert.equal(response.status,200);assert(Buffer.from(await response.arrayBuffer()).equals(red));
     const thumbnail=await original('http://127.0.0.1:'+port+item.thumbnailUrl);assert.equal(thumbnail.status,200);assert.equal(thumbnail.headers.get('content-type'),'image/png');assert(Buffer.from(await thumbnail.arrayBuffer()).length>0);
     const status=await original('http://127.0.0.1:'+port+item.imageUrl+'?status=1');assert.equal(status.status,200);
     db.prepare('DELETE FROM images').run();
     const removed=await original('http://127.0.0.1:'+port+item.imageUrl);assert.equal(removed.status,404);
     assert.equal((await original('http://127.0.0.1:'+port+item.thumbnailUrl)).status,404);
     assert.equal(downloads,beforeDownloads,'HTTP list/media/status must never redownload originals');assert.equal(calls,beforeCalls,'HTTP must never invoke vision');
     assert(store.read(sha(red)), 'archive remains private and retained after records are removed');
   } finally {server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));}
 });
 console.log('vision-persistence '+count+'/'+count+' passed; '+calls+' mock vision, '+downloads+' mock downloads; fixtures '+root);
} finally {globalThis.fetch=original;db.close();}

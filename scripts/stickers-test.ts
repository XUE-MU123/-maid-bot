// Offline only: temporary databases and host-injected memory media, no production config/DB/QQ/AI.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createCanvas } from '@napi-rs/canvas';
import { createServer, request } from 'node:http';
import { openDb, migrate } from '../src/core/db.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { describeImages } from '../src/modules/llm.ts';
import { configureGalleryMedia, galleryReady, prepareGalleryMedia } from '../src/core/gallery-media.ts';
import { clearAllImageCaches } from '../src/modules/imagebook.ts';
import { STICKER_EMOTIONS, getStickerConfig, setStickerConfig, getStickerAsset, getStickerAssets, initStickers,
  importSticker, listStickerCandidates, listStickers, readStickerBytes, syncStickerDescription, syncExistingStickers,
  updateStickerAssets, validateStickerUpdate } from '../src/modules/stickers.ts';
import { handleStickers } from '../src/server/stickers-panel.ts';
import { listVisionGallery, resolveVisionGalleryAsset, handleVisionGallery } from '../src/server/vision-gallery.ts';
const root=mkdtempSync(join(tmpdir(),'stickers-test-')), db=openDb(root);
const store=()=>({values:new Map<string,Buffer>(),reads:0,saves:0,
  save(hash:string,body:Buffer){this.saves++;this.values.set(hash,Buffer.from(body));return true;},
  read(hash:string){this.reads++;const body=this.values.get(hash);return body ? {body:Buffer.from(body),mime:'image/png'} : null;}});
const original=store(),thumbnail=store();configureGalleryMedia(db,{originalStore:original,thumbnailStore:thumbnail,localLoader:null});
const png=(color='#ff0000')=>{const canvas=createCanvas(16,12);const ctx=canvas.getContext('2d');ctx.fillStyle=color;ctx.fillRect(0,0,16,12);return canvas.toBuffer('image/png');};
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const bytes=png(),hash=sha(bytes),desc='简述：猫咪开心挥爪\n分类：表情包\n情绪标签：开心、调侃\n1. 大概内容：猫咪。\n2. 图片类型：表情包';
let cases=0,networks=0;
const savedFetch=globalThis.fetch;globalThis.fetch=async()=>{networks++;throw new Error('No external network allowed');};
async function check(name:string,fn:()=>unknown|Promise<unknown>){await fn();console.log('ok '+(++cases)+' - '+name);}
const gallery=()=>listVisionGallery(db,new URLSearchParams());
function success(fp:string,h:string,description=desc,session='g:99999') {
  db.prepare(`INSERT INTO images(fingerprint,file_name,session_key,desc,desc_at,first_seen,last_seen) VALUES(?,?,?, ?,100,100,100)`).run(fp,fp+'.png',session,description);
  db.prepare('INSERT INTO vision_sources VALUES(?,?,?)').run(fp,fp,h);
  db.prepare('INSERT INTO vision_descriptions VALUES(?,?,?,100)').run(h,fp,description);
}
async function http(port:number,path:string,data?:unknown) {
  return new Promise<{status:number;body:Buffer;data:any}>((done,reject)=>{
    const req=request({host:'127.0.0.1',port,path,method:data===undefined?'GET':'POST',headers:{'content-type':'application/json'}},res=>{
      const chunks:Buffer[]=[];res.on('data',b=>chunks.push(b));res.on('end',()=>{const body=Buffer.concat(chunks);let data;try{data=JSON.parse(body.toString());}catch{}done({status:res.statusCode!,body,data});});
    });req.on('error',reject);req.end(data===undefined?undefined:JSON.stringify(data));
  });
}
try {
  await check('read paths leave empty fixture side tables absent',async()=>{
    const empty=new DatabaseSync(':memory:');assert.deepEqual(getStickerConfig(empty),{selectionMode:'search',enabled:true,probability:20,collectReplyProbability:0,cooldownSeconds:180,hourlyLimit:6,repeatSeconds:1800,maxPerReply:1,ordinaryEnabled:true,proactiveEnabled:false});
    assert.deepEqual(listStickerCandidates(empty),[]);assert.equal(await readStickerBytes(empty,hash),null);assert.equal(listStickers(empty,new URLSearchParams()).total,0);
    assert.equal(empty.prepare("SELECT 1 FROM sqlite_master WHERE name='sticker_assets'").get(),undefined);empty.close();
  });
  await check('successful vision hook syncs fresh and cacheHit without changing old scope',async()=>{
    const fixture=new DatabaseSync(':memory:');migrate(fixture);
    const config=structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;config.vision.enabled=true;config.vision.useSeparateApi = true; config.vision.baseUrl='https://vision.invalid/v1';config.vision.apiKey='offline';config.vision.model='test';
    let calls=0;const forbidden=globalThis.fetch;
    globalThis.fetch=async()=>{calls++;return new Response(JSON.stringify({choices:[{message:{content:desc},finish_reason:'stop'}]}));};
    try {
      const url='data:image/png;base64,'+bytes.toString('base64');const [fresh]=await describeImages(config,[url],{db:fixture});
      assert(fresh.ok && !fresh.cacheHit);assert.equal(getStickerAsset(fixture,hash)?.category,'meme');
      assert.deepEqual(getStickerAsset(fixture,hash)?.emotions,['开心','调侃']);
      fixture.exec('DELETE FROM sticker_assets');const [cached]=await describeImages(config,[url],{db:fixture});
      assert(cached.ok && cached.cacheHit);assert.equal(calls,1);assert.equal(getStickerAsset(fixture,hash)?.description,desc);
      updateStickerAssets(fixture,{ids:[hash],category:'user',emotions:['安慰']},[{hash,description:desc,fileName:'manual.png'}]);
      const [manualCached]=await describeImages(config,[url],{db:fixture});assert(manualCached.ok && manualCached.cacheHit);assert.equal(calls,1);
      assert.equal(getStickerAsset(fixture,hash)?.category,'user');assert.deepEqual(getStickerAsset(fixture,hash)?.emotions,['安慰']);
      const scope=createHash('sha256').update(JSON.stringify(['ordinary-image','detailed-v1'])).digest('hex');
      assert(fixture.prepare('SELECT 1 FROM vision_descriptions WHERE scope=?').get(scope));
    }finally{globalThis.fetch=forbidden;fixture.close();}
  });
  await check('config validates strictly without hidden business caps',()=>{
    const defaults=getStickerConfig(db),huge={...defaults,probability:99.5,cooldownSeconds:1e100,hourlyLimit:Number.MAX_SAFE_INTEGER,repeatSeconds:Number.MAX_VALUE,maxPerReply:100000000};
    assert.deepEqual(setStickerConfig(db,huge),huge);
    for(const value of [{...defaults,probability:101},{...defaults,hourlyLimit:1.1},{...defaults,maxPerReply:-1},{...defaults,enabled:1},{...defaults,repeatSeconds:Infinity},{...defaults,cooldownSeconds:NaN},{...defaults,x:1}])assert.throws(()=>setStickerConfig(db,value));
    setStickerConfig(db,defaults);
  });
  await check('manual import safely prepares media and deduplicates content, multi labels',async()=>{
    const result=await importSticker(db,{fileName:'cat.png',data:bytes.toString('base64'),emotions:['开心','调侃','开心'],analyze:false});
    assert.equal(result.item.id,hash);assert.equal(result.duplicate,false);assert.deepEqual(result.item.emotions,['开心','调侃']);
    assert.equal(galleryReady(db,hash),true);assert.equal(listStickerCandidates(db).length,1);assert.deepEqual(await readStickerBytes(db,hash),bytes);
    assert.equal((await importSticker(db,{fileName:'same.png',data:bytes.toString('base64'),emotions:['害羞'],analyze:false})).duplicate,true);
    assert.equal(getStickerAssets(db).length,1);assert.deepEqual(getStickerAsset(db,hash)?.emotions,['开心','调侃']);
  });
  await check('successful sync never overwrites manual category or manual emotions',()=>{
    syncStickerDescription(db,hash,desc);
    assert.equal(getStickerAsset(db,hash)?.category,'meme');assert.deepEqual(getStickerAsset(db,hash)?.emotions,['开心','调侃']);
    updateStickerAssets(db,validateStickerUpdate({ids:[hash],category:'user',emotions:['安慰','其他']}),[{hash,description:desc,fileName:'cat.png'}]);
    syncStickerDescription(db,hash,desc);assert.equal(getStickerAsset(db,hash)?.category,'user');assert.deepEqual(getStickerAsset(db,hash)?.emotions,['安慰','其他']);
    assert.equal(listStickerCandidates(db).length,0);
  });
  await check('imported user projection has gallery URL and no fabricated chat provenance',()=>{
    const item=gallery().items[0]!;assert.equal(item.assetId,hash);assert.equal(item.category,'user');assert.equal(item.sessionKey,'');assert.equal(item.msgId,'');assert.equal(item.occurrences,0);
    assert.equal(item.imageUrl,`/api/vision-gallery/${item.id}/image`);assert.equal(resolveVisionGalleryAsset(db,item.id)?.hash,hash);
  });
  await check('duplicate import preserves manual user and never invokes analysis',async()=>{
    const before=getStickerAsset(db,hash)!;let calls=0;
    const result=await importSticker(db,{fileName:'different.png',data:bytes.toString('base64'),emotions:['愤怒'],analyze:true},async()=>{calls++;return desc;});
    assert.equal(result.duplicate,true);assert.equal(result.item.category,'user');assert.equal(result.item.revision,before.revision);assert.equal(calls,0);
  });
  await check('duplicate re-upload restores local media without overriding manual metadata or billing AI',async()=>{
    const bytes=png('#abcdef'),id=sha(bytes);syncStickerDescription(db,id,desc,'missing.png');
    updateStickerAssets(db,{ids:[id],category:'user',emotions:['安慰'],enabled:false},[{hash:id,description:desc,fileName:'missing.png'}]);
    const before=getStickerAsset(db,id)!;assert.equal(galleryReady(db,id),false);let calls=0;
    const result=await importSticker(db,{fileName:'new-name.png',data:bytes.toString('base64'),emotions:['开心'],analyze:true},async()=>{calls++;return desc;});
    assert.equal(result.duplicate,true);assert.equal(calls,0);assert.equal(galleryReady(db,id),true);assert.deepEqual(getStickerAsset(db,id),before);
  });
  await check('historical sync uses unique exact successful binding, skips unknown and ambiguous',async()=>{
    const h2=sha(png('#00ff00'));success('global-other-group',h2);assert(await prepareGalleryMedia(db,h2,png('#00ff00')));
    success('unknown','a'.repeat(64),'截图中讨论表情包但无明确分类');
    success('ambiguous','b'.repeat(64));db.prepare('INSERT INTO vision_sources VALUES(?,?,?)').run('ambiguous','ambiguous-other','c'.repeat(64));db.prepare('INSERT INTO vision_descriptions VALUES(?,?,?,100)').run('c'.repeat(64),'ambiguous-other',desc);
    syncExistingStickers(db);assert.equal(getStickerAsset(db,h2)?.category,'meme');assert.deepEqual(getStickerAsset(db,h2)?.emotions,['开心','调侃']);
    assert.equal(getStickerAsset(db,'a'.repeat(64)),undefined);assert.equal(getStickerAsset(db,'b'.repeat(64)),undefined);assert.equal(getStickerAsset(db,'c'.repeat(64)),undefined);
    assert.equal(listStickerCandidates(db)[0]?.id,h2,'global candidates do not require originating session authorization');
    assert(!gallery().items.some(i=>i.assetId===h2),'effective meme excluded across all gallery occurrences');
    const revision=getStickerAsset(db,h2)!.revision;syncExistingStickers(db);assert.equal(getStickerAsset(db,h2)?.revision,revision);
  });
  await check('imagebook cache clearing leaves asset originals and classification intact',async()=>{
    const previous=getStickerAssets(db).length;clearAllImageCaches(db);assert.equal(getStickerAssets(db).length,previous);assert.equal(listStickerCandidates(db).length,1);
    assert.equal(gallery().items.find(i=>i.assetId===hash)?.category,'user');
  });
  await check('untrusted media and oversized invalid inputs never become assets',async()=>{
    const before=getStickerAssets(db).length;
    for(const value of [Buffer.from('<svg onload="evil"/>'),Buffer.alloc(0),Buffer.alloc(8*1024*1024+1),Buffer.from('not image')])
      await assert.rejects(()=>importSticker(db,{fileName:'bad.png',data:value.toString('base64'),emotions:[],analyze:false}));
    await assert.rejects(()=>importSticker(db,{fileName:'url',data:'https://evil/image',emotions:[],analyze:false}));
    await assert.rejects(()=>importSticker(db,{fileName:'cat',data:bytes.toString('base64'),emotions:['happy'],analyze:false}));
    const apng=Buffer.concat([bytes.subarray(0,33),Buffer.from('000000086163544c000000010000000000000000','hex'),bytes.subarray(33)]);
    await assert.rejects(()=>importSticker(db,{fileName:'anim.png',data:apng.toString('base64'),emotions:[],analyze:false}));assert.equal(getStickerAssets(db).length,before);
  });
  await check('explicit analyze alone invokes injected analysis and import remains manually meme',async()=>{
    let calls=0;const body=png('#0000ff');
    const result=await importSticker(db,{fileName:'blue.png',data:body.toString('base64'),emotions:[],analyze:true},async(h,b)=>{calls++;assert.equal(h,sha(b));return '简述：蓝色\n分类：用户图片\n情绪标签：无语、惊讶';});
    assert.equal(calls,1);assert.equal(result.item.category,'meme');assert.deepEqual(result.item.emotions,['无语','惊讶']);
    assert.equal(listStickers(db,new URLSearchParams('emotion='+encodeURIComponent('惊讶'))).total,1);
  });
  await check('analysis failure returns visible partial success, preserving imported asset',async()=>{
    const body=png('#c0ffee');const result=await importSticker(db,{fileName:'failure.png',data:body.toString('base64'),emotions:[],analyze:true},async()=>{throw new Error('offline simulated failure');});
    assert.equal(result.ok,true);assert.equal(result.analyzed,false);assert.match(result.warning!,/已安全导入/);assert.equal(getStickerAsset(db,sha(body))?.description,'');
    assert.deepEqual(result.item.emotions,['其他']);
  });
  const config={vision:{enabled:false},llm:{}} as any;
  const server=createServer((req,res)=>{const url=new URL(req.url!,'http://localhost');void (url.pathname.startsWith('/api/vision-gallery')?handleVisionGallery(req,res,url,db):handleStickers(req,res,url,db,config));});
  await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const port=(server.address() as {port:number}).port;
  try {
    await check('HTTP state and list are IO-free, disabled/user management media still readable',async()=>{
      const reads=original.reads+thumbnail.reads,saves=original.saves+thumbnail.saves;
      const state=await http(port,'/api/stickers/state');assert.equal(state.status,200);assert.deepEqual(state.data.emotions,STICKER_EMOTIONS);
      assert.equal((await http(port,'/api/stickers')).status,200);assert.equal(reads,original.reads+thumbnail.reads);assert.equal(saves,original.saves+thumbnail.saves);
      assert.equal((await http(port,`/api/stickers/${hash}/image`)).status,200);
      const item=gallery().items.find(i=>i.assetId===hash)!;assert.equal((await http(port,item.thumbnailUrl)).status,200);
      updateStickerAssets(db,{ids:[hash],enabled:false},[{hash,description:desc,fileName:'cat'}]);assert.equal(await readStickerBytes(db,hash),null);assert.equal((await http(port,`/api/stickers/${hash}/image`)).status,200);
    });
    await check('HTTP batch moves old gallery IDs, manual priority across hash, rejects forged atomically',async()=>{
      const old=gallery().items.find(i=>i.assetId===hash)!;
      const result=await http(port,'/api/stickers/update',{ids:[old.id],category:'meme',enabled:true,emotions:['开心','调侃']});assert.equal(result.status,200);assert.equal(result.data.updated,1);
      assert(!gallery().items.some(i=>i.assetId===hash));assert.deepEqual(await readStickerBytes(db,hash),bytes);
      const revision=getStickerAsset(db,hash)?.revision;
      assert.equal((await http(port,'/api/stickers/update',{ids:[hash,'f'.repeat(64)],category:'user'})).status,400);assert.equal(getStickerAsset(db,hash)?.revision,revision);
      assert.equal((await http(port,'/api/stickers/update',{ids:[hash],category:'user'})).status,200);
    });
    await check('HTTP import manual mode works with vision off, analyze true respects enabled',async()=>{
      const body=png('#ffffff');assert.equal((await http(port,'/api/stickers/import',{fileName:'white.png',data:body.toString('base64'),emotions:['其他'],analyze:false})).status,200);
      assert.equal((await http(port,'/api/stickers/import',{fileName:'white.png',data:body.toString('base64'),emotions:[],analyze:true})).data.duplicate,true);
      const other=png('#abcdee');assert.equal((await http(port,'/api/stickers/import',{fileName:'other.png',data:other.toString('base64'),emotions:[],analyze:true})).status,400);
      assert.equal(getStickerAsset(db,sha(other)),undefined);
      assert.equal((await http(port,'/api/stickers?emotion=happy')).status,400);
      assert.equal((await http(port,`/api/stickers/${hash}/image?url=https://evil`)).status,404);
    });
    await check('HTTP streamed request body limit returns 413',async()=>{
      const result=await http(port,'/api/stickers/import',{fileName:'huge',data:'A'.repeat(12*1024*1024),emotions:[],analyze:false});assert.equal(result.status,413);
      // Chunked transfer has no trustworthy Content-Length; enforce while receiving too.
      await new Promise<void>((done,reject)=>{
        const req=request({host:'127.0.0.1',port,path:'/api/stickers/import',method:'POST',headers:{'transfer-encoding':'chunked'}},res=>{
          const chunks:Buffer[]=[];res.on('data',b=>chunks.push(b));res.on('end',()=>{try{assert.equal(res.statusCode,413);assert.equal(JSON.parse(Buffer.concat(chunks).toString()).ok,false);done();}catch(e){reject(e);}});
        });req.on('error',reject);for(let i=0;i<13;i++)req.write(Buffer.alloc(1024*1024,65));req.end();
      });
    });
  }finally{await new Promise<void>((done,reject)=>server.close(err=>err?reject(err):done()));}
  await check('send read revalidates hash and category/enabled with corrupt local bytes',async()=>{
    const asset=listStickerCandidates(db)[0]!;const good=original.values.get(asset.id)!;original.values.set(asset.id,bytes);assert.equal(await readStickerBytes(db,asset.id),null);original.values.set(asset.id,good);
    assert.equal(await readStickerBytes(db,'../../etc/passwd'),null);
  });
  assert.equal(networks,0);console.log(`PASS ${cases} sticker checks; no external network/real AI/QQ/production DB`);
}finally{globalThis.fetch=savedFetch;db.close();}

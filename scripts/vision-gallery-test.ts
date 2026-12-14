import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, request } from 'node:http';
import diagnosticsChannel from 'node:diagnostics_channel';
import type { Server } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/core/db.ts';
import { apr1, createGateway } from '../src/server/panel-auth-gateway.ts';
import { listVisionGallery, handleVisionGallery, createGalleryLocalLoader } from '../src/server/vision-gallery.ts';
import type { GalleryMedia } from '../src/server/vision-gallery.ts';
const directory=mkdtempSync(join(tmpdir(),'vision-gallery-'));
const db=openDb(directory);
const servers:Server[]=[];
const body=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
const hash=createHash('sha256').update(body).digest('hex');
const hash2='b'.repeat(64);
const thumbBody=Buffer.concat([body,Buffer.from('prepared-thumbnail')]);
const readyHashes=new WeakMap<object,Set<string>>();
function markReady(database:object,h:string){let hashes=readyHashes.get(database);if(!hashes){hashes=new Set();readyHashes.set(database,hashes);}hashes.add(h);}
const reads:Array<{hash:string;kind:string}>=[];
const fakeMedia:GalleryMedia={ready:(database,h)=>readyHashes.get(database)?.has(h) ?? false,read:async(_database,h,kind)=>{reads.push({hash:h,kind});return {body:kind==='thumbnail'?thumbBody:body,mime:'image/png'};}};
let count=0;
async function check(name:string,fn:()=>unknown|Promise<unknown>){await fn();console.log('ok '+(++count)+' - '+name);}
function image(fp:string,desc:string,time:number,group='g:10001',sender='20001',url='https://gchat.qpic.cn/test?rkey=PRIVATE') {
  db.prepare('INSERT INTO images(fingerprint,url,file_name,msg_id,session_key,sender_id,desc,desc_at,first_seen,last_seen) VALUES(?,?,?,?,?,?,?,?,?,?)').run(fp,url,fp+'.png','777',group,sender,desc,time,time,time);
}
function source(fp:string,h:string,desc:string,scope=fp){
  db.prepare('INSERT INTO vision_sources VALUES(?,?,?)').run(fp,scope,h);
  db.prepare('INSERT INTO vision_descriptions VALUES(?,?,?,?)').run(h,scope,desc,100);
  markReady(db,h);
}
function list(query=''){return listVisionGallery(db,new URLSearchParams(query),fakeMedia);}
async function listen(server:Server){servers.push(server);await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));return (server.address() as {port:number}).port;}
async function call(port:number,path:string,method='GET',cookie='',payload=''){
  return await new Promise<{status:number;headers:any;body:Buffer;data:any}>( (done,fail)=>{
    const req=request({hostname:'127.0.0.1',port,path,method,headers:{host:'panel.example.test:3211','x-forwarded-proto':'https',...(cookie?{cookie}:{}),...(payload?{'content-type':'application/json',origin:'https://panel.example.test:3211'}:{})}},res=>{
      const chunks:Buffer[]=[];res.on('data',c=>chunks.push(c));res.on('end',()=>{const body=Buffer.concat(chunks);let data;try{data=JSON.parse(body.toString());}catch{}done({status:res.statusCode!,headers:res.headers,body,data});});res.on('error',fail);
    });req.on('error',fail);req.end(payload);
  });
}
async function presentationChecks(){
  const fixture=openDb(join(directory,'presentation'));
  const add=(fp:string,h:string,desc:string,time:number,session='g:1',msg='101',sender='bot')=>{
    fixture.prepare(`INSERT INTO images(fingerprint,file_name,msg_id,session_key,sender_id,desc,desc_at,first_seen,last_seen)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(fp,fp+'.png',msg,session,sender,desc,time,time,time);
    fixture.prepare('INSERT INTO vision_sources VALUES(?,?,?)').run(fp,fp,h);
    fixture.prepare('INSERT INTO vision_descriptions VALUES(?,?,?,?)').run(h,fp,desc,time);
    markReady(fixture,h);
  };
  const deliver=(h:string,session='g:1',msg='101',sender='bot')=>fixture.prepare(`INSERT INTO generated_image_deliveries
    (session_key,msg_id,image_index,sender_id,image_count,content_hash,render_kind,source_msg_id,created_at)
    VALUES(?,?,1,?,1,?,'draw','42',0)`).run(session,msg,sender,h);
  const project=(query='')=>listVisionGallery(fixture,new URLSearchParams(query),fakeMedia);
  const generated='d'.repeat(64);
  try {
    add('original',generated,'简述：本地绘制的蓝色小猫\n分类：用户图片\n1. 大概内容：原始作品。',10);
    deliver(generated);
    add('forward',generated,'简述：转发到另一群的猫图\n分类：表情包\n1. 大概内容：另一个上下文。',90,'g:2','201','person');
    add('meme','e'.repeat(64),'1. 大概内容：一只猫举起双爪。后面更多内容。\n2. 图片类型：粗分类：表情包（反应图）',30);
    add('narrative','f'.repeat(64),'图片分析\n以下是图片的详细分析：\n截图介绍表情包的制作步骤。其他细节。',40);
    add('claimed','a'.repeat(64),'简述：声称自产但无交付证明\n分类：自产图片\n1. 大概内容：机器人自产。',50);
    add('wrong-session','1'.repeat(64),'简述：同哈希不同群交付\n分类：用户图片',60,'g:1','601');deliver('1'.repeat(64),'g:2','601');
    add('wrong-message','2'.repeat(64),'简述：消息不匹配\n分类：用户图片',70,'g:1','701');deliver('2'.repeat(64),'g:1','702');
    add('wrong-sender','3'.repeat(64),'简述：发送者不匹配\n分类：用户图片',80,'g:1','801','person');deliver('3'.repeat(64),'g:1','801');
    add('wrong-hash','4'.repeat(64),'简述：内容不匹配\n分类：用户图片',85,'g:1','901');deliver('5'.repeat(64),'g:1','901');
    await check('presentation fields always returned, original descriptions unchanged',()=>{
      for(const item of project().items){assert.equal(typeof item.summary,'string');assert(Array.from(item.summary).length<=48);assert(['meme','user','generated'].includes(item.category));assert.equal(typeof item.categoryBasis,'string');}
      const item=project('category=generated').items[0]!;assert.equal(item.description,'简述：本地绘制的蓝色小猫\n分类：用户图片\n1. 大概内容：原始作品。');assert.equal(item.summary,'本地绘制的蓝色小猫');
    });
    await check('generated preference uses exact chosen source and stable content ID',()=>{
      const item=project('category=generated').items[0]!;assert.equal(item.sessionKey,'g:1');assert.equal(item.msgId,'101');assert.equal(item.senderId,'bot');assert.equal(item.fileName,'original.png');assert.equal(item.describedAt,10);assert(item.categoryBasis.includes('交付记录'));
      assert.equal(item.id,project('session=g:2').items[0]!.id);assert.equal(project('session=g:2').items[0]!.description.includes('另一个上下文'),true);
    });
    await check('session is filtered before generated proof, description and category selection',()=>{
      assert.equal(project('session=g:2&category=generated').total,0);const item=project('session=g:2&category=meme').items[0]!;assert.equal(item.summary,'转发到另一群的猫图');assert.equal(item.sessionKey,'g:2');assert(item.categoryBasis.includes('识图描述'));assert.equal(project('session=g:1&q=另一个上下文').total,0);
    });
    await check('category filtering precedes pagination, empty filter preserves legacy query',()=>{
      const result=project('category=user&pageSize=1&page=999');assert.equal(result.total,6);assert.equal(result.page,6);assert.equal(result.items.length,1);assert.equal(project('category=').total,project().total);assert.equal(project('category=meme').total,1);assert.equal(project('category=generated').total,1);
    });
    await check('no generated from wrong session/message/sender/hash or prose claim',()=>{
      for(const term of ['同哈希','消息不匹配','发送者不匹配','内容不匹配','声称自产']){const result=project('q='+encodeURIComponent(term));assert.equal(result.items[0]!.category,'user');assert.equal(project('category=generated&q='+encodeURIComponent(term)).total,0);}
    });
    await check('legacy summary and fallback classification do not treat narrative keywords as types',()=>{
      const item=project('q=制作步骤').items[0]!;assert.equal(item.summary,'截图介绍表情包的制作步骤。');assert.equal(item.category,'user');assert(item.categoryBasis.includes('待分类'));assert(!item.categoryBasis.includes('识图'));
      assert.equal(project('q=双爪').items[0]!.summary,'一只猫举起双爪。');
    });
    await check('category input validation rejects unknown and repeated values',()=>{for(const query of ['category=other','category=meme&category=user','category=Meme'])assert.throws(()=>project(query));});
    await check('XSS remains text and code never supplies summary or classification',()=>{
      add('xss','6'.repeat(64),'简述：<img src=x onerror=alert(1)>\n分类：用户图片',100);
      add('code','7'.repeat(64),'```svg\n简述：恶意代码摘要\n分类：表情包\n<svg>code</svg>\n```\n5. 发图人的可能心情和意图：开心',110);
      assert.equal(project('q=onerror').items[0]!.summary,'<img src=x onerror=alert(1)>');const code=project('q=恶意代码摘要').items[0]!;assert.equal(code.summary,'暂无可用画面简述');assert.equal(code.category,'user');
    });
    await check('same fingerprint occurrences cannot transfer generated proof across origins',()=>{
      const insert=fixture.prepare(`INSERT INTO image_occurrences(fingerprint,url,file_name,msg_id,session_key,sender_id,seen_at) VALUES('original','',?,?,?,?,?)`);
      insert.run('actual-generated.png','101','g:1','bot',10);
      insert.run('recent-forward.png','101','g:3','bot',999);
      const generatedItem=project('category=generated').items[0]!;assert.equal(generatedItem.sessionKey,'g:1');assert.equal(generatedItem.fileName,'actual-generated.png');assert.equal(generatedItem.lastSeen,10);
      const forwarded=project('session=g:3').items[0]!;assert.equal(forwarded.category,'user');assert.equal(forwarded.fileName,'recent-forward.png');assert.equal(project('session=g:3&category=generated').total,0);
    });
    await check('packed legacy headings select picture summary instead of preamble',()=>{
      add('packed','8'.repeat(64),'以下是对该图片的详细分析： ### 1. 大概内容 画面整体设计为一张仿造钞票／代金券样式的横版手绘插画。画面主体分为两大部分：左侧是一位系着红色围巾的人。 ### 2. 图片类型 - 粗分类：表情包（调侃） ### 3. 具体细节 更多细节',120);
      const item=project('q=仿造钞票').items[0]!;assert.equal(item.summary,'仿造钞票／代金券样式的横版手绘插画。');assert.equal(item.category,'meme');
    });
  } finally {fixture.close();}
}
async function readinessChecks(){
  const fixture=openDb(join(directory,'readiness'));
  try {
    const add=fixture.prepare(`INSERT INTO images(fingerprint,file_name,msg_id,session_key,sender_id,desc,desc_at,first_seen,last_seen) VALUES(?,?,?,?,?,?,?,?,?)`);
    for(let i=0;i<75;i++){
      const fp='ready-'+i,h=createHash('sha256').update(fp).digest('hex'),desc='准备完成 '+i;
      add.run(fp,fp+'.png',String(i),'g:1','sender',desc,i+1,1,1);
      fixture.prepare('INSERT INTO vision_sources VALUES(?,?,?)').run(fp,fp,h);
      fixture.prepare('INSERT INTO vision_descriptions VALUES(?,?,?,?)').run(h,fp,desc,i+1);
      if(i<65)markReady(fixture,h);
    }
    await check('65 ready images paginate directly as 40/25, pending never occupies pages',()=>{
      const first=listVisionGallery(fixture,new URLSearchParams(),fakeMedia),second=listVisionGallery(fixture,new URLSearchParams('page=2'),fakeMedia);
      assert.equal(first.total,65);assert.equal(first.totalRecognized,75);assert.equal(first.pendingCount,10);assert.equal(first.pageSize,40);assert.equal(first.items.length,40);assert.equal(second.items.length,25);
      assert.equal(new Set([...first.items,...second.items].map(item=>item.id)).size,65);assert.equal(first.snapshot,second.snapshot);assert.equal(reads.length,0);
    });
    await check('legacy database without gallery table returns empty success and does not create schema',async()=>{
      assert.equal(fixture.prepare("SELECT 1 FROM sqlite_master WHERE name='gallery_media'").get(),undefined);
      const result=listVisionGallery(fixture,new URLSearchParams());assert.equal(result.total,0);assert.equal(result.totalRecognized,75);assert.equal(result.pendingCount,75);
      const port=await listen(createServer((req,res)=>{void handleVisionGallery(req,res,new URL(req.url!,'http://localhost'),fixture);}));
      const response=await call(port,'/api/vision-gallery');assert.equal(response.status,200);assert.equal(response.data.total,0);
      const id=listVisionGallery(fixture,new URLSearchParams(),fakeMedia).items[0]!.id;
      assert.equal((await call(port,'/api/vision-gallery/'+id+'/thumbnail')).status,404);
      assert.equal(fixture.prepare("SELECT 1 FROM sqlite_master WHERE name='gallery_media'").get(),undefined);
    });
  } finally {fixture.close();}
}
try {
  await presentationChecks();
  await readinessChecks();
  db.prepare('INSERT INTO sessions(key,type,target_id,name,created_at,updated_at) VALUES(?,?,?,?,0,0)').run('g:10001','group','10001','合成测试群');
  image('unseen','',0);image('failed','',101);image('draw-only','',0);image('legacy','旧版描述',30);
  image('success','详细描述：蓝色猫咪',100);source('success',hash,'详细描述：蓝色猫咪');
  image('copy','详细描述：蓝色猫咪',200,'g:10002','20002');source('copy',hash,'详细描述：蓝色猫咪');
  image('other','第二张图片',50);source('other',hash2,'第二张图片');
  image('hash-only','',0);source('hash-only','c'.repeat(64),'未保存的中间结果');
  // Same message id and sender in another origin must never leak that nickname.
  db.prepare('INSERT INTO messages(session_key,origin_session_key,role,content,sender_id,sender_name,msg_id,created_at) VALUES(?,?,?,?,?,?,?,0)').run('shared','g:99999','user','fixture','20002','WRONG GROUP','777');
  db.prepare('INSERT INTO messages(session_key,origin_session_key,role,content,sender_id,sender_name,msg_id,created_at) VALUES(?,?,?,?,?,?,?,0)').run('shared','g:10002','user','fixture','20002','准确昵称','777');
  await check('only ready successful descriptions; content dedup; latest description retained',()=>{const r=list();assert.equal(r.total,2);assert.equal(r.totalRecognized,3);assert.equal(r.pendingCount,1);assert.equal(r.items[0].describedAt,200);assert.equal(r.items[0].occurrences,2);assert.equal(r.items[0].senderName,'准确昵称');});
  await check('legacy without verified hash is pending, not a broken gallery tile',()=>{assert(!list().items.some(i=>i.description==='旧版描述'));assert(list().items.every(i=>i.thumbnailUrl==='/api/vision-gallery/'+i.id+'/thumbnail' && i.imageUrl==='/api/vision-gallery/'+i.id+'/image'));});
  await check('search descriptions, sessions and literal wildcard without SQL injection',()=>{assert.equal(list('q=猫咪').total,1);assert.equal(list('q=合成测试群').total,2);assert.equal(list('q=%25').total,0);assert.equal(list('q=%27%20OR%201%3D1').total,0);});
  await check('session filter matches dedup members and uses that origin source',()=>{const r=list('session=g:10001&q=猫咪');assert.equal(r.total,1);assert.equal(r.items[0].sessionKey,'g:10001');assert.equal(r.items[0].senderName,'');});
  await check('oldest order, pagination and out of range clamping',()=>{assert.equal(list('sort=oldest&pageSize=1').items[0].description,'第二张图片');assert.equal(list('page=999&pageSize=1').page,2);});
  await check('no private upstream URLs, keys, fingerprints or hashes in projection',()=>{const r=JSON.stringify(list());for(const secret of ['PRIVATE','https://','content_hash','fingerprint','rkey'])assert(!r.includes(secret));});
  await check('invalid filters rejected',()=>{for(const q of ['page=0','page=-1','pageSize=49','sort=oops','session=shared','q=1&q=2','url=https://evil'])assert.throws(()=>list(q));});
  await check('same URL across sessions preserves exact occurrence source',()=>{
    db.prepare('INSERT INTO image_occurrences(fingerprint,url,file_name,msg_id,session_key,sender_id,seen_at) VALUES(?,?,?,?,?,?,?)')
      .run('success','https://gchat.qpic.cn/test','original-file.png','888','g:10003','20003',400);
    db.prepare('INSERT INTO image_occurrences(fingerprint,url,file_name,msg_id,session_key,sender_id,seen_at) VALUES(?,?,?,?,?,?,?)')
      .run('success','https://gchat.qpic.cn/test','new-file.png','999','g:10004','20004',500);
    const a=list('session=g:10003').items[0]!;assert.equal(a.senderId,'20003');assert.equal(a.msgId,'888');assert.equal(a.fileName,'original-file.png');
    assert.equal(list('session=g:10003&q=20004').total,0);
    db.prepare("DELETE FROM image_occurrences WHERE fingerprint='success'").run();
  });
  await check('different-context same-content descriptions do not cross session filter',()=>{
    db.prepare("UPDATE images SET desc='另一个群上下文',desc_at=300 WHERE fingerprint='copy'").run();
    db.prepare("UPDATE vision_descriptions SET description='另一个群上下文' WHERE scope='copy'").run();
    const a=list('session=g:10001').items.find(i=>i.description.includes('猫咪'));assert(a);assert.equal(a.describedAt,100);
    assert.equal(list('session=g:10001&q=另一个群上下文').total,0);
    db.prepare("UPDATE images SET desc='详细描述：蓝色猫咪',desc_at=200 WHERE fingerprint='copy'").run();
    db.prepare("UPDATE vision_descriptions SET description='详细描述：蓝色猫咪' WHERE scope='copy'").run();
  });
  await check('whitespace and zero-date non-success excluded',()=>{image('space','   ',300);image('zero','not success',0);assert.equal(list().total,2);});
  let io:GalleryMedia={...fakeMedia};
  const port=await listen(createServer((req,res)=>{void handleVisionGallery(req,res,new URL(req.url!,'http://localhost'),db,io).catch(()=>{res.statusCode=500;res.end();});}));
  const id=list().items.find(i=>i.description.includes('猫咪'))!.id;
  await check('GET list endpoint is private/no-store/nosniff',async()=>{const r=await call(port,'/api/vision-gallery');assert.equal(r.status,200);assert.equal(r.headers['cache-control'],'private, no-store');assert.equal(r.headers['x-content-type-options'],'nosniff');});
  await check('internal database failure is service unavailable, not a bad input',async()=>{
    const broken=await listen(createServer((req,res)=>{void handleVisionGallery(req,res,new URL(req.url!,'http://localhost'),{prepare(){throw new Error('private database failure');}} as any,io);}));
    const r=await call(broken,'/api/vision-gallery');assert.equal(r.status,503);assert(!r.body.toString().includes('private database'));
  });
  await check('original and thumbnail have strictly separate local read paths',async()=>{
    reads.length=0;const original=await call(port,'/api/vision-gallery/'+id+'/image');assert.equal(original.status,200);assert(original.body.equals(body));
    const thumbnail=await call(port,'/api/vision-gallery/'+id+'/thumbnail');assert.equal(thumbnail.status,200);assert(thumbnail.body.equals(thumbBody));
    assert.deepEqual(reads,[{hash,kind:'original'},{hash,kind:'thumbnail'}]);
  });
  await check('HTTP has no legacy scan/register/load/persist or remote fallback',async()=>{
    const previous=io,fetchBefore=globalThis.fetch;let forbidden=0;
    const deny=()=>{forbidden++;throw new Error('forbidden HTTP side effect');};
    const observe=(event:unknown)=>{const req=(event as {request:{protocol:string}}).request;if(req.protocol==='https:')forbidden++;};
    diagnosticsChannel.subscribe('http.client.request.start',observe);
    globalThis.fetch=async()=>deny();
    io=Object.assign({...fakeMedia,read:async()=>null},{local:deny,register:deny,load:deny,persist:deny,prepare:deny,scan:deny});
    try {
      assert.equal((await call(port,'/api/vision-gallery')).status,200);
      assert.equal((await call(port,'/api/vision-gallery/'+id+'/thumbnail')).status,404);
      assert.equal((await call(port,'/api/vision-gallery/'+id+'/image')).status,404);
      assert.equal(forbidden,0);
    } finally {io=previous;globalThis.fetch=fetchBefore;diagnosticsChannel.unsubscribe('http.client.request.start',observe);}
  });
  await check('unknown IDs, arbitrary paths/query and unsupported methods fail closed',async()=>{for(const path of ['/api/vision-gallery/'+ 'f'.repeat(64)+'/image','/api/vision-gallery/../../etc/passwd','/api/vision-gallery/'+id+'/image?url=https://evil','/api/vision-gallery/'+id+'/thumbnail?url=https://evil','/api/vision-gallery/'+id+'/thumbnail?status=1&status=1'])assert.equal((await call(port,path)).status,404);assert.equal((await call(port,'/api/vision-gallery','POST')).status,405);assert.equal((await call(port,'/api/vision-gallery?page=0')).status,400);});
  await check('image reads use four slots and a bounded queue',async()=>{
    const previous=io;const waiting:Array<()=>void>=[];let active=0,max=0;
    io={...io,read:async()=>{active++;max=Math.max(max,active);await new Promise<void>(done=>{waiting.push(done);});active--;return {body,mime:'image/png'};}};
    const requests=Array.from({length:12},()=>call(port,'/api/vision-gallery/'+id+'/image'));
    while(waiting.length<4)await new Promise<void>(done=>setImmediate(done));assert.equal(max,4);
    for(let i=0;i<3;i++){const batch=waiting.splice(0);batch.forEach(done=>done());if(i<2)while(waiting.length<4)await new Promise<void>(done=>setImmediate(done));}
    const results=await Promise.all(requests);assert(results.every(r=>r.status===200));assert.equal(max,4);io=previous;
  });
  await check('changed local original bytes never illustrate saved description',async()=>{
    const previous=io;io={...io,read:async()=>({body:Buffer.concat([body,Buffer.from('changed')]),mime:'image/png'})};
    assert.equal((await call(port,'/api/vision-gallery/'+id+'/image')).status,404);io=previous;
  });
  await check('failure status reads memory only and never retries media',async()=>{
    const before=reads.length;const r=await call(port,'/api/vision-gallery/'+id+'/image?status=1');
    assert.equal(r.status,200);assert.equal(r.data.code,'LOCAL_UNAVAILABLE');assert.equal(reads.length,before);assert(!r.body.toString().includes('https://'));
  });
  await check('missing or throwing media returns 404, does not block list or another tile',async()=>{
    const previous=io;io={...io,read:async(database,h,kind)=>{if(h===hash)throw new Error('local read failed');return fakeMedia.read(database,h,kind);}};
    assert.equal((await call(port,'/api/vision-gallery/'+id+'/thumbnail')).status,404);
    const result=await call(port,'/api/vision-gallery');assert.equal(result.status,200);assert.equal(result.data.total,2);
    const other=result.data.items.find((item:any)=>item.id!==id);assert.equal((await call(port,other.thumbnailUrl)).status,200);
    io={...io,read:async()=>null};assert.equal((await call(port,'/api/vision-gallery/'+id+'/image')).data.code,'LOCAL_UNAVAILABLE');io=previous;
  });
  await check('not-ready media returns 404 before any media IO',async()=>{
    const previous=io;io={ready:()=>false,read:async()=>{throw new Error('must not read');}};
    assert.equal((await call(port,'/api/vision-gallery/'+id+'/thumbnail')).status,404);assert.equal((await call(port,'/api/vision-gallery')).data.total,0);io=previous;
  });
  await check('concurrent clear success or readiness prevents stale delivery',async()=>{
    const previous=io;
    for(const kind of ['image','thumbnail']){
      io={...fakeMedia,read:async()=>{db.prepare("UPDATE images SET desc='',desc_at=0 WHERE fingerprint IN ('success','copy')").run();return {body,mime:'image/png'};}};
      assert.equal((await call(port,'/api/vision-gallery/'+id+'/'+kind)).status,404);
      db.prepare("UPDATE images SET desc='详细描述：蓝色猫咪',desc_at=100 WHERE fingerprint IN ('success','copy')").run();
    }
    io={...fakeMedia,read:async()=>{readyHashes.get(db)!.delete(hash);return {body,mime:'image/png'};}};
    assert.equal((await call(port,'/api/vision-gallery/'+id+'/image')).status,404);markReady(db,hash);
    io={...fakeMedia,read:async()=>{db.prepare("DELETE FROM vision_sources WHERE fingerprint IN ('success','copy')").run();return {body:thumbBody,mime:'image/png'};}};
    assert.equal((await call(port,'/api/vision-gallery/'+id+'/thumbnail')).status,404);
    db.prepare('INSERT INTO vision_sources VALUES(?,?,?)').run('success','success',hash);db.prepare('INSERT INTO vision_sources VALUES(?,?,?)').run('copy','copy',hash);io=previous;
  });
  const cache=join(directory,'cache');mkdirSync(join(cache,'log-media'),{recursive:true});writeFileSync(join(cache,'valid.png'),body);writeFileSync(join(cache,'invalid.png'),'not an image');
  await check('local cache loader matches content hash, not filenames',async()=>{const loader=createGalleryLocalLoader(cache);assert((await loader(hash))!.body.equals(body));assert.equal(await loader(hash2),null);assert.equal(await loader('../etc/passwd'),null);});
  await check('modified cache bytes cannot satisfy an old content hash',async()=>{const loader=createGalleryLocalLoader(cache);assert(await loader(hash));writeFileSync(join(cache,'valid.png'),Buffer.concat([body,Buffer.from('changed')]));assert.equal(await loader(hash),null);});
  const isolated=join(directory,'isolated');mkdirSync(isolated);const external=join(directory,'outside.png');writeFileSync(external,body);symlinkSync(external,join(isolated,'linked.png'));linkSync(external,join(isolated,'hard.png'));
  await check('symlink, hardlink and symlink cache-root rejected',async()=>{assert.equal(await createGalleryLocalLoader(isolated)(hash),null);const alias=join(directory,'cache-link');symlinkSync(cache,alias);assert.equal(await createGalleryLocalLoader(alias)(hash),null);});
  const web=join(directory,'web');mkdirSync(join(web,'assets'),{recursive:true});writeFileSync(join(web,'index.html'),'<!doctype html><title>test</title>');const htpasswd=join(directory,'password');writeFileSync(htpasswd,'tester:'+apr1('fixture-password','test123')+'\n');
  const gateway=await listen(createGateway({publicOrigin:'https://panel.example.test:3211',htpasswdPath:htpasswd,webRoot:web,upstreamPort:port}));
  await check('gateway blocks unauthenticated list, original and thumbnail',async()=>{for(const path of ['/api/vision-gallery','/api/vision-gallery/'+id+'/image','/api/vision-gallery/'+id+'/thumbnail'])assert.equal((await call(gateway,path)).status,401);});
  await check('authenticated gateway serves list and both local media kinds',async()=>{const login=await call(gateway,'/api/auth/login','POST','',JSON.stringify({username:'tester',password:'fixture-password'}));assert.equal(login.status,200);const cookie=login.headers['set-cookie'][0].split(';')[0];assert.equal((await call(gateway,'/api/vision-gallery','GET',cookie)).status,200);io={...fakeMedia};assert((await call(gateway,'/api/vision-gallery/'+id+'/image','GET',cookie)).body.equals(body));assert((await call(gateway,'/api/vision-gallery/'+id+'/thumbnail','GET',cookie)).body.equals(thumbBody));});
  console.log('vision-gallery '+count+'/'+count+' passed; fake IO only, no production writes or vision/QQ requests.');
} finally {for(const s of servers.reverse()){s.closeAllConnections();await new Promise<void>(done=>s.close(()=>done()));}db.close();console.log('isolated fixtures: '+directory);}

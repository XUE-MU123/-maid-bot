// End-to-end cached-card awareness, entirely offline. Temporary cwd and injected stores only.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createCanvas } from '@napi-rs/canvas';
import type { Config, NormalizedMessage, Segment, Session } from '../src/core/types.ts';
import type { VisionMediaStore } from '../src/core/vision-media.ts';
const cwd=process.cwd(),oldFetch=globalThis.fetch;
process.chdir(mkdtempSync(join(tmpdir(),'sticker-awareness-test-')));
const dbs:DatabaseSync[]=[];let totalCalls=0,unexpected=0,passed=0;
let provider:(body:any)=>any=()=>{throw Error('No synthetic provider');};
globalThis.fetch=async(input,init)=>{
 assert.equal(String(input),'https://awareness.invalid/v1/chat/completions');assert.equal(init?.method,'POST');totalCalls++;
 const message=provider(JSON.parse(String(init?.body)));
 return new Response(JSON.stringify({choices:[{message,finish_reason:message.tool_calls?.length?'tool_calls':'stop'}],usage:{prompt_tokens:40000,completion_tokens:30}}),{headers:{'content-type':'application/json'}});
};
try{
 const {migrate}=await import('../src/core/db.ts');const {DEFAULT_CONFIG}=await import('../src/core/config.ts');
 const {configureGalleryMedia,prepareGalleryMedia}=await import('../src/core/gallery-media.ts');
 const {initStickers,syncStickerDescription,getStickerConfig,setStickerConfig,updateStickerAssets}=await import('../src/modules/stickers.ts');
 const {Pipeline}=await import('../src/modules/pipeline.ts');const {ensureSession}=await import('../src/modules/session.ts');
 const {appendMessage,buildContext,clearMemory,saveAssistantProtocol}=await import('../src/modules/memory.ts');
 const {providerScopeFor}=await import('../src/modules/llm.ts');
 const {stickerDeliveryContext,stickerContextForMessage}=await import('../src/modules/sticker-delivery.ts');
 const {prepareStickerSearch,searchStickers}=await import('../src/modules/sticker-search.ts');
 const {reserveStickers}=await import('../src/modules/sticker-send.ts');
 const {setLevel}=await import('../src/core/logger.ts');setLevel('error');
 const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
 function memoryStore():VisionMediaStore{const m=new Map<string,Buffer>();return{save:(h,b)=>{m.set(h,Buffer.from(b));return true;},read:h=>{const body=m.get(h);return body?{body:Buffer.from(body),mime:'image/png'}:null;}};}
 const visual='倒置的灰发紫眸动漫少女特写，额头带倒立问号。';
 const longReport=visual+'\n分类：表情包\n情绪标签：无语、疑惑\n表达含义：'+('长篇心理分析不会进入候选。'.repeat(800));
 type Fix=Awaited<ReturnType<typeof fixture>>;
 async function fixture(text='发个无语的表情包',count=2){
  const db=new DatabaseSync(':memory:');dbs.push(db);migrate(db);initStickers(db);
  configureGalleryMedia(db,{originalStore:memoryStore(),thumbnailStore:memoryStore(),localLoader:null});
  const assets:Array<{id:string;body:Buffer;visual:string}>=[];
  for(let i=0;i<count;i++){
   const c=createCanvas(14,12),g=c.getContext('2d');g.fillStyle=`rgb(${20+i*20},60,120)`;g.fillRect(0,0,14,12);const body=c.toBuffer('image/png'),id=sha(body);
   assert(await prepareGalleryMedia(db,id,body));const v=i?`蓝色小猫第${i}张捂脸特写。`:visual;
   syncStickerDescription(db,id,i?'简述：'+v+'\n分类：表情包\n情绪标签：开心、安慰':longReport);
   assets.push({id,body,visual:v});
  }
  setStickerConfig(db,{...getStickerConfig(db),enabled:true,probability:100,cooldownSeconds:0,hourlyLimit:0,repeatSeconds:0,maxPerReply:3,proactiveEnabled:true});
  const config:Config=structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;config.bot.selfIds=['990001'];config.bot.autoFavor=false;config.bot.cooldownMs=0;config.bot.triggerCooldownMs=0;config.bot.dedupeWindowMs=0;config.bot.sendIntervalMs=0;config.bot.splitReply=false;config.render.enabled=true;config.render.mermaid=false;config.vision.enabled=true;
  config.llm={...config.llm,mock:false,baseUrl:'https://awareness.invalid/v1',apiKey:'synthetic',model:'synthetic',fallback:{baseUrl:'',apiKey:'',model:''}};
  const packets:Segment[][]=[];let failure:'failed'|'uncertain'|undefined;let onSend:(()=>void)|undefined;
  const send=async(_target:string,packet:Segment[])=>{if(failure)throw Object.assign(Error('synthetic rejection'),{delivery:failure});onSend?.();packets.push(packet);return String(900+packets.length);};
  const client={getGroupInfo:async()=>({group_name:'合成测试群'}),getGroupMemberInfo:async()=>({role:'member',nickname:'合成成员'}),getGroupMemberList:async()=>[],getMsg:async()=>null,getStatus:()=>({selfId:'990001'}),sendGroupMsg:send,sendPrivateMsg:send};
  const pipeline=new Pipeline({db,config,client:client as any});pipeline.setBotNames(['合成柚子']);
  const session=ensureSession(db,'g:980001','group','980001','合成群',config.defaults);
  const msg:NormalizedMessage={sessionKey:session.key,type:'group',targetId:'980001',sessionName:'合成群',senderId:'990002',senderName:'合成用户',senderRole:'member',senderTitle:'',messageId:'41',text,images:[],imageFiles:[],atSelf:true,atOthers:[],replyTo:null,quotedText:null,raw:{},time:0};
  const anchor=appendMessage(db,{sessionKey:session.key,role:'user',content:text,senderId:msg.senderId,senderName:msg.senderName,msgId:msg.messageId,originSessionKey:session.key,chatVisible:true});
  return{db,config,session,msg,anchor,pipeline,packets,assets,onSend:(fn:()=>void)=>{onSend=fn;},fail:(kind:'failed'|'uncertain')=>{failure=kind;},respond:()=> (pipeline as any).respond({session,msg,incomingId:anchor}) as Promise<void>};
 }
 const images=(f:Fix)=>f.packets.flat().filter(s=>s.type==='image');
 const prose=(f:Fix)=>f.packets.flat().filter(s=>s.type==='text').map(s=>String(s.data.text)).join('\n');
 const assistant=(f:Fix)=>f.db.prepare("SELECT id,content FROM messages WHERE role='assistant' AND chat_visible=1 ORDER BY id DESC LIMIT 1").get() as {id:number;content:string}|undefined;
 const rows=(f:Fix)=>{try{return f.db.prepare('SELECT * FROM sticker_deliveries ORDER BY image_index').all() as any[];}catch{return[];}};
 const tool=(args:object={query:'无语 倒置少女 问号',emotions:['无语']})=>({role:'assistant',content:null,tool_calls:[{id:'card-search',type:'function',function:{name:'search_stickers',arguments:JSON.stringify(args)}}]});
 function lastResult(body:any){const result=body.messages.findLast((m:any)=>m.role==='tool'&&String(m.content).includes('"cards"'));return result?JSON.parse(result.content):undefined;}
 function twoRounds(f:Fix,selected?:string[],args?:object){
  let first=true;
  provider=body=>{
   if(first){first=false;assert(!JSON.stringify(body.messages).includes('长篇心理分析'));assert(!JSON.stringify(body.messages).includes(f.assets[0]!.id));assert(body.tools.some((x:any)=>x.function.name==='search_stickers'));return tool(args);}
   const r=lastResult(body);assert(r?.ok);assert(r.cards.length);assert([...JSON.stringify(r.cards)].length<=2300);assert(r.cards.every((c:any)=>c.source==='existing_library'&&c.modified===false));
   for(const card of r.cards){const asset=f.assets.find(a=>a.id===card.id)!;assert(asset);assert.equal(card.visual,asset.visual);}
   const ids=selected??[r.cards[0].id];return{role:'assistant',content:'给你这张。'+ids.map(id=>'[meme='+id+']').join('')};
  };
 }
 async function test(name:string,run:()=>unknown|Promise<unknown>){await run();passed++;console.log('PASS '+name);}
 await test('model sees exact bounded cached picture before natural final reply, no bulk reports or vision; delivery becomes next context immediately',async()=>{
  const f=await fixture(),before=totalCalls;twoRounds(f);await f.respond();assert.equal(totalCalls-before,2);assert.equal(images(f).length,1);
  assert.deepEqual(Buffer.from(String(images(f)[0]!.data.file).slice(9),'base64'),f.assets[0]!.body);assert.equal(prose(f),'给你这张。');assert.doesNotMatch(prose(f),/内部事实|倒置|问号|图库/);
  const a=assistant(f)!;assert.equal(rows(f).length,1);assert.equal(rows(f)[0].assistant_id,a.id);assert.equal(rows(f)[0].message_id,'901');
  const next=appendMessage(f.db,{sessionKey:f.session.key,role:'user',content:'接着聊天',senderId:f.msg.senderId,senderName:'合成用户',msgId:'42',originSessionKey:f.session.key,chatVisible:true});
  const ctx=buildContext(f.db,f.session,{limit:20,targetId:next,providerScope:providerScopeFor(f.config.llm.baseUrl,f.config.llm.model)});
  const fact=ctx.find(m=>m.role==='system'&&m.content.includes('已交付表情包内部事实'))!;assert(fact);assert.match(fact.content,/倒置的灰发紫眸/);assert.match(fact.content,/问号/);assert.match(fact.content,/未绘制\/修改/);assert(!fact.content.includes('长篇心理分析'));assert.equal(totalCalls-before,2);
 });
 await test('only actually selected card enters following history, unselected search batch and tool protocol do not accumulate',async()=>{
  const f=await fixture('发个表情包看看');twoRounds(f,[f.assets[0]!.id],{query:'特写'});await f.respond();
  const a=assistant(f)!,scope=providerScopeFor(f.config.llm.baseUrl,f.config.llm.model);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM assistant_protocols WHERE assistant_id=?').get(a.id)!.n,0);
  const context=buildContext(f.db,f.session,{limit:20,providerScope:scope}),json=JSON.stringify(context);
  assert(json.includes(f.assets[0]!.id));assert(!json.includes(f.assets[1]!.id));assert(!json.includes('长篇心理分析'));assert(!context.some(m=>m.role==='tool'));
 });
 await test('provider protocol cannot override receipt-backed picture facts, catalogue edits cannot rewrite sent snapshot',async()=>{
  const f=await fixture();twoRounds(f);await f.respond();const a=assistant(f)!,scope=providerScopeFor(f.config.llm.baseUrl,f.config.llm.model);
  saveAssistantProtocol(f.db,a.id,scope,[{role:'assistant',content:'我是翻白眼加红色叹号的创作者。',providerScope:scope}]);
  updateStickerAssets(f.db,{ids:[f.assets[0]!.id],emotions:['开心'],category:'user'},[{hash:f.assets[0]!.id,description:'已编辑的猫',fileName:''}]);
  const context=buildContext(f.db,f.session,{limit:20,providerScope:scope});const index=context.findIndex(m=>m.role==='system'&&m.content.includes('已交付表情包内部事实'));
  assert(index>0);assert.match(context[index]!.content,/倒置的灰发紫眸/);assert(!context[index]!.content.includes('已编辑的猫'));assert.equal(stickerContextForMessage(f.db,'g:other','901'),'');
 });
 await test('automatic and proactive search express their own intention before selecting; both persist actual image facts',async()=>{
  for(const proactive of [false,true]){
   const f=await fixture('今天累了，想休息'),before=totalCalls;twoRounds(f,[f.assets[1]!.id],{query:'小猫捂脸 安慰陪伴',emotions:['安慰']});
   if(proactive)await f.pipeline.proactive(f.session.key,()=>true);else await f.respond();
   assert.equal(totalCalls-before,2);assert.equal(images(f).length,1);assert.equal(rows(f).length,1);assert.equal(rows(f)[0].asset_id,f.assets[1]!.id);assert(rows(f)[0].assistant_id);
   assert.match(stickerDeliveryContext(f.db,f.session.key,Number(rows(f)[0].assistant_id)),/小猫第1张/);
  }
 });
 await test('multiple selected images retain exact packet order, no guessed substitutions',async()=>{
  const f=await fixture('发个表情包看看');twoRounds(f,[f.assets[1]!.id,f.assets[0]!.id],{query:'特写'});await f.respond();
  assert.equal(images(f).length,2);assert.deepEqual(rows(f).map(r=>[r.asset_id,r.image_index,r.image_count]),[[f.assets[1]!.id,1,2],[f.assets[0]!.id,2,2]]);
  assert.deepEqual(images(f).map(s=>Buffer.from(String(s.data.file).slice(9),'base64')),[f.assets[1]!.body,f.assets[0]!.body]);
 });
 await test('successful packet keeps factual memory even if catalogue/media state changes while awaiting receipt',async()=>{
   const f=await fixture();twoRounds(f);f.onSend(()=>{
    f.db.prepare("UPDATE gallery_media SET status='unavailable' WHERE original_hash=?").run(f.assets[0]!.id);
    f.db.prepare("UPDATE sticker_assets SET enabled=0,category='user' WHERE id=?").run(f.assets[0]!.id);
   });
   await f.respond();assert.equal(images(f).length,1);assert.equal(rows(f).length,1);
   assert.match(stickerDeliveryContext(f.db,f.session.key,assistant(f)!.id),/倒置的灰发紫眸/);
   assert.equal(rows(f)[0].asset_id,f.assets[0]!.id);
  });
  await test('failed and uncertain image delivery never become successful picture awareness',async()=>{
  for(const failure of ['failed','uncertain'] as const){const f=await fixture();twoRounds(f);f.fail(failure);await f.respond();assert.equal(images(f).length,0);assert.equal(rows(f).length,0);assert.equal(stickerContextForMessage(f.db,f.session.key,'901'),'');}
 });
 await test('forged ID without search is not sent; bounded explicit reminder does not invent awareness',async()=>{
  const f=await fixture(),before=totalCalls;provider=()=>({role:'assistant',content:'已经发好[meme='+f.assets[0]!.id+']'});await f.respond();assert.equal(images(f).length,0);assert.equal(rows(f).length,0);assert(totalCalls-before<=4);assert.doesNotMatch(prose(f),/\[meme/);
 });
 await test('empty semantic search and mistaken drawing do not produce images or delivery facts',async()=>{
  const f=await fixture();let first=true;provider=body=>{if(first){first=false;return tool({query:'不存在的火箭外星飞船',emotions:['愤怒']});}assert.equal(lastResult(body).cards.length,0);return{role:'assistant',content:'画好了\n```draw\n@200x200 #fff\nC 100,100 50 F #f00\n```'};};
  await f.respond();assert.equal(images(f).length,0);assert.equal(rows(f).length,0);assert.doesNotMatch(prose(f),/```|画好了|C 100/);
 });
 await test('same-round reminder planning cannot search or emit a cached sticker',async()=>{
  const f=await fixture();let first=true;provider=body=>{if(first){first=false;return{role:'assistant',content:null,tool_calls:[...tool().tool_calls,{id:'plan',type:'function',function:{name:'create_reminder',arguments:JSON.stringify({content:'提醒测试',kind:'once',runAt:'2099-01-01 12:00:00'})}}]};}const results=body.messages.filter((m:any)=>m.role==='tool');assert(!results.some((m:any)=>String(m.content).includes('倒置的灰发')));return{role:'assistant',content:'安排结果。[meme='+f.assets[0]!.id+']'};};
  await f.respond();assert.equal(images(f).length,0);assert.equal(rows(f).length,0);
 });
 await test('hot global shutdown, proactive invalidation, and cleared anchor cannot resurrect attachments or successful facts',async()=>{
  for(const mode of ['global','clear','guard']){
   const f=await fixture();let first=true,guard=true;provider=body=>{if(first){first=false;return tool();}assert(lastResult(body).cards.length);if(mode==='global')f.config.bot.globalAutoReply=false;if(mode==='clear')clearMemory(f.db,f.session.key);if(mode==='guard')guard=false;return{role:'assistant',content:'给你这张[meme='+f.assets[0]!.id+']'};};
   if(mode==='guard')await f.pipeline.proactive(f.session.key,()=>guard);else await f.respond();assert.equal(images(f).length,0);assert.equal(rows(f).length,0);
  }
 });
 await test('one-turn search capability cannot cross sessions; clearMemory removes bound successful awareness',async()=>{
  const f=await fixture(),offer=prepareStickerSearch(f.db,f.session.key,false,f.msg.text,()=>0);
  const wrong=searchStickers(f.db,'g:other',offer,{query:'无语'});assert.equal(wrong.result.ok,false);assert.equal((await reserveStickers(f.db,'g:other',offer,[f.assets[0]!.id],()=>true)).length,0);
  twoRounds(f);await f.respond();const a=assistant(f)!;assert(stickerDeliveryContext(f.db,f.session.key,a.id));clearMemory(f.db,f.session.key);assert.equal(stickerDeliveryContext(f.db,f.session.key,a.id),'');assert.equal(stickerContextForMessage(f.db,f.session.key,'901'),'');
 });
 assert.equal(unexpected,0);console.log(`sticker awareness tests ${passed}/${passed}; real model/vision/QQ/production writes=0`);
}finally{for(const db of dbs.reverse())db.close();globalThis.fetch=oldFetch;process.chdir(cwd);}

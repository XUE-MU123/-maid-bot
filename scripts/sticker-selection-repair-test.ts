// Explicit selection repair contract. Temporary cwd, in-memory DB and injected media only.
// No production config/DB, real provider, QQ connection, or downloaded images are used.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createCanvas } from '@napi-rs/canvas';
import type { Config, NormalizedMessage, Segment } from '../src/core/types.ts';
import type { VisionMediaStore } from '../src/core/vision-media.ts';
const previousCwd=process.cwd(),previousFetch=globalThis.fetch,previousLog=console.log;
process.chdir(mkdtempSync(join(tmpdir(),'sticker-selection-repair-')));
const dbs:DatabaseSync[]=[],events:any[]=[];
let provider:(body:any)=>any=()=>{throw Error('No synthetic response');};
let calls=0,unexpected=0,passed=0;
console.log=(...values:unknown[])=>{
 for(const value of values){const text=String(value),start=text.indexOf('@event ');if(start<0)continue;
  const raw=text.slice(start+7).replace(/\x1b\[[0-9;]*m/g,'');try{events.push(JSON.parse(raw));}catch{}}
};
globalThis.fetch=async(input,init)=>{
 if(String(input)!=='https://selection-repair.invalid/v1/chat/completions'||init?.method!=='POST'){unexpected++;throw Error('Unapproved network blocked');}
 calls++;const message=provider(JSON.parse(String(init.body)));
 return new Response(JSON.stringify({choices:[{message,finish_reason:message.tool_calls?.length?'tool_calls':'stop'}],usage:{prompt_tokens:40000,completion_tokens:30}}),{headers:{'content-type':'application/json'}});
};
try{
 const {migrate}=await import('../src/core/db.ts');const {DEFAULT_CONFIG}=await import('../src/core/config.ts');
 const {configureGalleryMedia,prepareGalleryMedia}=await import('../src/core/gallery-media.ts');
 const {initStickers,syncStickerDescription,getStickerConfig,setStickerConfig}=await import('../src/modules/stickers.ts');
 const {Pipeline}=await import('../src/modules/pipeline.ts');const {ensureSession}=await import('../src/modules/session.ts');
 const {appendMessage,buildContext}=await import('../src/modules/memory.ts');const {setLevel}=await import('../src/core/logger.ts');setLevel('info');
 const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
 function store():VisionMediaStore{const data=new Map<string,Buffer>();return{save:(id,body)=>{data.set(id,Buffer.from(body));return true;},read:id=>{const body=data.get(id);return body?{body:Buffer.from(body),mime:'image/png'}:null;}};}
 async function fixture(text='发一个难过的表情包',count=4){
  const db=new DatabaseSync(':memory:');dbs.push(db);migrate(db);initStickers(db);
  const originalStore=store();configureGalleryMedia(db,{originalStore,thumbnailStore:store(),localLoader:null});
  const assets:Array<{id:string;body:Buffer;visual:string}>=[];
  for(let i=0;i<count;i++){
   const canvas=createCanvas(12,10),g=canvas.getContext('2d');g.fillStyle=`rgb(${25+i*30},80,160)`;g.fillRect(0,0,12,10);
   const body=canvas.toBuffer('image/png'),id=sha(body),visual=`第${i+1}只灰色小猫低头流泪，脸旁有蓝色泪珠。`;
   assert(await prepareGalleryMedia(db,id,body));syncStickerDescription(db,id,`简述：${visual}\n分类：表情包\n情绪标签：难过\n大概内容：${visual}\n表达含义：SECRET_REPORT_SHOULD_NOT_BE_LOGGED`);
   assets.push({id,body,visual});
  }
  setStickerConfig(db,{...getStickerConfig(db),enabled:true,ordinaryEnabled:true,probability:0,cooldownSeconds:0,hourlyLimit:0,repeatSeconds:0,maxPerReply:1});
  const config:Config=structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;config.bot.selfIds=['990001'];config.bot.autoFavor=false;config.bot.cooldownMs=0;config.bot.triggerCooldownMs=0;config.bot.dedupeWindowMs=0;config.bot.splitReply=false;config.bot.sendIntervalMs=0;config.vision.enabled=false;config.render.enabled=true;
  config.llm={...config.llm,mock:false,baseUrl:'https://selection-repair.invalid/v1',model:'synthetic',apiKey:'synthetic-selection-secret',fallback:{baseUrl:'',apiKey:'',model:''}};
  const packets:Segment[][]=[];
  const send=async(_id:string,packet:Segment[])=>{packets.push(packet);return String(900+packets.length);};
  const client={getGroupInfo:async()=>({group_name:'合成群'}),getGroupMemberInfo:async()=>({role:'member',nickname:'合成成员'}),getGroupMemberList:async()=>[],getMsg:async()=>null,getStatus:()=>({selfId:'990001'}),sendGroupMsg:send,sendPrivateMsg:send};
  const pipeline=new Pipeline({config,db,client:client as any});pipeline.setBotNames(['合成助手']);
  const session=ensureSession(db,'p:990002','private','990002','合成私聊',config.defaults);
  const msg:NormalizedMessage={sessionKey:session.key,type:'private',targetId:'990002',sessionName:'合成私聊',senderId:'990002',senderName:'合成用户',senderRole:'',senderTitle:'',messageId:'41',text,images:[],imageFiles:[],atSelf:false,atOthers:[],replyTo:null,quotedText:null,raw:{},time:0};
  const incomingId=appendMessage(db,{sessionKey:session.key,role:'user',content:text,senderId:msg.senderId,senderName:msg.senderName,msgId:msg.messageId,originSessionKey:session.key,chatVisible:true});
  return{db,config,pipeline,session,msg,assets,packets,incomingId,breakMedia:()=>{originalStore.read=()=>null;},respond:()=> (pipeline as any).respond({session,msg,incomingId}) as Promise<void>};
 }
 type Fix=Awaited<ReturnType<typeof fixture>>;
 const prose=(f:Fix)=>f.packets.flat().filter(s=>s.type==='text').map(s=>String(s.data.text)).join('\n');
 const images=(f:Fix)=>f.packets.flat().filter(s=>s.type==='image');
 const tool=(args:object={query:'难过',emotions:['难过']})=>({role:'assistant',content:null,tool_calls:[{id:'search-1',type:'function',function:{name:'search_stickers',arguments:JSON.stringify(args)}}]});
 const answer=(content:string)=>({role:'assistant',content});
 function result(body:any){const row=body.messages.findLast((m:any)=>m.role==='tool'&&String(m.content).includes('"cards"'));assert(row,'current search result is present');return JSON.parse(row.content);}
 function actions(start:number){return events.slice(start).filter(e=>e.kind==='action');}
 function codePresent(start:number,code:string){return actions(start).some(e=>String(e.message??'').includes(code)||String(e.details??'').includes(code));}
 function assertDiagnostic(start:number,code:string){assert(codePresent(start,code),`missing diagnostic code ${code}: ${JSON.stringify(actions(start))}`);
  const diagnostics=actions(start).filter(e=>String(e.message??'').startsWith('表情包流程：'));
  const decoded=diagnostics.map(e=>JSON.parse(e.details));assert(decoded.some(d=>d.code===code));
  for(const d of decoded){assert.equal(typeof d.stage,'string');for(const key of ['candidateCount','selectedCount','validCount'])assert(Number.isSafeInteger(d[key])&&d[key]>=0,key);}
  const encoded=JSON.stringify(diagnostics);assert(!encoded.includes('SECRET_REPORT_SHOULD_NOT_BE_LOGGED'));assert(!encoded.includes('synthetic-selection-secret'));assert(!encoded.includes('第1只灰色小猫'));
 }
 function historyText(f:Fix){return String(f.db.prepare("SELECT content FROM messages WHERE role='assistant' AND chat_visible=1 ORDER BY id DESC LIMIT 1").get()?.content??'');}
 async function test(name:string,fn:()=>unknown|Promise<unknown>){await fn();passed++;previousLog('PASS '+name);}

 await test('normal search then valid selection remains two calls with exact cached picture and immediate memory',async()=>{
  const f=await fixture(),before=calls;let step=0;provider=body=>{step++;if(step===1)return tool();const r=result(body);assert.equal(r.cards.length,4);assert.equal(r.cards[0].source,'existing_library');return answer(`给你这张。[meme=${r.cards[0].id}]`);};
  await f.respond();assert.equal(calls-before,2);assert.equal(images(f).length,1);assert.equal(prose(f),'给你这张。');assert.equal(historyText(f),prose(f));
  const delivery=f.db.prepare('SELECT * FROM sticker_deliveries').get()!;assert(delivery.assistant_id);assert.equal(delivery.message_id,'901');
  const selected=f.assets.find(a=>a.id===delivery.asset_id)!;assert.deepEqual(Buffer.from(String(images(f)[0]!.data.file).slice(9),'base64'),selected.body);
  assert(JSON.stringify(buildContext(f.db,f.session,{limit:10})).includes(selected.visual));
 });
 await test('an explicit draft before searching is corrected by asking for search, not final-only output',async()=>{
   const f=await fixture(),before=calls;let step=0;provider=body=>{
    if(++step===1)return answer('已经给你找好了。');
    if(step===2){const correction=body.messages.filter((m:any)=>m.role==='system').at(-1)?.content??'';
     assert.match(correction,/上条是草稿。先调用search_stickers，核对候选画面和用户要求/);
     assert.doesNotMatch(correction,/不要再调用工具/);return tool();}
    assert.equal(step,3);return answer(`给你这张。[meme=${result(body).cards[0].id}]`);
   };
   await f.respond();assert.equal(calls-before,3);assert.equal(images(f).length,1);assert.equal(prose(f),'给你这张。');
  });
  const badCases=[
  {label:'missing ID',bad:()=> '给你这张难过表情包。',code:'SELECTION_MISSING'},
  {label:'unknown ID',bad:()=> `[meme=${'f'.repeat(64)}]`,code:'SELECTION_INVALID'},
  {label:'ID inside fenced text',bad:(id:string)=>`\`\`\`text\n[meme=${id}]\n\`\`\``,code:'SELECTION_INVALID'},
  {label:'only picture description',bad:()=> '这是一只低头流泪的小猫。',code:'SELECTION_MISSING'},
 ];
 for(const c of badCases)await test(c.label+' receives exactly one selection repair with real cards, then succeeds on call three',async()=>{
  const f=await fixture(),before=calls,start=events.length;let step=0,pick='';provider=body=>{step++;if(step===1)return tool();const r=result(body);assert.equal(r.cards.length,4);pick=r.cards[0].id;if(step===2)return answer(c.bad(pick));assert.equal(step,3,'repair is bounded to one extra call');const correction=body.messages.filter((m:any)=>m.role==='system').at(-1)?.content??'';assert(correction.includes(pick),'selection repair repeats real current IDs');assert(correction.includes(r.cards[0].visual),'selection repair contains accurate card visual');assert.match(correction,/上条是草稿。不要再调用工具。/);assert.match(correction,/\[meme=完整候选ID\].*\[meme=none\]/);assert.doesNotMatch(correction,/只纠正本轮这一次/);return answer(`给你这张。[meme=${pick}]`);};
  await f.respond();assert.equal(calls-before,3);assert.equal(images(f).length,1);assertDiagnostic(start,c.code);
  const failure=actions(start).map(e=>{try{return JSON.parse(e.details);}catch{return null;}}).find(d=>d?.code===c.code);assert.equal(failure?.candidateCount,4);assert.equal(failure?.validCount,0);
  assert.equal(historyText(f),'给你这张。');assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM assistant_protocols').get()!.n,0);
 });
 await test('selection repair rejects a new tool call without making another model request',async()=>{
   const f=await fixture(),before=calls,start=events.length;let step=0;
   provider=()=>{if(++step===1)return tool();if(step===2)return answer('给你一张。');return tool();};
   await f.respond();assert.equal(calls-before,3);assert.equal(images(f).length,0);
   assertDiagnostic(start,'REPAIR_TOOL_CALL_REJECTED');
  });
  await test('repeated invalid final replies are bounded and never masquerade as cooldown or enter raw history',async()=>{
  const f=await fixture(),before=calls,start=events.length;let step=0;provider=()=>++step===1?tool():answer('已经发好了，请看图片。');
  await f.respond();assert.equal(calls-before,3);assert.equal(images(f).length,0);assertDiagnostic(start,'SELECTION_MISSING');assert.doesNotMatch(prose(f),/冷却|避重|图片已不可用/);assert.equal(historyText(f),prose(f));assert.match(prose(f),/已经发好|挑|再点我|表情包/);
 });
 await test('explicit candidate rejection is not repaired or randomly sent',async()=>{
  const f=await fixture(),before=calls,start=events.length;let step=0;provider=()=>++step===1?tool():answer('这些候选不合适，先不发。[meme=none]');
  await f.respond();assert.equal(calls-before,2);assert.equal(images(f).length,0);assert.doesNotMatch(prose(f),/冷却|避重|图片已不可用|meme=none/);assertDiagnostic(start,'SELECTION_DECLINED');assert.equal(historyText(f),prose(f));
 });
 await test('skip stays skip even after successful search and receives no repair',async()=>{
  const f=await fixture(),before=calls;let step=0;provider=()=>++step===1?tool():answer('[跳过]');await f.respond();assert.equal(calls-before,2);assert.equal(f.packets.length,0);
 });
 await test('no match returns SEARCH_NO_MATCH, not generic cooling text and not a selection repair',async()=>{
  const f=await fixture('发一个难过的表情包',0),before=calls,start=events.length;let step=0;provider=body=>{if(++step===1)return tool();assert.equal(result(body).cards.length,0);return answer('没有合适图片。');};
  await f.respond();assert.equal(calls-before,2);assert.equal(images(f).length,0);assertDiagnostic(start,'SEARCH_NO_MATCH');assert.doesNotMatch(prose(f),/冷却|避重|图片已不可用/);
 });
 await test('partial empty search identifies SEARCH_PARTIAL instead of declaring catalogue exhausted or cooling',async()=>{
  const f=await fixture(),before=calls,start=events.length;
  const asset=f.db.prepare('SELECT * FROM sticker_assets LIMIT 1').get()!,media=f.db.prepare('SELECT * FROM gallery_media LIMIT 1').get()!;
  const put=(table:string,row:Record<string,any>)=>{const keys=Object.keys(row);f.db.prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(()=>'?').join(',')})`).run(...keys.map(k=>row[k]));};
  f.db.exec('BEGIN');for(let n=0;n<2100;n++){const id=n.toString(16).padStart(64,'0');put('sticker_assets',{...asset,id});put('gallery_media',{...media,original_hash:id});}f.db.exec('COMMIT');
  let step=0;provider=body=>{if(++step===1)return tool({query:'完全不存在的火箭飞船'});const r=result(body);assert.equal(r.partial,true);assert.equal(r.cards.length,0);return answer('暂时没有找到贴切图片。');};
  await f.respond();assert.equal(calls-before,2);assert.equal(images(f).length,0);assertDiagnostic(start,'SEARCH_PARTIAL');assert.doesNotMatch(prose(f),/冷却|避重/);
 });
 await test('invalid search parameters are diagnosed and do not trigger missing-selection repair',async()=>{
  const f=await fixture(),before=calls,start=events.length;let step=0;provider=()=>++step===1?tool({query:'难过',emotions:['未注册情绪']}):answer('暂时无法查询。');
  await f.respond();assert.equal(calls-before,2);assert.equal(images(f).length,0);assertDiagnostic(start,'SEARCH_INVALID');assert.doesNotMatch(prose(f),/冷却|避重/);
 });
 await test('closed sending rules do not expose search tools or add a correction request',async()=>{
  const f=await fixture(),before=calls,start=events.length;setStickerConfig(f.db,{...getStickerConfig(f.db),enabled:false});provider=body=>{assert(!body.tools?.some((t:any)=>t.function.name==='search_stickers'));return answer('发送已关闭。');};
  await f.respond();assert.equal(calls-before,1);assert.equal(images(f).length,0);assert.match(prose(f),/不发图|关闭/);
 });
 await test('valid selection whose local media fails reports MEDIA_UNAVAILABLE, never cooling and no success facts',async()=>{
  const f=await fixture(),start=events.length;let step=0;provider=body=>{if(++step===1)return tool();const id=result(body).cards[0].id;f.breakMedia();return answer(`给你这张。[meme=${id}]`);};
  await f.respond();assert.equal(images(f).length,0);assertDiagnostic(start,'MEDIA_UNAVAILABLE');assert.doesNotMatch(prose(f),/冷却|避重/);assert.equal(historyText(f),prose(f));
 });
 assert.equal(unexpected,0);previousLog(`sticker selection repair ${passed}/${passed}; real model/vision/QQ/production writes=0`);
}finally{for(const d of dbs.reverse())d.close();globalThis.fetch=previousFetch;console.log=previousLog;process.chdir(previousCwd);}

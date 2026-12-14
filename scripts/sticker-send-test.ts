// Isolated real pipeline + synthetic model/QQ; never opens production DB or calls remote APIs.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createCanvas } from '@napi-rs/canvas';
import type { VisionMediaStore } from '../src/core/vision-media.ts';
import type { Segment } from '../src/core/types.ts';

const savedCwd=process.cwd(); process.chdir(mkdtempSync(join(tmpdir(),'sticker-send-test-')));
const { migrate } = await import('../src/core/db.ts');
const { DEFAULT_CONFIG } = await import('../src/core/config.ts');
const { configureGalleryMedia, prepareGalleryMedia } = await import('../src/core/gallery-media.ts');
const { initStickers, syncStickerDescription, getStickerConfig, setStickerConfig, updateStickerAssets } = await import('../src/modules/stickers.ts');
const { initStickerUses, offerStickers, parseStickerChoice, reserveStickers, settleStickers, validReservedStickers } = await import('../src/modules/sticker-send.ts');
const { Pipeline } = await import('../src/modules/pipeline.ts');
const { ensureSession } = await import('../src/modules/session.ts');

const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
function store():VisionMediaStore {
 const map=new Map<string,Buffer>();
 return {save:(h:string,b:Buffer)=>{map.set(h,Buffer.from(b));return true;},read:(h:string)=>{const body=map.get(h);return body?{body:Buffer.from(body),mime:'image/png'}:null;}} as VisionMediaStore;
}
let passed=0;
async function test(name:string,fn:()=>void|Promise<void>){await fn();console.log('PASS '+name);passed++;}
async function fixture(n=2){
 const db=new DatabaseSync(':memory:');migrate(db);initStickers(db);initStickerUses(db);
 configureGalleryMedia(db,{originalStore:store(),thumbnailStore:store(),localLoader:null});
 const ids:string[]=[];
 for(let i=0;i<n;i++){
  const c=createCanvas(12,12),ctx=c.getContext('2d');ctx.fillStyle=`rgb(${20+i*20},120,80)`;ctx.fillRect(0,0,12,12);
  const body=c.toBuffer('image/png'),id=hash(body);assert(await prepareGalleryMedia(db,id,body));ids.push(id);
  syncStickerDescription(db,id,'简述：开心的小猫'+i+'\n分类：表情包\n情绪：开心、调侃\n大概内容：猫笑了。');
 }
 setStickerConfig(db,{...getStickerConfig(db),probability:100,cooldownSeconds:0,hourlyLimit:0,repeatSeconds:0,maxPerReply:1});
 return {db,ids};
}
function used(db:DatabaseSync){return db.prepare('SELECT * FROM sticker_uses ORDER BY rowid').all() as Array<{status:string;asset_id:string;message_id:string;session_key:string}>;}
try {
 await test('parse actual control tags; reject fake ids/URL and preserve fenced code',()=>{
  const id='a'.repeat(64),text=`回答[meme=${id}][meme=bad]\n\`\`\`text\n[meme=${id}]\n\`\`\``;
  const r=parseStickerChoice(text);assert.deepEqual(r.ids,[id]);assert.match(r.text,/\[meme=/);assert.doesNotMatch(r.text,/bad/);
 });
 await test('matching closing fence consumes adjacent controls, not enclosed examples',()=>{
   const id='a'.repeat(64), second='b'.repeat(64), example='c'.repeat(64);
   for(const fence of ['```','````','~~~']) {
    const code=`${fence}draw\nT 20,20 "[meme=${example}]" #FFFFFF 12\n${fence}`;
    const result=parseStickerChoice(`正文\n${code}[meme=${id}] [meme: ${second}][meme=${id}][meme=invalid]\n结尾`);
    assert.deepEqual(result,{text:`正文\n${code}\n结尾`,ids:[id,second]});
   }
   assert.deepEqual(parseStickerChoice('```draw\n@200x200\n``` [meme=none]'),{text:'```draw\n@200x200\n```',ids:[],declined:true});
  });
  await test('short, mismatched or non-closing fence lines cannot activate tags',()=>{
   const tag=`[meme=${'a'.repeat(64)}]`;
   for(const tail of ['```'+tag,'~~~~'+tag,'````code '+tag,'````'+tag+' AFTER']) {
    const text=['````text',tail,tag,'````'].join('\n');
    assert.deepEqual(parseStickerChoice(text),{text,ids:[]});
   }
  });
  await test('probability 0 no offer, 100 always opportunity, independent mode switches',async()=>{
  const {db}=await fixture();try{
   setStickerConfig(db,{...getStickerConfig(db),probability:0});assert.equal(offerStickers(db,'g:1').ids.size,0);
   setStickerConfig(db,{...getStickerConfig(db),probability:100});assert.equal(offerStickers(db,'g:1',false,()=>0.9999).ids.size,2);
   assert.equal(offerStickers(db,'g:1',true).ids.size,0);
   setStickerConfig(db,{...getStickerConfig(db),proactiveEnabled:true});assert.equal(offerStickers(db,'g:1',true).ids.size,2);
  }finally{db.close();}
 });
 await test('global source-independent offers, but frequency uses real target session',async()=>{
  const {db,ids}=await fixture();try{
   const offer=offerStickers(db,'p:2');assert(offer.ids.has(ids[0]!));
   const a=await reserveStickers(db,'p:2',offer,[ids[0]!],()=>true);assert.equal(a.length,1);settleStickers(db,a,'sent','10');
   setStickerConfig(db,{...getStickerConfig(db),cooldownSeconds:100000});
   assert.equal(offerStickers(db,'p:2').ids.size,0);assert.equal(offerStickers(db,'g:3').ids.size,2);
  }finally{db.close();}
 });
 await test('large user settings retained exactly; count above old one-image suggestion works',async()=>{
  const {db,ids}=await fixture(4);try{
   const c={...getStickerConfig(db),maxPerReply:1000,hourlyLimit:99999,cooldownSeconds:0,repeatSeconds:0};
   setStickerConfig(db,c);assert.deepEqual(getStickerConfig(db),c);
   const offer=offerStickers(db,'g:1'),a=await reserveStickers(db,'g:1',offer,ids,()=>true);assert.equal(a.length,4);
   settleStickers(db,a,'sent','12');assert.equal(used(db).filter(u=>u.status==='sent').length,4);
  }finally{db.close();}
 });
 await test('hourly cap, cooldown and same-hash avoidance follow settings without clamping',async()=>{
  const {db,ids}=await fixture();try{
   setStickerConfig(db,{...getStickerConfig(db),hourlyLimit:1,maxPerReply:8});
   const o=offerStickers(db,'g:1'),a=await reserveStickers(db,'g:1',o,ids,()=>true);assert.equal(a.length,1);settleStickers(db,a,'sent','13');
   assert.equal(offerStickers(db,'g:1').ids.size,0);
   setStickerConfig(db,{...getStickerConfig(db),hourlyLimit:0,repeatSeconds:100});
   const next=offerStickers(db,'g:1');assert(!next.ids.has(a[0]!.id));assert.equal(next.ids.size,1);
  }finally{db.close();}
 });
 await test('hot settings and manual move revalidated after model; invalid candidate not sent',async()=>{
  const {db,ids}=await fixture();try{
   const o=offerStickers(db,'g:1');setStickerConfig(db,{...getStickerConfig(db),enabled:false});
   assert.equal((await reserveStickers(db,'g:1',o,ids,()=>true)).length,0);
   setStickerConfig(db,{...getStickerConfig(db),enabled:true});
   updateStickerAssets(db,{ids:[ids[0]!],category:'user'},[{hash:ids[0]!,description:'简述：猫',fileName:''}]);
   assert.equal((await reserveStickers(db,'g:1',o,[ids[0]!, 'f'.repeat(64)],()=>true)).length,0);
  }finally{db.close();}
 });
 await test('failed releases reservation; invalid receipt uncertain not fake success; no auto resend',async()=>{
  const {db,ids}=await fixture();try{
   const o=offerStickers(db,'g:1'),a=await reserveStickers(db,'g:1',o,[ids[0]!],()=>true);
   settleStickers(db,a,'failed');assert.equal(used(db)[0]!.status,'failed');
   const b=await reserveStickers(db,'g:1',o,[ids[0]!],()=>true);settleStickers(db,b,'sent','0');
   assert.equal(used(db)[1]!.status,'uncertain');assert.equal(used(db)[1]!.message_id,'');
  }finally{db.close();}
 });
 await test('send-time hot cooldown/repeat changes exclude own reservation but respect earlier receipts',async()=>{
  const {db,ids}=await fixture();try{
   const offer=offerStickers(db,'g:1');
   const first=await reserveStickers(db,'g:1',offer,[ids[0]!],()=>true);settleStickers(db,first,'sent','99');
   const next=await reserveStickers(db,'g:1',offer,[ids[1]!],()=>true);assert(validReservedStickers(db,next,offer,'g:1'));
   setStickerConfig(db,{...getStickerConfig(db),cooldownSeconds:1000});assert(!validReservedStickers(db,next,offer,'g:1'));settleStickers(db,next,'failed');
   setStickerConfig(db,{...getStickerConfig(db),cooldownSeconds:0});
   const same=await reserveStickers(db,'g:1',offer,[ids[0]!],()=>true);assert(validReservedStickers(db,same,offer,'g:1'));
   setStickerConfig(db,{...getStickerConfig(db),repeatSeconds:1000});assert(!validReservedStickers(db,same,offer,'g:1'));settleStickers(db,same,'failed');
  }finally{db.close();}
 });
 const oldFetch=globalThis.fetch;
 try {
  let model:(body:any)=>string=()=>'',calls=0;
  globalThis.fetch=async(input,init)=>{
   assert.equal(String(input),'https://sticker-test.invalid/v1/chat/completions');calls++;
    const body=JSON.parse(String(init?.body));
    const lastUser=body.messages.findLastIndex((m:any)=>m.role==='user');
    const searched=body.messages.slice(lastUser+1).some((m:any)=>m.role==='tool' && String(m.content).includes('"cards"'));
    const canSearch=body.tools?.some((t:any)=>t.function?.name==='search_stickers');
    // New contract: inspect cached cards in a standard tool round before final prose.
    const message:any=canSearch&&!searched ? {role:'assistant',content:null,tool_calls:[{id:'search-fixture',type:'function',function:{name:'search_stickers',arguments:JSON.stringify({query:'开心的小猫',emotions:['开心']})}}]} : {role:'assistant',content:model(body)};
    return new Response(JSON.stringify({choices:[{message,finish_reason:message.tool_calls?'tool_calls':'stop'}],usage:{prompt_tokens:40000,completion_tokens:20}}),{headers:{'content-type':'application/json'}});
  };
  async function pipelineFixture(n=2){
   const f=await fixture(n),config=structuredClone(DEFAULT_CONFIG);config.bot.autoFavor=false;config.bot.cooldownMs=0;config.bot.triggerCooldownMs=0;config.bot.dedupeWindowMs=0;config.bot.sendIntervalMs=0;config.bot.maxSegmentChars=80;config.bot.splitReply=true;config.bot.selfIds=['990001'];config.vision.enabled=false;config.render.enabled=false;
   config.llm={...config.llm,mock:false,baseUrl:'https://sticker-test.invalid/v1',apiKey:'synthetic-key',model:'synthetic',fallback:{baseUrl:'',apiKey:'',model:''}};
   const sent:Segment[][]=[];let failAfter=-1;let delivery='failed';
   const client={getGroupInfo:async()=>({group_name:'测试群'}),getGroupMemberInfo:async()=>({role:'member',nickname:'测试'}),getGroupMemberList:async()=>[],getMsg:async()=>null,getStatus:()=>({selfId:'990001'}),sendGroupMsg:async(_id:string,p:Segment[])=>{if(sent.length===failAfter)throw Object.assign(new Error('synthetic send'),{delivery});sent.push(p);return String(sent.length+100);},sendPrivateMsg:async(_id:string,p:Segment[])=>{sent.push(p);return String(sent.length+100);}};
   const p=new Pipeline({db:f.db,config,client:client as any});p.setBotNames(['测试柚子']);
   const session=ensureSession(f.db,'g:980001','group','980001','测试群',config.defaults);
   const msg={sessionKey:session.key,type:'group',targetId:'980001',sessionName:'测试群',senderId:'990002',senderName:'测试用户',senderRole:'member',senderTitle:'',messageId:'42',text:'今天好开心',images:[],imageFiles:[],atSelf:true,atOthers:[],replyTo:null,quotedText:null,raw:{},time:0};
   return {...f,config,p,sent,session,msg,fail:(index:number,d='failed')=>{failAfter=index;delivery=d;}};
  }
  await test('real Pipeline ordinary reply adds selected image once despite multiple text chunks and two model calls without vision',async()=>{
   const f=await pipelineFixture();try{
    const before=calls;model=body=>{const system=body.messages[0].content;
     assert.match(system,/【表情包搜索】[\s\S]*需要找现成表情包时，调用search_stickers/);
     assert.match(system,/只从本轮返回的cards中选，最多\d+张[\s\S]*搜索后没有合适候选就追加\[meme=none\]/);
     assert.doesNotMatch(system,/必须先搜索|未搜索不能发送任意ID/);
     assert(body.messages.some((m:any)=>m.role==='tool'&&m.content.includes(f.ids[0])));return '开心'.repeat(150)+`[meme=${f.ids[0]}]`;};
    await (f.p as any).respond({session:f.session,msg:f.msg});assert.equal(calls-before,2);assert(f.sent.length>1);
    assert.equal(f.sent.flat().filter(s=>s.type==='image').length,1);assert.equal(used(f.db)[0]!.status,'sent');
    assert(f.sent.every(packet=>!packet.some(s=>s.type==='text'&&String(s.data.text).includes('[meme='))));
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM generated_image_deliveries').get()?.n,0);
   }finally{f.db.close();}
  });
  await test('model skip cannot send attachments or consume successful frequency',async()=>{
   const f=await pipelineFixture();try{model=()=>`[跳过][meme=${f.ids[0]}]`;await(f.p as any).respond({session:f.session,msg:f.msg});assert.equal(f.sent.length,0);assert.equal(used(f.db).length,0);}finally{f.db.close();}
  });
  await test('specific image packet success survives later text packet failure',async()=>{
   const f=await pipelineFixture();try{model=()=> '开心'.repeat(150)+`[meme=${f.ids[0]}]`;f.fail(1);await(f.p as any).respond({session:f.session,msg:f.msg});assert.equal(f.sent.length,1);assert.equal(used(f.db)[0]!.status,'sent');assert.equal(used(f.db)[0]!.message_id,'101');}finally{f.db.close();}
  });
  await test('rejected image packet is failed and no subsequent packets retry it',async()=>{
   const f=await pipelineFixture();try{model=()=> '开心'.repeat(150)+`[meme=${f.ids[0]}]`;f.fail(0);await(f.p as any).respond({session:f.session,msg:f.msg});assert.equal(f.sent.length,0);assert.equal(used(f.db)[0]!.status,'failed');}finally{f.db.close();}
  });
  await test('hot move while model runs keeps text but prevents cross-class attachment',async()=>{
   const f=await pipelineFixture();try{model=()=>{updateStickerAssets(f.db,{ids:[f.ids[0]!],category:'user'},[{hash:f.ids[0]!,description:'猫',fileName:''}]);return `开心[meme=${f.ids[0]}]`;};await(f.p as any).respond({session:f.session,msg:f.msg});assert(f.sent.length);assert.equal(f.sent.flat().filter(s=>s.type==='image').length,0);}finally{f.db.close();}
  });
  await test('global switch turned off during generation prevents text and stickers',async()=>{
   const f=await pipelineFixture();try{model=()=>{f.config.bot.globalAutoReply=false;return `开心[meme=${f.ids[0]}]`;};await(f.p as any).respond({session:f.session,msg:f.msg});assert.equal(f.sent.length,0);assert.equal(used(f.db).length,0);}finally{f.db.close();}
  });
  await test('proactive opt-in attaches once, default disabled and independent from scheduled tasks',async()=>{
   const f=await pipelineFixture();try{
    model=()=>`开心[meme=${f.ids[0]}]`;
    await f.p.proactive(f.session.key);assert.equal(f.sent.flat().filter(s=>s.type==='image').length,0);
    f.sent.length=0;setStickerConfig(f.db,{...getStickerConfig(f.db),proactiveEnabled:true});
    await f.p.proactive(f.session.key);assert.equal(f.sent.flat().filter(s=>s.type==='image').length,1);assert.equal(used(f.db).filter(u=>u.status==='sent').length,1);
   }finally{f.db.close();}
  });
  await test('configured >1 images per reply works through real pipeline, not a hidden hard cap',async()=>{
   const f=await pipelineFixture(3);try{setStickerConfig(f.db,{...getStickerConfig(f.db),maxPerReply:100});model=()=> '开心'+f.ids.map(id=>`[meme=${id}]`).join('');await(f.p as any).respond({session:f.session,msg:f.msg});assert.equal(f.sent.flat().filter(s=>s.type==='image').length,3);assert.equal(used(f.db).filter(u=>u.status==='sent').length,3);}finally{f.db.close();}
  });
 }finally{globalThis.fetch=oldFetch;}
 console.log(`sticker send tests ${passed}/${passed}; real QQ/model calls=0`);
}catch(error){console.error(error);process.exitCode=1;}finally{process.chdir(savedCwd);}

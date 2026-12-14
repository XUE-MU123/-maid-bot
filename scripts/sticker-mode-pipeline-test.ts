// Mode isolation and lazy image-awareness integration, entirely offline.
// Temporary cwd + :memory: SQLite + injected memory media; no production DB/config, model, vision or QQ.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createCanvas } from '@napi-rs/canvas';
import type { Config, NormalizedMessage, Segment, Session } from '../src/core/types.ts';
import type { VisionMediaStore } from '../src/core/vision-media.ts';

// Reusable complete-pipeline harness: the probability suite imports this without running these contracts.
// Every invocation owns temporary cwd, in-memory stores/DBs and a deny-by-default provider transport.
export async function withStickerPipelineFixture(run:(harness:StickerPipelineHarness)=>Promise<void>):Promise<void> {
const cwd=process.cwd(),oldFetch=globalThis.fetch,oldRandom=Math.random;
process.chdir(mkdtempSync(join(tmpdir(),'sticker-mode-pipeline-')));
const dbs:DatabaseSync[]=[];
const providerErrors:unknown[]=[];
let calls=0,unexpected=0,passed=0,failed=0;
let provider:(body:any)=>any=()=>{throw Error('No synthetic provider installed');};
globalThis.fetch=async(input,init)=>{
  if(String(input)!=='https://sticker-mode.invalid/v1/chat/completions'||init?.method!=='POST') {
    unexpected++;throw Error('Unapproved network blocked');
  }
  calls++;
  const body=JSON.parse(String(init.body));
  // Vision is never part of these contracts, even through the same provider URL.
  if(body.messages.some((m:any)=>Array.isArray(m.content)&&m.content.some((c:any)=>c.type==='image_url'))) {
    unexpected++;throw Error('Unexpected vision request blocked');
  }
  let message:any;
  try {message=provider(body);} catch(error) {providerErrors.push(error);throw error;}
  if(message instanceof Response)return message;
  return new Response(JSON.stringify({choices:[{message,finish_reason:message.tool_calls?.length?'tool_calls':'stop'}],usage:{prompt_tokens:40000,completion_tokens:30}}),{headers:{'content-type':'application/json'}});
};
try {
  const {migrate}=await import('../src/core/db.ts');
  const {DEFAULT_CONFIG}=await import('../src/core/config.ts');
  const {configureGalleryMedia,prepareGalleryMedia}=await import('../src/core/gallery-media.ts');
  const {initStickers,getStickerConfig,setStickerConfig,syncStickerDescription,addStickerEmotion}=await import('../src/modules/stickers.ts');
  const {Pipeline}=await import('../src/modules/pipeline.ts');
  const {ensureSession}=await import('../src/modules/session.ts');
  const {appendMessage,buildContext,clearMemory}=await import('../src/modules/memory.ts');
  const {stickerCachedContext,previousStickerDeliveryAssistant}=await import('../src/modules/sticker-delivery.ts');
  const {registerImage}=await import('../src/modules/imagebook.ts');
  const {setLevel}=await import('../src/core/logger.ts');setLevel('error');
  const reportMarker='CACHE_DETAIL_ONLY_NOT_CATALOGUE';
  const detail='圆框眼镜左镜片有一颗白色星星，背景右下角写着倒置的问号。';
  function store():VisionMediaStore {
    const map=new Map<string,Buffer>();
    return {save:(id,b)=>{map.set(id,Buffer.from(b));return true;},read:id=>{const body=map.get(id);return body?{body:Buffer.from(body),mime:'image/png'}:null;}};
  }
  async function fixture(count=2,mode:'direct'|'search'='direct') {
    const db=new DatabaseSync(':memory:');dbs.push(db);migrate(db);initStickers(db);
    const originalStore=store();configureGalleryMedia(db,{originalStore,thumbnailStore:store(),localLoader:null});
    const custom=Array.from({length:70},(_,i)=>`自定义心情${i+1}`);for(const name of custom)addStickerEmotion(db,name);
    const assets:Array<{id:string;body:Buffer;visual:string;description:string;emotions:string[]}>=[];
    for(let i=0;i<count;i++) {
      const c=createCanvas(14,12),g=c.getContext('2d');g.fillStyle=`rgb(${i+20},65,125)`;g.fillRect(0,0,14,12);
      const body=c.toBuffer('image/png'),id=createHash('sha256').update(body).digest('hex');
      const visual=i?`第${i+1}只蓝色小猫捂脸。`:'倒置的灰发紫眸少女特写，额头带蓝色问号。';
      const emotions=i?['开心','安慰']:['无语',...custom];
      const description=`简述：${visual}\n分类：表情包\n情绪标签：${emotions.join('、')}\n画面详细描述：${i?'小猫戴着红色围巾。':detail}\n表达含义：${reportMarker.repeat(150)}`;
      assert(await prepareGalleryMedia(db,id,body));syncStickerDescription(db,id,description);assets.push({id,body,visual,description,emotions});
    }
    setStickerConfig(db,{...getStickerConfig(db),selectionMode:mode,enabled:true,ordinaryEnabled:true,proactiveEnabled:true,probability:100,cooldownSeconds:0,hourlyLimit:0,repeatSeconds:0,maxPerReply:3});
    const config:Config=structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
    Object.assign(config.bot,{selfIds:['990001'],autoFavor:false,cooldownMs:0,triggerCooldownMs:0,dedupeWindowMs:0,sendIntervalMs:0,splitReply:false});
    config.render.enabled=true;config.render.mermaid=false;config.vision.enabled=true;
    config.llm={...config.llm,mock:false,baseUrl:'https://sticker-mode.invalid/v1',model:'synthetic',apiKey:'synthetic-not-a-secret',fallback:{baseUrl:'',apiKey:'',model:''}};
    const packets:Segment[][]=[];
    let failure:'failed'|'uncertain'|undefined;
    const send=async(_id:string,packet:Segment[])=>{
      if(failure)throw Object.assign(Error('Synthetic delivery rejection'),{delivery:failure});
      packets.push(packet);return String(900+packets.length);
    };
    const client={getGroupInfo:async()=>({group_name:'合成测试群'}),getGroupMemberInfo:async()=>({role:'member',nickname:'合成成员'}),getGroupMemberList:async()=>[],getMsg:async()=>null,getStatus:()=>({selfId:'990001'}),sendGroupMsg:send,sendPrivateMsg:send};
    const pipeline=new Pipeline({db,config,client:client as any});pipeline.setBotNames(['合成助手']);
    const session=ensureSession(db,'g:980001','group','980001','合成群',config.defaults);
    let incoming=40;
    async function turn(text='发个无语的表情包',options:{session?:Session;replyTo?:string;images?:string[];triggerKind?:string}={}) {
      const s=options.session??session;
      const msg:NormalizedMessage={sessionKey:s.key,type:s.type,targetId:s.targetId,sessionName:s.name,senderId:'990002',senderName:'合成用户',senderRole:'member',senderTitle:'',messageId:String(++incoming),text,images:options.images??[],imageFiles:[],atSelf:true,atOthers:[],replyTo:options.replyTo??null,quotedText:null,raw:{},time:0};
      const incomingId=appendMessage(db,{sessionKey:s.key,role:'user',content:text,senderId:msg.senderId,senderName:msg.senderName,msgId:msg.messageId,originSessionKey:s.key,chatVisible:true});
      const errors=providerErrors.length;
      await (pipeline as any).respond({session:s,msg,incomingId,triggerKind:options.triggerKind});
      assert.equal(providerErrors.length,errors,`provider assertion failed: ${String(providerErrors.at(-1))}`);
      return {msg,incomingId};
    }
    return {db,config,pipeline,session,assets,packets,turn,originalStore,fail:(kind:'failed'|'uncertain')=>{failure=kind;}};
  }
  type Fix=Awaited<ReturnType<typeof fixture>>;
  const configure=(f:Fix,patch:object)=>setStickerConfig(f.db,{...getStickerConfig(f.db),...patch});
  const answer=(content:string)=>({role:'assistant',content});
  const search=()=>({role:'assistant',content:null,tool_calls:[{id:'synthetic-search',type:'function',function:{name:'search_stickers',arguments:JSON.stringify({query:'倒置 少女 问号',emotions:['无语']})}}]});
  const images=(f:Fix)=>f.packets.flat().filter(s=>s.type==='image');
  const prose=(f:Fix)=>f.packets.flat().filter(s=>s.type==='text').map(s=>String(s.data.text)).join('\n');
  const allText=(body:any)=>JSON.stringify(body.messages);
  const systemText=(body:any):string=>body.messages.filter((m:any)=>m.role==='system').map((m:any)=>String(m.content)).join('\n');
  const hasSearch=(body:any)=>!!body.tools?.some((t:any)=>t.function.name==='search_stickers');
  function rows(f:Fix):any[] {
    return f.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sticker_deliveries'").get()?f.db.prepare('SELECT * FROM sticker_deliveries ORDER BY image_index').all():[];
  }
  function assertDirect(body:any) {
    assert(!hasSearch(body),'direct must never advertise search_stickers');
    assert.doesNotMatch(systemText(body),/search_stickers|请先搜索|先调用.*搜索|搜索已有表情包|搜索表情包工具/);
  }
  function choose(f:Fix,index=0,text='给你这张。') {
    provider=body=>{assertDirect(body);assert.match(systemText(body),/全库直接选择/);return answer(text+'[meme='+f.assets[index]!.id+']');};
  }
  function assertNoHistoricalFacts(body:any) {
    assert.doesNotMatch(allText(body),/已交付表情包内部事实|已交付表情包按需缓存资料|CACHE_DETAIL_ONLY_NOT_CATALOGUE/);
  }
  async function deliver(f:Fix) {choose(f);const before=calls;await f.turn();assert.equal(calls-before,1);assert.equal(rows(f).length,1);return String(rows(f)[0].message_id);}
  async function test(name:string,run:()=>unknown|Promise<unknown>) {
    const errors=providerErrors.length;
    try {await run();assert.equal(providerErrors.length,errors);passed++;console.log('PASS '+name);} catch(error) {failed++;console.error('FAIL '+name,error);}
  }

  await run({fixture,configure,answer,search,images,prose,allText,systemText,hasSearch,rows,assertDirect,choose,assertNoHistoricalFacts,deliver,test,
    setProvider:fn=>{provider=fn;},calls:()=>calls,clearMemory,stickerCachedContext,previousStickerDeliveryAssistant,buildContext,ensureSession,
    runOriginal:async()=>{
  await test('direct exposes all 35 authorized IDs with complete labels and summaries in the single natural reply call',async()=>{
    const f=await fixture(35),before=calls;configure(f,{probability:0,maxPerReply:1});
    provider=body=>{
      assertDirect(body);const prompt=systemText(body);assert.doesNotMatch(prompt,/CACHE_DETAIL_ONLY_NOT_CATALOGUE|白色星星/);
      const line=prompt.split('\n').find(l=>l.startsWith('[{')&&l.includes('existing_library'));assert(line);
      const cards=JSON.parse(line);assert.equal(cards.length,35);
      for(const a of f.assets){const card=cards.find((c:any)=>c.id===a.id);assert(card);assert.equal(card.visual,a.visual);assert.deepEqual(card.emotions,a.emotions);}
      return answer('给你这张。[引用=41][meme='+f.assets[34]!.id+']');
    };
    await f.turn('发个无语的表情包，不要开心');assert.equal(calls-before,1);assert.equal(f.packets.length,1);
    const packet=f.packets[0]!;assert(packet.some(s=>s.type==='text'&&s.data.text==='给你这张。'));
    assert(packet.some(s=>s.type==='reply'&&String(s.data.id)==='41'));assert.equal(images(f).length,1);
    assert.deepEqual(Buffer.from(String(images(f)[0]!.data.file).slice(9),'base64'),f.assets[34]!.body);
    assert.equal(rows(f)[0].asset_id,f.assets[34]!.id);assert(rows(f)[0].assistant_id);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM assistant_protocols').get()!.n,0);
  });
  for(const c of [
    {name:'missing selection',text:'给你这张无语表情包。'},
    {name:'forged ID',text:'已经发好了。[meme='+ 'f'.repeat(64)+']'},
    {name:'explicit none',text:'候选不合适。[meme=none]'},
    {name:'skip',text:'[跳过]'},
    {name:'description instead of ID',text:'这是一个倒置的少女。'},
  ])await test('direct '+c.name+' stays one call and never adds a random substitute',async()=>{
    const f=await fixture(),before=calls;provider=body=>{assertDirect(body);return answer(c.text);};
    await f.turn();assert.equal(calls-before,1,'direct selection is one call; a missed ID never earns a second request');
    assert.equal(images(f).length,0);assert.equal(rows(f).length,0);
    assert.doesNotMatch(prose(f),/\[meme/);if(c.name==='skip')assert.equal(f.packets.length,0);
  });
  await test('provider-forged search tool in direct is rejected on call one without executing any sibling tools',async()=>{
    const f=await fixture(),before=calls;
    provider=body=>{assertDirect(body);return {...search(),tool_calls:[...search().tool_calls,{id:'forged-side-effect',type:'function',function:{name:'clear_memory',arguments:'{}'}}]};};
    const anchor=await f.turn();assert.equal(calls-before,1);assert.equal(images(f).length,0);assert.equal(rows(f).length,0);
    assert(f.db.prepare('SELECT id FROM messages WHERE id=?').get(anchor.incomingId),'sibling clear_memory was not executed');
  });
  await test('context capacity error keeps full direct catalogue and returns a human-readable failure without inventing delivery',async()=>{
    const f=await fixture(35),before=calls;
    provider=body=>{
      assertDirect(body);const prompt=systemText(body);
      for(const a of f.assets)assert(prompt.includes(a.id),'capacity error must not cause truncated retries');
      return new Response(JSON.stringify({error:{code:'context_length_exceeded',message:'synthetic context capacity exceeded'}}),{status:400,headers:{'content-type':'application/json'}});
    };
    await f.turn();assert.equal(calls-before,1);assert.equal(images(f).length,0);assert.equal(rows(f).length,0);
    assert.match(prose(f),/容量|太长|过长|上限|装不下/);assert.doesNotMatch(prose(f),/context_length_exceeded|synthetic|已经发好/);
  });
  await test('DRAW with a sticker tag adjacent to its closing fence delivers both images without leaking the tag',async()=>{
    const f=await fixture(),before=calls;
    const draw='```draw\n@200x200 #FFFFFF\nC 100,100 60 F #FF0000\n```';
    for(const allowed of [true,false]) {
      const id=allowed?f.assets[0]!.id:'f'.repeat(64);
      const prior=images(f).length;
      provider=body=>{assertDirect(body);return answer(`画好啦。\n\n${draw}[meme=${id}]`);};
      await f.turn('帮我画个红色圆形');
      assert.equal(images(f).length-prior,allowed?2:1);
      assert.equal(rows(f).length,1);
      assert.equal(rows(f)[0].asset_id,f.assets[0]!.id);
      assert.doesNotMatch(prose(f),/\[meme=|```|@200x200/);
    }
    assert.equal(calls-before,2);
  });
  await test('ordinary and proactive direct replies both choose once and persist only confirmed image facts',async()=>{
    for(const proactive of [false,true]) {
      const f=await fixture(),before=calls;choose(f,1,'辛苦啦。');
      if(proactive)await f.pipeline.proactive(f.session.key,()=>true);else await f.turn('今天好累，想休息');
      assert.equal(calls-before,1);assert.equal(images(f).length,1);assert.equal(rows(f).length,1);assert.equal(rows(f)[0].asset_id,f.assets[1]!.id);
    }
  });
  await test('direct probability zero suppresses automatic/proactive images, not explicit requests',async()=>{
    for(const proactive of [false,true]) {
      const f=await fixture(),before=calls;configure(f,{probability:0});
      provider=body=>{assertDirect(body);assert(!systemText(body).includes(f.assets[0]!.id));return answer('先好好休息。');};
      if(proactive)await f.pipeline.proactive(f.session.key,()=>true);else await f.turn('今天好累，想休息');
      assert.equal(calls-before,1);assert.equal(images(f).length,0);
    }
  });
  await test('hot mode switch search → direct → search keeps search two calls and removes direct-only prompt on return',async()=>{
    const f=await fixture(2,'search');
    for(const mode of ['search','direct','search'] as const) {
      configure(f,{selectionMode:mode});const before=calls;
      if(mode==='direct')choose(f);
      else {
        let round=0;
        provider=body=>{
          assert.doesNotMatch(systemText(body),/全库直接选择|全库直接选择资料结束/);
          assert(hasSearch(body));
          if(++round===1)return search();
          assert.equal(round,2);const row=body.messages.findLast((m:any)=>m.role==='tool'&&String(m.content).includes('"cards"'));assert(row);
          const result=JSON.parse(row.content);assert(result.ok&&result.cards.length);return answer('给你这张。[meme='+result.cards[0].id+']');
        };
      }
      await f.turn();assert.equal(calls-before,mode==='direct'?1:2);
    }
    assert.equal(images(f).length,3);assert.equal(rows(f).length,3);
  });
  await test('in-flight direct snapshot survives a settings switch, next distinct message uses search two calls',async()=>{
    const f=await fixture(),before=calls;
    provider=body=>{assertDirect(body);configure(f,{selectionMode:'search'});return answer('给你这张。[meme='+f.assets[0]!.id+']');};
    await f.turn();assert.equal(calls-before,1);assert.equal(images(f).length,1);
    let round=0;provider=body=>{
      assert(hasSearch(body));assert.doesNotMatch(systemText(body),/全库直接选择/);
      if(++round===1)return search();
      assert.equal(round,2);const row=body.messages.findLast((m:any)=>m.role==='tool'&&String(m.content).includes('"cards"'));assert(row);
      return answer('还是这张。[meme='+JSON.parse(row.content).cards[0].id+']');
    };
    await f.turn();assert.equal(calls-before,3);assert.equal(images(f).length,2);
  });
  for(const question of ['这张图是什么内容？','看看'])await test('more recent user B image is not replaced by assistant A cache for '+question,async()=>{
    const f=await fixture();await deliver(f);configure(f,{probability:0});
    const b=f.assets[1]!,userImage='data:image/png;base64,'+b.body.toString('base64');
    registerImage(f.db,{url:userImage,msgId:'700',sessionKey:f.session.key,senderId:'990002'});
    // Seed the existing successful content cache, not the non-authoritative images.desc.
    // A data URL provides verified B bytes locally, so real resolution needs no download/vision.
    const base=(f.config.vision.baseUrl||f.config.llm.baseUrl).replace(/\/+$/,'');
    const endpoint=base.endsWith('/chat/completions')?base:base+'/chat/completions';
    const scope=createHash('sha256').update(JSON.stringify([endpoint,f.config.vision.model,'detailed-v1',null])).digest('hex');
    f.db.prepare('INSERT INTO vision_descriptions(content_hash,scope,description,created_at) VALUES(?,?,?,?)').run(b.id,scope,b.description,Date.now());
    provider=body=>{
      assert.doesNotMatch(allText(body),/已交付表情包内部事实|已交付表情包按需缓存资料/);
      if(question!=='看看')assert(allText(body).includes('小猫戴着红色围巾'),'session pointer must retain newer user B cache');
      assert(!systemText(body).includes(detail));return answer('你发的是蓝色小猫。');
    };
    const before=calls;await f.turn(question);assert.equal(calls-before,1);
  });
  await test('negated picture explanation does not opt into full cached details',async()=>{
    const f=await fixture();const id=await deliver(f);configure(f,{probability:0});const before=calls;
    // Avoid the separate legacy quote-vision path: this test checks cache admission only.
    (f.pipeline as any).maybeDescribeImages=async()=>{};
    provider=body=>{assertNoHistoricalFacts(body);return answer('好，不解释。');};
    await f.turn('不要解释这张图的内容',{replyTo:id});assert.equal(calls-before,1);
  });
  await test('ordinary chat after direct delivery omits historic picture cards/reports in normal and proactive context',async()=>{
    for(const proactive of [false,true]) {
      const f=await fixture();await deliver(f);configure(f,{probability:0});const before=calls;
      provider=body=>{assertDirect(body);assertNoHistoricalFacts(body);assert(!allText(body).includes(f.assets[0]!.visual));return answer('天气确实不错。');};
      if(proactive)await f.pipeline.proactive(f.session.key,()=>true);else await f.turn('今天天气真不错');
      assert.equal(calls-before,1);
      assert(!JSON.stringify(buildContext(f.db,f.session,{limit:20,stickerFacts:false})).includes(f.assets[0]!.visual));
    }
  });
  for(const kind of ['quote','self'] as const)await test('direct '+kind+' follow-up uses exact full cached detail in one chat call, without vision or catalogue guesses',async()=>{
    const f=await fixture();const id=await deliver(f);configure(f,{probability:0});const before=calls;
    // Eligibility changes do not erase a proven delivery; cached details remain read-only.
    f.db.prepare("UPDATE sticker_assets SET enabled=0,category='user' WHERE id=?").run(f.assets[0]!.id);
    const beforeRows=rows(f);
    provider=body=>{
      assertDirect(body);const prompt=systemText(body);assert.match(prompt,/已交付表情包按需缓存资料/);assert(prompt.includes(detail));
      const line=prompt.split('\n').find(l=>l.startsWith('[{')&&l.includes('cachedDescription'));assert(line);
      const facts=JSON.parse(line);assert.equal(facts.length,1);assert.equal(facts[0].id,f.assets[0]!.id);assert.equal(facts[0].messageId,id);
      assert.equal(facts[0].cachedDescription,f.assets[0]!.description);assert.equal(facts[0].card.visual,f.assets[0]!.visual);
      assert.equal(facts[0].card.emotions.length,71);assert.deepEqual(facts[0].card.emotions,f.assets[0]!.emotions);
      assert(!prompt.includes(f.assets[1]!.description));return answer('左镜片有白色星星，右下角有问号。');
    };
    await f.turn(kind==='quote'?'解释这张图的细节':'你刚发的图是什么内容？',kind==='quote'?{replyTo:id}:{});
    assert.equal(calls-before,1);assert.deepEqual(rows(f),beforeRows);assert.equal(images(f).length,1);
  });
  await test('exact quote selects the older delivered packet rather than borrowing the latest image',async()=>{
    const f=await fixture();const first=await deliver(f);choose(f,1);await f.turn();configure(f,{probability:0});const before=calls;
    provider=body=>{const s=systemText(body);assert(s.includes(f.assets[0]!.description.replace(/\n/g,'\\n'))||s.includes(detail));assert(s.includes(detail));assert(!s.includes('小猫戴着红色围巾'));return answer('引用那张是倒置少女。');};
    await f.turn('解释这张图的内容',{replyTo:first});assert.equal(calls-before,1);
  });
  for(const kind of ['sender','other-session','missing-quote','no-image','brief','after-text'] as const)await test('direct '+kind+' never borrows a robot picture or guesses unrelated cached details',async()=>{
    const f=await fixture();const id=await deliver(f);configure(f,{probability:0});
    let session=f.session;
    if(kind==='other-session')session=ensureSession(f.db,'g:980099','group','980099','其他合成群',f.config.defaults);
    if(kind==='after-text'){provider=()=>answer('先聊会儿。');await f.turn('随便聊聊');}
    const before=calls;
    provider=body=>{assertDirect(body);assertNoHistoricalFacts(body);assert(!systemText(body).includes(detail));return answer('没有准确定位到这张图，不能猜内容。');};
    const text=kind==='sender'?'我刚发的图是什么内容？':kind==='no-image'?'这张图是什么内容？':kind==='brief'?'看看':'你刚发的图是什么内容？';
    const replyTo=kind==='other-session'?id:kind==='missing-quote'?'777777':undefined;
    await f.turn(text,{session,replyTo});assert.equal(calls-before,1);
    assert.equal(stickerCachedContext(f.db,'g:980099',{messageId:id}),'');
  });
  await test('missing full cached description is explicitly insufficient and never triggers fresh vision',async()=>{
    const f=await fixture();const id=await deliver(f);configure(f,{probability:0});
    f.db.prepare("UPDATE sticker_assets SET description='' WHERE id=?").run(f.assets[0]!.id);const before=calls;
    provider=body=>{const s=systemText(body);assert.match(s,/insufficient/);assert.match(s,/没有完整描述缓存/);assert(!s.includes(detail));return answer('只知道是倒置少女和问号，更多细节资料不足。');};
    await f.turn('解释这张图的细节',{replyTo:id});assert.equal(calls-before,1);
  });
  for(const failure of ['failed','uncertain'] as const)await test('direct '+failure+' delivery never fabricates successful history or follow-up image awareness',async()=>{
    const f=await fixture();f.fail(failure);choose(f);const before=calls;const anchor=await f.turn();assert.equal(calls-before,1);
    assert.equal(images(f).length,0);assert.equal(rows(f).length,0);assert.equal(stickerCachedContext(f.db,f.session.key,{messageId:'901'}),'');
    assert.equal(previousStickerDeliveryAssistant(f.db,f.session.key,anchor.incomingId),undefined);
  });
  for(const kind of ['catalogue','global','session','clear','guard'] as const)await test('hot '+kind+' invalidation cancels direct image packet without extra model calls or receipt facts',async()=>{
    const f=await fixture(),before=calls;let guard=true;
    provider=body=>{
      assertDirect(body);
      if(kind==='catalogue')configure(f,{enabled:false});
      if(kind==='global')f.config.bot.globalAutoReply=false;
      if(kind==='session')f.db.prepare('UPDATE sessions SET enabled=0 WHERE key=?').run(f.session.key);
      if(kind==='clear')clearMemory(f.db,f.session.key);
      if(kind==='guard')guard=false;
      return answer('给你这张。[meme='+f.assets[0]!.id+']');
    };
    if(kind==='guard')await f.pipeline.proactive(f.session.key,()=>guard);else await f.turn();
    assert.equal(calls-before,1);assert.equal(images(f).length,0);assert.equal(rows(f).length,0);
  });
    }});
  assert.equal(unexpected,0,'no real network or vision attempts');
  console.log(`sticker pipeline tests ${passed}/${passed+failed}; fake chat calls=${calls}; real model/vision/QQ/production writes=0`);
  if(failed)process.exitCode=1;
} finally {for(const db of dbs.reverse())db.close();globalThis.fetch=oldFetch;Math.random=oldRandom;process.chdir(cwd);}
}

// Keep synthetic JSON provider messages flexible, but type the reusable fixture's real resources.
export interface StickerPipelineFixture {
  db:DatabaseSync;config:Config;pipeline:import('../src/modules/pipeline.ts').Pipeline;session:Session;
  assets:Array<{id:string;body:Buffer;visual:string;description:string;emotions:string[]}>;
  packets:Segment[][];originalStore:VisionMediaStore;
  turn:(text?:string,options?:{session?:Session;replyTo?:string;images?:string[];triggerKind?:string})=>Promise<{msg:NormalizedMessage;incomingId:number}>;
  fail:(kind:'failed'|'uncertain')=>void;
}
export type StickerPipelineHarness = {
  fixture:(count?:number,mode?:'direct'|'search')=>Promise<StickerPipelineFixture>;
  configure:(f:StickerPipelineFixture,patch:object)=>unknown;
  answer:(content:string)=>any;search:()=>any;
  images:(f:StickerPipelineFixture)=>Segment[];prose:(f:StickerPipelineFixture)=>string;allText:(body:any)=>string;systemText:(body:any)=>string;
  hasSearch:(body:any)=>boolean;rows:(f:StickerPipelineFixture)=>any[];assertDirect:(body:any)=>void;
  choose:(f:StickerPipelineFixture,index?:number,text?:string)=>void;assertNoHistoricalFacts:(body:any)=>void;
  deliver:(f:StickerPipelineFixture)=>Promise<string>;test:(name:string,run:()=>unknown|Promise<unknown>)=>Promise<void>;
  setProvider:(provider:(body:any)=>any)=>void;calls:()=>number;
  clearMemory:typeof import('../src/modules/memory.ts').clearMemory;
  stickerCachedContext:typeof import('../src/modules/sticker-delivery.ts').stickerCachedContext;
  previousStickerDeliveryAssistant:typeof import('../src/modules/sticker-delivery.ts').previousStickerDeliveryAssistant;
  buildContext:typeof import('../src/modules/memory.ts').buildContext;
  ensureSession:typeof import('../src/modules/session.ts').ensureSession;
  runOriginal:()=>Promise<void>;
};

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  await withStickerPipelineFixture(async h=>h.runOriginal());
}

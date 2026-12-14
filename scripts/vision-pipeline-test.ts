// 识图端到端离线回归：真实 Pipeline + 内存 SQLite + 本地像素图片 + 全拦截 fetch。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { openDb } from '../src/core/db.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
const originalCwd = process.cwd();
process.chdir(mkdtempSync(join(tmpdir(), 'maid-quote-vision-runtime-')));
const { Pipeline } = await import('../src/modules/pipeline.ts');
import { normalize } from '../src/onebot/normalize.ts';
import { registerImage, fingerprintOf, getImage, recentImages, imagesForMessage, clearAllImageCaches } from '../src/modules/imagebook.ts';
import type { NormalizedMessage, OneBotEvent, Segment } from '../src/core/types.ts';

const originalFetch=globalThis.fetch;
const db=openDb(mkdtempSync(join(tmpdir(),'maid-vision-pipeline-')));
const config=structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
config.bot.selfIds=['999999'];
config.bot.masterRoles={primaryId:'111111',secondaryId:'',dualEnabled:false};
config.bot.masterIds=['111111'];
config.bot.triggerKeywords=['小助'];
config.bot.autoFavor=false;
config.bot.splitReply=false;
config.bot.dedupeWindowMs=0;
config.defaults={atProb:1,keywordProb:1,randomProb:0};
config.llm.mock=false;
config.llm.apiKey='synthetic-main';
config.llm.baseUrl='https://chat.invalid/v1';
config.vision.enabled=true;
config.vision.groupAutoDescribe=false;
config.vision.useSeparateApi = true; config.vision.baseUrl='https://vision.invalid/v1';
config.vision.model='synthetic-vision';
config.vision.apiKey='synthetic-vision-key';
config.vision.timeoutMs=1000;
let seq=1, visionCalls=0, mainCalls=0, downloads=0;
let failVision=false, failDownload=false;
let captured:any[]=[];
let mainOverride: string | undefined;
const buffers=new Map<string,Buffer>();
for(const [id,color] of [['A','#ef4444'],['B','#22c55e'],['C','#3b82f6'],['D','#eab308'],['E','#a855f7'],['F','#06b6d4']]) {
 const canvas=createCanvas(120,100);const ctx=canvas.getContext('2d');ctx.fillStyle=color;ctx.fillRect(0,0,120,100);
 ctx.fillStyle='#000';ctx.fillText(id,25,45);
 buffers.set(id,canvas.toBuffer('image/png'));
}
const url=(id:string,key='fresh')=>`https://multimedia.nt.qq.com.cn/download?appid=1&fileid=${id}&spec=0&rkey=${key}`;
const sent:Segment[][]=[];
const quoted=new Map<string,any>();
const client:any={
 getGroupInfo:async()=>({group_name:'测试群'}),getGroupMemberInfo:async()=>({role:'member',nickname:'测试'}),
 getMsg:async(id:string)=>quoted.get(id)??null,
 sendPrivateMsg:async(_id:string,segs:Segment[])=>{sent.push(segs);return String(seq++);},
 sendGroupMsg:async(_id:string,segs:Segment[])=>{sent.push(segs);return String(seq++);},
};
const pipeline=new Pipeline({config,db,client});pipeline.setBotNames(['小助']);
const scene=(type:'group'|'private',id='700321')=>({key:type==='group'?`g:${id}`:'p:111111',type,targetId:type==='group'?id:'111111',name:'测试会话',enabled:true,prompt:'',memoryShared:false,atProb:1,keywordProb:1,keywords:'',randomProb:0,proactiveEnabled:false,proactiveMinMinutes:1,proactiveMaxMinutes:2,proactiveMaxRounds:1,createdAt:0,updatedAt:0});
const event=(type:'group'|'private',ids:string[]=[],text='',at=false,reply='',groupId='700321'):OneBotEvent=>({
 post_type:'message',message_type:type,self_id:999999,user_id:111111,group_id:Number(groupId),message_id:seq++,time:Math.floor(Date.now()/1000),
 message:[...(at?[{type:'at',data:{qq:'999999'}}]:[]),...(reply?[{type:'reply',data:{id:reply}}]:[]),...ids.map(id=>({type:'image',data:{url:url(id),file:'SAME.image'}})),...(text?[{type:'text',data:{text}}]:[])],sender:{user_id:111111,nickname:'测试用户',role:'member'},
} as OneBotEvent);
const describe=async(ev:OneBotEvent)=>{
 const msg=normalize(ev,['999999'])!;
 (pipeline as any).registerImages(msg);
 await (pipeline as any).maybeDescribeImages(msg,scene(msg.type));
 return msg;
};
const response=(text:string)=>new Response(JSON.stringify({choices:[{message:{role:'assistant',content:text},finish_reason:'stop'}],usage:{prompt_tokens:40000,completion_tokens:12}}),{status:200,headers:{'content-type':'application/json'}});
globalThis.fetch=async(input,init)=>{
 const address=String(input);
 if(address.startsWith('https://multimedia.nt.qq.com.cn/')) {
  downloads++; if(failDownload)throw Error('synthetic download failure');
  const id=new URL(address).searchParams.get('fileid')!;
  assert(buffers.has(id));return new Response(new Uint8Array(buffers.get(id)!),{headers:{'content-type':'image/png'}});
 }
 const body=JSON.parse(String(init?.body));
 if(address==='https://vision.invalid/v1/chat/completions') {
  visionCalls++;if(failVision)return new Response('{}',{status:503});
  const content=body.messages[0].content;
  const img=content.find((s:any)=>s.type==='image_url')?.image_url.url;
  assert.match(img,/^data:image\/png;base64,/);
  const bytes=Buffer.from(img.split(',')[1],'base64');
  const id=[...buffers].find(([,b])=>b.equals(bytes))?.[0];assert(id);
  return response(`合成图片${id}：${id==='A'?'红色':id==='B'?'绿色':'其他颜色'}图形`);
 }
 assert.equal(address,'https://chat.invalid/v1/chat/completions','unexpected network request');
 mainCalls++;captured=body.messages;
 const latest=[...body.messages].reverse().find((m:any)=>m.role==='user')?.content??'';
 return response(mainOverride ?? (latest.includes('识别失败')?'这次没看清。':latest.includes('合成图片A')?'看到了红色图形。':latest.includes('合成图片B')?'看到了绿色图形。':'合成回复。'));
};
let tests=0;
async function test(name:string,fn:()=>unknown|Promise<unknown>){await fn();tests++;console.log('PASS '+name);}
try {
 await test('私聊仅发图也识别，主模型拿到图片描述不是标记',async()=>{
  await pipeline.handleEvent(event('private',['A']));
  assert.equal(visionCalls,1);assert.equal(mainCalls,1);
  assert(captured.some(m=>m.role==='user'&&m.content.includes('合成图片A')));
 });
 await test('两张/download同名图片不混淆，图片分别传入视觉模型',async()=>{
  await pipeline.handleEvent(event('private',['B']));
  assert.equal(visionCalls,2);assert(captured.some(m=>m.role==='user'&&m.content.includes('合成图片B')));
  assert.notEqual(fingerprintOf(url('A'),'SAME.image'),fingerprintOf(url('B'),'SAME.image'));
 });
 await test('引用同图仅rkey变化复用真实内容缓存，无错误旧图',async()=>{
  const before=visionCalls;
  quoted.set('image-A',{sender:{user_id:111111},message:[{type:'image',data:{url:url('A','changed')}}]});
  await pipeline.handleEvent(event('private',[],'看看',false,'image-A'));
  assert.equal(visionCalls,before);
  const latest=[...captured].reverse().find(m=>m.role==='user').content;
  assert(latest.includes('合成图片A')&&!latest.includes('合成图片B'));
 });
 await test('要求重看绕过成功缓存，新失败不返回旧描述',async()=>{
  failVision=true;
  const msg=await describe(event('private',['A'],'重新识别这张图'));
  assert(msg.text.includes('重新识别失败')&&!msg.text.includes('合成图片A'));
  assert.equal(getImage(db,fingerprintOf(url('A')))?.desc,'');
  failVision=false;
  const before=visionCalls;await describe(event('private',['A']));assert(visionCalls>before,'failed force must invalidate old reusable answer');
 });
 await test('重新下载失败同样不退回旧描述',async()=>{
  failDownload=true;const msg=await describe(event('private',['A'],'再看一遍'));
  assert(msg.text.includes('识别失败')&&!msg.text.includes('合成图片A'));
  failDownload=false;
 });
 await test('群聊默认按需：单纯发图只登记不识别、不增加回复',async()=>{
  const v=visionCalls,m=mainCalls,n=sent.length;
  await pipeline.handleEvent(event('group',['C']));
  assert.equal(visionCalls,v);assert.equal(mainCalls,m);assert.equal(sent.length,n);
 });
 await test('群聊逐图开关：静默识别但不改变回复触发概率',async()=>{
  config.vision.groupAutoDescribe=true;
  const v=visionCalls,m=mainCalls,n=sent.length;
  await pipeline.handleEvent(event('group',['C']));
  assert.equal(visionCalls,v+1);assert.equal(mainCalls,m);assert.equal(sent.length,n);
  config.vision.groupAutoDescribe=false;
 });
 await test('群聊@带图按需识别后回复',async()=>{
  const m=mainCalls;await pipeline.handleEvent(event('group',['D'],'',true));
  assert.equal(mainCalls,m+1);assert(captured.some(m=>m.role==='user'&&m.content.includes('合成图片D')));
 });
 await test('引用别人的图片询问可识别，但没有叫机器人时不额外插嘴',async()=>{
  quoted.set('image-E',{sender:{user_id:222222},message:[{type:'image',data:{url:url('E')}}]});
  const before=mainCalls;
  const msg=await describe(event('group',[],'看看',false,'image-E'));
  assert(msg.text.includes('合成图片E'));assert.equal(mainCalls,before);
 });
 await test('引用图拉取失败时只按精确消息ID找登记，不误用最近另一张图',async()=>{
  const ev=event('group',['A']);const normalized=normalize(ev,['999999'])!;(pipeline as any).registerImages(normalized);
  const msg=await describe(event('group',[],'看看',true,normalized.messageId));
  assert(msg.text.includes('合成图片A'));
  const missing=await describe(event('private',[],'看看',false,'missing-image'));
  assert(missing.text.includes('没有取得可用图片')&&!missing.text.includes('合成图片'));
 });
 await test('同一图跨会话出现不丢本群最近图',async()=>{
  registerImage(db,{url:url('F'),msgId:'g-f',sessionKey:'g:777777',senderId:'222222'});
  registerImage(db,{url:url('F','rotated'),msgId:'p-f',sessionKey:'p:111111',senderId:'111111'});
  assert(recentImages(db,{sessionKey:'g:777777'}).some(r=>r.fingerprint===fingerprintOf(url('F'))));
 });
 await test('第五张后的图片也处理，单条群聊六图无静默丢图',async()=>{
  config.vision.groupAutoDescribe=true;
  const msg=await describe(event('group',['A','B','C','D','E','F']));
  for(let i=1;i<=6;i++)assert(msg.text.includes(`图片${i}内容`));
  config.vision.groupAutoDescribe=false;
 });
 await test('同一消息不会在入口/回复阶段重复识别与重复拼文本',async()=>{
  const ev=event('private',['F']);const msg=normalize(ev,['999999'])!;
  (pipeline as any).registerImages(msg);await (pipeline as any).maybeDescribeImages(msg,scene('private'));
  const before=visionCalls,old=msg.text;
  await (pipeline as any).maybeDescribeImages(msg,scene('private'));
  assert.equal(visionCalls,before);assert.equal(msg.text,old);
 });
 await test('不同纯图片在短时间内不被相同空正文去重',async()=>{
  config.bot.dedupeWindowMs=60000;
  const before=mainCalls;
  await pipeline.handleEvent(event('private',['C']));await pipeline.handleEvent(event('private',['D']));
  assert.equal(mainCalls,before+2);
  config.bot.dedupeWindowMs=0;
 });
 await test('三图前两张相同第三张不同不会被120字key截断误去重',async()=>{
  config.bot.dedupeWindowMs=60000;
  const before=mainCalls;
  await pipeline.handleEvent(event('private',['A','B','C'],'同一段文字'));
  await pipeline.handleEvent(event('private',['A','B','D'],'同一段文字'));
  assert.equal(mainCalls,before+2);config.bot.dedupeWindowMs=0;
 });
 await test('明确指向才回溯最近图，不伪造无图文字消息来源；单独看看不回溯',async()=>{
  const textEvent=event('private',[],'看看刚才那张图');
  const looked=await describe(textEvent);assert(looked.text.includes('内容')&&looked.text.includes('合成图片'),'明确指向仍须保留最近图识别');
   const bare=await describe(event('private',[],'看看'));assert.equal(bare.text,'看看','无图时单独看看不授权回溯');
  assert.equal(imagesForMessage(db,'p:111111',String(textEvent.message_id)).length,0);
  const result=await describe(event('private',[],'看看',false,String(textEvent.message_id)));
  assert(result.text.includes('没有取得可用图片'));
  assert.equal(imagesForMessage(db,'g:700321','image-E')[0]?.senderId,'222222');
 });
 await test('不支持的图片地址不挤掉后面可用图片结果',async()=>{
  const ev=event('private',['B']);
  (ev.message as any[]).unshift({type:'image',data:{file:'unsupported.image'}});
  const result=await describe(ev);
  assert(result.text.includes('图片1：本次识别失败'));
  assert(result.text.includes('图片2内容')&&result.text.includes('合成图片B'));
 });
 await test('关识图不调用视觉模型也不改动现有描述',async()=>{
  config.vision.enabled=false;const before=visionCalls;
  const msg=await describe(event('private',['B']));assert.equal(msg.text,'');assert.equal(visionCalls,before);
  config.vision.enabled=true;
 });
 await test('随机抽中图片：逐图关闭仍先识当前图，再调用主模型并引用负数图片ID',async()=>{
   config.bot.triggerCooldownMs=0;
   await pipeline.handleEvent(event('group',[],'先前的文字话题',false,'','888888'));
   db.prepare('UPDATE sessions SET random_prob=1 WHERE key=?').run('g:888888');
   clearAllImageCaches(db);
   const v=visionCalls,m=mainCalls,n=sent.length;
   const ev=event('group',['A'],'',false,'','888888');ev.message_id=-10001;
   mainOverride='看到了红色图形。[引用=700321]';
   await pipeline.handleEvent(ev);mainOverride=undefined;
   assert.equal(visionCalls,v+1);assert.equal(mainCalls,m+1);assert.equal(sent.length,n+1);
   const latest=[...captured].reverse().find(x=>x.role==='user').content;
   assert(latest.includes('合成图片A')&&latest.includes('msgId:-10001'));
   assert.equal(sent.at(-1)?.find(s=>s.type==='reply')?.data.id,'-10001');
   assert(!JSON.stringify(sent.at(-1)).includes('[引用='));
   const target=db.prepare('SELECT id,content FROM messages WHERE msg_id=?').get('-10001') as any;
   assert(target.content.includes('合成图片A'));
   assert(db.prepare("SELECT id FROM messages WHERE role='assistant' AND reply_to_id=? AND chat_visible=1").get(target.id));
 });
 await test('随机抽中多图全部识别，不取他群最近图；纯图全部失败不调用主模型接旧话',async()=>{
   clearAllImageCaches(db);
   const v=visionCalls,m=mainCalls;
   await pipeline.handleEvent(event('group',['A','B'],'',false,'','888888'));
   assert.equal(visionCalls,v+2);assert.equal(mainCalls,m+1);
   const latest=[...captured].reverse().find(x=>x.role==='user').content;
   assert(latest.includes('图片1内容')&&latest.includes('合成图片A')&&latest.includes('图片2内容')&&latest.includes('合成图片B'));
   clearAllImageCaches(db);failVision=true;
   const calls=mainCalls,n=sent.length;
   const ev=event('group',['C'],'',false,'','888888');await pipeline.handleEvent(ev);
   assert.equal(mainCalls,calls);assert.equal(sent.length,n);
   const target=db.prepare('SELECT id,content FROM messages WHERE msg_id=?').get(String(ev.message_id)) as any;
   assert(target.content.includes('识别失败'));
   assert.equal((db.prepare('SELECT chat_visible FROM messages WHERE reply_to_id=?').get(target.id) as any).chat_visible,0);
   failVision=false;
 });
 await test('随机纯图识图总开关关闭不强开、不接旧话；未抽中群图仍零识别',async()=>{
   config.vision.enabled=false;const v=visionCalls,m=mainCalls,n=sent.length;
   await pipeline.handleEvent(event('group',['D'],'',false,'','888888'));
   assert.equal(visionCalls,v);assert.equal(mainCalls,m);assert.equal(sent.length,n);
   config.vision.enabled=true;
   db.prepare('UPDATE sessions SET random_prob=0 WHERE key=?').run('g:888888');
   await pipeline.handleEvent(event('group',['E'],'',false,'','888888'));
   assert.equal(visionCalls,v);assert.equal(mainCalls,m);
 });
 await test('引用图片无关键词照样识别，静默不额外回复',async()=>{
   clearAllImageCaches(db);
   quoted.set('plain-quote',{group_id:700321,sender:{user_id:222222},message:[{type:'image',data:{url:url('A')}}]});
   const v=visionCalls,m=mainCalls,n=sent.length;
   const ev=event('group',[],'有意思',false,'plain-quote');await pipeline.handleEvent(ev);
   assert.equal(visionCalls,v+1);assert.equal(mainCalls,m);assert.equal(sent.length,n);
   const row=db.prepare('SELECT content FROM messages WHERE msg_id=?').get(String(ev.message_id)) as any;
   assert(row.content.includes('合成图片A'));assert.equal(imagesForMessage(db,'g:700321','plain-quote')[0]?.senderId,'222222');
  });
  await test('无关键词@引用图先识后回复，同图复用且回复目标不变',async()=>{
   const v=visionCalls,m=mainCalls;const ev=event('group',[],'真有意思',true,'plain-quote');await pipeline.handleEvent(ev);
   assert.equal(visionCalls,v);assert.equal(mainCalls,m+1);assert([...captured].reverse().find(x=>x.role==='user').content.includes('合成图片A'));
   assert.equal(sent.at(-1)?.find(s=>s.type==='reply')?.data.id,String(ev.message_id));
  });
  await test('引用多图与当前附图同时识别，原图归属不混淆',async()=>{
   clearAllImageCaches(db);quoted.set('many-quote',{group_id:700321,sender:{user_id:222222},message:['A','B','C','D','E'].map(id=>({type:'image',data:{url:url(id)}}))});
   const v=visionCalls;const ev=event('group',['F'],'同意',true,'many-quote');await pipeline.handleEvent(ev);
   assert.equal(visionCalls,v+6);const latest=[...captured].reverse().find(x=>x.role==='user').content;
   for(const id of ['A','B','C','D','E','F'])assert(latest.includes('合成图片'+id));
   assert.equal(imagesForMessage(db,'g:700321','many-quote').length,5);assert.equal(imagesForMessage(db,'g:700321',String(ev.message_id)).length,1);
  });
  await test('引用纯文字无关键词不误报失败，不拿最近图替代',async()=>{
   quoted.set('text-quote',{group_id:700321,sender:{user_id:222222},message:[{type:'text',data:{text:'只有文字'}}]});
   const v=visionCalls,d=downloads;const msg=await describe(event('group',[],'同意',false,'text-quote'));
   assert.equal(msg.text,'同意');assert.equal(visionCalls,v);assert.equal(downloads,d);
  });
  await test('引用图遵守总开关、拒绝明确他群、只精确本群登记兜底',async()=>{
   config.vision.enabled=false;const v=visionCalls,d=downloads;await describe(event('group',[],'同意',false,'plain-quote'));
   assert.equal(visionCalls,v);assert.equal(downloads,d);config.vision.enabled=true;
   quoted.set('other-quote',{group_id:654321,sender:{user_id:222222},message:[{type:'image',data:{url:url('B')}}]});
   const bad=await describe(event('group',[],'同意',false,'other-quote'));assert.equal(bad.text,'同意');assert.equal(visionCalls,v);assert.equal(downloads,d);
   registerImage(db,{url:url('C'),msgId:'db-quote',sessionKey:'g:700321',senderId:'222222'});
   const fallback=await describe(event('group',[],'赞成',false,'db-quote'));assert(fallback.text.includes('合成图片C'));
   assert.equal(imagesForMessage(db,'g:700321','db-quote')[0].senderId,'222222');
  });
  await test('引用图识别失败不沿用旧图；无引用无关键词不识图',async()=>{
   clearAllImageCaches(db);failVision=true;const msg=await describe(event('group',[],'赞同',false,'plain-quote'));
   assert(msg.text.includes('识别失败'));assert(!msg.text.includes('合成图片A'));failVision=false;
   const v=visionCalls,d=downloads;const plain=await describe(event('group',[],'普通消息'));assert.equal(plain.text,'普通消息');assert.equal(visionCalls,v);assert.equal(downloads,d);
  });
  await test('仅引用没有正文也处理引用图；引用同图不会重复视觉推理',async()=>{
   const v=visionCalls,m=mainCalls,n=sent.length;
   await pipeline.handleEvent(event('group',[],'',false,'plain-quote'));
   assert.equal(visionCalls,v+1);assert.equal(mainCalls,m);assert.equal(sent.length,n);
   const after=visionCalls;await pipeline.handleEvent(event('group',[],'',false,'plain-quote'));
   assert.equal(visionCalls,after);
  });
  await test('引用柚子文字回复内层图片先识后回，不伪造图片归属',async()=>{
    clearAllImageCaches(db);
    quoted.set('nest-bot',{group_id:700321,sender:{user_id:999999},message:[{type:'reply',data:{id:'nest-image'}},{type:'text',data:{text:'先前回复'}}]});
    quoted.set('nest-image',{group_id:700321,sender:{user_id:222222},message:[{type:'image',data:{url:url('B')}}]});
    const v=visionCalls,m=mainCalls;const ev=event('group',[],'这是谁',true,'nest-bot');await pipeline.handleEvent(ev);
    assert.equal(visionCalls,v+1);assert.equal(mainCalls,m+1);assert([...captured].reverse().find(x=>x.role==='user').content.includes('合成图片B'));
    assert.equal(imagesForMessage(db,'g:700321','nest-bot').length,0);assert.equal(imagesForMessage(db,'g:700321','nest-image')[0]?.senderId,'222222');
    assert.equal(sent.at(-1)?.find(s=>s.type==='reply')?.data.id,String(ev.message_id));
   });
   await test('内层引用与当前附图同时识别，不改变当前图片来源',async()=>{
    const result=await describe(event('group',['F'],'赞同',true,'nest-bot'));
    assert(result.text.includes('合成图片B'));assert(result.text.includes('合成图片F'));
   });
   await test('循环引用和8层上限停止；内层明确他群不取图',async()=>{
    quoted.set('cycle-a',{group_id:700321,sender:{user_id:222222},message:[{type:'reply',data:{id:'cycle-b'}}]});
    quoted.set('cycle-b',{group_id:700321,sender:{user_id:222222},message:[{type:'reply',data:{id:'cycle-a'}}]});
    const v=visionCalls,d=downloads;await describe(event('group',[],'赞同',false,'cycle-a'));assert.equal(visionCalls,v);assert.equal(downloads,d);
    for(let i=0;i<10;i++)quoted.set('depth-'+i,{group_id:700321,sender:{user_id:222222},message:i===9?[{type:'image',data:{url:url('C')}}]:[{type:'reply',data:{id:'depth-'+(i+1)}}]});
    await describe(event('group',[],'赞同',false,'depth-0'));assert.equal(visionCalls,v);assert.equal(downloads,d);
    quoted.set('wrong-inner',{group_id:700321,sender:{user_id:222222},message:[{type:'reply',data:{id:'wrong-img'}}]});
    quoted.set('wrong-img',{group_id:654321,sender:{user_id:222222},message:[{type:'image',data:{url:url('D')}}]});
    await describe(event('group',[],'赞同',false,'wrong-inner'));assert.equal(visionCalls,v);assert.equal(downloads,d);
   });
   await test('内层引用也遵守识图总开关',async()=>{
    const v=visionCalls,d=downloads;config.vision.enabled=false;await describe(event('group',[],'这是谁',false,'nest-bot'));
    assert.equal(visionCalls,v);assert.equal(downloads,d);config.vision.enabled=true;
   });
   await test('CQ内层引用与原消息自己图片同时处理，快照保留的引用ID可准确回溯',async()=>{
    quoted.set('cq-parent',{group_id:700321,sender:{user_id:222222},message:'[CQ:reply,id=987654][CQ:image,url='+url('A')+']'});
    quoted.set('987654',{group_id:700321,sender:{user_id:333333},message:[{type:'image',data:{url:url('C')}}]});
    const result=await describe(event('group',[],'赞同',false,'cq-parent'));
    assert(result.text.includes('合成图片A'));assert(result.text.includes('合成图片C'));
    (pipeline as any).logSources.put('g:700321',{messageId:'snapshot-parent',senderId:'999999',senderName:'小助',text:'先前回复',quoted:{messageId:'987654',senderId:'333333',senderName:'原作者',text:'[图片]'}});
    const replay=await describe(event('group',[],'这是谁',false,'snapshot-parent'));
    assert(replay.text.includes('合成图片C'));assert.equal(imagesForMessage(db,'g:700321','snapshot-parent').length,0);
   });
   await test('清除所有图片旧缓存不删除聊天及好感数据',()=>{
  const before=db.prepare('SELECT count(*) AS n FROM messages').get() as any;
  const favor=db.prepare('SELECT count(*) AS n FROM favor').get() as any;
  clearAllImageCaches(db);
  for(const table of ['images','vision_descriptions','vision_sources','image_occurrences'])assert.equal((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as any).n,0);
  assert.deepEqual(db.prepare('SELECT count(*) AS n FROM messages').get(),before);
  assert.deepEqual(db.prepare('SELECT count(*) AS n FROM favor').get(),favor);
 });
 console.log(`\n识图流水线：${tests}/${tests}（${downloads}次模拟下载、无真实网络/模型调用）`);
} finally {globalThis.fetch=originalFetch;db.close();process.chdir(originalCwd);}

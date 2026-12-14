// 离线回归：内存SQLite/临时工作区/全拦截fetch/假QQ；无真实接口或生产数据。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { migrate } from '../src/core/db.ts';
import { imageOriginBlock } from '../src/modules/image-provenance.ts';
import type { OneBotEvent, Segment } from '../src/core/types.ts';
const cwd=process.cwd();process.chdir(mkdtempSync(join(tmpdir(),'maid-image-provenance-')));
const {Pipeline}=await import('../src/modules/pipeline.ts');
const {renderReplyImages}=await import('../src/modules/render/index.ts');
const {normalize}=await import('../src/onebot/normalize.ts');
const {ensureSession}=await import('../src/modules/session.ts');
const {buildContext}=await import('../src/modules/memory.ts');
const {registerImage}=await import('../src/modules/imagebook.ts');
const db=new DatabaseSync(':memory:');migrate(db);
const config=structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
Object.assign(config.bot,{selfIds:['999999'],masterRoles:{primaryId:'111111',secondaryId:'',dualEnabled:false},masterIds:['111111'],autoFavor:false,splitReply:false,triggerCooldownMs:0,dedupeWindowMs:0,historyLimit:200});
Object.assign(config.llm,{mock:false,baseUrl:'https://chat.invalid/v1',apiKey:'mock-main'});
Object.assign(config.vision,{useSeparateApi: true, enabled:true,groupAutoDescribe:false,baseUrl:'https://vision.invalid/v1',apiKey:'mock-vision',model:'mock-vision',timeoutMs:1000});
const group='700321',self='999999';
let eventId=100,sendId=10000,visionCalls=0,failSend=false,omitSendId=false,mainText='收到。';
const sent:Array<{id:string;packet:Segment[]}>=[];
const quoted=new Map<string,any>(),buffers=new Map<string,Buffer>();
const originalFetch=globalThis.fetch;
const url=(id:string)=>`https://multimedia.nt.qq.com.cn/download?appid=1&fileid=${id}&rkey=test`;
const response=(content:string)=>new Response(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}],usage:{prompt_tokens:40000,completion_tokens:50}}),{headers:{'content-type':'application/json'}});
let captured:any[]=[];
const visionPrompts:string[]=[];
let visionText='蓝色背景上的圆形与中文标题。';
globalThis.fetch=async(input,init)=>{
 const address=String(input);
 if(address.startsWith('https://multimedia.nt.qq.com.cn/')){const id=new URL(address).searchParams.get('fileid')!;assert(buffers.has(id));return new Response(new Uint8Array(buffers.get(id)!),{headers:{'content-type':'image/png'}});}
 if(address==='https://vision.invalid/v1/chat/completions'){
  visionCalls++;
  const prompt=JSON.parse(String(init?.body)).messages[0].content.find((s:any)=>s.type==='text').text as string;
  visionPrompts.push(prompt);
  let context:any={};try{context=JSON.parse(prompt.split('\n').at(-1)!);}catch{/* Ordinary vision prompt has no drawing JSON. */}
  const result=typeof context.sourceCode==='string'
   ? visionText+'\n```'+context.codeKind+'\n'+context.sourceCode+'\n```' : visionText;
  return response(result);
 }
 assert.equal(address,'https://chat.invalid/v1/chat/completions');captured=JSON.parse(String(init?.body)).messages;return response(mainText);
};
const client:any={getStatus:()=>({selfId:self}),getGroupInfo:async()=>({group_name:'虚构测试群'}),getGroupMemberInfo:async()=>({role:'member',nickname:'合成成员'}),getMsg:async(id:string)=>quoted.get(id)??null,
 sendGroupMsg:async(_group:string,packet:Segment[])=>{
  if(failSend)throw Error('mock send failed');
  const id=String(sendId++);sent.push({id,packet});
  let i=0;
  const message=packet.map(s=>s.type==='image'?{type:'image',data:{url:url(`${id}-${++i}`)}}:s);
  for(const s of packet.filter(s=>s.type==='image')){const f=String(s.data.file);if(f.startsWith('base64://'))buffers.set(`${id}-${packet.filter(s=>s.type==='image').indexOf(s)+1}`,Buffer.from(f.slice(9),'base64'));}
  quoted.set(id,{message_id:Number(id),group_id:Number(group),sender:{user_id:Number(self),nickname:'小助'},message});
  return omitSendId?'':id;
 }};
let pipeline:any=new Pipeline({config,db,client});pipeline.setBotNames(['小助']);
const svg='```svg\n<svg xmlns="http://www.w3.org/2000/svg" width="300" height="220"><rect width="300" height="220" fill="#700321"/><text x="20" y="60" font-size="20">圆形标题</text><circle cx="150" cy="140" r="30" fill="blue"/></svg>\n```';
function event(text='',reply='',images:string[]=[],sender='111111',groupId=group):OneBotEvent{return {post_type:'message',message_type:'group',group_id:Number(groupId),self_id:Number(self),user_id:Number(sender),message_id:eventId++,time:Math.floor(Date.now()/1000),sender:{user_id:Number(sender),nickname:'用户'+sender,role:'member'},message:[{type:'at',data:{qq:self}},...(reply?[{type:'reply',data:{id:reply}}]:[]),...images.map(id=>({type:'image',data:{url:url(id)}})),{type:'text',data:{text}}]} as OneBotEvent;}
const origins=(text:string)=>text.split('\n').filter(s=>s.startsWith('【本次图片来源')).map(s=>JSON.parse(s.slice(s.indexOf('】')+1)));
const latest=()=>[...captured].reverse().find(s=>s.role==='user').content as string;
const count=()=>Number(db.prepare('SELECT count(*) n FROM generated_image_deliveries').get()!.n);
let passed=0;async function test(name:string,fn:()=>unknown|Promise<unknown>){await fn();console.log('PASS '+(++passed)+' '+name);}
try{
 let drawingId='';
 await test('SVG成功实际交付才存消息+图片位置创作记录，非源码或图片缓存',async()=>{
  mainText='我画好了。\n'+svg;
   const request=event('画一个圆');
   quoted.set(String(request.message_id),{message_id:request.message_id,group_id:Number(group),sender:request.sender,message:request.message});
   await pipeline.handleEvent(request);
  drawingId=sent.at(-1)!.id;assert.equal(count(),1);
  const row=db.prepare('SELECT * FROM generated_image_deliveries').get()!;
  assert.equal(row.msg_id,drawingId);assert.equal(row.sender_id,self);assert.equal(row.image_index,1);assert.equal(row.image_count,1);assert.equal(row.render_kind,'svg');
  assert.equal(row.content_hash,createHash('sha256').update(buffers.get(drawingId+'-1')!).digest('hex'));
  assert(!JSON.stringify(row).includes('<svg'));
 });
 await test('引用自己生成的图，来源/自创证据和描述同入主模型',async()=>{
  mainText='这张是我画的。';await pipeline.handleEvent(event('你自己看看好看吗',drawingId));
  const o=origins(latest());assert.equal(o.length,1);assert.equal(o[0].messageId,drawingId);assert.equal(o[0].senderId,self);assert.equal(o[0].senderIdentity,'你本人');assert.match(o[0].creation,/本地生成并成功发送/);assert.match(latest(),/蓝色背景上的圆形/);
  const raw=db.prepare('SELECT description FROM vision_descriptions').all();assert.equal(raw.length,1);assert.match(String(raw[0]!.description),/^蓝色背景上的圆形与中文标题。/);
   const context=JSON.parse(visionPrompts.at(-1)!.split('\n').at(-1)!);
   assert.equal(context.codeKind,'svg');assert.equal(typeof context.sourceCode,'string');
   assert(String(raw[0]!.description).includes('```svg\n'+context.sourceCode));
   assert.doesNotMatch(latest(),/```svg|<svg/);
   assert.match(visionPrompts.at(-1)!,/你自己看看好看吗/);assert.match(visionPrompts.at(-1)!,/画一个圆/);
   assert.match(visionPrompts.at(-1)!,/详细描述/);assert.doesNotMatch(visionPrompts.at(-1)!,/60 字以内|中文，一句话/);
 });
 await test('自产图换问题重新看，同问题重问复用且视觉JSON保留原问题',async()=>{
   const before=visionCalls;
   await pipeline.handleEvent(event('嘴巴为什么歪，为什么漏画另一位？',drawingId));
   assert.equal(visionCalls,before+1);assert.match(visionPrompts.at(-1)!,/嘴巴为什么歪，为什么漏画另一位？/);
   assert.match(visionPrompts.at(-1)!,/画一个圆/);
   await pipeline.handleEvent(event('嘴巴为什么歪，为什么漏画另一位？',drawingId));assert.equal(visionCalls,before+1);
  });
  await test('详细识图大于1000字完整进入主模型与当前user历史，不按旧maxChars截短',async()=>{
   const old=config.vision.maxChars;config.vision.maxChars=1;
   visionText='画面证据：'+ '左侧主体、右侧对象、嘴部位置与构图细节。'.repeat(80)+'描述末尾完整哨兵';
   try {
    await pipeline.handleEvent(event('请逐处详细检查这幅画面',drawingId));
    assert.ok(latest().includes(visionText));
    const row=db.prepare("SELECT content FROM messages WHERE role='user' ORDER BY id DESC LIMIT 1").get()!;
    assert.ok(String(row.content).includes(visionText));assert.ok(String(row.content).includes('描述末尾完整哨兵'));
   } finally {config.vision.maxChars=old;visionText='蓝色背景上的圆形与中文标题。';}
  });
  await test('原绘画要求精确ID跨群或不可用时不借旧缓存冒认，当前问题仍传视觉',async()=>{
   const source=String(db.prepare('SELECT source_msg_id FROM generated_image_deliveries WHERE msg_id=?').get(drawingId)!.source_msg_id);
   const original=quoted.get(source);
   try {
    for(const wrong of [null,{...original,group_id:654321}]) {
     if(wrong)quoted.set(source,wrong);else quoted.delete(source);
     const fresh:any=new Pipeline({config,db,client});fresh.setBotNames(['小助']);
     const msg=normalize(event('为什么遗漏了对象？'+(wrong?'错群':'失联'),drawingId),[self])!;
     await fresh.maybeDescribeImages(msg,ensureSession(db,'g:'+group,'group',group,'原要求隔离',config.defaults),true);
     assert.match(visionPrompts.at(-1)!,/为什么遗漏了对象/);
     assert.match(visionPrompts.at(-1)!,/未取得准确原绘画要求/);assert.doesNotMatch(visionPrompts.at(-1)!,/画一个圆/);
    }
   } finally {quoted.set(source,original);}
  });
  await test('同图其他人发送：不复用自产问题缓存，来源更新，绝不继承自创归属',async()=>{
  buffers.set('other-copy',buffers.get(drawingId+'-1')!);const before=visionCalls;
  const ev=event('看看','',['other-copy'],'222222');await pipeline.handleEvent(ev);
  const o=origins(latest());assert.equal(visionCalls,before+1);assert.doesNotMatch(visionPrompts.at(-1)!,/当前问题|你自己看看好看吗|画一个圆/);assert.equal(o[0].senderId,'222222');assert.equal(o[0].messageId,String(ev.message_id));assert.equal(o[0].relation,'当前消息附图');assert.match(o[0].creation,/未核实/);assert(!latest().includes('你本人本地生成并成功发送的绘图'));
 });
 await test('机器人普通转发同图不继承创作记录',async()=>{
  quoted.set('bot-forward',{group_id:Number(group),sender:{user_id:Number(self)},message:[{type:'image',data:{url:url('other-copy')}}]});
  await pipeline.handleEvent(event('看看这张','bot-forward'));
  const o=origins(latest());assert.equal(o[0].senderIdentity,'你本人');assert.match(o[0].creation,/未核实/);
 });
 await test('重建Pipeline后精确创作记录仍有效，不依赖进程记忆',async()=>{
  pipeline=new Pipeline({config,db,client});pipeline.setBotNames(['小助']);
  await pipeline.handleEvent(event('再评价一下',drawingId));assert.match(origins(latest())[0].creation,/本地生成并成功发送/);
 });
 await test('多层引用绑定实际内层图，而非外层转述者或提问者',async()=>{
  quoted.set('outer',{group_id:Number(group),sender:{user_id:333333},message:[{type:'reply',data:{id:drawingId}},{type:'text',data:{text:'这是上张图'}}]});
  await pipeline.handleEvent(event('你看看','outer'));
  const o=origins(latest());assert.equal(o[0].messageId,drawingId);assert.equal(o[0].senderId,self);assert.match(o[0].creation,/本地生成并成功发送/);
 });
 await test('引用图和当前同图并存：逐图来源独立、只引用图有创作证明',async()=>{
  const ev=event('两张一起看',drawingId,['other-copy'],'222222');await pipeline.handleEvent(ev);
  const o=origins(latest());assert.equal(o.length,2);assert.equal(o[0].messageId,drawingId);assert.match(o[0].creation,/本地生成并成功发送/);assert.equal(o[1].messageId,String(ev.message_id));assert.equal(o[1].senderId,'222222');assert.match(o[1].creation,/未核实/);
 });
 await test('跨群同编号不能拿走本群创作证明',async()=>{
  quoted.set(drawingId,{...quoted.get(drawingId),group_id:654321});
  const msg=normalize(event('这图看看',drawingId,[], '111111','654321'),[self])!;
  const session=ensureSession(db,'g:654321','group','654321','合成群',config.defaults);
  await pipeline.maybeDescribeImages(msg,session,true);const o=origins(msg.text);assert.equal(o.length,1);assert.match(o[0].creation,/未核实/);
  quoted.set(drawingId,{...quoted.get(drawingId),group_id:Number(group)});
 });
 await test('本地成功出图但QQ发送失败，不记录创作交付',async()=>{
  const n=count();failSend=true;mainText=svg;await pipeline.handleEvent(event('发送失败测试'));failSend=false;assert.equal(count(),n);
 });
 await test('QQ未返回可核实消息ID，不凭最后发送消息猜记录',async()=>{
  const n=count();omitSendId=true;mainText=svg;await pipeline.handleEvent(event('无编号测试'));omitSendId=false;assert.equal(count(),n);
 });
 await test('渲染关闭、失败或数量限制时不伪造已交付绘图',async()=>{
  const n=count();config.render.enabled=false;await pipeline.handleEvent(event('关闭出图测试'));assert.equal(count(),n);config.render.enabled=true;
  mainText='```svg\n<invalid\n```';await pipeline.handleEvent(event('错误图测试'));assert.equal(count(),n);
  mainText=svg;config.render.maxImages=0;await pipeline.handleEvent(event('限额测试'));assert.equal(count(),n);config.render.maxImages=3;
 });
 await test('普通远程图片标签不算本地绘制',async()=>{
  const n=count();mainText='给你看。[图片='+url('other-copy')+']';await pipeline.handleEvent(event('转发测试'));assert.equal(count(),n);
 });
 await test('多张本地图+远程转发混合：精确位置记录，仅生成图有证明',async()=>{
  const n=count();mainText=svg+'\n'+svg+'\n[图片='+url('other-copy')+']';await pipeline.handleEvent(event('三张混合'));
  const id=sent.at(-1)!.id;assert.equal(count(),n+2);
  const rows=db.prepare('SELECT image_index,image_count FROM generated_image_deliveries WHERE msg_id=? ORDER BY image_index').all(id);assert.deepEqual(rows.map(r=>[r.image_index,r.image_count]),[[1,3],[2,3]]);
  buffers.set(id+'-3',buffers.get('other-copy')!);mainText='看到了。';await pipeline.handleEvent(event('逐张看',id));
  const o=origins(latest());assert.equal(o.length,3);assert.match(o[0].creation,/本地生成/);assert.match(o[1].creation,/本地生成/);assert.match(o[2].creation,/未核实/);
 });
 await test('回溯最近图仍绑定实际消息来源，不伪造成当前文字发图',async()=>{
  registerImage(db,{url:url('other-copy'),msgId:'recent-exact',sessionKey:'g:654322',senderId:'333333'});
  const ev=event('小助看看刚才那张图','',[],'111111','654322');const msg=normalize(ev,[self])!;
  await pipeline.maybeDescribeImages(msg,ensureSession(db,'g:654322','group','654322','回溯群',config.defaults),true);
  const o=origins(msg.text);assert.equal(o[0].messageId,'recent-exact');assert.equal(o[0].senderId,'333333');assert.equal(o[0].relation,'本会话回溯到的图片');assert.match(o[0].creation,/未核实/);
 });
 await test('未知发送者不冒认提问者；未识别图片也保留来源事实',async()=>{
  quoted.set('unknown-sender',{group_id:Number(group),message:[{type:'image',data:{file:'unsupported.image'}}]});
  const msg=normalize(event('看看','unknown-sender'),[self])!;await pipeline.maybeDescribeImages(msg,ensureSession(db,'g:'+group,'group',group,'未知群',config.defaults),true);
  const o=origins(msg.text);assert.equal(o[0].senderId,null);assert.match(msg.text,/识别失败/);assert.match(o[0].creation,/未核实/);
 });
 await test('图像数量或作者不一致时不采用创作证明',()=>{
  const base={sessionKey:'g:'+group,messageId:drawingId,senderId:self,relation:'quote' as const,imageIndex:1,imageCount:2};
  assert.match(imageOriginBlock(db,base,[self]),/未核实/);assert.match(imageOriginBlock(db,{...base,imageCount:1,senderId:'222222'},[self]),/未核实/);
 });
 await test('渲染成功元数据只来自实际DRAW/SVG输出，不从路径/文件名推断',async()=>{
  const r=await renderReplyImages(svg,{svg:true,tables:false});assert.equal(r.generatedImages.length,1);assert.equal(r.generatedImages[0].kind,'svg');assert.equal(r.generatedImages[0].path,r.images[0]);
  const t=await renderReplyImages('|A|B|\n|--|--|\n|1|2|',{tables:true});assert.equal(t.generatedImages.length,0);
 });
 await test('新历史含准确来源、原引用不被替换、绘图源码始终隔离',()=>{
  const session=ensureSession(db,'g:'+group,'group',group,'测试群',config.defaults);const history=buildContext(db,session,{limit:200});
  assert(history.some(m=>m.role==='user'&&m.content.includes('【本次图片来源')));
  assert(history.some(m=>m.role==='user'&&m.content.includes('【只读文字引用资料】')));
  assert(history.filter(m=>m.role==='assistant').every(m=>!m.content.includes('<svg')&&!m.content.includes('```svg')));
 });
 await test('回溯多图第二张不猜第一张，准确get_msg才给创作证明',async()=>{
  mainText=svg+'\n'+svg;await pipeline.handleEvent(event('回溯多图'));
  const id=sent.at(-1)!.id;
  registerImage(db,{url:url(id+'-2'),msgId:id,sessionKey:'g:'+group,senderId:self});
  const msg=normalize(event('小助看看刚才那张图'),[self])!;
  await pipeline.maybeDescribeImages(msg,ensureSession(db,'g:'+group,'group',group,'回溯',config.defaults),true);
  const o=origins(msg.text);assert.equal(o[0].imageIndex,2);assert.match(o[0].creation,/本地生成/);
 });
 await test('缺群号get_msg不赋证据，但同会话精确本地交付及hash原图可独立证明',async()=>{
  const raw=quoted.get(drawingId);const {group_id:_,...withoutGroup}=raw;quoted.set(drawingId,withoutGroup);
  const fresh:any=new Pipeline({config,db,client});fresh.setBotNames(['小助']);
  const msg=normalize(event('看看',drawingId),[self])!;
  await fresh.maybeDescribeImages(msg,ensureSession(db,'g:'+group,'group',group,'缺群号',config.defaults),true);
  assert.match(origins(msg.text)[0].creation,/本地生成/);assert.equal(origins(msg.text)[0].imageIndex,1);quoted.set(drawingId,raw);
 });
 await test('get_msg无图时按精确本地交付取图，不借空响应猜位置',async()=>{
  const raw=quoted.get(drawingId);quoted.set(drawingId,{...raw,message:[{type:'text',data:{text:'空图响应'}}]});
  const fresh:any=new Pipeline({config,db,client});const msg=normalize(event('看看',drawingId),[self])!;
  await fresh.maybeDescribeImages(msg,ensureSession(db,'g:'+group,'group',group,'兜底',config.defaults),true);
  const o=origins(msg.text);assert.equal(o[0].imageIndex,1);assert.match(o[0].creation,/本地生成/);quoted.set(drawingId,raw);
 });
 await test('重启离线使用精确本地交付位置，不按登记顺序猜创作',async()=>{
  const raw=quoted.get(drawingId);quoted.delete(drawingId);
  const fresh:any=new Pipeline({config,db,client});const msg=normalize(event('看看',drawingId),[self])!;
  await fresh.maybeDescribeImages(msg,ensureSession(db,'g:'+group,'group',group,'离线',config.defaults),true);
  const o=origins(msg.text);assert.equal(o[0].imageIndex,1);assert.match(o[0].creation,/本地生成/);quoted.set(drawingId,raw);
 });
 await test('实际登录账号不是selfIds第一项时仍记真实发送者',async()=>{
  config.bot.selfIds=['888888',self];mainText=svg;await pipeline.handleEvent(event('真实账号测试'));
  const id=sent.at(-1)!.id;assert.equal(db.prepare('SELECT sender_id FROM generated_image_deliveries WHERE msg_id=?').get(id)!.sender_id,self);
  config.bot.selfIds=[self];
 });
 await test('未取得登录账号时不伪造生成者',async()=>{
  const original=client.getStatus,n=count();client.getStatus=()=>({selfId:''});mainText=svg;await pipeline.handleEvent(event('账号未知测试'));client.getStatus=original;assert.equal(count(),n);
 });
 await test('普通DRAW也留下可核实交付记录',async()=>{
  mainText='```draw\n@300x220 #700321\nC 150,110 40 F #00F\n```';await pipeline.handleEvent(event('DRAW测试'));
  const id=sent.at(-1)!.id;assert.equal(db.prepare('SELECT render_kind FROM generated_image_deliveries WHERE msg_id=?').get(id)!.render_kind,'draw');
 });
 await test('分包后第二包失败，只保留第一包已发图证据',async()=>{
  const original=client.sendGroupMsg;let attempts=0;const n=count();config.bot.splitReply=true;config.bot.maxSegmentChars=80;
  client.sendGroupMsg=async(...args:any[])=>{if(++attempts===2)throw Error('later packet failed');return original(...args);};
  mainText='开头。'+svg+'\n'+'测试分段正文。'.repeat(50);await pipeline.handleEvent(event('分包失败测试'));assert.equal(attempts,2);assert.equal(count(),n+1);
  config.bot.splitReply=false;client.sendGroupMsg=original;
 });
 await test('总结专用图片发送路径同样保存生成证明',async()=>{
  const r=await renderReplyImages(svg,{svg:true,tables:false});const n=count();
  const session=ensureSession(db,'g:'+group,'group',group,'总结群',config.defaults);
  const msg=normalize(event('总结图片'),[self])!;
  const ctx={session,msg,summaryDelivery:{format:'image',images:r.images,text:'',generatedImages:r.generatedImages}};
  await pipeline.sendSummary(ctx,()=>{});assert.equal(count(),n+1);
 });
 await test('渲染缓存文件被替换后不把替换图片记成自己生成',async()=>{
  const r=await renderReplyImages(svg,{svg:true,tables:false});
  const different=await renderReplyImages(svg.replace('#700321','#654321'),{svg:true,tables:false});
  writeFileSync(r.images[0],buffers.get('other-copy')!); // 替换成同画面会是相同字节；改用不同渲染结果。
  const {readFileSync}=await import('node:fs');writeFileSync(r.images[0],readFileSync(different.images[0]));
  const again=await renderReplyImages(svg,{svg:true,tables:false});const segment=pipeline.renderedImageSegment(again.images[0],again.generatedImages);
  assert(segment);assert.equal(pipeline.generatedSegments.has(segment),false);
 });
 await test('非规范/零/超安全整数消息号不成为交付证明，负号正常',async()=>{
  const {saveGeneratedDelivery}=await import('../src/modules/image-provenance.ts');const n=count();
  const base={sessionKey:'g:'+group,messageId:'0',senderId:self,relation:'current' as const,imageIndex:1,imageCount:1};
  for(const id of ['0','undefined','[object Object]','9007199254740992','01','-0'])saveGeneratedDelivery(db,{...base,messageId:id},{kind:'svg',contentHash:'a'.repeat(64)},'request');
  assert.equal(count(),n);saveGeneratedDelivery(db,{...base,messageId:'-12345'},{kind:'svg',contentHash:'a'.repeat(64)},'request');assert.equal(count(),n+1);
 });
 console.log(`图片来源与创作：${passed}/${passed}；仅模拟网络/QQ，视觉缓存无身份字段`);
}finally{globalThis.fetch=originalFetch;db.close();process.chdir(cwd);}

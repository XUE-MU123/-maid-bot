// AI任务完整双阶段：假模型+真调度/工具/SQLite，禁止生产网络/配置/QQ。
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/core/db.ts';
import { DEFAULT_CONFIG, isMasterQq } from '../src/core/config.ts';
import { Pipeline } from '../src/modules/pipeline.ts';
import { ReminderService } from '../src/modules/reminders.ts';
import { executeAiTask } from '../src/modules/ai-task.ts';
import { ensureSession, updateSession } from '../src/modules/session.ts';
import { appendMessage } from '../src/modules/memory.ts';
import { resolveHistorySnapshot } from '../src/modules/history-access.ts';
const originalFetch=globalThis.fetch;let handler:(body:any)=>Promise<Response>|Response;
globalThis.fetch=async(url,init)=>{assert(String(url).startsWith('https://ai-task.invalid/'),'禁止外部请求');return handler(JSON.parse(String(init?.body)));};
const reply=(text:string,tools?:any[])=>new Response(JSON.stringify({choices:[{message:{role:'assistant',content:text,...(tools?{tool_calls:tools}:{})},finish_reason:'stop'}],usage:{prompt_tokens:50000,completion_tokens:10}}),{headers:{'content-type':'application/json'}});
const tool=(name:string,args:object,id=name)=>({id,type:'function',function:{name,arguments:JSON.stringify(args)}});
const dbs:ReturnType<typeof openDb>[]=[];
function fixture(){
 const db=openDb(mkdtempSync(join(tmpdir(),'maid-ai-task-')));dbs.push(db);const config=structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
 config.llm.mock=false;config.llm.apiKey='offline';config.llm.baseUrl='https://ai-task.invalid/v1';config.llm.timeoutMs=1000;config.vision.enabled=false;config.render.enabled=false;config.bot.autoFavor=false;config.bot.splitReply=false;config.bot.selfIds=['999999'];config.bot.masterRoles={primaryId:'111111',secondaryId:'333333',dualEnabled:true};config.bot.masterIds=['111111','333333'];config.bot.dedupeWindowMs=0;
 let now=Date.now();const status={connected:true,selfId:'999999'};const sent:string[]=[];const confirms:string[]=[];
 const client:any={getStatus:()=>({...status}),getGroupInfo:async()=>({group_name:'合成群'}),getGroupMemberInfo:async()=>({role:'member',nickname:'合成用户'}),getGroupMemberList:async()=>[],getMsg:async()=>null,
 sendReminder:async(_:string,__:string,text:string)=>{sent.push(text);return '80001';},sendTaskResult:async(_:string,__:string,result:any)=>{sent.push(result.text);return '80002';},sendGroupMsg:async(_:string,segments:any[])=>{confirms.push(JSON.stringify(segments));return '80003';},sendPrivateMsg:async(_:string,segments:any[])=>{confirms.push(JSON.stringify(segments));return '80004';}};
 ensureSession(db,'g:700321','group','700321','合成群',config.defaults);
 const service=new ReminderService({config,db,client,now:()=>now,guardAi:task=>isMasterQq(task.ownerQq,config.bot),executeAi:(task,execution)=>executeAiTask({config,db,client},task,execution)});
 const pipeline=new Pipeline({config,db,client,reminders:service});
 const create=(content='到点写一首新的短诗',extras:object={})=>service.create({sessionKey:'g:700321',mode:'ai',content,kind:'interval',intervalSeconds:60,executionOwnerQq:'111111',...extras},{kind:'panel'});
 const event=(text:string)=>({post_type:'message',message_type:'group' as const,group_id:700321,user_id:111111,self_id:999999,message_id:123,message:[{type:'at',data:{qq:'999999'}},{type:'text',data:{text}}],sender:{user_id:111111,nickname:'合成老大'}});
 return{db,config,client,service,pipeline,create,event,sent,confirms,status,advance:(ms=60000)=>{now+=ms;},now:()=>now};
}
let count=0;async function test(name:string,fn:()=>Promise<void>){await fn();count++;console.log('PASS '+name);}
try{
 await test('首次AI确认保存不提前执行，之后每次到点重新AI执行直到N次终止',async()=>{
  const f=fixture();let calls=0;handler=body=>{calls++;if(calls===1)return reply('',[tool('summarize_group_chat',{count:100},'early'),tool('create_reminder',{mode:'ai',kind:'interval',intervalSeconds:60,maxRuns:2,content:'到点写一首新的短诗'})]);if(calls===2){assert(body.tools.every((t:any)=>['create_reminder','manage_reminder','list_reminders'].includes(t.function.name)));assert(body.messages.some((m:any)=>m.role==='tool'&&m.content.includes('不提前执行')));return reply('已经安排，每分钟执行一次，共两次，下次一分钟后。');}assert.equal(body.messages.at(-1).content,'到点写一首新的短诗');return reply('到点新作第'+(calls-2)+'首');};
  await f.pipeline.handleEvent(f.event('每分钟写一首短诗，一共两次'));assert.equal(calls,2);assert.equal(f.confirms.length,1);assert.equal(f.sent.length,0);assert.equal(f.service.list().total,1);assert.equal(f.service.list().tasks[0].mode,'ai');
  f.advance();await f.service.tick();assert.equal(calls,3);assert.deepEqual(f.sent,['到点新作第1首']);f.advance();await f.service.tick();assert.equal(calls,4);assert.deepEqual(f.sent,['到点新作第1首','到点新作第2首']);assert.equal(f.service.list().tasks[0].status,'completed');f.advance();await f.service.tick();assert.equal(calls,4);
 });
 await test('固定提醒原文进入下一轮群聊与 AI 定时任务的模型请求', async () => {
  const f = fixture();
  const original = '  到点提醒\n\n\n[好感度 10]\n```draw\n原样发出的文本\n```  ';
  f.create(original, { mode: 'text', executionOwnerQq: undefined, maxRuns: 1 });
  f.advance();
  await f.service.tick();
  assert.deepEqual(f.sent, [original]);

  let calls = 0;
  handler = body => {
   calls++;
   assert(body.messages.some((message: { role: string; content: string }) => message.role === 'assistant' && message.content === original));
   return reply('看见提醒原文了。');
  };
  await f.pipeline.handleEvent(f.event('刚才提醒里写了什么？'));
  assert.equal(calls, 1);
  assert.match(f.confirms[0], /看见提醒原文了/);

  const instruction = '读取刚发出的提醒';
  f.create(instruction, { maxRuns: 1 });
  handler = body => {
   calls++;
   assert.equal(body.messages.at(-1).content, instruction);
   const history = JSON.parse(body.messages[1].content.split('\n')[1]);
   assert(history.some((row: { role: string; text: string }) => row.role === 'assistant' && row.text === original));
   return reply('定时任务也读到了提醒原文。');
  };
  f.advance();
  await f.service.tick();
  assert.equal(calls, 2);
  assert.equal(f.sent[1], '定时任务也读到了提醒原文。');
 });
 await test('执行时最新本群资料可查，其他共享群隔离，不造假user锚点',async()=>{
  const f=fixture();updateSession(f.db,'g:700321',{memoryShared:true});const task=f.create('搜索最近一小时的蓝色雨伞记录');
  appendMessage(f.db,{sessionKey:'shared',originSessionKey:'g:700321',role:'user',content:'任务创建后新增 蓝色雨伞在东门',senderId:'222222',msgId:'1',chatVisible:true});
  appendMessage(f.db,{sessionKey:'shared',originSessionKey:'g:654321',role:'user',content:'OTHER_GROUP_PRIVATE_SECRET',senderId:'444444',msgId:'2',chatVisible:true});
  let calls=0;handler=body=>{calls++;assert(!JSON.stringify(body).includes('OTHER_GROUP_PRIVATE_SECRET'));if(calls===1){assert(body.messages[1].content.includes('蓝色雨伞'));return reply('',[tool('search_history',{keyword:'蓝色雨伞',last_hours:1})]);}assert(body.messages.at(-1).content.includes('蓝色雨伞在东门'));return reply('刚查到蓝色雨伞在东门。');};
  f.advance();await f.service.tick();assert.equal(calls,2);assert.equal(f.sent.length,1);assert.equal(f.service.runs(task.id)[0].resultText,'刚查到蓝色雨伞在东门。');assert.equal((f.db.prepare("SELECT count(*) n FROM messages WHERE role='user'").get() as any).n,2);
 });
 await test('通用只读工具功能：定时总结确实到点取资料再调用模型，生成子任务实时guard',async()=>{
  const f=fixture();f.create('总结本群最近10条聊天');appendMessage(f.db,{sessionKey:'g:700321',originSessionKey:'g:700321',role:'user',content:'本群新计划明天去公园',senderId:'222222',msgId:'1',chatVisible:true});let calls=0;
  handler=body=>{calls++;if(calls===1)return reply('',[tool('summarize_group_chat',{count:10})]);if(calls===2){assert(JSON.stringify(body).includes('明天去公园'));return reply('事实：新计划明天去公园');}return reply('刚聊到明天去公园，计划已经记下了。');};
  f.advance();await f.service.tick();assert.equal(calls,3);assert.equal(f.sent.length,1);assert.match(f.sent[0],/明天去公园/);
 });
 await test('私有owner变更、暂停、deadline途中失效都不交付',async()=>{
  for(const mode of ['owner','pause','deadline'] as const){const f=fixture();const task=f.create('写一句晚安',mode==='deadline'?{endAt:new Date(f.now()+120000+8*3600_000).toISOString().slice(0,19)}:{});let release!:()=>void,enter!:()=>void;const entered=new Promise<void>(r=>enter=r),wait=new Promise<void>(r=>release=r);handler=async()=>{enter();await wait;return reply('不该交付');};f.advance();const pending=f.service.tick();await entered;if(mode==='owner'){f.config.bot.masterRoles={primaryId:'555555',secondaryId:'',dualEnabled:false};f.config.bot.masterIds=['555555'];}if(mode==='pause'){const current=f.service.get(task.id)!;f.service.act(task.id,'pause',current.revision);}if(mode==='deadline')f.advance(61000);release();await pending;assert.equal(f.sent.length,0);}
 });
 await test('模型偷调副作用和递归任务工具不执行，正文标签不执行',async()=>{
  const f=fixture();f.create();let calls=0;handler=body=>{calls++;if(calls===1){assert(!body.tools.some((t:any)=>['create_reminder','clear_memory','add_favor'].includes(t.function.name)));return reply('',[tool('clear_memory',{scope:'all'}),tool('create_reminder',{content:'递归',kind:'interval',intervalSeconds:60})]);}assert(body.messages.filter((m:any)=>m.role==='tool').every((m:any)=>m.content.includes('不能执行')));return reply('安全正文[增加好感 222222 5][禁言 222222 60]');};f.advance();await f.service.tick();assert.equal(f.service.list().total,1);assert.equal(f.sent[0],'安全正文');assert.equal((f.db.prepare('SELECT count(*) n FROM favor_log').get() as any).n,0);
 });
 await test('任务失败是失败非假成功；未提供的外部能力不伪执行；mock不调用',async()=>{
  const f=fixture();const task=f.create();handler=()=>reply('[跳过]');f.advance();await f.service.tick();assert.equal(f.service.runs(task.id)[0].status,'failed');assert.equal(f.sent.length,0);assert.equal(f.service.get(task.id)!.runCount,1);
  f.config.llm.mock=true;f.advance();let calls=0;handler=()=>{calls++;return reply('假');};await f.service.tick();assert.equal(calls,0);assert.equal(f.sent.length,0);
 });
 await test('定时群排行名单失败不会退回全站泄漏其他会话分数',async()=>{
  const f=fixture();f.create('查本群排行');f.db.prepare("INSERT INTO favor(qq,score,daily_gain,day,updated_at) VALUES(?,123,0,'',0)").run('987654');f.client.getGroupMemberList=async()=>{throw Error('offline');};let calls=0;handler=body=>{calls++;if(calls===1)return reply('',[tool('favor_rank',{})]);assert(!JSON.stringify(body.messages).includes('987654'));assert(body.messages.at(-1).content.includes('不读取全站'));return reply('暂时取不到本群名单，不能给出排行。');};f.advance();await f.service.tick();assert.equal(calls,2);assert.equal(f.sent.length,1);
 });
 await test('伪造公开context字段不能取得定时历史能力',async()=>{
  const f=fixture();const session=ensureSession(f.db,'g:700321','group','700321','群',f.config.defaults);assert.throws(()=>resolveHistorySnapshot({config:f.config,db:f.db,session,msg:{senderId:'111111',messageId:'',time:Math.floor(Date.now()/1000)},summaryAnchorId:123,scheduled:{taskId:'x'}} as any));
 });
 console.log(`AI任务完整集成 ${count}/${count}，真实API/QQ=0`);
}finally{globalThis.fetch=originalFetch;for(const db of dbs)db.close();}

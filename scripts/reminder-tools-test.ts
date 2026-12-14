// 真实Pipeline工具回合与定时服务，临时DB、全拦截模型、假QQ，无生产读写。
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/core/db.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { Pipeline } from '../src/modules/pipeline.ts';
import { ReminderService } from '../src/modules/reminders.ts';
import { ensureSession } from '../src/modules/session.ts';
import { runTool, toolDefsFor } from '../src/modules/tools.ts';
import { appendMessage } from '../src/modules/memory.ts';
import type { ToolContext } from '../src/modules/context.ts';
import type { OneBotEvent, Segment } from '../src/core/types.ts';
const originalFetch = globalThis.fetch; let handler: (body: any) => Response | Promise<Response>;
globalThis.fetch = async (url, init) => { assert(String(url).startsWith('https://reminder.invalid/')); return handler(JSON.parse(String(init?.body))); };
const response = (text: string, toolCalls?: any[]) => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text, ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: 'stop' }], usage: { prompt_tokens: 50000, completion_tokens: 20 } }), { headers: { 'content-type': 'application/json' } });
const create = { id: 'create', type: 'function', function: { name: 'create_reminder', arguments: JSON.stringify({ content: '离线关火提醒', mode: 'text', kind: 'once', delaySeconds: 600 }) } };
const dbs: ReturnType<typeof openDb>[] = [];
function fixture() {
 const db = openDb(mkdtempSync(join(tmpdir(), 'maid-reminder-tools-'))); dbs.push(db); const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
 config.llm.mock = false; config.llm.baseUrl = 'https://reminder.invalid/v1'; config.llm.apiKey = 'offline'; config.vision.enabled = false; config.render.enabled = false;
 config.bot.selfIds = ['999999']; config.bot.masterRoles = { primaryId: '111111', secondaryId: '333333', dualEnabled: true }; config.bot.masterIds = ['111111','333333']; config.bot.autoFavor = false; config.bot.splitReply = false; config.bot.dedupeWindowMs = 0;
 const sent: Segment[][] = []; const remindersSent: string[] = []; let now = Date.now();
 const client: any = { getStatus: () => ({ connected: true, selfId: '999999' }), getGroupInfo: async () => ({ group_name: '离线群' }), getGroupMemberInfo: async () => ({ role: 'member', nickname: '离线成员' }), getMsg: async () => null,
 sendGroupMsg: async (_: string, segs: Segment[]) => { sent.push(segs); return String(sent.length); }, sendPrivateMsg: async (_: string, segs: Segment[]) => { sent.push(segs); return String(sent.length); }, sendReminder: async (_: string, __: string, text: string) => { remindersSent.push(text); return '812345'; } };
 const reminders = new ReminderService({ config, db, client, now: () => now });
 const pipeline = new Pipeline({ config, db, client, reminders }); pipeline.setBotNames(['离线柚子']);
 function event(id: number, sender='111111', type: 'group'|'private'='group'): OneBotEvent { return { post_type: 'message', message_type: type, group_id: 700321, user_id: sender, self_id: 999999, message_id: id, message: [{ type: 'at', data: { qq: '999999' } }, { type: 'text', data: { text: '十分钟后提醒我关火' } }], sender: { user_id: sender, nickname: '合成用户' } }; }
 function context(sender='111111'): ToolContext { const session=ensureSession(db,'g:700321','group','700321','离线群',config.defaults); const msg: any={sessionKey:session.key,type:'group',targetId:'700321',senderId:sender,messageId:'raw-123',time:Math.floor(Date.now()/1000)}; const id=appendMessage(db,{sessionKey:session.key,originSessionKey:session.key,role:'user',content:'合成请求',senderId:sender,msgId:msg.messageId,chatVisible:true}); return {config,db,client,reminders,session,msg,isMaster:true,summaryAnchorId:id,note:()=>{}}; }
 return {db,config,client,reminders,pipeline,sent,remindersSent,event,context,advance:()=>{now+=601000;}};
}
let passed=0; async function test(name:string,fn:()=>Promise<void>){await fn();passed++;console.log('PASS '+name);}
try {
 for (const type of ['group','private'] as const) await test(`${type}真实工具创建后假时钟自主发送并留历史`,async()=>{
  const f=fixture();let calls=0;handler=body=>{calls++;if(calls===1){assert(body.tools.some((t:any)=>t.function.name==='create_reminder'));assert.match(body.messages[0].content,/保存成功后本次要在聊天里自然回应/);return response('',[create]);}assert.equal(body.messages.at(-1).role,'tool');const result=JSON.parse(body.messages.at(-1).content);assert.equal(result.task.content,'离线关火提醒');return response('已安排十分钟后的关火提醒');};
  await f.pipeline.handleEvent(f.event(100,'111111',type));assert.equal(calls,2);assert.equal(f.reminders.list().total,1);assert.equal(f.sent.length,1);assert.equal(f.remindersSent.length,0);f.advance();await f.reminders.tick();assert.deepEqual(f.remindersSent,['离线关火提醒']);assert.equal(f.reminders.list().tasks[0].status,'completed');assert.equal(f.reminders.runs(f.reminders.list().tasks[0].id)[0].status,'sent');assert.equal((f.db.prepare("SELECT count(*) n FROM messages WHERE sender_name='定时提醒'").get() as any).n,1);
 });
 await test('普通用户伪造tool/isMaster不能创建；两位配置老大允许',async()=>{
  const f=fixture();for(const sender of ['222222','111111','333333']){const ctx=f.context(sender);const visible=toolDefsFor(ctx).some(d=>d.name==='create_reminder');assert.equal(visible,sender!=='222222');const r=await runTool(ctx,{id:'x',name:'create_reminder',args:{content:'测试',kind:'once',delaySeconds:600}});assert.equal(r.ok,sender!=='222222');}assert.equal(f.reminders.list().total,2);
 });
 await test('同一真实请求模型重复create只建一条；跨会话管理拒绝',async()=>{
  const f=fixture(),ctx=f.context();const args={content:'测试',kind:'daily',time:'23:00'};const first=await runTool(ctx,{id:'a',name:'create_reminder',args});const second=await runTool(ctx,{id:'b',name:'create_reminder',args});assert.equal(first.ok,true);assert.equal(JSON.parse(first.content).task.id,JSON.parse(second.content).task.id);assert.equal(f.reminders.list().total,1);
  const other=ensureSession(f.db,'g:654321','group','654321','其他群',f.config.defaults);const foreign=f.reminders.create({sessionKey:other.key,content:'别群',kind:'daily',time:'22:00'},{kind:'panel'});
  const denial=await runTool(ctx,{id:'c',name:'manage_reminder',args:{id:foreign.id,expectedRevision:foreign.revision,action:'cancel'}});assert.equal(denial.ok,false);assert.equal(f.reminders.get(foreign.id)!.status,'active');
 });
 await test('已清理真实锚点/主动任务不能写定时任务',async()=>{
  const f=fixture(),ctx=f.context();f.db.exec('DELETE FROM messages');assert.equal((await runTool(ctx,{id:'x',name:'create_reminder',args:{content:'x',kind:'daily',time:'21:00'}})).ok,false);
  const newer=f.context();newer.proactiveGuard=()=>true;assert(!toolDefsFor(newer).some(d=>d.name==='create_reminder'));assert.equal((await runTool(newer,{id:'x',name:'create_reminder',args:{content:'x',kind:'daily',time:'21:00'}})).ok,false);assert.equal(f.reminders.list().total,0);
 });
 await test('错误时间无保存不报工具成功；list与revision管理可用',async()=>{
  const f=fixture(),ctx=f.context();assert.equal((await runTool(ctx,{id:'x',name:'create_reminder',args:{content:'x',kind:'once',runAt:'2027-02-30T09:00'}})).ok,false);assert.equal(f.reminders.list().total,0);
  const task=f.reminders.create({sessionKey:ctx.session.key,content:'有效',kind:'daily',time:'20:00'},{kind:'panel'});
  const list=await runTool(ctx,{id:'l',name:'list_reminders',args:{}});assert.equal(JSON.parse(list.content).total,1);
  assert.equal((await runTool(ctx,{id:'p',name:'manage_reminder',args:{id:task.id,expectedRevision:task.revision,action:'pause'}})).ok,true);
  assert.equal((await runTool(ctx,{id:'p',name:'manage_reminder',args:{id:task.id,expectedRevision:task.revision,action:'cancel'}})).ok,false);
 });
 console.log(`reminder tool/pipeline ${passed}/${passed}, live QQ/model=0`);
} finally {globalThis.fetch=originalFetch;for(const db of dbs)db.close();}

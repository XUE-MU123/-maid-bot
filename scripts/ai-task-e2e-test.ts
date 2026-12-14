// 真timer+真loopback WS+真实OneBotClient+真实AI执行器，模型全拦截；无真实QQ/API。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { WebSocketServer } from 'ws';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { migrate } from '../src/core/db.ts';
import { ensureSession } from '../src/modules/session.ts';
import { ReminderService } from '../src/modules/reminders.ts';
import { executeAiTask } from '../src/modules/ai-task.ts';
import { OneBotClient } from '../src/onebot/client.ts';
const db=new DatabaseSync(':memory:');migrate(db);const wss=new WebSocketServer({host:'127.0.0.1',port:0});await new Promise<void>(r=>wss.once('listening',r));const addr=wss.address();assert(addr&&typeof addr!=='string');
const config=structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;config.onebot.wsUrl=`ws://127.0.0.1:${addr.port}`;config.onebot.accessToken='';config.llm.mock=false;config.llm.apiKey='offline';config.llm.baseUrl='https://ai-task-e2e.invalid/v1';config.bot.masterRoles={primaryId:'111111',secondaryId:'',dualEnabled:false};config.bot.masterIds=['111111'];config.render.enabled=false;let modelCalls=0,sends=0;const originalFetch=globalThis.fetch;
globalThis.fetch=async(url,init)=>{assert(String(url).startsWith('https://ai-task-e2e.invalid/'));modelCalls++;const body=JSON.parse(String(init?.body));assert.equal(body.messages.at(-1).content,'此刻写一段简短的新问候');return new Response(JSON.stringify({choices:[{message:{role:'assistant',content:'此刻新生成的离线问候'},finish_reason:'stop'}],usage:{prompt_tokens:50000,completion_tokens:8}}),{headers:{'content-type':'application/json'}});};
wss.on('connection',socket=>socket.on('message',wire=>{const req=JSON.parse(String(wire));if(req.action==='get_login_info')socket.send(JSON.stringify({echo:req.echo,status:'ok',retcode:0,data:{user_id:999999,nickname:'离线'}}));else{assert.equal(req.action,'send_group_msg');assert.deepEqual(req.params.message,[{type:'text',data:{text:'此刻新生成的离线问候'}}]);sends++;socket.send(JSON.stringify({echo:req.echo,status:'ok',retcode:0,data:{message_id:712345}}));}}));
const client=new OneBotClient(config);let service:ReminderService|undefined;const watchdog=setTimeout(()=>{throw Error('AI真timer测试超时');},15000);
try{const ready=new Promise<void>(r=>client.once('login',()=>r()));client.connect();await ready;ensureSession(db,'g:700321','group','700321','离线群',config.defaults);service=new ReminderService({config,db,client,executeAi:(task,execution)=>executeAiTask({config,db,client},task,execution)});const task=service.create({sessionKey:'g:700321',mode:'ai',content:'此刻写一段简短的新问候',kind:'once',executionOwnerQq:'111111',runAt:new Date(Date.now()+3000+8*3600_000).toISOString().slice(0,19),maxRuns:1},{kind:'panel'});assert.equal(modelCalls,0,'登记阶段不执行');
 const done=new Promise<void>((resolve,reject)=>{const timer=setInterval(()=>{try{if(service!.get(task.id)!.status==='completed'){clearInterval(timer);resolve();}}catch(e){clearInterval(timer);reject(e);}},50);});service.start();await done;assert.equal(modelCalls,1);assert.equal(sends,1);assert.equal(service.get(task.id)!.runCount,1);assert.equal(service.runs(task.id)[0].resultText,'此刻新生成的离线问候');assert.equal((db.prepare("SELECT count(*) n FROM messages WHERE role='user'").get() as any).n,0);console.log('PASS 不手动tick、不推进时钟，到点才调用AI→真实loopback WS→严格回执→结果记录→次数终止；真实QQ/模型=0');
}finally{clearTimeout(watchdog);service?.stop();client.close();for(const socket of wss.clients)socket.terminate();await new Promise<void>(r=>wss.close(()=>r()));db.close();globalThis.fetch=originalFetch;}

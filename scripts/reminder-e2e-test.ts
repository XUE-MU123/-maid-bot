// 真时钟 + 真WebSocket + 真OneBotClient/ReminderService，仅协议端在loopback模拟，绝不连QQ。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { WebSocketServer } from 'ws';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { migrate } from '../src/core/db.ts';
import { ensureSession } from '../src/modules/session.ts';
import { ReminderService } from '../src/modules/reminders.ts';
import { OneBotClient } from '../src/onebot/client.ts';
const db = new DatabaseSync(':memory:'); migrate(db);
const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
await new Promise<void>(r => wss.once('listening', r));
const address = wss.address(); assert(address && typeof address !== 'string');
const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true; config.onebot.wsUrl = `ws://127.0.0.1:${address.port}`; config.onebot.accessToken='';
const client = new OneBotClient(config);
let sends = 0; const packets: any[] = [];
wss.on('connection', socket => socket.on('message', wire => {
 const req = JSON.parse(String(wire));
 if (req.action === 'get_login_info') socket.send(JSON.stringify({echo:req.echo,status:'ok',retcode:0,data:{user_id:999999,nickname:'离线测试'}}));
 else {
  assert(['send_group_msg','send_private_msg'].includes(req.action)); sends++; packets.push(req);
  assert.deepEqual(req.params.message,[{type:'text',data:{text:'离线真时钟提醒 [CQ:at,qq=all]'}}]);
  socket.send(JSON.stringify({echo:req.echo,status:'ok',retcode:0,data:{message_id:800000+sends}}));
 }
}));
const watchdog = setTimeout(()=>{throw Error('真实定时器/WS测试超时');},15_000);
let service: ReminderService | undefined;
try {
 const login = new Promise<void>(r=>client.once('login',()=>r()));client.connect();await login;
 ensureSession(db,'g:700321','group','700321','离线群',config.defaults);ensureSession(db,'p:222222','private','222222','离线私聊',config.defaults);
 service = new ReminderService({config,db,client});
 const runAt = new Date(Date.now()+3000+8*3600_000).toISOString().slice(0,19);
 for(const sessionKey of ['g:700321','p:222222'])service.create({sessionKey,content:'离线真时钟提醒 [CQ:at,qq=all]',kind:'once',runAt},{kind:'panel'});
 const finished = new Promise<void>((resolve,reject)=>{
  const watch=setInterval(()=>{
   try {const tasks=service!.list().tasks;if(tasks.every(t=>t.status==='completed')){clearInterval(watch);resolve();}}catch(e){clearInterval(watch);reject(e);}
  },50);
 });
 service.start();await finished;assert.equal(sends,2);assert.equal(packets.filter(p=>p.action==='send_group_msg').length,1);assert.equal(packets.filter(p=>p.action==='send_private_msg').length,1);
 await service.tick();assert.equal(sends,2);assert.equal((db.prepare('SELECT count(*) n FROM messages WHERE role=\'assistant\'').get() as any).n,2);
 console.log('PASS 真时钟到点自行调度（无手动tick触发）→loopback真实WS发送→严格回执→2任务completed→2真实assistant历史；无模型/QQ');
}finally{clearTimeout(watchdog);service?.stop();client.close();for(const socket of wss.clients)socket.terminate();await new Promise<void>(r=>wss.close(()=>r()));db.close();}

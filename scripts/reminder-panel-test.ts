// 临时网关→真实面板→定时SQLite契约；不启动调度、不发QQ，不读取真实配置凭据。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { migrate } from '../src/core/db.ts';
import { ReminderService } from '../src/modules/reminders.ts';
import { ensureSession } from '../src/modules/session.ts';
import { startPanel } from '../src/server/panel.ts';
import { apr1, createGateway } from '../src/server/panel-auth-gateway.ts';
const scratch=mkdtempSync(join(tmpdir(),'maid-reminder-panel-'));mkdirSync(join(scratch,'web/assets'),{recursive:true});writeFileSync(join(scratch,'web/index.html'),'<!doctype html><title>MOCK</title>');writeFileSync(join(scratch,'htpasswd'),'fixture:'+apr1('offline-password','testSalt')+'\n',{mode:0o600});
const db=new DatabaseSync(':memory:');migrate(db);const config=structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;config.panel={host:'127.0.0.1',port:0};const configBefore=JSON.stringify(config);let sent=0;
const client:any={getStatus:()=>({connected:true,selfId:'999999'}),sendReminder:async()=>{sent++;throw Error('must not send');}};
ensureSession(db,'g:700321','group','700321','合成测试群',config.defaults);
const reminders=new ReminderService({config,db,client});const panel=await startPanel({config,db,client,reminders,configPath:join(scratch,'NEVER-read'),startedAt:0,getStatus:()=>({onebotConnected:true,selfId:'999999',reconnects:0,lastError:''}),saveConfig:()=>{throw Error('No main config writes');}});
const origin='https://fixture.example.test:3211',host='fixture.example.test:3211';const gateway=createGateway({publicOrigin:origin,htpasswdPath:join(scratch,'htpasswd'),webRoot:join(scratch,'web'),upstreamPort:panel.port});await new Promise<void>(r=>gateway.listen(0,'127.0.0.1',r));const addr=gateway.address();assert(addr&&typeof addr==='object');const port=addr.port;
function call(path:string,method='GET',body?:unknown,headers:Record<string,string>={}):Promise<{status:number,data:any,headers:any}>{return new Promise((resolve,reject)=>{const req=request({hostname:'127.0.0.1',port,path,method,headers:{host,'x-forwarded-proto':'https','x-real-ip':'192.0.2.1',...(body===undefined?{}:{'content-type':'application/json'}),...headers}},res=>{const chunks:Buffer[]=[];res.on('data',x=>chunks.push(x));res.on('end',()=>{try{resolve({status:res.statusCode!,data:Buffer.concat(chunks).length?JSON.parse(Buffer.concat(chunks).toString()):null,headers:res.headers});}catch(e){reject(e);}});});req.on('error',reject);req.end(body===undefined?undefined:JSON.stringify(body));});}
let n=0;async function test(name:string,fn:()=>Promise<void>){await fn();n++;console.log('PASS '+name);}
try{
 await test('匿名无法查看或创建定时任务',async()=>{assert.equal((await call('/api/reminders')).status,401);assert.equal((await call('/api/reminders','POST',{})).status,401);});
 const login=await call('/api/auth/login','POST',{username:'fixture',password:'offline-password'},{origin});assert.equal(login.status,200);const cookie=login.headers['set-cookie'][0].split(';')[0],csrf=login.data.csrfToken,auth={cookie,origin,'x-csrf-token':csrf};
 const input={sessionKey:'g:700321',content:'MOCK <script>关火</script>',kind:'daily',time:'20:00'};
 await test('登录读可用，缺CSRF/错Origin写被拒绝',async()=>{assert.equal((await call('/api/reminders','GET',undefined,{cookie})).status,200);assert.equal((await call('/api/reminders','POST',input,{cookie,origin})).status,403);assert.equal((await call('/api/reminders','POST',input,{...auth,origin:'https://evil.test'})).status,403);assert.equal(reminders.list().total,0);});
 let task:any;
 await test('真实创建/分页/搜索/单项/执行记录接口',async()=>{const result=await call('/api/reminders','POST',input,auth);assert.equal(result.status,201);task=result.data.task;assert.equal(task.creatorKind,'panel');assert.equal(task.content,input.content);assert.equal((await call('/api/reminders?query=MOCK&page=1&pageSize=10','GET',undefined,{cookie})).data.total,1);assert.equal((await call('/api/reminders/'+task.id,'GET',undefined,{cookie})).data.task.id,task.id);assert.deepEqual((await call('/api/reminders/'+task.id+'/runs','GET',undefined,{cookie})).data.runs,[]);});
 await test('缺revision/旧revision不能写，暂停恢复取消记录保留',async()=>{assert.equal((await call('/api/reminders/'+task.id+'/pause','POST',{},auth)).status,400);let r=await call('/api/reminders/'+task.id+'/pause','POST',{expectedRevision:task.revision},auth);assert.equal(r.status,200);assert.equal(r.data.task.status,'paused');assert.equal((await call('/api/reminders/'+task.id+'/resume','POST',{expectedRevision:task.revision},auth)).status,409);task=r.data.task;r=await call('/api/reminders/'+task.id,'PUT',{...input,content:'已编辑',expectedRevision:task.revision},auth);assert.equal(r.status,200);task=r.data.task;r=await call('/api/reminders/'+task.id+'/resume','POST',{expectedRevision:task.revision},auth);assert.equal(r.data.task.status,'active');task=r.data.task;r=await call('/api/reminders/'+task.id+'/cancel','POST',{expectedRevision:task.revision},auth);assert.equal(r.data.task.status,'cancelled');assert.equal(reminders.list().total,1);});
 await test('非法日期/未知字段/目标/状态拒绝，不提供直接发送或删除',async()=>{for(const bad of [{...input,kind:'once',time:undefined,runAt:'2027-02-30T10:00'},{...input,sessionKey:'g:000'},{...input,creatorKind:'chat'},{...input,kind:'weekly',weekdays:[1,1]}])assert.equal((await call('/api/reminders','POST',bad,auth)).status,400);assert.equal((await call('/api/reminders?status=bad','GET',undefined,{cookie})).status,400);assert.equal((await call('/api/reminders/'+task.id+'/run','POST',{},auth)).status,404);assert.equal((await call('/api/reminders/'+task.id,'DELETE',undefined,auth)).status,405);});
 await test('AI固定间隔次数期限由面板授权，拒绝伪执行owner',async()=>{
  const oldRoles=structuredClone(config.bot.masterRoles),oldIds=[...config.bot.masterIds];config.bot.masterRoles={primaryId:'111111',secondaryId:'',dualEnabled:false};config.bot.masterIds=['111111'];
  const ai={sessionKey:'g:700321',content:'到点重新写一段问候',mode:'ai',kind:'interval',intervalSeconds:60,maxRuns:3,durationDays:2};
  const r=await call('/api/reminders','POST',ai,auth);assert.equal(r.status,201);assert.equal(r.data.task.ownerQq,'111111');assert.equal(r.data.task.runCount,0);assert.equal(r.data.task.intervalSeconds,60);assert.equal(r.data.task.maxRuns,3);assert.equal(r.data.task.endAt-r.data.task.createdAt,2*86400000);
  for(const patch of [{executionOwnerQq:'222222'},{ownerQq:'222222'},{runCount:8},{intervalSeconds:59},{durationDays:0}])assert.equal((await call('/api/reminders','POST',{...ai,...patch},auth)).status,400);
  config.bot.masterRoles={primaryId:'',secondaryId:'',dualEnabled:false};config.bot.masterIds=[];assert.equal((await call('/api/reminders','POST',ai,auth)).status,400);config.bot.masterRoles=oldRoles;config.bot.masterIds=oldIds;
 });
 assert.equal(sent,0);assert.equal(JSON.stringify(config),configBefore);console.log(`reminder panel/auth ${n}/${n}, model/QQ=0`);
}finally{reminders.stop();gateway.closeAllConnections();await new Promise<void>(r=>gateway.close(()=>r()));await panel.close();db.close();}

// Isolated gateway -> real panel -> dedicated meme SQLite test; no real credentials, QQ or external calls.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync,mkdirSync,writeFileSync,readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { migrate } from '../src/core/db.ts';
import { MemeWikiService } from '../src/modules/memewiki.ts';
import { startPanel } from '../src/server/panel.ts';
import { apr1,createGateway } from '../src/server/panel-auth-gateway.ts';
const scratch=mkdtempSync(join(tmpdir(),'maid-meme-auth-'));
mkdirSync(join(scratch,'web/assets'),{recursive:true});writeFileSync(join(scratch,'web/index.html'),'<!doctype html><title>Fixture</title>');
writeFileSync(join(scratch,'htpasswd'),'fixture:'+apr1('isolated-password','testSalt')+'\n',{mode:0o600});
mkdirSync(join(scratch,'memewiki'));const seed=new DatabaseSync(join(scratch,'memewiki/memes.db'));
seed.exec('CREATE TABLE memes(title TEXT PRIMARY KEY,slug TEXT,tags TEXT,usage TEXT,origin TEXT,other TEXT,summary TEXT,aliases TEXT)');seed.close();
const originalFetch=globalThis.fetch;let external=0,checks=0,mainSaves=0;
globalThis.fetch=async()=>{external++;throw Error('No external network');};
const db=new DatabaseSync(':memory:');migrate(db);const config=structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;config.panel={host:'127.0.0.1',port:0};
const memewiki=new MemeWikiService(scratch);const configBefore=JSON.stringify(config);
const panel=await startPanel({config,configPath:join(scratch,'UNREAD-global-config'),db,client:{} as any,memewiki,startedAt:0,
 getStatus:()=>({onebotConnected:false,selfId:'',reconnects:0,lastError:''}),saveConfig:()=>{mainSaves++;throw Error('Forbidden global save');}});
const origin='https://fixture.example.test:3211',host='fixture.example.test:3211';
const gateway=createGateway({publicOrigin:origin,htpasswdPath:join(scratch,'htpasswd'),webRoot:join(scratch,'web'),upstreamPort:panel.port});
await new Promise<void>(done=>gateway.listen(0,'127.0.0.1',done));const addr=gateway.address();assert(addr&&typeof addr==='object');const port=addr.port;
function call(path:string,method='GET',body?:unknown,headers:Record<string,string>={}):Promise<{status:number,data:any,headers:any}>{return new Promise((done,fail)=>{
 const req=request({hostname:'127.0.0.1',port,path,method,headers:{host,'x-forwarded-proto':'https','x-real-ip':'192.0.2.1',...(body!==undefined?{'content-type':'application/json'}:{}),...headers}},res=>{
 const chunks:Buffer[]=[];res.on('data',x=>chunks.push(x));res.on('error',fail);res.on('end',()=>{try{done({status:res.statusCode!,data:JSON.parse(Buffer.concat(chunks).toString()),headers:res.headers});}catch(e){fail(e);}});
 });req.setTimeout(3000,()=>req.destroy(Error('Fixture timeout')));req.on('error',fail);req.end(body===undefined?undefined:JSON.stringify(body));});}
async function test(name:string,fn:()=>unknown|Promise<unknown>){await fn();checks++;console.log('PASS '+name);}
try{
 await test('anonymous cannot read meme state or write meme config through actual gateway',async()=>{
  assert.equal((await call('/api/memewiki/state')).status,401);assert.equal((await call('/api/memewiki/config','POST',{enabled:false},{origin})).status,401);
  assert.equal(memewiki.config().enabled,true);
 });
 const login=await call('/api/auth/login','POST',{username:'fixture',password:'isolated-password'},{origin});assert.equal(login.status,200);
 const cookie=login.headers['set-cookie'][0].split(';')[0],csrf=login.data.csrfToken;
 await test('authenticated reads allowed; missing CSRF and wrong origin cannot mutate',async()=>{
  assert.equal((await call('/api/memewiki/state','GET',undefined,{cookie})).status,200);
  assert.equal((await call('/api/memewiki/config','POST',{enabled:false},{cookie,origin})).status,403);
  assert.equal((await call('/api/memewiki/config','POST',{enabled:false},{cookie,origin:'https://evil.example','x-csrf-token':csrf})).status,403);
  assert.equal(memewiki.config().enabled,true);
 });
 const auth={cookie,origin,'x-csrf-token':csrf};
 await test('valid authenticated CSRF write updates dedicated file only',async()=>{
  const r=await call('/api/memewiki/config','POST',{enabled:false,trollEnabled:true,trollLevel:75},auth);assert.equal(r.status,200);assert.equal(r.data.config.enabled,false);
  assert.equal(JSON.parse(readFileSync(join(scratch,'memewiki/config.json'),'utf8')).trollLevel,75);
  assert.equal(mainSaves,0);assert.equal(JSON.stringify(config),configBefore);
 });
 await test('even authenticated CSRF cannot upload/claim/feedback/review',async()=>{
  for(const path of ['/upload','/feedback/claim','/feedback/submit','/feedback/refresh','/requests']){
   assert.equal((await call('/api/memewiki'+path,'POST',{},auth)).status,404);
  }
  assert.equal(external,0);
 });
 await test('read-only routes cannot accidentally initiate sync/version check',async()=>{
  const r=await call('/api/memewiki/check-update','GET',undefined,{cookie});assert.equal(r.status,404);assert.equal(external,0);
  assert.equal(memewiki.syncState().status,'idle');assert.equal((await call('/api/memewiki/sync','GET',undefined,{cookie})).data.sync.status,'idle');
 });
 console.log(`memewiki-auth-test ${checks}/${checks}; external=${external}; actual model/QQ=0`);
}finally{gateway.closeAllConnections();await new Promise<void>(done=>gateway.close(()=>done()));await panel.close();db.close();globalThis.fetch=originalFetch;}

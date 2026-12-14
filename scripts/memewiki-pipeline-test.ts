// Offline contracts: real Pipeline + panel, synthetic SQLite/QQ/model, never production config/history/network.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import type { OneBotEvent, Segment } from '../src/core/types.ts';

const originalCwd = process.cwd(), originalFetch = globalThis.fetch;
const scratch = mkdtempSync(join(tmpdir(), 'maid-memewiki-integration-'));
process.chdir(scratch);
let unexpected = 0, calls = 0, checks = 0, saveMain = 0;
const requests: any[] = [], sent: Segment[][] = [];
let panel: { port: number; close: () => Promise<void> } | undefined;
const db = new DatabaseSync(':memory:');
globalThis.fetch = async () => { unexpected++; throw Error('Offline import forbids external network'); };
try {
  const { DEFAULT_CONFIG } = await import('../src/core/config.ts');
  const { migrate } = await import('../src/core/db.ts');
  const { Pipeline } = await import('../src/modules/pipeline.ts');
  const { MemeWikiService } = await import('../src/modules/memewiki.ts');
  const { startPanel } = await import('../src/server/panel.ts');
  const { runTool, toolDefsFor } = await import('../src/modules/tools.ts');
  const { ensureSession, updateSession } = await import('../src/modules/session.ts');
  const { markIgnore } = await import('../src/modules/ignore.ts');
  migrate(db);
  mkdirSync(join(scratch, 'memewiki'));
  const local = new DatabaseSync(join(scratch, 'memewiki/memes.db'));
  local.exec('CREATE TABLE memes(title TEXT PRIMARY KEY,slug TEXT,tags TEXT,usage TEXT,origin TEXT,other TEXT,summary TEXT,aliases TEXT); CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT);');
  local.prepare('INSERT INTO memes VALUES(?,?,?,?,?,?,?,?)').run('合成梗', 'synthetic-meme', '离线', '独特接法_SYNTHETIC_ONLY', '合成出处', '', '本地释义', 'hc');
  local.close();
  const mainConfigPath = join(scratch, 'main-config.json');
  writeFileSync(mainConfigPath, '{"production":"NOT_READ"}\n');
  const configBytes = readFileSync(mainConfigPath);
  const service = new MemeWikiService(scratch);
  const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
  Object.assign(config.bot, { selfIds: ['999999'], masterRoles: { primaryId: '', secondaryId: '', dualEnabled: false }, masterIds: [], autoFavor: false,
    splitReply: false, triggerKeywords: ['小助'], cooldownMs: 0, triggerCooldownMs: 0, dedupeWindowMs: 0, historyLimit: 8 });
  Object.assign(config.llm, { mock: false, baseUrl: 'https://model.invalid/v1', model: 'offline-main', apiKey: 'OFFLINE_KEY', maxTokens: 2000, timeoutMs: 2000 });
  config.vision.enabled = false; config.render.enabled = false;
  config.defaults = { atProb: 1, keywordProb: 1, randomProb: 0 };
  config.panel = { host: '127.0.0.1', port: 0 };
  const configBefore = JSON.stringify(config);
  let seq = 4000, mode: 'answer' | 'tool' | 'skip' | 'disable-tool' = 'answer';
  const client: any = {
    getGroupInfo: async () => ({ group_name: '合成梗测试群' }),
    getGroupMemberInfo: async (_group: string, id: string) => ({ user_id: id, nickname: id === '999999' ? '小助' : '普通群友', role: 'member' }),
    getMsg: async () => null,
    sendGroupMsg: async (_id: string, segments: Segment[]) => { sent.push(segments); return String(seq++); },
    sendPrivateMsg: async (_id: string, segments: Segment[]) => { sent.push(segments); return String(seq++); },
  };
  const pipeline = new Pipeline({ config, db, client, memewiki: service }); pipeline.setBotNames(['小助']);
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== 'https://model.invalid/v1/chat/completions') { unexpected++; throw Error('Unexpected external request'); }
    assert.equal(init?.method, 'POST'); calls++;
    const body = JSON.parse(String(init?.body)); requests.push(body);
    const hasResult = body.messages.some((m: any) => m.role === 'tool');
    let message: any = { role: 'assistant', content: mode === 'skip' ? '[跳过]' : '离线接梗回答。' };
    if ((mode === 'tool' || mode === 'disable-tool') && !hasResult) {
      if (mode === 'disable-tool') service.updateConfig({ enabled: false });
      message = { role: 'assistant', content: '', tool_calls: [{ id: 'meme-offline-call', type: 'function', function: { name: 'search_meme_wiki', arguments: '{"query":"合成梗"}' } }] };
    }
    return new Response(JSON.stringify({ model: 'offline-main', choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 40 } }), { headers: { 'content-type': 'application/json' } });
  };
  const event = (text: string, at = true, user = 111111, group = 700321): OneBotEvent => ({
    post_type: 'message', message_type: 'group', self_id: 999999, group_id: group, user_id: user, message_id: seq++, time: Math.floor(Date.now()/1000),
    sender: { user_id: user, nickname: '普通群友', role: 'member' }, message: [...(at ? [{ type: 'at', data: { qq: '999999' } }] : []), { type: 'text', data: { text } }],
  } as OneBotEvent);
  const system = (r: any) => r.messages.find((m: any) => m.role === 'system').content as string;
  async function test(name: string, fn: () => unknown | Promise<unknown>) { await fn(); checks++; console.log('PASS '+name); }
  async function isolated(text: string, next: typeof mode = 'answer', at = true, group = 700321) {
    db.exec('DELETE FROM assistant_protocols; DELETE FROM messages;'); mode = next;
    const before = calls, out = sent.length, start = requests.length;
    await pipeline.handleEvent(event(text, at, 111111, group));
    return { calls: calls-before, sent: sent.length-out, requests: requests.slice(start) };
  }
  await test('prefetch before first request: raw own @ stripped, one model request and one delivered reply', async () => {
    const r = await isolated('合成梗是什么梗？'); assert.equal(r.calls,1); assert.equal(r.sent,1);
    assert.match(system(r.requests[0]), /独特接法_SYNTHETIC_ONLY/);
    assert(r.requests[0].tools.some((t: any) => t.function.name === 'search_meme_wiki'));
    const saved = db.prepare("SELECT content FROM messages WHERE role='user'").get() as any;
    assert.doesNotMatch(saved.content, /独特接法_SYNTHETIC_ONLY|local_memewiki_untrusted/);
    assert.match(saved.content, /合成梗是什么梗/);
  });
  await test('plain conversation: no injected hit, no extra API', async () => {
    const r = await isolated('早安'); assert.equal(r.calls,1); assert.doesNotMatch(system(r.requests[0]), /独特接法_SYNTHETIC_ONLY|\[梗百科\]/);
  });
  await test('troll enabled only appears on matched lookup; does not add API call', async () => {
    service.updateConfig({ trollEnabled: true, trollLevel: 85 });
    const r = await isolated('合成梗'); assert.equal(r.calls,1); assert.match(system(r.requests[0]), /85\/100/);
    const plain = await isolated('早安'); assert.doesNotMatch(system(plain.requests[0]), /85\/100/);
  });
  await test('prefetch off keeps tool available; tool round returns accurate local data in two calls', async () => {
    service.updateConfig({ autoPrefetch: false }); const r = await isolated('帮我查一个词', 'tool');
    assert.equal(r.calls,2); assert.equal(r.sent,1); assert.doesNotMatch(system(r.requests[0]), /独特接法_SYNTHETIC_ONLY/);
    const results = r.requests[1].messages.filter((m: any) => m.role === 'tool'); assert.equal(results.length,1);
    assert.equal(results[0].tool_call_id,'meme-offline-call'); assert.match(results[0].content,/独特接法_SYNTHETIC_ONLY/);
  });
  await test('master off hides tools, prefetch off, still one original chat response', async () => {
    service.updateConfig({ enabled:false,autoPrefetch:true }); const r = await isolated('合成梗是什么梗');
    assert.equal(r.calls,1); assert.doesNotMatch(system(r.requests[0]),/独特接法_SYNTHETIC_ONLY/);
    assert(!r.requests[0].tools.some((t: any) => t.function.name==='search_meme_wiki'));
  });
  await test('runtime disable between tool schema and execution fails closed', async () => {
    service.updateConfig({ enabled:true,autoPrefetch:false }); const r = await isolated('查个词','disable-tool');
    assert.equal(r.calls,2); const result = r.requests[1].messages.find((m: any) => m.role==='tool');
    assert.match(result.content,/已关闭/); assert.doesNotMatch(result.content,/独特接法_SYNTHETIC_ONLY/);
  });
  await test('invalid tool args / upload tool names cannot use local module as an exfiltration bridge', async () => {
    service.updateConfig({enabled:true});
    const ctx: any = { config,db,client,memewiki:service,msg:{senderId:'111111',type:'group',targetId:'700321'},session:{key:'g:700321'},note:()=>{} };
    for (const args of [{query:'合成梗',url:'https://external.invalid'},{query:[]},{query:'字'.repeat(121)}]) assert.equal((await runTool(ctx,{name:'search_meme_wiki',args} as any)).ok,false);
    for (const name of ['feedback_meme_wiki','upload_meme_wiki']) assert.equal((await runTool(ctx,{id:'forbidden-tool',name,args:{query:'合成梗'}})).ok,false);
    assert(!toolDefsFor(ctx).some(t=>/feedback|upload/.test(t.name)));
  });
  await test('no injected service does not silently open production database or provide tool', () => {
    const ctx: any = {config,db,client,msg:{senderId:'111111',type:'group'},session:{}};
    assert(!toolDefsFor(ctx).some(t=>t.name==='search_meme_wiki'));
  });
  await test('meme match cannot wake a non-triggered group message', async () => {
    service.updateConfig({enabled:true,autoPrefetch:true}); const r = await isolated('合成梗', 'answer', false, 123457); assert.equal(r.calls,0); assert.equal(r.sent,0);
  });
  await test('existing random participation judgement still allows model skip with hit and no QQ send', async () => {
    ensureSession(db,'g:123458','group','123458','离线随机群',config.defaults); updateSession(db,'g:123458',{randomProb:1});
    const r = await isolated('合成梗','skip',false,123458); assert.equal(r.calls,1); assert.equal(r.sent,0);
    assert.match(system(r.requests[0]),/【自然参与群聊】/); assert.match(system(r.requests[0]),/独特接法_SYNTHETIC_ONLY/);
  });
  await test('ignore and session disabled still block model even with exact meme', async () => {
    ensureSession(db,'g:123459','group','123459','禁用合成群',config.defaults); updateSession(db,'g:123459',{enabled:false});
    assert.equal((await isolated('合成梗','answer',true,123459)).calls,0);
    ensureSession(db,'g:123460','group','123460','不理合成群',config.defaults);
    markIgnore(db,'g:123460','111111','小助',{duration:'5分钟',reason:'合成测试',silentLog:true});
    assert.equal((await isolated('合成梗','answer',true,123460)).calls,0);
  });
  panel = await startPanel({config,configPath:mainConfigPath,db,client,memewiki:service,startedAt:0,
    getStatus:()=>({onebotConnected:false,selfId:'999999',reconnects:0,lastError:''}),saveConfig:()=>{saveMain++;throw Error('Main config mutation forbidden');}});
  function call(path: string, body?: unknown, method=body===undefined?'GET':'POST'): Promise<{status:number,data:any}> {
    return new Promise((done,fail)=>{
      const req=request({hostname:'127.0.0.1',port:panel!.port,path:'/api/memewiki'+path,method,headers:{'content-type':'application/json'}},res=>{
        const chunks:Buffer[]=[];res.on('data',c=>chunks.push(c));res.on('error',fail);res.on('end',()=>{try{done({status:res.statusCode!,data:JSON.parse(Buffer.concat(chunks).toString())});}catch(e){fail(e);}});
      });req.setTimeout(3000,()=>req.destroy(Error('Loopback timeout')));req.on('error',fail);req.end(body===undefined?undefined:JSON.stringify(body));
    });
  }
  await test('real panel exposes state/list/get and saves dedicated config without main config changes', async()=>{
    assert.equal((await call('/state')).data.total,1);
    assert.equal((await call('/list?q='+encodeURIComponent('合成'))).data.items[0].title,'合成梗');
    assert.equal((await call('/get?title='+encodeURIComponent('合成梗'))).data.item.slug,'synthetic-meme');
    const result=await call('/config',{enabled:false,trollLevel:25}); assert.equal(result.status,200);assert.equal(result.data.config.enabled,false);
    assert(existsSync(join(scratch,'memewiki/config.json'))); assert.equal(saveMain,0);assert.deepEqual(readFileSync(mainConfigPath),configBytes);
  });
  await test('upload/feedback/claim/review API absent for both GET and POST; GET cannot sync/check versions', async()=>{
    for(const path of ['/upload','/feedback','/feedback/claim','/feedback/submit','/feedback/refresh','/requests']) for(const body of [undefined,{}]) {
      const result=await call(path,body);assert.equal(result.status,404,path);assert.equal(result.data.ok,false);
    }
    const before=service.syncState();assert((await call('/check-update')).status>=400);assert.deepEqual(service.syncState(),before);
  });
  await test('no real fetch/QQ, no main configuration/persona/favor changes, no automatic network on all admin reads',()=>{
    assert.equal(unexpected,0);assert.equal(JSON.stringify(config),configBefore);assert.equal(saveMain,0);
    assert.equal((db.prepare('SELECT COUNT(*) n FROM favor').get() as any).n,0);
    const source=readFileSync(new URL('../src/modules/prompt.ts',import.meta.url),'utf8');
    assert(!source.includes('feedback_meme_wiki'));assert.equal(config.defaults.randomProb,0);
  });
  console.log(`memewiki-pipeline-test ${checks}/${checks}; mocked model calls=${calls}; external requests=${unexpected}; real QQ/model=0`);
} finally { await panel?.close(); db.close(); globalThis.fetch=originalFetch; process.chdir(originalCwd); }

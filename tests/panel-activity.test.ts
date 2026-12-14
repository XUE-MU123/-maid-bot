import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { FAILED_TASK_NOTE, migrate, SKIPPED_TASK_NOTE } from '../src/core/db.ts';
import { activityCache, readPanelActivity } from '../src/server/panel-activity.ts';
import { startPanel, type PanelDeps } from '../src/server/panel.ts';

const hour = 3_600_000;
const midnight = Date.parse('2026-12-14T00:00:00+08:00');

function fixture() {
  const db = new DatabaseSync(':memory:');
  migrate(db);
  db.exec(`INSERT INTO sessions (key,type,name,target_id,created_at,updated_at)
    VALUES ('g:1','group','读书会','1',0,0),('g:2','group','跑团','2',0,0),('p:3','private','个人','3',0,0)`);
  const row = db.prepare(`INSERT INTO messages(session_key, origin_session_key, role, chat_visible, content, reply_to_id, created_at)
    VALUES (?,?,?,?,?,?,?)`);
  function add(at: number, role='user', key='g:1', text='正文不会出现在统计结果', visible=1, shared=false) {
    row.run(shared ? 'shared' : key, key, role, visible, text, role === 'assistant' ? 1 : null, at);
  }
  return {db,add};
}

test('Beijing buckets, real group attribution and exclusion of hidden messages', t => {
  const {db, add} = fixture();
  t.after(() => db.close());
  const now = midnight + 2.5 * hour;
  add(midnight - 6*24*hour - 1);
  add(midnight - 6*24*hour);
  add(midnight - 21*hour - 1);
  add(midnight - 21*hour);
  add(midnight - 1, 'assistant');
  add(midnight, 'user', 'g:1', FAILED_TASK_NOTE, 1, true);
  add(midnight+5, 'user', 'g:2', 'x', 1, true);
  add(midnight+8, 'user', 'g:1');
  add(midnight+9, 'user', 'p:3');
  add(midnight+10, 'assistant', 'g:1', SKIPPED_TASK_NOTE, 0);
  add(midnight+11, 'assistant', 'g:1', FAILED_TASK_NOTE, 0);
  add(midnight+12, 'user', 'g:2', '调度任务', 0);
  add(midnight+13, 'system', 'g:2', '内部消息', 0);
  add(now, 'assistant', 'g:1');
  add(now+1, 'assistant');
  const usage = db.prepare("INSERT INTO token_usage(model,prompt_tok,complet_tok,created_at) VALUES('mock',?,?,?)");
  usage.run(200,1,midnight-1);
  usage.run(12,5,midnight);
  usage.run(18,8,now);
  const report = readPanelActivity(db,now);
  assert.equal(report.hours.length, 24);
  assert.equal(report.days.length, 7);
  assert.equal(report.hours[0].incoming,1);
  assert.equal(report.days[0].incoming,1);
  assert.equal(report.days[5].incoming,2);
  assert.equal(report.days[5].replies,1);
  assert.equal(report.days[6].replies,1);
  assert.equal(report.lastReplyAt,now);
  assert.deepEqual(report.today,{incoming:4,replies:1,failed:1,prompt:30,completion:13});
  assert.deepEqual(report.groups.map(g => ({...g})), [
    {key:'g:1',name:'读书会',incoming:2},{key:'g:2',name:'跑团',incoming:1},
  ]);
  assert.doesNotMatch(JSON.stringify(report), /正文不会出现|个人|该条请求/);
});
test('the cache expires on hour/day boundaries and after clear', t => {
  const {db, add} = fixture();
  t.after(() => db.close());
  const cache = activityCache(db);
  add(midnight - 1);
  assert.equal(cache.read(midnight-1).today.incoming,1);
  const zero = cache.read(midnight);
  assert.equal(zero.today.incoming,0);
  assert.equal(cache.read(midnight+10),zero);
  assert.notEqual(cache.read(midnight+30000),zero);
  add(midnight+hour-1);
  const previous = cache.read(midnight+hour-1);
  assert.notEqual(cache.read(midnight+hour),previous);
  cache.reset();
  assert.equal(cache.read(midnight+hour).hours[22].incoming,1);
});
test('overview opt-in and actual clear contract on an isolated ephemeral panel', async t => {
  const {db, add} = fixture();
  const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
  config.panel = {host:'127.0.0.1',port:0};
  const panel = await startPanel({
    config, db, configPath:'unused', startedAt:Date.now(), saveConfig() { throw Error('unexpected write'); },
    client:{isConnected:()=>false} as PanelDeps['client'],
    getStatus:()=>({onebotConnected:false,selfId:'',reconnects:0,lastError:''}),
  });
  t.after(async () => { await panel.close(); db.close(); });
  const base = 'http://127.0.0.1:' + panel.port;
  const get = async (path:string) => (await fetch(base+path)).json();
  db.exec("INSERT INTO memory_points(content,created_at,updated_at) VALUES ('example memory',0,0)");
  add(Date.now());
  assert.equal('activity' in await get('/api/overview'),false);
  const report = await get('/api/overview?activity=1');
  assert.equal(report.activity.today.incoming,1);
  const clear = await fetch(base+'/api/memory/clear', {method:'POST',body:'{}'});
  assert.equal((await clear.json()).removed,1);
  assert.equal((await get('/api/overview?activity=1')).activity.today.incoming,0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_points').get()?.n,1);
});

test('model status distinguishes fallback even when provider names match', async t => {
  const { pingLLM } = await import('../src/modules/llm.ts');
  const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
  Object.assign(config.llm, {
    mock: false, model: 'example', apiKey:'mock', baseUrl: 'https://primary.invalid/v1', protocol: 'openai',
    fallback: { model: 'example', apiKey: 'mock', baseUrl: 'https://secondary.invalid/v1', protocol: 'openai' },
  });
  let unavailable = false;
  const requested: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | Request | URL) => {
    const host = new URL(input instanceof Request ? input.url : input).hostname;
    requested.push(host);
    if (unavailable && host === 'primary.invalid') {
      return Response.json({error:{message:'mock unavailable'}}, {status:402});
    }
    return Response.json({
      choices:[{message:{role:'assistant',content:'测试消息'}, finish_reason:'stop'}],
      model:'example',usage:{prompt_tokens:50,completion_tokens:4},
    });
  });
  const primary = await pingLLM(config);
  assert.equal(primary.ok, true);
  assert.equal(primary.usedFallback, false);
  unavailable = true;
  const secondary = await pingLLM(config);
  assert.equal(secondary.ok, true);
  assert.equal(secondary.usedFallback, true);
  assert.equal(primary.model, secondary.model);
  assert.equal(requested[0], 'primary.invalid');
  assert.equal(requested.at(-1), 'secondary.invalid');
});

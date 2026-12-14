// Offline final scoring contract regression: synthetic config/QQ, in-memory DB, exact .invalid fetch stub.
// Run: node scripts/favor-output-test.ts. Does not load production config/data or contact a real model.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LLMMessage, OneBotEvent, Segment } from '../src/core/types.ts';

const originalCwd = process.cwd();
const scratch = mkdtempSync(join(tmpdir(), 'maid-favor-output-'));
process.chdir(scratch); // Dynamic imports below keep render/log caches outside the repository.
const originalFetch = globalThis.fetch;
const originalLog = console.log;
const logs: string[] = [];
const requests: any[] = [];
const forbiddenUrls: string[] = [];
const dbs: DatabaseSync[] = [];
let model: (body: any, index: number) => object = () => ({ content: '离线答复' });
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.href !== 'https://favor-output.invalid/v1/chat/completions') {
    forbiddenUrls.push(url.href);
    throw new Error('Offline test forbids non-fixture network requests');
  }
  assert.equal(init?.method, 'POST');
  const body = JSON.parse(String(init?.body));
  requests.push(body);
  return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', ...model(body, requests.length - 1) }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 40000, completion_tokens: 20 } }), { headers: { 'content-type': 'application/json' } });
};
console.log = (...args) => { logs.push(args.join(' ').replace(/\x1b\[[0-9;]*m/g, '')); };
let passed = 0;
const failures: string[] = [];
try {
  const { DEFAULT_CONFIG } = await import('../src/core/config.ts');
  const { migrate } = await import('../src/core/db.ts');
  const { Pipeline } = await import('../src/modules/pipeline.ts');
  const { LogSources } = await import('../src/modules/log-sources.ts');
  const { favorOutputContract, withFavorOutputContract } = await import('../src/modules/favor-output.ts');
  const { getFavor } = await import('../src/modules/favor.ts');
  const { normalize } = await import('../src/onebot/normalize.ts');
  const { setLevel } = await import('../src/core/logger.ts');
  setLevel('info');
  const BOT = '999991', PRIMARY = '911111', SECONDARY = '922222', USER = '933333', GROUP = '955555';
  const KEY = `g:${GROUP}`, MARKER = '【本轮最终输出约定】';
  const names: Record<string, string> = { [BOT]: '柚子', [PRIMARY]: '离线老大', [SECONDARY]: '离线二老大', [USER]: '离线群友' };
  let nextMessageId = 2000;
  function fixture() {
    const db = new DatabaseSync(':memory:'); migrate(db); dbs.push(db);
    const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
    config.bot.selfIds = [BOT]; config.bot.masterIds = [PRIMARY, SECONDARY];
    config.bot.masterRoles = { primaryId: PRIMARY, secondaryId: SECONDARY, dualEnabled: true };
    config.bot.autoFavor = true; config.bot.splitReply = false; config.bot.triggerCooldownMs = 0;
    config.bot.cooldownMs = 0; config.bot.dedupeWindowMs = 0; config.bot.globalAutoReply = true;
    config.defaults = { atProb: 1, keywordProb: 1, randomProb: 0 };
    config.llm.mock = false; config.llm.apiKey = 'offline-fixture'; config.llm.profiles = [];
    config.llm.baseUrl = 'https://favor-output.invalid/v1'; config.llm.model = 'gemini-offline-fixture';
    config.llm.fallback = { baseUrl: '', apiKey: '', model: '' };
    config.render.enabled = false; config.vision.enabled = false;
    const sent: Segment[][] = [];
    const client: any = {
      getGroupInfo: async () => ({ group_name: '离线评分测试群' }),
      getGroupMemberInfo: async (_group: string, qq: string) => ({ role: 'member', nickname: names[qq] || '合成成员' }),
      getGroupMemberList: async () => Object.entries(names).map(([user_id, nickname]) => ({ user_id, nickname, role: 'member' })),
      getMsg: async () => null,
      sendGroupMsg: async (target: string, packet: Segment[]) => { assert.equal(target, GROUP); sent.push(packet); return String(6000 + sent.length); },
      sendPrivateMsg: async () => { throw new Error('Unexpected private send'); },
    };
    const pipeline = new Pipeline({ db, config, client }); pipeline.setBotNames(['柚子']);
    (pipeline as any).logSources = new LogSources(mkdtempSync(join(scratch, 'fixture-')));
    return { db, config, pipeline, sent };
  }
  function event(text: string, sender = USER): OneBotEvent {
    return { post_type: 'message', message_type: 'group', self_id: Number(BOT), group_id: Number(GROUP), user_id: Number(sender),
      message_id: ++nextMessageId, time: Math.floor(Date.now() / 1000),
      sender: { user_id: Number(sender), nickname: names[sender], role: 'member' },
      message: [{ type: 'at', data: { qq: BOT } }, { type: 'text', data: { text } }] } as OneBotEvent;
  }
  function events() {
    return logs.filter(line => line.includes('] @event ')).map(line => ({
      level: /\[(WARN|INFO|ERROR|DEBUG)\s*\]/.exec(line)?.[1],
      event: JSON.parse(line.slice(line.indexOf('] @event ') + 9)),
    }));
  }
  async function turn(f: ReturnType<typeof fixture>, text: string, answer: string | ((body: any, index: number) => object), sender = USER) {
    logs.length = 0; requests.length = 0;
    model = typeof answer === 'string' ? () => ({ content: answer }) : answer;
    const ev = event(text, sender);
    await f.pipeline.handleEvent(ev); await new Promise(resolve => setImmediate(resolve));
    return { ev, records: events(), requests: [...requests] };
  }
  const seed = (f: ReturnType<typeof fixture>, score: number) => f.db.prepare(
    'INSERT INTO favor(qq,score,daily_gain,day,updated_at) VALUES(?,?,0,?,?)').run(USER, score, '2026-01-01', 123);
  const countFavorLog = (f: ReturnType<typeof fixture>) => f.db.prepare('SELECT COUNT(*) n FROM favor_log').get()!.n;
  const visible = (packet: Segment[]) => packet.filter(s => s.type === 'text').map(s => String(s.data.text)).join('');
  const markerCount = (text: string) => text.split(MARKER).length - 1;
  function assertAction(record: any, ev: OneBotEvent, text: string) {
    assert(record); const action = record.event;
    assert.equal(action.kind, 'action'); assert.equal(action.context.sessionKey, KEY);
    assert.equal(action.context.senderId, USER); assert.equal(action.context.messageId, String(ev.message_id));
    assert.equal(action.source.senderId, USER); assert.equal(action.source.messageId, String(ev.message_id));
    assert.equal(action.source.text, `@[名称:柚子| QQ:${BOT}|身份:你本人]${text}`); assert.deepEqual(action.incoming, action.source);
  }
  async function test(name: string, fn: () => void | Promise<void>) {
    try { await fn(); passed++; originalLog(`PASS ${name}`); }
    catch (err) { const message = `${name}: ${(err as Error).stack || err}`; failures.push(message); originalLog(`FAIL ${message}`); }
  }

  await test('helper gates auto-off, both masters, proactive and absent/invalid sender', () => {
    const f = fixture(); const msg = normalize(event('helper合成消息'), [BOT])!;
    const contract = favorOutputContract(f.config, msg);
    assert.equal(markerCount(contract), 1); assert(contract.includes(`QQ=${USER}`));
    assert(contract.includes(`[增加好感 ${USER} 0]`)); assert(contract.includes(`[减少好感 ${USER} 1]`));
    assert.match(contract, /历史回复省略标签不是本轮可以省略的示范/);
    assert.match(contract, /工具结果后的最终普通回复/);
    assert.equal(favorOutputContract(f.config, msg, true), '');
    assert.equal(favorOutputContract(f.config), '');
    for (const senderId of ['', 'not-a-qq', PRIMARY, SECONDARY]) assert.equal(favorOutputContract(f.config, { ...msg, senderId }), '');
    f.config.bot.autoFavor = false; assert.equal(favorOutputContract(f.config, msg), '');
  });

  await test('helper copies system only and never mutates user/history/tool protocol', () => {
    const f = fixture(); const msg = normalize(event('本轮目标'), [BOT])!;
    const contract = favorOutputContract(f.config, msg);
    const messages: LLMMessage[] = [{ role: 'system', content: '原始系统规则' },
      { role: 'assistant', content: '旧正文，不含评分' }, { role: 'user', content: '真实目标', name: `QQ:${USER}` },
      { role: 'assistant', content: '', providerScope: 'synthetic-scope', tool_calls: [{ id: 'offline-call', type: 'function', function: { name: 'get_member_info', arguments: '{ "user_id" : "933333" }' } }] },
      { role: 'tool', content: '原工具结果', tool_call_id: 'offline-call', providerScope: 'synthetic-scope' }];
    const before = structuredClone(messages);
    for (let i = 0; i < 3; i++) {
      const output = withFavorOutputContract(messages, contract);
      assert.equal(output.length, messages.length); assert.equal(markerCount(output[0].content), 1);
      assert(output[0].content.endsWith(contract)); assert.deepEqual(output.slice(1), messages.slice(1));
      assert.deepEqual(messages, before);
    }
    assert.deepEqual(withFavorOutputContract(messages, ''), messages);
    assert.deepEqual(withFavorOutputContract(messages.slice(1), contract), messages.slice(1));
  });

  await test('real pipeline request has actual QQ final contract, guide and unchanged persona', async () => {
    const f = fixture(); const persona = '合成人格原文，不许替换。'; f.config.persona.systemPrompt = persona;
    const t = await turn(f, '本轮真实合成请求', `自然回应[增加好感 ${USER} 1]`);
    assert.equal(t.requests.length, 1, 'No scoring-only second request');
    const body = t.requests[0], system = body.messages[0].content;
    assert.equal(body.messages[0].role, 'system'); assert.equal(markerCount(system), 1);
    assert(system.includes(persona)); assert(system.includes('【好感度标签】'));
    assert(system.endsWith(favorOutputContract(f.config, normalize(t.ev, [BOT])!)));
    assert(system.includes(`当前真实说话人 QQ=${USER}`));
    assert.equal(body.messages.at(-1).role, 'user'); assert.equal(body.messages.at(-1).name, `QQ:${USER}`);
    assert.match(body.messages.at(-1).content, /本次回复目标/); assert.match(body.messages.at(-1).content, /本轮真实合成请求/);
    assert.equal(visible(f.sent[0]), '自然回应'); assert.equal(getFavor(f.db, USER, false).score, 1);
  });

  await test('three tool rounds keep full original chain and one contract on every call', async () => {
    const f = fixture();
    const calls = [0, 1, 2].map(i => ({ id: `offline-call-${i}`, type: 'function',
      function: { name: 'get_member_info', arguments: `{ "user_id" : "${USER}" }` } }));
    const t = await turn(f, '查询后正常回答', (_body, index) => index < 3
      ? { content: '', tool_calls: [calls[index]] } : { content: `查完了[增加好感 ${USER} 0]` });
    assert.equal(t.requests.length, 4, 'Three tool executions plus one final call; never a repair request');
    for (const [index, body] of t.requests.entries()) {
      assert.equal(markerCount(body.messages[0].content), 1); assert(body.messages[0].content.includes(`QQ=${USER}`));
      assert.equal(body.messages.filter((m: any) => m.role === 'user').length, 1);
      const originalUser = body.messages.find((m: any) => m.role === 'user');
      assert.equal(originalUser.name, `QQ:${USER}`); assert.match(originalUser.content, /查询后正常回答/);
      const chain = body.messages.slice(body.messages.indexOf(originalUser) + 1);
      assert.equal(chain.length, index * 2);
      for (let j = 0; j < index; j++) {
        assert.equal(chain[j * 2].role, 'assistant'); assert.deepEqual(chain[j * 2].tool_calls, [calls[j]]);
        assert.equal(chain[j * 2 + 1].role, 'tool'); assert.equal(chain[j * 2 + 1].tool_call_id, calls[j].id);
        assert(chain[j * 2 + 1].content.length > 0);
      }
      if (index < 3) assert(body.tools.some((tool: any) => tool.function.name === 'get_member_info'));
      else assert.equal(body.tools, undefined, 'Final call disables tools without synthetic user or losing results');
    }
    assert.equal(visible(f.sent[0]), '查完了');
    const stored: any = f.db.prepare('SELECT messages_json FROM assistant_protocols').get(); assert(stored);
    const chain = JSON.parse(stored.messages_json); assert.equal(chain.length, 7);
    assert.equal(chain.filter((m: any) => m.role === 'tool').length, 3);
    assert(!stored.messages_json.includes(MARKER), 'Contract is not persisted into assistant/tool protocol');
    assert.equal(countFavorLog(f), 0);
  });

  await test('zero assessment shows existing total, clears missed flag and writes no favor log', async () => {
    for (const startingScore of [0, 17]) {
      const f = fixture(); if (startingScore) seed(f, startingScore);
      f.db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('favor_missed:' + KEY, '1');
      const before = f.db.prepare('SELECT * FROM favor').all();
      const text = `合成零分评估${startingScore}`;
      const t = await turn(f, text, `没有分数变化[增加好感 ${USER} 0]`);
      assert.equal(t.requests.length, 1); assert.equal(countFavorLog(f), 0);
      assert.deepEqual(f.db.prepare('SELECT * FROM favor').all(), before, 'Zero must not create/update favor data');
      assert.equal(getFavor(f.db, USER, false).score, startingScore);
      const actions = t.records.filter(r => r.event.kind === 'action'); assert.equal(actions.length, 1);
      assertAction(actions[0], t.ev, text); assert.equal(actions[0].level, 'INFO');
      assert(actions[0].event.message.includes(`${startingScore} → ${startingScore}`));
      assert.match(actions[0].event.message, /\+0.*已评估.*无变化/);
      assert.equal(f.db.prepare('SELECT value FROM meta WHERE key=?').get('favor_missed:' + KEY), undefined);
    }
  });

  await test('missing assessment stays missing: one WARN action with current total and unchanged score', async () => {
    const f = fixture(); seed(f, -7); const before = f.db.prepare('SELECT * FROM favor').all();
    const text = '没有评分的合成消息'; const t = await turn(f, text, '只发这句普通答复');
    assert.equal(t.requests.length, 1, 'No automatic repair/default assessment request');
    assert.equal(visible(f.sent[0]), '只发这句普通答复');
    assert.deepEqual(f.db.prepare('SELECT * FROM favor').all(), before); assert.equal(countFavorLog(f), 0);
    assert.equal(f.db.prepare('SELECT value FROM meta WHERE key=?').get('favor_missed:' + KEY)!.value, '1');
    const actions = t.records.filter(r => r.event.kind === 'action'); assert.equal(actions.length, 1);
    assertAction(actions[0], t.ev, text); assert.equal(actions[0].level, 'WARN');
    assert.match(actions[0].event.message, /未完成评估.*当前-7分.*未改分/);
    assert(!actions[0].event.message.includes('+0'), 'Missing must not be mislabeled as assessed zero');
    assert.equal(logs.filter(line => /未完成评估|这次回复没有打分标签/.test(line)).length, 1, 'No duplicate unstructured warning');
  });

  await test('negative assessment applies actual delta and reports before/after correctly', async () => {
    const f = fixture(); seed(f, -7);
    const t = await turn(f, '合成扣分场景', `表达边界[减少好感 ${USER} 2]`);
    assert.equal(t.requests.length, 1); assert.equal(getFavor(f.db, USER, false).score, -9);
    const rows: any[] = f.db.prepare('SELECT * FROM favor_log').all(); assert.equal(rows.length, 1);
    assert.equal(rows[0].qq, USER); assert.equal(rows[0].delta, -2); assert.equal(rows[0].before, -7); assert.equal(rows[0].after, -9);
    const actions = t.records.filter(r => r.event.kind === 'action'); assert.equal(actions.length, 1);
    assertAction(actions[0], t.ev, '合成扣分场景'); assert.match(actions[0].event.message, /-2.*-7 → -9/);
  });

  await test('pipeline does not add final scoring contract for disabled autoFavor, masters or proactive', async () => {
    const off = fixture(); off.config.bot.autoFavor = false;
    const disabled = await turn(off, '关闭自动评分', '正常答复');
    assert.equal(disabled.requests.length, 1); assert.equal(markerCount(disabled.requests[0].messages[0].content), 0);
    assert(!disabled.records.some(r => r.event.kind === 'action'));
    for (const sender of [PRIMARY, SECONDARY]) {
      const f = fixture(); const t = await turn(f, '配置身份不自动评分', '正常答复', sender);
      assert.equal(t.requests.length, 1); assert.equal(markerCount(t.requests[0].messages[0].content), 0);
      assert(!t.records.some(r => r.event.kind === 'action')); assert.equal(countFavorLog(f), 0);
    }
    const f = fixture(); await turn(f, '先建立群会话', `准备好了[增加好感 ${USER} 0]`);
    logs.length = 0; requests.length = 0; model = () => ({ content: '合成主动发言' });
    await f.pipeline.proactive(KEY);
    assert.equal(requests.length, 1); assert.equal(markerCount(requests[0].messages[0].content), 0);
    assert(!events().some(r => r.event.kind === 'action')); assert.equal(countFavorLog(f), 0);
  });

  assert.deepEqual(forbiddenUrls, [], 'No attempted real network access');
  originalLog(`favor-output-test ${passed}/${passed + failures.length}`);
  if (failures.length) process.exitCode = 1;
} finally {
  globalThis.fetch = originalFetch; console.log = originalLog;
  for (const db of dbs) db.close();
  process.chdir(originalCwd);
}

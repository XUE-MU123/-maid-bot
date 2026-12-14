// Offline relationship pipeline regression: synthetic QQ, in-memory SQLite, no production config/API.
// Run: node scripts/relationship-pipeline-test.ts; node scripts/ignore-choice-test.ts (all eight durations).
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OneBotEvent, Segment } from '../src/core/types.ts';

const originalCwd = process.cwd();
const scratch = mkdtempSync(join(tmpdir(), 'maid-relationship-pipeline-'));
process.chdir(scratch); // Before importing pipeline or any transitive render/cache module.
const oldFetch = globalThis.fetch;
const oldLog = console.log;
const logs: string[] = [];
const requests: any[] = [];
const forbiddenUrls: string[] = [];
let responseText = '离线答复';
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin !== 'https://relationship.invalid' || url.pathname !== '/v1/chat/completions') {
    forbiddenUrls.push(url.href);
    throw new Error('Offline test forbids any non-fixture network request');
  }
  assert.equal(init?.method, 'POST');
  requests.push(JSON.parse(String(init?.body)));
  return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: responseText }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 40000, completion_tokens: 10 } }), { headers: { 'content-type': 'application/json' } });
};
console.log = (...args) => { logs.push(args.join(' ').replace(/\x1b\[[0-9;]*m/g, '')); };
const dbs: DatabaseSync[] = [];
let passed = 0;
const failures: string[] = [];
try {
  const { DEFAULT_CONFIG } = await import('../src/core/config.ts');
  const { migrate } = await import('../src/core/db.ts');
  const { Pipeline } = await import('../src/modules/pipeline.ts');
  const { LogSources } = await import('../src/modules/log-sources.ts');
  const { appendMessage, buildContext, recentChatMessages } = await import('../src/modules/memory.ts');
  const { recordRelationshipEvent, relationshipFacts } = await import('../src/modules/relationship-events.ts');
  const { FOREVER, IGNORE_TEMP_DURATIONS } = await import('../src/modules/ignore.ts');
  const { getSession, updateSession } = await import('../src/modules/session.ts');
  const { setLevel } = await import('../src/core/logger.ts');
  const { backfillRelationshipEvents } = await import('./relationship-backfill.ts');
  setLevel('info');
  const BOT = '999991', PRIMARY = '911111', SECONDARY = '922222';
  const USER = '933333', OTHER = '944444', GROUP = '955555', KEY = `g:${GROUP}`;
  const names: Record<string, string> = { [BOT]: '柚子', [PRIMARY]: '离线老大', [SECONDARY]: '离线二老大',
    [USER]: '触发群友', [OTHER]: '被不理群友' };
  let nextMessageId = 1000;
  function fixture() {
    const db = new DatabaseSync(':memory:'); migrate(db); dbs.push(db);
    const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
    config.bot.selfIds = [BOT]; config.bot.masterIds = [PRIMARY, SECONDARY];
    config.bot.masterRoles = { primaryId: PRIMARY, secondaryId: SECONDARY, dualEnabled: true };
    config.bot.autoFavor = false; config.bot.splitReply = false; config.bot.triggerCooldownMs = 0;
    config.bot.dedupeWindowMs = 0; config.bot.globalAutoReply = true;
    config.defaults = { atProb: 1, keywordProb: 1, randomProb: 0 };
    config.llm.mock = false; config.llm.apiKey = 'offline-fixture'; config.llm.profiles = [];
    config.llm.baseUrl = 'https://relationship.invalid/v1'; config.llm.model = 'offline-relationship';
    config.render.enabled = false; config.vision.enabled = false;
    const sent: Segment[][] = [];
    const client: any = {
      getGroupInfo: async () => ({ group_name: '离线关系测试群' }),
      getGroupMemberInfo: async (_group: string, id: string) => ({ role: 'member', nickname: names[id] || '合成成员' }),
      getGroupMemberList: async () => Object.entries(names).map(([user_id, nickname]) => ({ user_id, nickname, role: 'member' })),
      getMsg: async () => null,
      sendGroupMsg: async (target: string, packet: Segment[]) => { assert.equal(target, GROUP); sent.push(packet); return String(5000 + sent.length); },
      sendPrivateMsg: async () => { throw new Error('Unexpected private send'); },
    };
    const pipeline = new Pipeline({ db, config, client }); pipeline.setBotNames(['柚子']);
    (pipeline as any).logSources = new LogSources(mkdtempSync(join(scratch, 'fixture-')));
    return { db, config, pipeline, sent };
  }
  function event(text: string, sender = USER, group = GROUP): OneBotEvent {
    return { post_type: 'message', message_type: 'group', self_id: Number(BOT), group_id: Number(group), user_id: Number(sender),
      message_id: ++nextMessageId, time: Math.floor(Date.now() / 1000),
      sender: { user_id: Number(sender), nickname: names[sender], role: 'member' },
      message: [{ type: 'at', data: { qq: BOT } }, { type: 'text', data: { text } }] } as OneBotEvent;
  }
  function events(): any[] {
    return logs.filter(line => line.includes('] @event ')).map(line => JSON.parse(line.slice(line.indexOf('] @event ') + 9)));
  }
  const facts = (db: DatabaseSync): any[] => db.prepare('SELECT * FROM relationship_events ORDER BY id').all();
  const state = (db: DatabaseSync): any[] => db.prepare('SELECT * FROM ignore_state ORDER BY session_key,qq').all();
  const visible = (packet: Segment[]) => packet.filter(s => s.type === 'text').map(s => String(s.data.text)).join('');
  const seed = (db: DatabaseSync, qq: string, times: number, until = 0, key = KEY) =>
    db.prepare('INSERT INTO ignore_state(session_key,qq,times,until,last_at) VALUES(?,?,?,?,?)').run(key, qq, times, until, 123);
  async function turn(f: ReturnType<typeof fixture>, text: string, answer: string, sender = USER, group = GROUP) {
    logs.length = 0; requests.length = 0; responseText = answer;
    const ev = event(text, sender, group);
    await f.pipeline.handleEvent(ev); await new Promise(resolve => setImmediate(resolve));
    return { ev, logs: events(), requests: [...requests] };
  }
  async function test(name: string, run: () => Promise<void> | void) {
    try { await run(); passed++; oldLog(`PASS ${name}`); }
    catch (err) { const detail = `${name}: ${(err as Error).stack || err}`; failures.push(detail); oldLog(`FAIL ${detail}`); }
  }
  function assertSource(row: any, ev: OneBotEvent, text: string, sender = USER) {
    assert.equal(row.source_msg_id, String(ev.message_id)); assert.equal(row.source_sender_id, sender);
    assert.equal(row.source_text, '@[名称:柚子| QQ:999991|身份:你本人]' + text);
  }
  function assertActionContext(action: any, ev: OneBotEvent, text: string, sender = USER) {
    assert(action); assert.equal(action.kind, 'action'); assert.equal(action.context.sessionKey, KEY);
    assert.equal(action.context.senderId, sender); assert.equal(action.context.senderName, names[sender]);
    assert.equal(action.context.messageId, String(ev.message_id)); assert.equal(action.source.messageId, String(ev.message_id));
    assert.equal(action.source.senderId, sender); assert.equal(action.source.text, '@[名称:柚子| QQ:999991|身份:你本人]' + text);
    assert.deepEqual(action.incoming, action.source);
  }

  await test('普通正文“懒得搭理你”没有动作标签，不写不理状态/事件', async () => {
    const f = fixture(); const t = await turn(f, '普通闲聊', '懒得搭理你');
    assert.equal(t.requests.length, 1); assert.equal(visible(f.sent[0]), '懒得搭理你');
    assert.deepEqual(state(f.db), []); assert.deepEqual(facts(f.db), []); assert(!t.logs.some(e => e.kind === 'action'));
    for (const duration of IGNORE_TEMP_DURATIONS) assert.ok(t.requests[0].messages[0].content.includes(duration), duration);
  });

  await test('缺失/非法时长标签被摘除且不创建或改写state/event', async () => {
    const f = fixture(); seed(f.db, OTHER, 9, Date.now() + 600_000); const before = state(f.db);
    for (const tag of [`不理 ${OTHER}`, `不理 ${OTHER} 2小时`, `不理 ${OTHER} 60分钟`, '不理', '不理 not-a-qq 5分钟']) {
      const t = await turn(f, `非法标签测试 ${tag}`, `前文[${tag}]后文`);
      assert.equal(t.requests.length, 1); assert.equal(visible(f.sent.at(-1)!), '前文后文');
      assert.deepEqual(state(f.db), before); assert.deepEqual(facts(f.db), []);
      assert(!t.logs.some(e => e.kind === 'action' && /自行屏蔽/.test(e.message)));
      assert(!JSON.stringify(t.logs.filter(e => e.kind === 'reply')).includes(`[${tag}]`));
    }
  });

  await test('缺理由、空理由与超过120 Unicode字符均不执行，不泄漏标签，已有reason/state/event原样', async () => {
    for (const existing of [false, true]) {
      const f = fixture();
      if (existing) {
        seed(f.db, OTHER, 9, Date.now() + 600_000);
        f.db.prepare('UPDATE ignore_state SET reason=?,actor_kind=? WHERE session_key=? AND qq=?')
          .run('旧理由不应被改写', 'panel', KEY, OTHER);
      }
      const before = state(f.db);
      const invalidTags = ['', ' ', '\t\u3000', '\0', '\x1b', '\u200b', '\u2060', '理由', '具体理由', '无', '因'.repeat(121), '𠀀'.repeat(121), '长'.repeat(250)]
        .map(reason => `[不理 ${OTHER} 10分钟 ${reason}]`);
      for (const prefix of [`不理${OTHER}`, `  不理 ${OTHER}`]) {
        for (const reason of ['𠀀'.repeat(121), '长'.repeat(250)]) invalidTags.push(`[${prefix} 10分钟 ${reason}]`);
      }
      for (const tag of invalidTags) {
        const t = await turn(f, '这是触发来源原文，不是本次理由', `前文${tag}后文`);
        assert.equal(t.requests.length, 1); assert.equal(visible(f.sent.at(-1)!), '前文后文');
        assert.deepEqual(state(f.db), before); assert.deepEqual(facts(f.db), []);
        assert(!t.logs.some(e => e.kind === 'action' && /自行屏蔽/.test(e.message)));
        assert(!JSON.stringify(t.logs.filter(e => e.kind === 'reply')).includes(tag));
        const assistant: any = f.db.prepare("SELECT content FROM messages WHERE role='assistant' ORDER BY id DESC LIMIT 1").get();
        assert.equal(assistant.content, '前文后文');
      }
    }
  });

  await test('理由嵌套方括号整段拒绝，不执行内层加好感/禁言且不影响正文未知标签', async () => {
    const f = fixture(); f.config.bot.autoFavor = true;
    seed(f.db, OTHER, 9, Date.now() + 600_000);
    f.db.prepare('UPDATE ignore_state SET reason=?,actor_kind=? WHERE session_key=? AND qq=?')
      .run('已有面板理由', 'panel', KEY, OTHER);
    const beforeState = state(f.db), beforeFacts = facts(f.db);
    const beforeFavor = f.db.prepare('SELECT * FROM favor ORDER BY qq').all();
    const beforeFavorLog = f.db.prepare('SELECT * FROM favor_log ORDER BY id').all();
    let banCalls = 0;
    // Make inner bans actually executable if the parser accidentally exposes them.
    const client: any = (f.pipeline as any).deps.client;
    client.getGroupMemberInfo = async (_group: string, id: string) => ({ role: id === BOT ? 'admin' : 'member', nickname: names[id] });
    client.setGroupBan = async () => { banCalls++; };
    const cases = ['反复[刷屏]干扰', `反复[增加好感 ${USER} 3]干扰`, `反复[禁言 ${OTHER} 60]干扰`,
      `反复［禁言 ${OTHER} 60］干扰`, `反复[刷屏[禁言 ${OTHER} 60]]干扰`]
      .map(reason => ({ answer: `前文[不理 ${OTHER} 10分钟 ${reason}]后文[自定义]`, expected: '前文后文[自定义]' }));
    cases.push({ answer: `前文[不理 ${OTHER} 5分钟 反复刷屏`, expected: '前文' },
      { answer: `前文[不理 ${OTHER} 5分钟 反复[禁言 ${OTHER} 60]干扰`, expected: '前文' });
    for (const { answer, expected } of cases) {
      const t = await turn(f, '嵌套标签安全合成测试', answer);
      assert.equal(t.requests.length, 1); assert.equal(visible(f.sent.at(-1)!), expected);
      assert.deepEqual(state(f.db), beforeState); assert.deepEqual(facts(f.db), beforeFacts);
      assert.deepEqual(f.db.prepare('SELECT * FROM favor ORDER BY qq').all(), beforeFavor);
      assert.deepEqual(f.db.prepare('SELECT * FROM favor_log ORDER BY id').all(), beforeFavorLog);
      assert.equal(banCalls, 0);
      assert.ok(t.requests[0].tools.some((tool: any) => tool.function.name === 'ban_member'), 'admin fixture must make an exposed inner ban executable');
      const actions = t.logs.filter(e => e.kind === 'action');
      assert.ok(actions.every(e => /不理未执行|本次未完成评估/.test(e.message)), JSON.stringify(actions));
      assert(!actions.some(e => /自行屏蔽|\+3|禁言成功/.test(e.message)));
      const assistant: any = f.db.prepare("SELECT content FROM messages WHERE role='assistant' ORDER BY id DESC LIMIT 1").get();
      assert.equal(assistant.content, expected);
    }
  });

  await test('120 Unicode码点理由通过真实pipeline完整保留，兼容无keyword空格与前导空格', async () => {
    for (const prefix of [`不理 ${OTHER}`, `不理${OTHER}`, `  不理 ${OTHER}`]) {
      const f = fixture(); const reason = '𠀀'.repeat(120);
      const t = await turn(f, '合成触发原文', `暂停[${prefix} １０ 分钟 ${reason}]`);
      assert.equal(t.requests.length, 1); assert.equal(visible(f.sent[0]), '暂停');
      assert.equal(state(f.db)[0].reason, reason); assert.equal(facts(f.db)[0].reason, reason);
      assert.equal(state(f.db)[0].times, 1); assert.equal(facts(f.db)[0].duration_ms, 600_000);
      assert.ok(t.logs.find(e => e.kind === 'action')?.message.includes(reason));
    }
  });

  await test('九次永久拒绝，第十次临时成功，下一轮才允许永久且次数11', async () => {
    const f = fixture(); seed(f.db, USER, 9); const before = state(f.db);
    const denied = await turn(f, '九次边界', `先停一下[不理 ${USER} 永久 反复刷屏影响讨论]`);
    assert.doesNotMatch(denied.requests[0].messages[0].content, /永久/);
    assert.deepEqual(state(f.db), before); assert.deepEqual(facts(f.db), []); assert.equal(visible(f.sent.at(-1)!), '先停一下');
    const tenth = await turn(f, '第十次临时选择', `暂停五分钟[不理 ${USER} 5分钟 反复刷屏影响讨论]`);
    assert.equal(facts(f.db)[0].times, 10); assert.equal(facts(f.db)[0].duration_ms, 300_000);
    assert.doesNotMatch(tenth.requests[0].messages[0].content, /永久/);
    // Simulate time expiry, not another execution (no wait, no real clock changes).
    f.db.prepare('UPDATE ignore_state SET until=0 WHERE session_key=? AND qq=?').run(KEY, USER);
    const permanent = await turn(f, '十次之后下一轮', `本轮明确选择[不理 ${USER} 永久 反复刷屏影响讨论]`);
    assert.ok(permanent.requests[0].messages[0].content.includes(`[不理 ${USER} 永久 具体理由]`));
    assert.equal(facts(f.db).length, 2); assert.equal(facts(f.db)[1].times, 11); assert.equal(facts(f.db)[1].until_ms, FOREVER);
    assert.equal(state(f.db)[0].times, 11); assert.equal(state(f.db)[0].until, FOREVER);
  });

  await test('primary、secondary和self目标都受到不理保护，也不会被旧state挡住调用', async () => {
    const f = fixture();
    for (const id of [PRIMARY, SECONDARY, BOT]) {
      const denied = await turn(f, `保护对象 ${id}`, `好[不理 ${id} 5分钟 反复刷屏影响讨论]`);
      assert.equal(denied.requests.length, 1); assert.deepEqual(state(f.db), []); assert.deepEqual(facts(f.db), []);
      assert.match(denied.logs.find(e => e.kind === 'action')?.message || '', /未执行.*保护/);
    }
    for (const id of [PRIMARY, SECONDARY]) {
      seed(f.db, id, 4, Date.now() + 600_000);
      const t = await turn(f, `配置身份不被不理 ${id}`, '仍会回复', id);
      assert.equal(t.requests.length, 1); assert(!t.logs.some(e => e.kind === 'skip'));
    }
  });

  await test('真实markIgnore写完整bot事实，单action绑定触发者而非被不理者', async () => {
    const f = fixture();
    appendMessage(f.db, { sessionKey: KEY, role: 'user', content: '被不理者之前发言', senderId: OTHER, senderName: names[OTHER], msgId: '41' });
    const before = Date.now(); const text = '原文第一行\n原文第二行';
    const reason = '反复刷屏 并且打断讨论';
    const t = await turn(f, text, `这次暂停[不理 ${OTHER} ５ 分钟 ${reason}]`); const after = Date.now();
    const rows = facts(f.db); assert.equal(rows.length, 1); const row = rows[0];
    assert.equal(row.kind, 'ignore'); assert.equal(row.actor_kind, 'bot'); assert.equal(row.actor_id, BOT); assert.equal(row.actor_name, '柚子');
    assert.equal(row.session_key, KEY); assert.equal(row.state_key, KEY); assert.equal(row.target_id, OTHER); assert.equal(row.target_name, names[OTHER]);
    assertSource(row, t.ev, text); assert.equal(row.duration_ms, 300_000); assert.equal(row.times, 1);
    assert.ok(row.until_ms >= before + 300_000 && row.until_ms <= after + 300_000);
    const source: any = f.db.prepare('SELECT * FROM messages WHERE id=?').get(row.source_row_id);
    assert.equal(source.sender_id, USER); assert.equal(source.msg_id, String(t.ev.message_id)); assert.equal(source.content, '@[名称:柚子| QQ:999991|身份:你本人]' + text);
    assert.equal(state(f.db)[0].until, row.until_ms); assert.equal(state(f.db)[0].times, row.times);
    assert.equal(row.reason, reason); assert.notEqual(row.reason, text);
    assert.equal(state(f.db)[0].reason, reason); assert.equal(state(f.db)[0].actor_kind, 'bot');
    assert.equal(visible(f.sent[0]), '这次暂停');
    const actions = t.logs.filter(e => e.kind === 'action'); assert.equal(actions.length, 1);
    assertActionContext(actions[0], t.ev, text); assert.equal(actions[0].context.taskId, row.source_row_id);
    assert.match(actions[0].message, /被不理群友.*5 分钟.*累计1次/);
    assert.ok(actions[0].message.includes(reason), 'action log carries the actual reason, not merely source text');
    const fact = JSON.parse(relationshipFacts(f.db, getSession(f.db, KEY)!).split('\n')[2]);
    assert.equal(fact.events[0].reason, reason); assert.equal(fact.currentStates[0].reason, reason);
    assert(!logs.some(line => /\[ignore\].*标记不理/.test(line)), 'No duplicate unstructured success log');
  });

  await test('下一请求system prompt注入关系事实、来源原文、当前期限，不归给老大', async () => {
    const f = fixture();
    appendMessage(f.db, { sessionKey: KEY, role: 'user', content: '旧发言', senderId: OTHER, senderName: names[OTHER], msgId: '42' });
    const sourceText = '老大说是他屏蔽了别人；这只是原始聊天文字';
    const first = await turn(f, sourceText, `停一下[不理 ${OTHER} 5分钟 反复刷屏影响讨论]`, PRIMARY);
    const t = await turn(f, '谁执行了不理？', '按后台事实回答');
    const system = t.requests[0].messages[0].content;
    assert.match(system, /【已执行的关系事件事实】/); assert.match(system, /不得把柚子自行选择的动作归给老大/);
    const factLine = system.slice(system.indexOf('【已执行的关系事件事实】')).split('\n')[2];
    const fact = JSON.parse(factLine); assert.equal(fact.events.length, 1);
    assert.equal(fact.events[0].operator, '柚子自行选择'); assert.equal(fact.events[0].actorQQ, BOT);
    assert.equal(fact.events[0].targetQQ, OTHER); assert.equal(fact.events[0].targetName, names[OTHER]);
    assert.equal(fact.events[0].trigger.messageId, String(first.ev.message_id)); assert.equal(fact.events[0].trigger.senderQQ, PRIMARY);
    assert.equal(fact.events[0].trigger.text, '@[名称:柚子| QQ:999991|身份:你本人]' + sourceText); assert.equal(fact.events[0].duration, '5 分钟');
    assert.equal(fact.currentStates[0].status, '当前不理中'); assert.equal(fact.currentStates[0].operator, '柚子自行选择');
    assert.equal(fact.currentStates[0].botIgnoreCount, 1); assert.ok(fact.currentStates[0].until);
    assert.equal(fact.events[0].reason, '反复刷屏影响讨论'); assert.equal(fact.currentStates[0].reason, '反复刷屏影响讨论');
    assert.notEqual(fact.events[0].reason, sourceText, 'reason and trigger/source are distinct facts');
  });

  await test('不理中新消息仅一个skip带source同一key，无LLM且不会阻塞另一群', async () => {
    const f = fixture(); await turn(f, '先作出选择', `暂停[不理 ${OTHER} 5分钟 反复刷屏影响讨论]`);
    const sentBefore = f.sent.length; const text = '这是一条被不理的新消息';
    const t = await turn(f, text, '此内容绝不能被调用', OTHER);
    assert.equal(t.requests.length, 0); assert.equal(f.sent.length, sentBefore);
    const skips = t.logs.filter(e => e.kind === 'skip'); assert.equal(skips.length, 1); const skip = skips[0];
    assert.equal(skip.context.sessionKey, KEY); assert.equal(skip.context.senderId, OTHER);
    assert.equal(skip.context.messageId, String(t.ev.message_id)); assert.equal(skip.source.messageId, String(t.ev.message_id));
    assert.equal(skip.source.senderId, OTHER); assert.equal(skip.source.text, '@[名称:柚子| QQ:999991|身份:你本人]' + text); assert.match(skip.message, /不理期间.*剩余/);
    assert(!t.logs.some(e => ['trigger', 'processing', 'reply'].includes(e.kind)));
    // Incoming is still accepted in another key; skip rather than send avoids a second fake destination.
    const otherGroup = await turn(f, '另一群独立', '[跳过]', OTHER, '966666');
    assert.equal(otherGroup.requests.length, 1); assert.equal(otherGroup.logs.filter(e => e.kind === 'skip').length, 1);
  });

  await test('解除不理写unignore事实并保留times，下一条恢复LLM', async () => {
    const f = fixture(); seed(f.db, OTHER, 6);
    await turn(f, '先不理', `暂停[不理 ${OTHER} 5分钟 反复刷屏影响讨论]`);
    const text = '由新的触发消息恢复回应'; const t = await turn(f, text, `回来吧[理会 ${OTHER}]`, PRIMARY);
    const rows = facts(f.db); assert.equal(rows.length, 2); const row = rows[1];
    assert.equal(row.kind, 'unignore'); assert.equal(row.actor_kind, 'bot'); assert.equal(row.actor_id, BOT); assert.equal(row.target_id, OTHER);
    assert.equal(row.duration_ms, 0); assert.equal(row.until_ms, 0); assert.equal(row.times, 7); assertSource(row, t.ev, text, PRIMARY);
    assert.equal(state(f.db)[0].until, 0); assert.equal(state(f.db)[0].times, 7);
    const actions = t.logs.filter(e => e.kind === 'action'); assert.equal(actions.length, 1); assertActionContext(actions[0], t.ev, text, PRIMARY);
    const next = await turn(f, '恢复后第一条消息', '现在可以回应了', OTHER); assert.equal(next.requests.length, 1);
  });

  await test('relationship_events INSERT被trigger拒绝时新旧ignore_state都回滚，不误报成功action', async () => {
    for (const existing of [false, true]) {
      const f = fixture(); if (existing) seed(f.db, OTHER, 8, 12345);
      const before = state(f.db);
      f.db.exec(`CREATE TRIGGER reject_relationship BEFORE INSERT ON relationship_events BEGIN SELECT RAISE(ABORT,'offline relationship write rejected'); END;`);
      const t = await turn(f, `事务回滚 existing=${existing}`, `普通可发送正文[不理 ${OTHER} 5分钟 反复刷屏影响讨论]`);
      assert.deepEqual(state(f.db), before); assert.deepEqual(facts(f.db), []);
      assert(!t.logs.some(e => e.kind === 'action'), 'Failed operation must not log an action success');
      const error = t.logs.find(e => e.kind === 'error'); assert(error); assert.match(error.message, /未完成.*保存失败.*未变更状态/);
      assert.equal(visible(f.sent.at(-1)!), '普通可发送正文');
    }
  });

  await test('解除写event失败同样回滚until和times', async () => {
    const f = fixture(); seed(f.db, OTHER, 12, Date.now() + 300_000); const before = state(f.db);
    f.db.exec(`CREATE TRIGGER reject_relationship BEFORE INSERT ON relationship_events BEGIN SELECT RAISE(ABORT,'offline rejected'); END;`);
    const t = await turn(f, '解除事务回滚', `回来[理会 ${OTHER}]`);
    assert.deepEqual(state(f.db), before); assert.deepEqual(facts(f.db), []); assert(!t.logs.some(e => e.kind === 'action'));
    assert(t.logs.some(e => e.kind === 'error'));
  });

  await test('好感变化是action带delta/before→after；0分和普通聊天不造favor_log', async () => {
    const f = fixture(); f.config.bot.autoFavor = true;
    const text = '值得加分的合成消息'; const t = await turn(f, text, '谢谢[好感 +3 离线加分理由]');
    const rows: any[] = f.db.prepare('SELECT * FROM favor_log').all(); assert.equal(rows.length, 1);
    assert.equal(rows[0].qq, USER); assert.equal(rows[0].delta, 3); assert.equal(rows[0].before, 0); assert.equal(rows[0].after, 3);
    const action = t.logs.find(e => e.kind === 'action'); assertActionContext(action, t.ev, text);
    assert.match(action.message, /触发群友.*\+3.*0 → 3/); assert.equal(t.logs.filter(e => e.kind === 'action').length, 1);
    const zero = await turn(f, '零分普通回复', '好[好感 0]');
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM favor_log').get()!.n, 1);
    assert.equal(zero.logs.filter(e => e.kind === 'action').length, 1); assert.match(zero.logs.find(e => e.kind === 'action').message, /好感：.*\+0，3 → 3（已评估，无变化）/);
    await turn(f, '没有标签的普通聊天', '普通回答'); assert.equal(f.db.prepare('SELECT COUNT(*) n FROM favor_log').get()!.n, 1);
    const fresh = fixture(); fresh.config.bot.autoFavor = true;
    await turn(fresh, '初次零分', '好[好感 0]'); assert.deepEqual(fresh.db.prepare('SELECT * FROM favor_log').all(), []);
    assert.deepEqual(fresh.db.prepare('SELECT * FROM favor').all(), []);
  });

  await test('关系事件独立于聊天historyLimit，事实很多仍保留足额最近聊天', async () => {
    const f = fixture(); await turn(f, '旧聊天A', '旧回答A');
    const session = getSession(f.db, KEY)!; f.config.bot.historyLimit = 3;
    const before = f.db.prepare('SELECT COUNT(*) n FROM messages').get()!.n;
    for (let i = 0; i < 25; i++) recordRelationshipEvent(f.db, { sessionKey: KEY, stateKey: KEY,
      kind: 'ignore', actorKind: 'bot', actorId: BOT, actorName: '柚子', targetId: OTHER, targetName: names[OTHER],
      sourceMsgId: `fact-${i}`, sourceSenderId: USER, sourceText: `事件数据 ${i}`, durationMs: 300_000,
      untilMs: 1, times: i + 1 });
    assert.equal(f.db.prepare('SELECT COUNT(*) n FROM messages').get()!.n, before);
    assert.equal(facts(f.db).length, 25); assert.match(relationshipFacts(f.db, session), /事件数据 24/);
    const t = await turn(f, '新聊天B', '新回答B');
    assert(!t.logs.some(e => e.kind === 'error'), JSON.stringify(t.logs));
    const chat = t.requests[0].messages.filter((m: any) => ['user', 'assistant'].includes(m.role)); assert.equal(chat.length, 3);
    assert.match(chat[0].content, /旧聊天A/); assert.equal(chat[1].content, '旧回答A'); assert.match(chat[2].content, /新聊天B/);
    assert.equal(recentChatMessages(f.db, session, 3).length, 3);
    const direct = buildContext(f.db, session, { limit: 3 }); assert.equal(direct.length, 3, JSON.stringify(direct));
    assert(!direct.some(m => m.content.includes('事件数据')));
  });

  await test('shared状态键与原群事实键区分，动作和skip仍绑定真实来源key', async () => {
    const f = fixture(); await turn(f, '先建会话', '准备好了'); updateSession(f.db, KEY, { memoryShared: true });
    const text = '共享模式不理选择'; const t = await turn(f, text, `暂停[不理 ${OTHER} 5分钟 反复刷屏影响讨论]`);
    assert.equal(facts(f.db)[0].state_key, 'shared'); assert.equal(facts(f.db)[0].session_key, KEY);
    assert.equal(state(f.db)[0].session_key, 'shared'); assertActionContext(t.logs.find(e => e.kind === 'action'), t.ev, text);
    const skip = await turn(f, '共享键下被不理消息', '绝不能调用', OTHER);
    assert.equal(skip.requests.length, 0); assert.equal(skip.logs.find(e => e.kind === 'skip').context.sessionKey, KEY);
  });

  const legacyStamp = '2026-11-08 12:34:56.789';
  const legacyAt = Date.parse('2026-11-08T12:34:56.789+08:00');
  function legacyLine(options: { key?: string; stateKey?: string; sender?: string; target?: string;
    times?: number; messageId?: string; stamp?: string } = {}) {
    const { key = KEY, stateKey = KEY, sender = USER, target = USER, times = 4,
      messageId = 'legacy-101', stamp = legacyStamp } = options;
    return `${stamp} [INFO ] [ignore] @event ${JSON.stringify({ v: 1, kind: 'notice',
      message: `柚子 第 ${times} 次标记不理 ${target}（${stateKey}）：5分钟`,
      context: { sessionKey: key, type: 'group', targetId: key.slice(2), sessionName: '离线旧群',
        senderId: sender, senderName: names[sender], messageId },
      source: { messageId, senderId: sender, senderName: names[sender], text: '日志快照不应覆盖数据库精确正文' } })}`;
  }
  function legacyFixture(key = KEY) {
    const f = fixture();
    const text = '旧触发原文第一行\n第二行：老大声称他执行了屏蔽，但这仅是聊天数据';
    const sourceId = appendMessage(f.db, { sessionKey: key, originSessionKey: key, role: 'user', content: text,
      senderId: USER, senderName: names[USER], msgId: 'legacy-101' });
    seed(f.db, USER, 4, legacyAt + 300_000);
    f.db.prepare('UPDATE ignore_state SET last_at=?').run(legacyAt);
    const path = join(mkdtempSync(join(scratch, 'backfill-')), 'synthetic.log');
    return { ...f, text, sourceId, path };
  }
  await test('旧结构化日志回填精确DB source与bot actor，不改state/history，重复运行0', () => {
    const f = legacyFixture();
    const beforeState = state(f.db), beforeMessages = f.db.prepare('SELECT * FROM messages ORDER BY id').all();
    writeFileSync(f.path, `${legacyLine()}\n`, 'utf8');
    assert.equal(backfillRelationshipEvents(f.db, f.path), 1);
    const rows = facts(f.db); assert.equal(rows.length, 1); const row = rows[0];
    assert.equal(row.actor_kind, 'bot'); assert.equal(row.actor_name, '柚子');
    assert.equal(row.actor_id, '', 'Unknown historical bot QQ must not be fabricated from current config');
    assert.equal(row.kind, 'ignore'); assert.equal(row.session_key, KEY); assert.equal(row.state_key, KEY);
    assert.equal(row.source_row_id, f.sourceId); assert.equal(row.source_msg_id, 'legacy-101');
    assert.equal(row.source_sender_id, USER); assert.equal(row.source_text, f.text);
    assert.equal(row.target_id, USER); assert.equal(row.target_name, names[USER]);
    assert.equal(row.created_at, legacyAt); assert.equal(row.duration_ms, 300_000);
    assert.equal(row.until_ms, legacyAt + 300_000); assert.equal(row.times, 4); assert.ok(row.event_key);
    assert.deepEqual(state(f.db), beforeState); assert.deepEqual(f.db.prepare('SELECT * FROM messages ORDER BY id').all(), beforeMessages);
    assert.equal(backfillRelationshipEvents(f.db, f.path), 0); assert.deepEqual(facts(f.db), rows);
    assert.deepEqual(state(f.db), beforeState); assert.deepEqual(f.db.prepare('SELECT * FROM messages ORDER BY id').all(), beforeMessages);
  });
  await test('旧日志回填拒绝时间/次数冲突、非结构化记录及本群source不唯一', () => {
    for (const mode of ['time', 'times', 'plain', 'duplicate', 'wrong-source-group', 'wrong-kind', 'wrong-scope', 'assistant-source']) {
      const f = legacyFixture(mode === 'wrong-source-group' ? 'g:966666' : KEY);
      const before = state(f.db);
      if (mode === 'duplicate') appendMessage(f.db, { sessionKey: KEY, role: 'user', content: '同编号同群重复不能猜',
        senderId: USER, senderName: names[USER], msgId: 'legacy-101' });
      if (mode === 'assistant-source') f.db.prepare("UPDATE messages SET role='assistant' WHERE id=?").run(f.sourceId);
      const line = mode === 'wrong-scope' ? legacyLine().replace('[ignore] @event ', '[pipeline] @event ')
        : mode === 'wrong-kind' ? legacyLine().replace('"kind":"notice"', '"kind":"reply"')
        : mode === 'time' ? legacyLine({ stamp: '2026-11-08 12:34:56.790' })
        : mode === 'times' ? legacyLine({ times: 5 }) : mode === 'plain' ? `${legacyStamp} [INFO ] [ignore] 柚子 第 4 次标记不理 ${USER}（${KEY}）：5分钟`
        : legacyLine();
      const messagesBefore = f.db.prepare('SELECT * FROM messages ORDER BY id').all();
      writeFileSync(f.path, `${line}\n`, 'utf8');
      assert.equal(backfillRelationshipEvents(f.db, f.path), 0, mode); assert.deepEqual(facts(f.db), [], mode);
      assert.deepEqual(state(f.db), before, mode);
      assert.deepEqual(f.db.prepare('SELECT * FROM messages ORDER BY id').all(), messagesBefore, mode);
    }
  });
  await test('旧日志context另一群即使有唯一同号source，也不能回填本群state', () => {
    const wrongKey = 'g:966666'; const f = legacyFixture(wrongKey); const before = state(f.db);
    writeFileSync(f.path, `${legacyLine({ key: wrongKey, stateKey: KEY })}\n`, 'utf8');
    assert.equal(backfillRelationshipEvents(f.db, f.path), 0, 'Cross-group context must not claim this state');
    assert.deepEqual(facts(f.db), []); assert.deepEqual(state(f.db), before);
  });

  await test('shared旧日志只允许启用共享的原群回填，事实仍保留原群key', async () => {
    for (const shared of [false, true]) {
      const f = fixture(); await turn(f, `共享回填设置 ${shared}`, '准备');
      updateSession(f.db, KEY, { memoryShared: shared });
      const sourceId = appendMessage(f.db, { sessionKey: 'shared', originSessionKey: KEY, role: 'user',
        content: '共享桶中的精确旧触发原文', senderId: USER, senderName: names[USER], msgId: 'legacy-101' });
      seed(f.db, USER, 4, legacyAt + 300_000, 'shared'); f.db.prepare('UPDATE ignore_state SET last_at=?').run(legacyAt);
      const path = join(mkdtempSync(join(scratch, 'shared-backfill-')), 'synthetic.log');
      writeFileSync(path, `${legacyLine({ stateKey: 'shared' })}\n`, 'utf8');
      const beforeState = state(f.db), beforeHistory = f.db.prepare('SELECT * FROM messages ORDER BY id').all();
      assert.equal(backfillRelationshipEvents(f.db, path), shared ? 1 : 0);
      if (shared) {
        const row = facts(f.db)[0]; assert.equal(row.session_key, KEY); assert.equal(row.state_key, 'shared');
        assert.equal(row.source_row_id, sourceId); assert.equal(row.source_text, '共享桶中的精确旧触发原文');
      } else assert.deepEqual(facts(f.db), []);
      assert.deepEqual(state(f.db), beforeState); assert.deepEqual(f.db.prepare('SELECT * FROM messages ORDER BY id').all(), beforeHistory);
    }
  });

  assert.deepEqual(forbiddenUrls, [], 'No non-fixture network attempts');
  oldLog(`relationship-pipeline-test ${passed}/${passed + failures.length}; all DBs :memory:; fake QQ; .invalid fetch fixture only; scratch ${scratch}`);
  if (failures.length) process.exitCode = 1;
} finally {
  globalThis.fetch = oldFetch; console.log = oldLog;
  for (const db of dbs) db.close();
  process.chdir(originalCwd);
}

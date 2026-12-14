// 自动主动发言集成回归：临时DB/假时钟/全拦截fetch/假QQ，不读取生产配置。
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/core/db.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { Pipeline } from '../src/modules/pipeline.ts';
import { ProactiveScheduler } from '../src/modules/proactive.ts';
import { ensureSession, updateSession } from '../src/modules/session.ts';
import { appendMessage, saveAssistantProtocol, buildContext, effectiveKey } from '../src/modules/memory.ts';
import { providerScopeFor } from '../src/modules/llm.ts';
import type { Segment, OneBotEvent } from '../src/core/types.ts';
const originalFetch = globalThis.fetch;
let handler: (body: any) => Promise<Response>;
globalThis.fetch = async (url, init) => {
  assert(String(url).startsWith('https://proactive.invalid/'), '禁止真实联网');
  return handler(JSON.parse(String(init?.body)));
};
const response = (text: string, tools?: any[]) => new Response(JSON.stringify({
  choices: [{ message: { role: 'assistant', content: text, ...(tools ? { tool_calls: tools } : {}) }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 40000, completion_tokens: 10 },
}), { headers: { 'content-type': 'application/json' } });
const tool = (name: string, args: object) => ({ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const dbs: ReturnType<typeof openDb>[] = [];
function fixture(type: 'group' | 'private' = 'group') {
  const db = openDb(mkdtempSync(join(tmpdir(), 'maid-proactive-pipeline-'))); dbs.push(db);
  const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
  config.llm.mock = false; config.llm.apiKey = 'offline'; config.llm.baseUrl = 'https://proactive.invalid/v1'; config.llm.timeoutMs = 1000;
  config.bot.selfIds = ['999999']; config.bot.autoFavor = false; config.bot.splitReply = false;
  config.bot.globalAutoReply = true; config.render.enabled = false; config.vision.enabled = false;
  config.defaults = { atProb: 0, keywordProb: 0, randomProb: 0 };
  const key = `${type === 'group' ? 'g' : 'p'}:700321`;
  ensureSession(db, key, type, '700321', '离线会话', config.defaults);
  updateSession(db, key, { proactiveEnabled: true, proactiveMinMinutes: 1, proactiveMaxMinutes: 1, proactiveMaxRounds: 2 });
  const sent: Segment[][] = []; let actions = 0; let now = 1_000_000;
  const status = { connected: true, selfId: '999999', connectedAt: 1, reconnects: 0 };
  const client: any = {
    getStatus: () => ({ ...status }), getMsg: async () => null,
    getGroupMemberInfo: async () => ({ role: 'admin', nickname: '离线成员' }),
    getGroupInfo: async () => ({ group_name: '离线群' }),
    getGroupMemberList: async () => [],
    sendGroupMsg: async (_: string, segs: Segment[]) => { sent.push(segs); return String(sent.length); },
    sendPrivateMsg: async (_: string, segs: Segment[]) => { sent.push(segs); return String(sent.length); },
    deleteMsg: async () => { actions++; }, setGroupBan: async () => { actions++; }, setGroupWholeBan: async () => { actions++; },
  };
  let scheduler: ProactiveScheduler;
  const pipeline = new Pipeline({ config, db, client, onIncoming: k => scheduler.noteIncoming(k) });
  scheduler = new ProactiveScheduler({ config, db, client, pipeline, now: () => now, random: () => 0 });
  return { db, config, key, client, sent, status, pipeline, scheduler, actions: () => actions, advance: () => { now += 60_001; } };
}
let passed = 0;
async function test(name: string, fn: () => Promise<void>) { await fn(); passed++; console.log('PASS ' + name); }
try {
  for (const type of ['group', 'private'] as const) await test(`${type}:真实scheduler→pipeline→模型→发送→历史与协议`, async () => {
    const f = fixture(type); let calls = 0;
    handler = async body => { calls++; assert.match(body.messages.at(-1).content, /系统调度任务/); assert(!body.messages.at(-1).content.includes('QQ:700321'));
      assert.doesNotMatch(JSON.stringify(body.messages), /跳过|是否适合|自然参与群聊|必定发言|不得跳过/);
      assert.match(body.messages.at(-1).content, /根据此前聊天，自然地说一句话/);
      assert((body.tools ?? []).every((t: any) => !['clear_memory', 'add_favor', 'set_favor', 'recall_message', 'ban_member', 'summarize_group_chat'].includes(t.function.name)));
      return response('安静了一阵，聊点什么呢'); };
    await f.scheduler.tick(); assert.equal(calls, 0); f.advance(); await f.scheduler.tick();
    assert.equal(calls, 1); assert.equal(f.sent.length, 1); assert(!f.sent[0].some(s => s.type === 'reply'), '主动任务不能伪造空引用');
    const target: any = f.db.prepare("SELECT * FROM messages WHERE role='user'").get(); assert.equal(target.sender_id, null); assert.equal(target.chat_visible, 0);
    const reply: any = f.db.prepare("SELECT * FROM messages WHERE role='assistant'").get(); assert.equal(reply.reply_to_id, target.id); assert.equal(reply.chat_visible, 1);
    assert.equal((f.db.prepare('SELECT count(*) n FROM assistant_protocols').get() as any).n, 1); assert.equal(f.pipeline.busy(), 0);
  });
  await test('无效控制响应/接口失败计轮数，不发道歉、不无限重试', async () => {
    const f = fixture(); let calls = 0; handler = async () => { calls++; return calls === 1 ? response('[跳过]') : new Response('failed', { status: 503 }); };
    await f.scheduler.tick(); f.advance(); await f.scheduler.tick(); f.advance(); await f.scheduler.tick(); const count = calls;
    f.advance(); await f.scheduler.tick(); assert.equal(calls, count); assert.equal(f.sent.length, 0);
    assert.equal((f.db.prepare("SELECT count(*) n FROM messages WHERE dialog_tag='[系统调度任务:主动发言]'").get() as any).n, 2);
  });
  for (const invalid of ['global', 'session', 'proactive', 'disconnect', 'incoming', 'attachment', 'clear', 'stop'] as const) await test(`模型等待期间${invalid}失效拦截`, async () => {
    const f = fixture(); let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(r => { enter = r; }), blocked = new Promise<void>(r => { release = r; });
    handler = async () => { enter(); await blocked; return response('这条已过时不能发送'); };
    await f.scheduler.tick(); f.advance(); const pending = f.scheduler.tick(); await entered; assert.equal(f.pipeline.busy(), 1);
    if (invalid === 'global') f.config.bot.globalAutoReply = false;
    if (invalid === 'session') updateSession(f.db, f.key, { enabled: false });
    if (invalid === 'proactive') updateSession(f.db, f.key, { proactiveEnabled: false });
    if (invalid === 'disconnect') f.status.connected = false;
    if (invalid === 'clear') f.db.exec('DELETE FROM messages');
    if (invalid === 'stop') f.scheduler.stop();
    if (invalid === 'incoming') await f.pipeline.handleEvent({ post_type: 'message', message_type: 'group', group_id: 700321, user_id: 222222, self_id: 999999, message_id: 800, message: '一条普通新消息', sender: { user_id: 222222, nickname: '合成用户' } } as OneBotEvent);
    if (invalid === 'attachment') await f.pipeline.handleEvent({ post_type: 'message', message_type: 'group', group_id: 700321, user_id: 222222, self_id: 999999, message_id: 801, message: [{ type: 'file', data: { name: 'offline.txt' } }] } as OneBotEvent);
    release(); await pending; assert.equal(f.sent.length, 0); assert.equal(f.pipeline.busy(), 0);
  });
  await test('模型偷偷请求副作用工具/正文标签也不执行，仍可只读查询', async () => {
    const f = fixture(); let calls = 0;
    handler = async body => {
      calls++;
      if (calls === 1) return response('', [tool('clear_memory', { scope: 'session' }), tool('add_favor', { user_id: '222222', delta: 5 }), tool('recall_message', { message_id: '123' }), tool('favor_rank', {})]);
      assert(body.messages.filter((m: any) => m.role === 'tool').slice(0, 3).every((m: any) => m.content.includes('不能执行')));
      return response('正常聊天[禁言 222222 60][撤回 123][增加好感 222222 3]');
    };
    await f.scheduler.tick(); f.advance(); await f.scheduler.tick(); assert.equal(calls, 2); assert.equal(f.sent.length, 1); assert.equal(f.actions(), 0);
    assert.equal((f.db.prepare('SELECT count(*) n FROM favor_log').get() as any).n, 0);
    assert.equal((f.db.prepare("SELECT count(*) n FROM messages WHERE role='user'").get() as any).n, 1);
    assert(!JSON.stringify(f.sent).includes('禁言'));
  });
  for (const type of ['group', 'private'] as const) await test(`${type}异常正文不是合法跳过、不发控制标记或假正文且后继可恢复`, async () => {
    const f = fixture(type); let calls = 0; const lines: string[] = []; const originalLog = console.log;
    console.log = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
    try {
      for (const output of ['[跳过]', '【跳过】', '跳过。', '[增加好感 222222 0][跳过]', '[增加好感 222222 0]', '', '   ', '```svg\n<svg>\n```']) {
        const before = calls; handler = async () => { calls++; return response(output); };
        await f.pipeline.proactive(f.key, () => true);
        assert.equal(calls, before + 1, '不增加额外模型请求'); assert.equal(f.sent.length, 0, '不得发控制标记、省略号或绘图失败假正文');
      }
      assert.equal((f.db.prepare("SELECT count(*) n FROM messages WHERE role='assistant'").get() as any).n, 0);
      assert.equal((f.db.prepare('SELECT count(*) n FROM assistant_protocols').get() as any).n, 0);
      assert(!lines.some(line => /本次不主动发言/.test(line))); assert(lines.some(line => /主动发言失败（InvalidProactiveReply）/.test(line)));
      assert(lines.some(line => /正在生成主动发言/.test(line)));
      handler = async () => response('新一轮正常主动正文'); await f.pipeline.proactive(f.key, () => true); assert.equal(f.sent.length, 1);
    } finally { console.log = originalLog; }
  });
  for (const shared of [false, true]) await test(`${shared ? '共享' : '独立'}主动历史不重放旧任务、跳过状态或旧私有判断，真实原文不改`, async () => {
    const f = fixture(); updateSession(f.db, f.key, { memoryShared: shared });
    const session = ensureSession(f.db, f.key, 'group', '700321', '离线群', f.config.defaults); const bucket = effectiveKey(session);
    appendMessage(f.db, { sessionKey: bucket, originSessionKey: f.key, role: 'user', content: 'OLD_SYNTHETIC_SKIP 请判断是否发言[跳过]', senderName: '系统调度任务', dialogTag: '[系统调度任务:主动发言]', chatVisible: false });
    appendMessage(f.db, { sessionKey: bucket, role: 'system', content: 'OLD_JUDGE_SYSTEM [跳过]' });
    appendMessage(f.db, { sessionKey: bucket, role: 'assistant', content: '（判断为不插嘴，跳过）', chatVisible: false });
    const userId = appendMessage(f.db, { sessionKey: bucket, originSessionKey: f.key, role: 'user', content: '真实用户原文提到[跳过]，不要改写', senderId: '222222', msgId: '100', chatVisible: true });
    const assistantId = appendMessage(f.db, { sessionKey: bucket, originSessionKey: f.key, role: 'assistant', content: 'VISIBLE_ASSISTANT_TEXT', replyToId: userId, senderId: '999999', chatVisible: true });
    const scope = providerScopeFor(f.config.llm.baseUrl, f.config.llm.model);
    saveAssistantProtocol(f.db, assistantId, scope, [{ role: 'assistant', content: 'VISIBLE_ASSISTANT_TEXT', reasoning_content: 'OLD_PRIVATE_SKIP 判断是否适合插话[跳过]', providerScope: scope }]);
    assert(JSON.stringify(buildContext(f.db, session, { limit: 50, providerScope: scope })).includes('OLD_PRIVATE_SKIP'), '普通同源私有协议仍完整保留');
    const before = f.db.prepare('SELECT content FROM messages WHERE id=?').get(userId);
    handler = async body => { const wire = JSON.stringify(body.messages); assert.doesNotMatch(wire, /OLD_SYNTHETIC_SKIP|OLD_JUDGE_SYSTEM|OLD_PRIVATE_SKIP|判断为不插嘴，跳过/); assert(wire.includes('真实用户原文提到[跳过]，不要改写')); assert(wire.includes('VISIBLE_ASSISTANT_TEXT')); assert(!body.messages.some((m: any) => m.reasoning_content)); return response('正常主动正文'); };
    await f.pipeline.proactive(f.key, () => true); assert.equal(f.sent.length, 1); assert.deepEqual(f.db.prepare('SELECT content FROM messages WHERE id=?').get(userId), before);
  });
  await test('主动纯图片内容不补绘图失败假正文', async () => {
    const f = fixture(); handler = async () => response('[pic=https://offline.invalid/p.png]');
    await f.pipeline.proactive(f.key, () => true); assert.equal(f.sent.length, 1);
    assert(f.sent[0].some(segment => segment.type === 'image')); assert(!f.sent[0].some(segment => segment.type === 'text'));
  });
  console.log(`主动调度流水线集成 ${passed}/${passed}，真实QQ/模型请求=0`);
} finally { globalThis.fetch = originalFetch; for (const db of dbs) db.close(); }

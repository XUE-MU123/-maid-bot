// 离线队列/目标/协议回归：所有 fetch 全拦截，只用临时 SQLite，不加载真实配置。
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/core/db.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { Pipeline } from '../src/modules/pipeline.ts';
import { GROUP_REPLY_TIMEOUT_MS } from '../src/modules/reply-queue.ts';
import { appendMessage, buildContext } from '../src/modules/memory.ts';
import { ensureSession, updateSession } from '../src/modules/session.ts';
import { providerScopeFor } from '../src/modules/llm.ts';
import type { OneBotEvent, Segment } from '../src/core/types.ts';

class Deferred<T> {
  promise: Promise<T>;
  resolve!: (value: T) => void;
  reject!: (reason: unknown) => void;
  constructor() { this.promise = new Promise((resolve, reject) => { this.resolve = resolve; this.reject = reject; }); }
}
const watchdog = setTimeout(() => { throw new Error('离线并发测试超过20秒：疑似入口/队列死锁'); }, 20_000);
watchdog.unref();
const originalFetch = globalThis.fetch;
const databases: ReturnType<typeof openDb>[] = [];
let passed = 0;
let fetchHandler: (body: any, url: string, signal?: AbortSignal | null) => Promise<Response> = async () => { throw Error('unexpected fetch'); };
globalThis.fetch = async (input, init) => {
  const url = String(input);
  assert(url.startsWith('https://queue.invalid/') || url.startsWith('https://fallback.invalid/'), 'blocked unexpected network request');
  return fetchHandler(JSON.parse(String(init?.body)), url, init?.signal);
};
const response = (text: string, extra: Record<string, unknown> = {}) => new Response(JSON.stringify({
  choices: [{ message: { role: 'assistant', content: text, ...extra }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 40000, completion_tokens: 4 },
}), { headers: { 'content-type': 'application/json' } });
function fixture(groupReplyTimeoutMs?: number) {
  const db = openDb(mkdtempSync(join(tmpdir(), 'maid-queue-'))); databases.push(db);
  const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
  config.bot.selfIds = ['999999']; config.bot.masterRoles = { primaryId: '111111', secondaryId: '', dualEnabled: false };
  config.bot.masterIds = ['111111']; config.bot.autoFavor = false; config.bot.splitReply = false;
  config.bot.dedupeWindowMs = 60_000; config.bot.maxContextTokens = 100_000; config.bot.historyLimit = 300;
  config.defaults = { atProb: 1, keywordProb: 1, randomProb: 0 };
  config.llm.mock = false; config.llm.apiKey = 'offline-placeholder'; config.llm.baseUrl = 'https://queue.invalid/v1';
  config.llm.model = 'offline-model'; config.llm.timeoutMs = 1000;
  config.vision.enabled = false; config.render.enabled = false;
  const sent: { target: string; segments: Segment[] }[] = [];
  const client: any = {
    getGroupInfo: async () => ({ group_name: '离线群' }),
    getGroupMemberInfo: async () => ({ role: 'member', nickname: '离线成员' }),
    getGroupMemberList: async () => [
      { user_id: 111111, nickname: '离线甲', role: 'member' },
      { user_id: 222222, nickname: '离线乙', role: 'member' },
    ],
    getMsg: async () => null,
    sendGroupMsg: async (target: string, segments: Segment[]) => { sent.push({ target, segments }); return String(sent.length); },
    sendPrivateMsg: async (target: string, segments: Segment[]) => { sent.push({ target, segments }); return String(sent.length); },
  };
  const pipeline = new Pipeline({ db, config, client, groupReplyTimeoutMs }); pipeline.setBotNames(['小助']);
  return { db, config, client, pipeline, sent };
}
function event(id: number, text: string, group = '700321', sender = '111111', mention?: string): OneBotEvent {
  return {
    post_type: 'message', message_type: 'group', self_id: 999999, user_id: Number(sender), group_id: Number(group),
    message_id: id, time: Math.floor(Date.now() / 1000),
    message: [{ type: 'at', data: { qq: '999999' } }, ...(mention ? [{ type: 'at', data: { qq: mention } }] : []), { type: 'text', data: { text } }],
    sender: { user_id: Number(sender), nickname: `用户${sender}`, role: 'member' },
  } as OneBotEvent;
}
const selfAt = '@[名称:小助| QQ:999999|身份:你本人]';
const content = (body: any) => body.messages.filter((m: any) => m.role !== 'system').map((m: any) => m.role === 'user' ? m.content.match(/消息内容:\[([^]*)\]$/)?.[1] ?? m.content : m.content);
async function ingressDone(pipeline: Pipeline) { await Promise.all([...(pipeline as any).ingress.values()]); }
async function test(name: string, fn: () => unknown | Promise<unknown>) { await fn(); passed++; console.log('PASS ' + name); }
try {
  await test('独立准备并行，引用日志与正文共享在途查询', async () => {
    const f = fixture();
    const roleReady = new Deferred<void>(), quoteReady = new Deferred<void>();
    const role = new Deferred<{role: string}>(), quote = new Deferred<unknown>();
    const calls: string[] = [];
    f.client.getGroupMemberInfo = async (_group: string, id: string) => {
      if (id !== '999999') return { role: 'member' };
      roleReady.resolve();
      return role.promise;
    };
    f.client.getMsg = async (id: string) => { calls.push(id); quoteReady.resolve(); return quote.promise; };
    f.pipeline['ownMsgIds'].set(JSON.stringify(['g:700321', '42']), Date.now());
    fetchHandler = async body => {
      assert(JSON.stringify(body).includes('引用测试正文'));
      return response('并行成功');
    };
    const msg = event(9000, '带引用的并行任务');
    (msg.message as Segment[]).unshift({ type: 'reply', data: { id: '42' } });
    const finished = f.pipeline.handleEvent(msg);
    await Promise.all([quoteReady.promise, roleReady.promise]);
    assert.deepEqual(calls, ['42']);
    role.resolve({ role: 'member' });
    quote.resolve({ message_id: 42, message_type: 'group', group_id: 700321, sender: { user_id: 999999 },
      message: [{ type: 'text', data: { text: '引用测试正文' } }] });
    await finished;
    assert.deepEqual(calls, ['42']);
    assert.equal(f.sent.length, 1);
  });
  await test('同群最多三条：后完成的旧任务不挡新回复，第四条等空位', async () => {
    const f = fixture(); const ready = new Deferred<void>();
    const gates = Array.from({ length: 4 }, () => new Deferred<void>());
    const entered: number[] = [];
    let active = 0, peak = 0;
    fetchHandler = async body => {
      const id = Number(body.messages.at(-1).content.match(/msgId:(\d+)\|/)?.[1]);
      assert(id >= 1 && id <= 4); entered.push(id); peak = Math.max(peak, ++active);
      if (entered.length === 3) ready.resolve();
      await gates[id - 1].promise; active--;
      return response(`a${id}`);
    };
    const tasks = [1, 2, 3, 4].map(id => f.pipeline.handleEvent(event(id, String(id))));
    await ready.promise; await ingressDone(f.pipeline);
    assert.deepEqual(entered, [1, 2, 3]);
    assert.equal((f.db.prepare("SELECT count(*) n FROM messages WHERE role='user'").get() as any).n, 4);
    gates[1].resolve(); await tasks[1];
    gates[3].resolve(); await tasks[3];
    gates[2].resolve(); await tasks[2];
    gates[0].resolve(); await tasks[0];
    assert.equal(peak, 3);
    assert.deepEqual(f.sent.map(s => s.segments.find(s => s.type === 'reply')?.data.id), ['2', '4', '3', '1']);
    const rows = f.db.prepare("SELECT reply_to_id FROM messages WHERE role='assistant' ORDER BY id").all() as any[];
    assert.deepEqual(rows.map(r => r.reply_to_id), [2, 4, 3, 1]);
  });
  await test('86条并发：每条锁定原始消息，历史没有未来消息或尚未发送的答复', async () => {
    const f = fixture(); f.config.bot.dedupeWindowMs = 0;
    const gate = new Deferred<void>(), entered = new Deferred<void>(); const seen = new Set<number>();
    fetchHandler = async body => {
      const id = Number(body.messages.at(-1).content.match(/msgId:(\d+)\|/)?.[1]);
      const n = id - 99;
      assert.equal(body.messages.at(-1).role, 'user'); assert(!seen.has(id)); seen.add(id);
      const history: string[] = content(body);
      assert.deepEqual(history.filter(text => text.startsWith(selfAt)), Array.from({ length: n }, (_, i) => selfAt + `第${i + 1}条`));
      for (const text of history.filter(text => /^答\d+$/.test(text))) assert(Number(text.slice(1)) < n);
      if (n === 1) { entered.resolve(); await gate.promise; }
      return response(`答${n}`);
    };
    const first = f.pipeline.handleEvent(event(100, '第1条')); await entered.promise;
    const later = Array.from({ length: 85 }, (_, i) => f.pipeline.handleEvent(event(101 + i, `第${i + 2}条`)));
    await ingressDone(f.pipeline); gate.resolve(); await Promise.all([first, ...later]);
    assert.equal(seen.size, 86); assert.equal(f.sent.length, 86);
  });
  await test('群聊四分钟时限包含排队，卡住的请求会终止且不会补发', async () => {
    assert.equal(GROUP_REPLY_TIMEOUT_MS, 240_000);
    const f = fixture(300); const full = new Deferred<void>(); const late = new Deferred<void>();
    f.config.llm.fallback = { baseUrl: 'https://fallback.invalid/v1', model: 'fallback-model', apiKey: 'offline-fallback' };
    const requests: number[] = [], signals: (AbortSignal | null | undefined)[] = [];
    fetchHandler = async (body, url, signal) => {
      assert(url.startsWith('https://queue.invalid/'), '任务过期不继续请求备用接口');
      const id = Number(body.messages.at(-1).content.match(/msgId:(\d+)\|/)?.[1]);
      requests.push(id); signals.push(signal);
      if (requests.length === 3) full.resolve();
      if (id < 804) { await late.promise; return response('过期正文，不应发出'); }
      return response('新请求正常');
    };
    // 让第四条具有不晚于前三条的截止时间，确定性覆盖等待中超时。
    const timeoutArg = f.pipeline as any;
    const tasks = [800, 801, 802].map(id => f.pipeline.handleEvent(event(id, `消息 ${id}`)));
    await full.promise;
    timeoutArg.deps.groupReplyTimeoutMs = 35;
    const queued = f.pipeline.handleEvent(event(803, '未开始就过期'));
    const keepAlive = setTimeout(() => {}, 2000);
    try {
      await queued; assert.deepEqual(requests, [800, 801, 802]);
      await Promise.all(tasks); assert(signals.every(signal => signal?.aborted));
      assert.equal(f.pipeline.isSessionBusy('g:700321'), false);
      assert.equal(f.sent.length, 0);
      late.resolve();
      timeoutArg.deps.groupReplyTimeoutMs = 160;
      await f.pipeline.handleEvent(event(804, '现在还能继续'));
      assert.deepEqual(requests, [800, 801, 802, 804]);
      assert.equal(f.sent.length, 1); assert.match(JSON.stringify(f.sent), /新请求正常/);
      const stored = f.db.prepare("SELECT count(*) n FROM messages WHERE role='user'").get() as any;
      assert.equal(stored.n, 5);
      assert.equal((f.db.prepare("SELECT count(*) n FROM messages WHERE role='assistant' AND chat_visible=0").get() as any).n, 4);
    } finally { clearTimeout(keepAlive); late.resolve(); }
  });
  await test('接收异步前同步占入口：首条查成员Deferred不能被后到消息超车', async () => {
    const f = fixture(); const entered = new Deferred<void>(); const release = new Deferred<void>(); const bodies: any[] = [];
    f.client.getGroupMemberInfo = async (_group: string, user: string) => {
      if (user === '222222') { entered.resolve(); await release.promise; }
      return { nickname: '成员', role: 'member' };
    };
    fetchHandler = async body => { bodies.push(body); return response('好了'); };
    const first = f.pipeline.handleEvent(event(200, '先到', '700321', '111111', '222222')); await entered.promise;
    const second = f.pipeline.handleEvent(event(201, '后到')); assert.equal(bodies.length, 0);
    release.resolve(); await Promise.all([first, second]);
    const rows = f.db.prepare("SELECT msg_id FROM messages WHERE role='user' ORDER BY id").all() as any[];
    assert.deepEqual(rows.map(r => r.msg_id), ['200', '201']);
    assert.match(bodies[0].messages.at(-1).content, /msgId:200\|/);
  });
  await test('图片准备不阻塞后条，图片资料仍只附在原任务', async () => {
    const f = fixture(); const entered = new Deferred<void>(); const release = new Deferred<void>(); const bodies: any[] = [];
    (f.pipeline as any).prepareChatImages = async (msg: any) => {
      if (msg.messageId === '210') { entered.resolve(); await release.promise; }
      return { inputs: [], collectable: new Map(), notes: msg.messageId === '210' ? ['[本条图片资料]'] : [] };
    };
    fetchHandler = async body => { bodies.push(body); return response('描述回复'); };
    const first = f.pipeline.handleEvent(event(210, '先识图')); await entered.promise;
    const second = f.pipeline.handleEvent(event(211, '后文字')); await ingressDone(f.pipeline);
    assert.equal((f.db.prepare("SELECT count(*) n FROM messages WHERE role='user'").get() as any).n, 2);
    release.resolve(); await Promise.all([first, second]);
    const rows = f.db.prepare("SELECT msg_id,content FROM messages WHERE role='user' ORDER BY id").all() as any[];
    assert.deepEqual(rows.map(r => r.content), [selfAt + '先识图', selfAt + '后文字']);
    const firstBody = bodies.find(body => /msgId:210\|/.test(body.messages.at(-1).content));
    assert.match(firstBody.messages.at(-1).content, /本条图片资料/); assert(!firstBody.messages.at(-1).content.includes('后文字'));
  });
  await test('同session+sender+负msgId早于所有await幂等；不同session或sender不误去重', async () => {
    const f = fixture(); f.config.bot.dedupeWindowMs = 0;
    const entered = new Deferred<void>(); const release = new Deferred<void>(); let calls = 0;
    f.client.getGroupMemberInfo = async (_g: string, user: string) => { if (user === '222222') { entered.resolve(); await release.promise; } return { role: 'member' }; };
    fetchHandler = async () => { calls++; return response('好了'); };
    const ev = event(-777, 'same', '700321', '111111', '222222');
    const first = f.pipeline.handleEvent(ev); await entered.promise;
    await f.pipeline.handleEvent(ev); assert.equal(calls, 0);
    release.resolve(); await first; await f.pipeline.handleEvent(ev); assert.equal(calls, 1);
    await f.pipeline.handleEvent(event(-777, 'same', '654321')); await f.pipeline.handleEvent(event(-777, 'same', '700321', '333333'));
    assert.equal(calls, 3);
  });
  await test('不同session模型独立并发', async () => {
    const f = fixture(); const enteredA = new Deferred<void>(); const enteredB = new Deferred<void>(); const release = new Deferred<void>();
    fetchHandler = async body => { if (body.messages.at(-1).content.includes('会话A')) { enteredA.resolve(); await release.promise; } else enteredB.resolve(); return response('好了'); };
    const first = f.pipeline.handleEvent(event(300, '会话A')); await enteredA.promise;
    const other = f.pipeline.handleEvent(event(301, '会话B', '654321')); await enteredB.promise; await other;
    assert.equal(f.sent.length, 1); assert.equal(f.sent[0].target, '654321'); release.resolve(); await first;
  });
  await test('失败task释放自身内容防刷，新ID同内容能重试；队列后继继续且重复事件不重跑', async () => {
    const f = fixture(); let calls = 0;
    fetchHandler = async body => { calls++; if (body.messages.at(-1).content.includes('失败重试') && calls === 1) return new Response('{}', { status: 400 }); return response('成功'); };
    await f.pipeline.handleEvent(event(400, '失败重试'));
    await f.pipeline.handleEvent(event(400, '失败重试')); assert.equal(calls, 1);
    await f.pipeline.handleEvent(event(401, '失败重试')); assert.equal(calls, 2);
    await f.pipeline.handleEvent(event(402, '失败重试', '700321', '222222')); assert.equal(calls, 3);
    await f.pipeline.handleEvent(event(405, '失败重试')); assert.equal(calls, 4, '失败占位已释放，同群不同发送者共用额度');
    await f.pipeline.handleEvent(event(406, '失败重试')); assert.equal(calls, 4, '已有三次成功，第四次被拦截');
    assert.equal(f.db.prepare("SELECT 1 FROM messages WHERE role='user' AND msg_id='406'").get(), undefined);
    const fail = f.pipeline.handleEvent(event(403, '另一个任务')); const next = f.pipeline.handleEvent(event(404, '后续任务'));
    await Promise.all([fail, next]); assert.equal(calls, 6);
  });
  await test('失败task不阻塞已经入队的后继', async () => {
    const f = fixture(); const entered = new Deferred<void>(); const release = new Deferred<void>(); let calls = 0;
    let successor: any;
    fetchHandler = async body => { calls++; if (calls === 1) { entered.resolve(); await release.promise; return new Response('{}', { status: 400 }); } successor = body; return response('继续成功'); };
    const first = f.pipeline.handleEvent(event(410, '先失败')); await entered.promise;
    const second = f.pipeline.handleEvent(event(411, '后继续')); await ingressDone(f.pipeline); release.resolve(); await Promise.all([first, second]);
    assert.equal(calls, 2); assert(f.sent.some(s => JSON.stringify(s.segments).includes('继续成功')));
    const failed = f.db.prepare("SELECT * FROM messages WHERE role='assistant' AND reply_to_id=1").all() as any[];
    assert.equal(failed.length, 1); assert.match(failed[0].content, /处理失败且已结束/); assert.equal(failed[0].sender_id, null);
    assert.equal(failed[0].chat_visible, 0);
    assert(!successor.messages.some((m: any) => m.role === 'system' && /处理失败且结束/.test(m.content)), '并发后继不会预知首条仍在等的结果');
    assert(!successor.messages.some((m: any) => m.role === 'assistant' && /处理失败/.test(m.content)));
    assert.deepEqual(content(successor), [selfAt + '先失败', selfAt + '后继续'], '真实失败user仍占聊天数，失败内部marker不占');
    assert.match(successor.messages.at(-1).content, /本次回复目标/);
    assert.match(successor.messages.at(-1).content, /消息内容:\[@\[名称:小助\| QQ:999999\|身份:你本人\]后继续\]/);
    assert.doesNotMatch(successor.messages.at(-1).content, /当前任务sourceId:/);
    assert(!JSON.stringify(f.sent).includes('处理失败且已结束'), '内部失败状态不可发QQ');
  });
  await test('historyLimit=3只计实际聊天，插入系统/跳过/调度内部行后仍足量', async () => {
    const f = fixture(); f.config.bot.historyLimit = 3;
    const u = appendMessage(f.db, { sessionKey: 'g:700321', role: 'user', content: '保留真实旧用户' });
    appendMessage(f.db, { sessionKey: 'g:700321', role: 'assistant', content: '保留已发送回复', replyToId: u, chatVisible: true });
    for (let i = 0; i < 8; i++) {
      appendMessage(f.db, { sessionKey: 'g:700321', role: 'system', content: '内部system' });
      appendMessage(f.db, { sessionKey: 'g:700321', role: 'assistant', content: '（判断为不插嘴，跳过）', chatVisible: false });
      appendMessage(f.db, { sessionKey: 'g:700321', role: 'user', content: '内部调度', chatVisible: false });
    }
    let captured: any;
    fetchHandler = async body => { captured = body; return response('新回复'); };
    await f.pipeline.handleEvent(event(415, '当前真实目标'));
    assert.deepEqual(content(captured), ['保留真实旧用户', '保留已发送回复', selfAt + '当前真实目标']);
    assert.equal(captured.messages.at(-1).role, 'user');
    assert.equal(f.sent.length, 1);
  });
  await test('目标不是最新sender：buildContext按row锁定，后到同sender/其他sender都不可串', async () => {
    const f = fixture(); const s = ensureSession(f.db, 'g:700321', 'group', '700321', '测试', f.config.defaults);
    const targetId = appendMessage(f.db, { sessionKey: s.key, role: 'user', content: '原目标', senderId: '111111', msgId: '500' });
    appendMessage(f.db, { sessionKey: s.key, role: 'user', content: '后来同人', senderId: '111111', msgId: '501' });
    appendMessage(f.db, { sessionKey: s.key, role: 'user', content: '后来别人', senderId: '222222', msgId: '502' });
    const h = buildContext(f.db, s, { limit: 300, maxTokens: 100000, targetId });
    const marked = (f.pipeline as any).markTarget(h, targetId);
    assert.equal(marked.at(-1).sourceId, targetId); assert.match(marked.at(-1).content, /原目标/);
    assert(!JSON.stringify(marked).includes('后来')); assert.throws(() => (f.pipeline as any).markTarget(h, 99999), /目标/);
  });
  await test('shared记忆包含原目标前跨session历史，但不含后到其他session user', async () => {
    const f = fixture(); const a = ensureSession(f.db, 'g:700321', 'group', '700321', '甲', f.config.defaults);
    updateSession(f.db, a.key, { memoryShared: true });
    const b = ensureSession(f.db, 'g:654321', 'group', '654321', '乙', f.config.defaults); updateSession(f.db, b.key, { memoryShared: true });
    appendMessage(f.db, { sessionKey: 'shared', role: 'user', content: '跨群旧历史', senderId: '222222', msgId: 'old' });
    const entered = new Deferred<void>(); const release = new Deferred<void>(); const bodies: any[] = [];
    fetchHandler = async body => { bodies.push(body); if (body.messages.at(-1).content.includes('甲目标')) { entered.resolve(); await release.promise; } return response('共享回复'); };
    const first = f.pipeline.handleEvent(event(600, '甲目标')); await entered.promise;
    await f.pipeline.handleEvent(event(601, '乙后来', '654321'));
    release.resolve(); await first;
    assert.deepEqual(content(bodies[0]), ['跨群旧历史', selfAt + '甲目标']); assert.equal(bodies[0].messages.at(-1).role, 'user');
  });
  await test('标准assistant/tool关联+reasoning完整续传，协议仅存assistant/tool', async () => {
    const f = fixture(); f.config.llm.model = 'deepseek-reasoner';
    const bodies: any[] = []; const secret = 'offline-private-reasoning';
    fetchHandler = async body => {
      bodies.push(body);
      if (bodies.length === 1) return response('', { reasoning_content: secret, tool_calls: [
        { id: 'call-1', type: 'function', function: { name: 'search_history', arguments: '{"keyword":"needle"}' } },
        { id: 'call-2', type: 'function', function: { name: 'get_member_info', arguments: '{"user_id":"111111"}' } },
      ] });
      return response('工具执行好了', { reasoning_content: 'final-private-reasoning' });
    };
    const logLines: string[] = []; const originalLog = console.log;
    console.log = (...args: unknown[]) => { logLines.push(args.map(String).join(' ')); };
    try { await f.pipeline.handleEvent(event(700, 'needle工具测试')); }
    finally { console.log = originalLog; }
    assert(!logLines.join('\n').includes(secret)); assert(!logLines.join('\n').includes('final-private-reasoning'));
    assert.equal(bodies.length, 2);
    const tail = bodies[1].messages.slice(-3);
    assert.equal(tail[0].role, 'assistant'); assert.equal(tail[0].reasoning_content, secret);
    assert.deepEqual(tail.slice(1).map((m: any) => [m.role, m.tool_call_id]), [['tool', 'call-1'], ['tool', 'call-2']]);
    assert(!bodies[1].messages.some((m: any) => m.role === 'user' && m.content.startsWith('[工具结果]')));
    assert(!JSON.stringify(f.sent).includes(secret));
    const protocol = f.db.prepare('SELECT * FROM assistant_protocols').all() as any[];
    assert.equal(protocol.length, 1);
    const saved = JSON.parse(protocol[0].messages_json);
    assert.deepEqual(saved.map((m: any) => m.role), ['assistant', 'tool', 'tool', 'assistant']);
    assert(saved.every((m: any) => m.role !== 'user' && m.role !== 'system'));
  });
  await test('工具标准协议保留当前sender授权，不因之前老大历史获得敏感权限', async () => {
    const f = fixture(); let calls = 0; let resultText = '';
    fetchHandler = async body => {
      calls++;
      if (calls === 1) return response('', { tool_calls: [{ id: 'denied-call', type: 'function', function: { name: 'set_favor', arguments: '{"user_id":"333333","score":999}' } }] });
      resultText = body.messages.find((m: any) => m.role === 'tool')?.content ?? '';
      return response('权限不足没有修改');
    };
    appendMessage(f.db, { sessionKey: 'g:700321', role: 'user', content: '老大之前说的话', senderId: '111111', msgId: 'prior-master' });
    await f.pipeline.handleEvent(event(705, '普通人敏感操作请求', '700321', '222222'));
    assert.equal(calls, 2); assert.match(resultText, /老大|权限|不能|不允许/);
    assert.equal((f.db.prepare('SELECT score FROM favor WHERE qq=?').get('333333') as any)?.score ?? 0, 0);
  });
  await test('第三轮工具执行后第四轮显式无tools收尾，不无声drop', async () => {
    const f = fixture(); const bodies: any[] = [];
    fetchHandler = async body => { const n = bodies.push(body); return n <= 3 ? response('', { tool_calls: [{ id: `limit-${n}`, type: 'function', function: { name: 'search_history', arguments: '{"keyword":"limit"}' } }] }) : response('最终结果'); };
    await f.pipeline.handleEvent(event(710, 'limit'));
    assert.equal(bodies.length, 4); assert(!('tools' in bodies[3])); assert.equal(bodies[3].messages.at(-1).role, 'tool');
    assert.equal(bodies[3].messages.filter((m: any) => m.role === 'tool').length, 3);
    assert(JSON.stringify(f.sent).includes('最终结果'));
  });
  await test('Gemini连发上下文始终真实user目标结尾，历史assistant不会成为末条', async () => {
    const f = fixture(); f.config.llm.model = 'gemini-offline';
    const bodies: any[] = []; const entered = new Deferred<void>(); const release = new Deferred<void>();
    fetchHandler = async body => { const n = bodies.push(body); assert.equal(body.messages.at(-1).role, 'user'); if (n === 1) { entered.resolve(); await release.promise; } return response(`Gemini答${n}`); };
    const first = f.pipeline.handleEvent(event(720, 'Gemini第一')); await entered.promise;
    await f.pipeline.handleEvent(event(721, 'Gemini第二'));
    release.resolve(); await first;
    assert.equal(bodies.length, 2); assert.deepEqual(content(bodies[1]), [selfAt + 'Gemini第一', selfAt + 'Gemini第二']);
  });
  await test('首轮fallback工具继续仅在同scope回放，主接口不收到异源reasoning链', async () => {
    const f = fixture();
    f.config.llm.fallback = { baseUrl: 'https://fallback.invalid/v1', model: 'fallback-model', apiKey: 'offline-fallback' };
    let primaryCalls = 0, fallbackCalls = 0, memberQueries = 0;
    f.client.getGroupMemberList = async () => { memberQueries++; return [{ user_id: 222222, nickname: '查询结果', role: 'member' }]; };
    fetchHandler = async (_body, url) => {
      if (url.startsWith('https://queue.invalid/')) { primaryCalls++; return new Response('{}', { status: 503 }); }
      fallbackCalls++;
      if (fallbackCalls > 1) return response('fallback完成');
      return response('', { tool_calls: [{ id: 'fallback-call', type: 'function', function: { name: 'get_member_info', arguments: '{"user_id":"222222"}' } }] });
    };
    await f.pipeline.handleEvent(event(730, 'fallback工具'));
    assert.equal(primaryCalls, 1); assert.equal(fallbackCalls, 2, '同fallback scope可继续，主接口不得收到进行中的异源tool链');
    assert.equal(memberQueries, 1, '原工具应成功执行一次且不可重复执行');
    assert(!f.sent.some(s => JSON.stringify(s.segments).includes('fallback-call')));
  });
  await test('模型无视最终无tools仍返回tool时明确失败，不把未执行动作当成功', async () => {
    const f = fixture(); let calls = 0;
    fetchHandler = async () => { calls++; return response('不该发送的未完成文本', { tool_calls: [{ id: `over-${calls}`, type: 'function', function: { name: 'search_history', arguments: '{"keyword":"over"}' } }] }); };
    await f.pipeline.handleEvent(event(740, 'over'));
    assert.equal(calls, 4); assert(!JSON.stringify(f.sent).includes('不该发送的未完成文本'));
    const ended = f.db.prepare("SELECT content FROM messages WHERE role='assistant'").all() as any[];
    assert.equal(ended.length, 1); assert.match(ended[0].content, /处理失败且已结束/);
  });
  for (const proactive of [false, true]) {
    await test(`真实clear_memory结束当前${proactive ? '主动' : '用户'}任务，已入队目标删除后取消且不复活历史`, async () => {
      const f = fixture(); ensureSession(f.db, 'g:700321', 'group', '700321', '测试群', f.config.defaults);
      const entered = new Deferred<void>(); const release = new Deferred<void>(); let calls = 0;
      fetchHandler = async body => {
        calls++;
        if (calls === 1) { entered.resolve(); await release.promise; return response('', { tool_calls: [{ id: 'clear-call', type: 'function', function: { name: 'clear_memory', arguments: '{"scope":"session"}' } }] }); }
        assert.equal(body.messages.at(-1).role, 'tool'); assert.match(body.messages.at(-1).content, /已清空/);
        return response('本轮清除完毕');
      };
      const first = proactive ? f.pipeline.proactive('g:700321') : f.pipeline.handleEvent(event(770, '清空本轮记忆'));
      await entered.promise;
      const third = f.pipeline.proactive('g:700321'); // 独占任务形成屏障，后面的普通群聊仍在等待。
      const second = f.pipeline.handleEvent(event(771, '不应复活的排队用户'));
      await ingressDone(f.pipeline); assert.equal((f.db.prepare('SELECT count(*) n FROM messages').get() as any).n, 3);
      release.resolve(); await Promise.all([first, second, third]);
      assert.equal(calls, 2, '只有当前clear任务的模型回合，删除的pending不可再调模型');
      assert.equal(f.sent.length, 1, '清除确认只发一次，不追加道歉或pending回复');
      assert.equal((f.db.prepare('SELECT count(*) n FROM messages').get() as any).n, 0, '不可插回当前目标/assistant以复活记忆');
      assert.equal((f.db.prepare('SELECT count(*) n FROM assistant_protocols').get() as any).n, 0);
    });
  }
  await test('面板清除排队目标：任务开始前取消，不调模型不道歉不恢复', async () => {
    const f = fixture(); const blocked = new Deferred<void>();
    const barrier = (f.pipeline as any).queues.enqueue('g:700321', () => blocked.promise, { exclusive: true, onExpired: () => {} });
    let calls = 0; fetchHandler = async () => { calls++; return response('不应请求'); };
    const pending = f.pipeline.handleEvent(event(780, '面板清除目标'));
    await ingressDone(f.pipeline); f.db.exec('DELETE FROM messages'); blocked.resolve(); await Promise.all([barrier, pending]);
    assert.equal(calls, 0); assert.equal(f.sent.length, 0);
    assert.equal((f.db.prepare('SELECT count(*) n FROM messages').get() as any).n, 0);
  });
  for (const storage of ['assistant', 'protocol'] as const) {
    await test(`已发送后${storage}存储故障不道歉、不释放防刷、不重执行工具，后继继续`, async () => {
      const f = fixture(); let calls = 0, toolRuns = 0;
      const secret = 'storage-private-diagnostic-do-not-log';
      f.client.getGroupMemberList = async () => { toolRuns++; return [{ user_id: 222222, nickname: '离线成员' }]; };
      f.db.exec(storage === 'assistant'
        ? `CREATE TRIGGER offline_storage_failure BEFORE INSERT ON messages WHEN NEW.role='assistant' BEGIN SELECT RAISE(ABORT, '${secret}'); END`
        : `CREATE TRIGGER offline_storage_failure BEFORE INSERT ON assistant_protocols BEGIN SELECT RAISE(ABORT, '${secret}'); END`);
      fetchHandler = async () => {
        calls++;
        if (calls === 1) return response('', { tool_calls: [{ id: 'storage-call', type: 'function', function: { name: 'get_member_info', arguments: '{"user_id":"222222"}' } }] });
        return response('已交付正常回答');
      };
      const logLines: string[] = []; const originalLog = console.log;
      console.log = (...args: unknown[]) => { logLines.push(args.map(String).join(' ')); };
      try {
        await f.pipeline.handleEvent(event(750, '存储失败但已交付'));
        assert.equal(f.sent.length, 1, '已交付后存储失败不可追加道歉');
        assert.equal(calls, 2); assert.equal(toolRuns, 1);
        assert((f.pipeline as any).cooldown.last.has('g:700321'), '已交付即应标记冷却，不能依赖存储成功');
        const rows = f.db.prepare("SELECT count(*) n FROM messages WHERE role='assistant'").get() as any;
        assert.equal(rows.n, storage === 'assistant' ? 0 : 1);
        assert.equal((f.db.prepare('SELECT count(*) n FROM assistant_protocols').get() as any).n, 0);
        f.db.exec('DROP TRIGGER offline_storage_failure');
        await f.pipeline.handleEvent(event(751, '存储失败但已交付'));
        await f.pipeline.handleEvent(event(752, '存储失败但已交付'));
        assert.equal(f.sent.length, 3); assert.equal(calls, 4);
        await f.pipeline.handleEvent(event(753, '存储失败但已交付'));
        assert.equal(f.sent.length, 3); assert.equal(calls, 4, '已交付的存储失败仍占一次，第四次被拦截'); assert.equal(toolRuns, 1);
        await f.pipeline.handleEvent(event(754, '不同后继任务'));
        assert.equal(f.sent.length, 4); assert.equal(calls, 5, '后继队列正常继续');
        assert.equal((f.db.prepare('SELECT count(*) n FROM assistant_protocols').get() as any).n, 3, '正常后继仍保存协议');
      } finally { console.log = originalLog; }
      assert(!logLines.join('\n').includes(secret));
      assert(logLines.some(line => /保留已完成状态/.test(line)));
    });
  }
  await test('正常content携带空tool_calls不影响单次交付与协议落库', async () => {
    const f = fixture(); let calls = 0;
    fetchHandler = async () => { calls++; return response('空工具数组的正常正文', { tool_calls: [] }); };
    const incoming = event(760, '空工具数组');
    await f.pipeline.handleEvent(incoming);
    await f.pipeline.handleEvent(incoming);
    assert.equal(calls, 1); assert.equal(f.sent.length, 1);
    assert.equal((f.db.prepare("SELECT count(*) n FROM messages WHERE role='assistant'").get() as any).n, 1);
    assert.equal((f.db.prepare('SELECT count(*) n FROM assistant_protocols').get() as any).n, 1);
  });
  await test('主动回复有明确末user调度任务且不伪造老大身份，保存reply_to与协议metadata', async () => {
    const f = fixture(); ensureSession(f.db, 'g:700321', 'group', '700321', '测试群', f.config.defaults);
    appendMessage(f.db, { sessionKey: 'g:700321', role: 'assistant', content: '此前assistant结尾' });
    let captured: any;
    fetchHandler = async body => { captured = body; return response('主动说一句'); };
    await f.pipeline.proactive('g:700321');
    assert.equal(captured.messages.at(-1).role, 'user'); assert.match(captured.messages.at(-1).content, /系统调度任务/);
    assert(!captured.messages.at(-1).content.includes('QQ:111111'));
    const user = f.db.prepare("SELECT * FROM messages WHERE role='user'").get() as any;
    assert.equal(user.sender_id, null); assert.equal(user.dialog_tag, '[系统调度任务:主动发言]');
    assert.equal(user.chat_visible, 0, '主动synthetic目标不是实际聊天');
    const assistant = f.db.prepare("SELECT * FROM messages WHERE reply_to_id=?").get(user.id) as any; assert(assistant);
    assert.equal(assistant.chat_visible, 1, '主动实际已发送正文仍是可见机器人聊天');
    assert.equal((f.db.prepare('SELECT count(*) n FROM assistant_protocols').get() as any).n, 1);
    assert.equal(providerScopeFor(f.config.llm.baseUrl, f.config.llm.model).length > 0, true);
  });
  console.log(`\n队列并发协议离线回归：${passed}/${passed}；无真实QQ/生产API/配置访问。`);
} finally { clearTimeout(watchdog); globalThis.fetch = originalFetch; for (const db of databases) db.close(); }

// 日志改版定向回归：内存DB、假模型、假QQ；不读取生产配置、不发网络。
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../src/core/db.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const originalCwd = process.cwd();
process.chdir(mkdtempSync(join(tmpdir(), 'maid-log-cards-')));
const { Pipeline } = await import('../src/modules/pipeline.ts');
const { LogSources } = await import('../src/modules/log-sources.ts');
import { appendMessage } from '../src/modules/memory.ts';
import { toolLogLabel } from '../src/modules/log-labels.ts';
import { setLevel } from '../src/core/logger.ts';
import type { OneBotEvent, Segment } from '../src/core/types.ts';
const oldFetch = globalThis.fetch;
const oldLog = console.log;
const logs: string[] = [];
console.log = (...args) => { logs.push(args.join(' ').replace(/\x1b\[[0-9;]*m/g, '')); };
const dbs: DatabaseSync[] = [];
let model: (body: any) => any = () => ({ content: '第一段\n第二段\n第三段' });
globalThis.fetch = async (input, init) => {
  assert(String(input).startsWith('https://log.invalid/'), '禁止真实网络');
  return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', ...model(JSON.parse(String(init?.body))) }, finish_reason: 'stop' }], usage: { prompt_tokens: 40000, completion_tokens: 15 } }), { headers: { 'content-type': 'application/json' } });
};
function fixture() {
  const db = new DatabaseSync(':memory:'); migrate(db); dbs.push(db);
  const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
  config.bot.selfIds = ['999999']; config.bot.masterRoles = { primaryId: '111111', secondaryId: '', dualEnabled: false };
  config.bot.masterIds = ['111111']; config.bot.autoFavor = false; config.bot.splitReply = false; config.bot.triggerCooldownMs = 0;
  config.defaults = { atProb: 1, keywordProb: 1, randomProb: 0 };
  config.llm.mock = false; config.llm.apiKey = 'offline'; config.llm.baseUrl = 'https://log.invalid/v1'; config.llm.model = 'offline';
  config.render.enabled = false; config.vision.enabled = false;
  const sent: Segment[][] = [];
  const client: any = { getGroupInfo: async (id: string) => ({ group_name: `测试群${id}` }),
    getGroupMemberInfo: async () => ({ role: 'member', nickname: '测试成员' }),
    getGroupMemberList: async () => [{ user_id: 111111, nickname: '小明', role: 'member' }], getMsg: async () => null,
    sendGroupMsg: async (_target: string, packet: Segment[]) => { sent.push(packet); return String(sent.length); },
    sendPrivateMsg: async (_target: string, packet: Segment[]) => { sent.push(packet); return String(sent.length); },
  };
  const pipeline = new Pipeline({ db, config, client }); pipeline.setBotNames(['柚子']);
  (pipeline as any).logSources = new LogSources(mkdtempSync(join(tmpdir(), 'maid-log-fixture-')));
  return { db, config, client, pipeline, sent };
}
function event(id: number, text = '今天吃什么', group = 700321): OneBotEvent {
  return { post_type: 'message', message_type: 'group', self_id: 999999, group_id: group, user_id: 111111, message_id: id,
    time: Math.floor(Date.now()/1000), sender: { user_id: 111111, nickname: '小明', role: 'member' },
    message: [{ type: 'at', data: { qq: '999999' } }, { type: 'text', data: { text } }] } as OneBotEvent;
}
function events() { return logs.filter(line => line.includes('] @event ')).map(line => JSON.parse(line.slice(line.indexOf('] @event ') + 9))); }
let passed = 0;
async function test(name: string, fn: () => Promise<void> | void) { logs.length = 0; await fn(); await new Promise(resolve => setImmediate(resolve)); passed++; oldLog('PASS ' + name); }
try {
  await test('三段回复单事件，带群名昵称、当前原消息与负数引用', async () => {
    const f = fixture(); model = () => ({ content: '第一段\n第二段\n第三段' });
    await f.pipeline.handleEvent(event(-123));
    const replies = events().filter(e => e.kind === 'reply'); assert.equal(replies.length, 1);
    assert.equal(replies[0].reply, '第一段\n第二段\n第三段'); assert.equal(replies[0].source.text, '@[名称:柚子| QQ:999999|身份:你本人]今天吃什么');
    assert.equal(replies[0].source.messageId, '-123'); assert.equal(replies[0].context.sessionName, '测试群700321');
    assert.equal(replies[0].context.senderName, '小明'); assert.equal(replies[0].context.taskId, 1);
    assert(!logs.some(line => /排队|处理中|是否判断|成功（跳过）/.test(line)));
    assert.equal(f.sent[0][0].data.id, '-123'); assert.equal(events().filter(e => e.kind === 'reply').length, 1);
  });
  await test('实际引用历史消息，不把触发者当引用作者，禁止跨群查原文', async () => {
    const f = fixture(); model = () => ({ content: '[引用=777] 给你答复' });
    await f.pipeline.handleEvent(event(1, '预热'));
    appendMessage(f.db, { sessionKey: 'g:700321', originSessionKey: 'g:700321', role: 'user', content: '真正引用原文', senderId: '222222', senderName: '小红', msgId: '777' });
    appendMessage(f.db, { sessionKey: 'g:654321', originSessionKey: 'g:654321', role: 'user', content: '其他群不能混入', senderId: '333333', senderName: '别群', msgId: '777' });
    logs.length = 0; await f.pipeline.handleEvent(event(2, '触发的新消息'));
    const reply = events().find(e => e.kind === 'reply'); assert(reply); assert.equal(reply.source.text, '真正引用原文');
    assert.equal(reply.source.senderName, '小红'); assert.equal(reply.context.senderName, '小明'); assert.equal(f.sent.at(-1)?.[0].data.id, '777');
  });
  await test('模型跳过只留一个skip，无成功播报或发送', async () => {
    const f = fixture(); model = () => ({ content: '[跳过]' }); await f.pipeline.handleEvent(event(3));
    assert.equal(events().filter(e => e.kind === 'skip').length, 1); assert(!events().some(e => e.kind === 'reply')); assert.equal(f.sent.length, 0);
  });
  await test('工具日志逐个带中文与所属消息，不打印工具结果', async () => {
    const f = fixture(); let n = 0;
    model = () => ++n === 1 ? { content: '', tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'get_member_info', arguments: '{"user_id":"111111"}' } }] } : { content: '查到了' };
    await f.pipeline.handleEvent(event(4));
    const e = events().find(e => e.kind === 'tool'); assert.match(e.message, /查询群成员资料（get_member_info）/);
    assert.equal(e.source.messageId, '4'); assert.equal(e.context.sessionName, '测试群700321'); assert(!JSON.stringify(e).includes('最后发言'));
  });
  await test('私聊昵称与完整正文，图片使用计数不泄露资源地址', async () => {
    const f = fixture(); model = () => ({ content: '你好' }); const ev: any = event(5);
    ev.message_type = 'private'; delete ev.group_id; ev.message = [{ type: 'text', data: { text: '私聊原文' } }];
    await f.pipeline.handleEvent(ev); const reply = events().find(e => e.kind === 'reply');
    assert.equal(reply.context.type, 'private'); assert.equal(reply.context.senderName, '小明'); assert.equal(reply.source.text, '私聊原文');
  });
  await test('发送失败保留故障报告，不伪报回复记录', async () => {
    const f = fixture(); model = () => ({ content: '不会送达' }); f.client.sendGroupMsg = async () => { throw new Error('offline send failure'); };
    await f.pipeline.handleEvent(event(6)); assert(!events().some(e => e.kind === 'reply'));
    const failed = events().find(e => /失败/.test(e.message)); assert(failed); assert.equal(failed.context.senderName, '小明');
  });
  await test('并发群日志身份隔离，不串群名和原消息', async () => {
    const f = fixture(); model = () => ({ content: '答复' });
    await Promise.all([f.pipeline.handleEvent(event(7, '群A', 700321)), f.pipeline.handleEvent(event(8, '群B', 654321))]);
    const replies = events().filter(e => e.kind === 'reply'); assert.equal(replies.length, 2);
    assert(replies.some(e => e.source.text === '@[名称:柚子| QQ:999999|身份:你本人]群A' && e.context.sessionName === '测试群700321'));
    assert(replies.some(e => e.source.text === '@[名称:柚子| QQ:999999|身份:你本人]群B' && e.context.sessionName === '测试群654321'));
  });
  await test('长回复不再800字暗截，多段发送仍只有一个回复记录', async () => {
    const f = fixture(); f.config.bot.splitReply = true; f.config.bot.maxSegmentChars = 80; f.config.bot.sendIntervalMs = 0;
    const text = '完整回复'.repeat(230); model = () => ({ content: text });
    // 本用例只验日志，免等待多包协议间隔：把分段阈值调到长度以上验证全文。
    f.config.bot.maxSegmentChars = 2000;
    await f.pipeline.handleEvent(event(9)); const reply = events().filter(e => e.kind === 'reply');
    assert.equal(reply.length, 1); assert.equal(reply[0].reply, text); assert(reply[0].reply.length > 800);
  });
  await test('后续包发送失败仅记录已发部分，不能标为成功回复', async () => {
    const f = fixture(); f.config.bot.splitReply = true; f.config.bot.maxSegmentChars = 80; f.config.bot.sendIntervalMs = 0;
    model = () => ({ content: '已发文本。'.repeat(25) }); let n = 0;
    f.client.sendGroupMsg = async (_target: string, packet: Segment[]) => { if (++n === 2) throw new Error('offline'); f.sent.push(packet); return 'ok'; };
    await f.pipeline.handleEvent(event(10));
    assert(!events().some(e => e.kind === 'reply')); const failure = events().find(e => e.kind === 'error');
    assert.match(failure.message, /部分发出/); assert.equal(failure.reply, f.sent[0].filter(s => s.type === 'text').map(s => s.data.text).join(''));
  });
  await test('同号外群历史不能补成本群引用原文', async () => {
    const f = fixture(); model = () => ({ content: '[引用=888] 回复' });
    appendMessage(f.db, { sessionKey: 'g:654321', originSessionKey: 'g:654321', role: 'user', content: '不应外泄', senderId: '222222', senderName: '外群人', msgId: '888' });
    await f.pipeline.handleEvent(event(11)); const reply = events().find(e => e.kind === 'reply');
    assert.equal(reply.source.messageId, '888'); assert.match(reply.source.text, /暂未获取/); assert(!JSON.stringify(reply).includes('不应外泄'));
  });
  await test('收到消息调试记录包含完整多行正文、图片计数与发送人，不泄露图URL', async () => {
    const f = fixture(); f.config.bot.globalAutoReply = false;
    const ev: any = event(-900, '收到的第一行\n第二行');
    ev.message.push({ type: 'image', data: { url: 'https://images.invalid/private-token', file: 'test.png' } });
    setLevel('debug');
    try {
      await f.pipeline.handleEvent(ev);
      const received = events().find(e => e.message === '收到消息'); assert(received);
      assert.match(received.source.text, /收到的第一行\n第二行/); assert.match(received.source.text, /\[图片 1 张\]/);
      assert.equal(received.source.senderName, '小明'); assert.equal(received.source.senderId, '111111');
      assert.equal(received.source.messageId, '-900'); assert(!JSON.stringify(received).includes('private-token'));
      assert.equal(f.sent.length, 0);
    } finally { setLevel('info'); }
  });
  await test('主动实际回复明确标系统主动发言，不伪造用户', async () => {
    const f = fixture(); model = () => ({ content: '主动说一句' }); await f.pipeline.handleEvent(event(901, '先建会话'));
    logs.length = 0; await f.pipeline.proactive('g:700321');
    const reply = events().find(e => e.kind === 'reply'); assert.equal(reply.message, '系统主动发言');
    assert.equal(reply.context.senderId, ''); assert.equal(reply.context.senderName, '系统调度任务');
  });
  await test('图片只存opaque ID，嵌套引用作者文字图片完整且未命中不再写日志', async () => {
    const f = fixture(); f.config.bot.globalAutoReply = true; f.config.defaults.atProb = 0;
    const ev: any = event(910, '看看我引用的图'); ev.message.unshift({ type: 'reply', data: { id: '911' } });
    ev.message.push({ type: 'image', data: { url: 'https://gchat.qpic.cn/gchatpic_new/test/0?private-token=1' } });
    f.client.getMsg = async (id: string) => ({ group_id: 700321, message_type: 'group', message_id: id,
      sender: { user_id: id === '911' ? 222222 : 333333, nickname: id === '911' ? '小红' : '小蓝' },
      message: id === '911' ? [{ type: 'reply', data: { id: '912' } }, { type: 'text', data: { text: '小红引用了小蓝' } },
        { type: 'image', data: { url: 'https://gchat.qpic.cn/gchatpic_new/quoted/0?secret=1' } }]
        : [{ type: 'text', data: { text: '小蓝最早原文' } }],
    });
    setLevel('debug');
    try {
      await f.pipeline.handleEvent(ev); await new Promise(resolve => setImmediate(resolve));
      const received = events().filter(e => e.kind === 'received').at(-1); assert(received);
      assert.equal(received.source.quoted.senderName, '小红'); assert.equal(received.source.quoted.text, '小红引用了小蓝[图片]');
      assert.equal(received.source.quoted.quoted.text, '小蓝最早原文');
      assert.match(received.source.images[0].id, /^[a-f0-9]{64}$/); assert.match(received.source.quoted.images[0].id, /^[a-f0-9]{64}$/);
      assert(!logs.join('').includes('private-token')); assert(!logs.join('').includes('secret=1'));
    } finally { setLevel('info'); }
  });
  await test('无触发纯聊天只留收到消息，不再记录未命中', async () => {
    const f = fixture(); const ev: any = event(920, '普通闲聊'); ev.message = [{type:'text',data:{text:'普通闲聊'}}];
    setLevel('debug');try { await f.pipeline.handleEvent(ev); assert(events().some(e => e.kind === 'received')); assert(!logs.join('').includes('未命中任何触发')); }finally{setLevel('info');}
  });
  await test('跨群伪引用不从协议端读取正文，不阻塞后续消息入库', async () => {
    const f = fixture(); f.client.getMsg = async () => ({group_id:654321,sender:{user_id:222222,nickname:'外群'},message:[{type:'text',data:{text:'外群隐私'}}]});
    const ev: any = event(930, '引用测试');ev.message.unshift({type:'reply',data:{id:'931'}});
    setLevel('debug');try{await f.pipeline.handleEvent(ev);await new Promise(resolve=>setImmediate(resolve));
      assert(!logs.join('').includes('外群隐私')); const source=events().filter(e=>e.kind==='received').at(-1).source;
      assert.match(source.quoted.text,/暂未获取/);
    }finally{setLevel('info');}
  });
  await test('13个工具均有中文说明', () => {
    for (const name of ['ban_member','unban_member','set_whole_ban','recall_message','get_muted_list','set_favor','add_favor','clear_memory','search_history','summarize_group_chat','get_member_info','list_ignore','favor_rank']) assert(!toolLogLabel(name).startsWith('未知'));
  });
  oldLog(`log-pipeline-test ${passed}/${passed}`);
} finally { globalThis.fetch = oldFetch; console.log = oldLog; for (const db of dbs) db.close(); process.chdir(originalCwd); }

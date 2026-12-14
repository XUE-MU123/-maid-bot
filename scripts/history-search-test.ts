// 历史范围权限定向回归：只用内存SQLite、假API，不读真实配置/DB，不发QQ。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { migrate } from '../src/core/db.ts';
import { searchHistory } from '../src/modules/memory.ts';
import { HistoryAccessError, resolveHistoryScope, resolveHistorySnapshot, selectHistoryRows, validateHistoryAnchor } from '../src/modules/history-access.ts';
import { runTool, toolDefsFor } from '../src/modules/tools.ts';
import { Pipeline } from '../src/modules/pipeline.ts';
import { ensureSession } from '../src/modules/session.ts';

const db = new DatabaseSync(':memory:'); migrate(db);
const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
config.bot.masterRoles = { primaryId: '951001', secondaryId: '951002', dualEnabled: true };
config.llm.mock = false; config.llm.apiKey = 'synthetic';
config.llm.baseUrl = 'https://history-test.invalid/v1'; config.llm.model = 'offline-history';
config.llm.fallback = { baseUrl: '', apiKey: '', model: '' };
const session = ensureSession(db, 'g:952001', 'group', '952001', '合成群', config.defaults);
const anchorTime = Date.UTC(2026, 10, 7, 16, 30, 0, 789); // 北京今天刚过半小时，也禁止普通人 today。
const HOUR = 3600000;
const insert = db.prepare(`INSERT INTO messages(session_key,origin_session_key,role,content,sender_id,sender_name,msg_id,chat_visible,created_at)
  VALUES(?,?,?,?,?,?,?,?,?)`);
function put(content: string, at: number, extra: { origin?: string | null; bucket?: string; sender?: string; msgid?: string; role?: string; visible?: number } = {}): number {
  return Number(insert.run(extra.bucket ?? session.key, extra.origin === undefined ? session.key : extra.origin,
    extra.role ?? 'user', content, extra.sender ?? '951003', '合成群友', extra.msgid ?? '', extra.visible ?? 1, at).lastInsertRowid);
}
for (let i = 1; i <= 520; i++) put(`needle-old-${i}`, anchorTime - 2 * HOUR - 520 + i);
put('old-only 100% _ literal', anchorTime - 2 * HOUR);
for (let i = 1; i <= 149; i++) put(`needle-new-${i}`, anchorTime - HOUR + i);
const long = 'needle 完整正文\n  保留换行空格\t' + '长文本'.repeat(300) + ' END_OF_LONG';
put(long, anchorTime - 1);
put('needle INTERNAL', anchorTime - 1, { visible: 0, role: 'assistant' });
put('needle SYSTEM', anchorTime - 1, { role: 'system' });
put('needle OTHER_GROUP', anchorTime - 1, { origin: 'g:other', bucket: 'g:other' });
put('needle UNKNOWN_SHARED', anchorTime - 1, { origin: null, bucket: 'shared' });
put('needle FUTURE_TIME', anchorTime + 1); // id在anchor之前也不能读未来毫秒。
const anchorId = put('搜索needle', anchorTime, { sender: '951003', msgid: 'request-1' });
put('needle LATER_ID', anchorTime - 1); // 时间回拨也不能越过请求id。
const msg = { sessionKey: session.key, sessionName: session.name, type: 'group', targetId: session.targetId,
  senderId: '951003', senderName: '合成群友', senderRole: 'member',
  time: Math.floor(anchorTime / 1000), messageId: 'request-1', text: '搜索needle', images: [] } as any;
const ctx = { config, db, session, msg, summaryAnchorId: anchorId, isMaster: false, botRole: 'member', client: {} as any, note: () => {} };
const query = (args: any = {}, keyword?: string, context = ctx) => selectHistoryRows(context, args, { defaultCount: 500, keyword });
const originalFetch = globalThis.fetch;
try {
  for (const sender of ['951001', '951002', '951003']) {
    const roleCtx = { ...ctx, msg: { ...msg, senderId: sender } };
    const primary = sender === '951001';
    assert.equal(resolveHistoryScope(roleCtx, {}, 500).count, primary ? 500 : 100);
    assert.equal(resolveHistoryScope(roleCtx, {}, 200).count, primary ? 200 : 100);
    const schema = toolDefsFor(roleCtx);
    for (const name of ['search_history', 'summarize_group_chat']) {
      const def = schema.find(t => t.name === name)!;
      const props = (def.parameters as any).properties;
      assert.equal(props.count.maximum, primary ? undefined : 100);
      assert.equal(props.last_hours.maximum, primary ? undefined : 1);
      assert.equal(Object.hasOwn(props, 'period'), primary);
      assert.ok(!Object.hasOwn(props, 'limit'));
      if (name === 'search_history') assert.deepEqual((def.parameters as any).required, ['keyword']);
    }
  }
  // 所有非primary身份与伪授权字段都不能提权；拒绝必须发生在查库前。
  for (const senderRole of ['member', 'admin', 'owner']) for (const senderId of ['951002', '951003']) {
    const guarded = { ...ctx, db: { prepare() { throw new Error('不应查库'); } } as any, isMaster: true,
      msg: { ...msg, senderId, senderRole } };
    for (const args of [{ count: 101 }, { last_hours: 1.000001 }, { period: 'today' }, { period: 'yesterday' }]) {
      assert.throws(() => selectHistoryRows(guarded, args, { defaultCount: 500 }),
        (err: unknown) => err instanceof HistoryAccessError && /只有老大/.test(err.message));
    }
  }
  const unowned = structuredClone(config); unowned.bot.masterRoles = { primaryId: '', secondaryId: '', dualEnabled: false };
  unowned.bot.masterIds = ['951003'];
  assert.throws(() => resolveHistoryScope({ ...ctx, config: unowned }, { count: 101 }, 500), /只有老大/);
  const primaryCtx = { ...ctx, msg: { ...msg, senderId: '951001' } };
  assert.equal(resolveHistoryScope(primaryCtx, { count: 501 }, 500).count, 501);
  assert.equal(resolveHistoryScope(primaryCtx, { last_hours: 24 }, 500).last_hours, 24);
  assert.equal(resolveHistoryScope(primaryCtx, { period: 'yesterday' }, 500).mode, 'yesterday');
  for (const bad of [{ count: 0 }, { count: 1.5 }, { count: '100' }, { count: null }, { last_hours: Infinity },
    { last_hours: '1' }, { last_hours: -1 }, { period: 'week' }, { count: 1, last_hours: 1 }, { count: 1, period: 'today' }]) {
    assert.throws(() => resolveHistoryScope(primaryCtx, bad, 500));
  }
  assert.equal(query().rows.length, 100);
  assert.equal(query({ count: 100 }).rows[0].content, 'needle-new-51');
  assert.equal(query({ last_hours: 1 }).rows.length, 150, '1小时允许超过100条');
  assert.equal(query({ last_hours: 0.000001 }).rows.length, 1);
  assert.equal(query({ count: 100 }, 'old-only').rows.length, 0, '不可先keyword再limit翻出旧消息');
  assert.equal(query({ last_hours: 1 }, 'old-only').rows.length, 0);
  assert.equal(query({}, '%').rows.length, 0, '关键词不是LIKE通配符');
  assert.equal(query({}, 'end_of_long').rows[0].content, long);
  for (const args of [{}, { last_hours: 1 }]) assert.ok(query(args).rows.every(r => !/OTHER_GROUP|UNKNOWN_SHARED|FUTURE_TIME|LATER_ID|INTERNAL|SYSTEM/.test(r.content)));
  assert.equal(resolveHistorySnapshot(ctx).anchorTime, anchorTime, '真实anchor保留毫秒');
  assert.ok(validateHistoryAnchor(ctx, anchorId));
  for (const patch of [{ msg: { ...msg, messageId: 'wrong' } }, { msg: { ...msg, senderId: '951001' } },
    { summaryAnchorId: 999999 }, { summaryAnchorId: -1 }, { session: { ...session, memoryShared: true } },
    { session: { ...session, key: 'g:wrong' } }]) {
    assert.throws(() => query({}, undefined, { ...ctx, ...patch }),
      (err: unknown) => err instanceof Error && !(err instanceof HistoryAccessError) && /请求目标/.test(err.message));
  }
  // 缺anchor按msg.time+安全max；后续插入也受时间约束。
  const fallback = { ...ctx, summaryAnchorId: undefined, msg: { ...msg, messageId: 'missing', time: (anchorTime - 1) / 1000 } };
  const snap = resolveHistorySnapshot(fallback);
  assert.equal(snap.anchorFound, false); assert.equal(snap.anchorTime, anchorTime - 1);
  assert.ok(query({}, undefined, fallback).rows.every(r => r.created_at <= anchorTime - 1));
  // 稀疏群：100条可以跨1小时；共享桶只能读取确定属于当前群的消息。
  const sparse = ensureSession(db, 'g:sparse', 'group', 'sparse', '稀疏群', config.defaults);
  sparse.memoryShared = true;
  for (let i = 0; i < 100; i++) put(`sparse-${i}`, anchorTime - 3 * HOUR + i, { bucket: 'shared', origin: sparse.key });
  put('sparse-other', anchorTime - 1, { bucket: 'shared', origin: 'g:other' });
  const sparseAnchor = put('request', anchorTime, { bucket: 'shared', origin: sparse.key, msgid: 'sparse-request' });
  const sparseCtx = { ...ctx, session: sparse, summaryAnchorId: sparseAnchor, msg: { ...msg, messageId: 'sparse-request' } };
  assert.equal(query({ count: 100 }, undefined, sparseCtx).rows.length, 100, 'count OR小时，不叠加时限');
  assert.equal(query({ last_hours: 1 }, undefined, sparseCtx).rows.length, 0);
  assert.ok(query({ count: 100 }, 'sparse', sparseCtx).rows.every(r => r.origin_session_key === sparse.key));
  // 时间闭/开边界：hours包含起点及anchor同毫秒前序，昨天不包含今天零点。
  const edge = ensureSession(db, 'g:edges', 'group', 'edges', '边界群', config.defaults);
  const midnight = Date.UTC(2026, 10, 7, 16);
  for (const [content, at] of [
    ['hours-before', anchorTime - HOUR - 1], ['hours-exact', anchorTime - HOUR],
    ['yesterday-start', midnight - 24 * HOUR], ['yesterday-last', midnight - 1],
    ['today-start', midnight], ['anchor-same-ms', anchorTime], ['anchor-after', anchorTime + 1],
  ] as const) put(content, at, { origin: edge.key, bucket: edge.key });
  const edgeAnchor = put('edge request', anchorTime, { origin: edge.key, bucket: edge.key, sender: '951001', msgid: 'edge-request' });
  const edgeCtx = { ...primaryCtx, session: edge, summaryAnchorId: edgeAnchor, msg: { ...primaryCtx.msg, messageId: 'edge-request' } };
  const hourBodies = query({ last_hours: 1 }, undefined, edgeCtx).rows.map(r => r.content);
  assert.ok(hourBodies.includes('hours-exact')); assert.ok(hourBodies.includes('anchor-same-ms'));
  assert.ok(!hourBodies.includes('hours-before')); assert.ok(!hourBodies.includes('anchor-after'));
  assert.deepEqual(query({ period: 'yesterday' }, undefined, edgeCtx).rows.map(r => r.content),
    ['hours-before', 'hours-exact', 'yesterday-start', 'yesterday-last']);
  assert.deepEqual(query({ period: 'today' }, undefined, edgeCtx).rows.map(r => r.content), ['today-start', 'anchor-same-ms']);
  const primaryAnchor = put('primary request', anchorTime, { sender: '951001', msgid: 'primary-request' });
  const primaryQueryCtx = { ...primaryCtx, summaryAnchorId: primaryAnchor, msg: { ...primaryCtx.msg, messageId: 'primary-request' } };
  assert.equal(query({}, undefined, primaryQueryCtx).rows.length, 500);
  for (const limit of [undefined, 1, 20, 9999, -1]) {
    const result = await runTool(ctx, { id: 'test', name: 'search_history', args: { keyword: 'needle', limit } });
    assert.equal(result.ok, true); assert.match(result.content, /^找到 100 条/);
    assert.ok(result.content.includes(long)); assert.ok(!result.content.includes('OTHER_GROUP'));
  }
  for (const args of [{ count: 101 }, { last_hours: 24 }, { period: 'today' }]) {
    assert.equal((await runTool(ctx, { id: 'deny', name: 'search_history', args: { keyword: 'needle', ...args } })).ok, false);
  }
  assert.equal((await runTool(ctx, { id: 'blank', name: 'search_history', args: {} })).ok, false);
  assert.match((await runTool(ctx, { id: 'none', name: 'search_history', args: { keyword: '不存在' } })).content, /没找到/);
  assert.equal(searchHistory(db, 'needle', 2).length, 2, '面板独立limit不变');
  const expected = (await runTool(ctx, { id: 'expected', name: 'search_history', args: { keyword: 'needle' } })).content;
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), 'https://history-test.invalid/v1/chat/completions');
    const body = JSON.parse(String(init?.body)); calls++;
    if (calls === 1) return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'history-call', type: 'function', function: { name: 'search_history', arguments: '{"keyword":"needle","limit":99999}' } }] } }], usage: { prompt_tokens: 40000, completion_tokens: 20 } }));
    assert.equal(calls, 2);
    const tool = body.messages.find((m: any) => m.role === 'tool');
    assert.equal(tool.content, expected, '完整工具结果原样进入下一轮模型');
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '查询完成' } }], usage: { prompt_tokens: 40000, completion_tokens: 5 } }));
  };
  const pipeline = new Pipeline({ config, db, client: {} as any });
  assert.equal(await (pipeline as any).runModel(ctx, [{ role: 'system', content: '离线验证' }, { role: 'user', content: '搜索needle' }]), '查询完成');
  assert.equal(calls, 2);
  console.log('PASS: primary/secondary/member/admin/owner/unowned/伪isMaster；默认500/200/100、OR边界、越权查库前拒绝、先scope后关键词、共享隔离、毫秒anchor、完整工具续轮；全离线。');
} finally { globalThis.fetch = originalFetch; db.close(); }

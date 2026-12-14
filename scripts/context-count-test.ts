// 定向离线上下文计数回归：仅内存SQLite，不读生产配置/DB、不联网。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { FAILED_TASK_NOTE, SKIPPED_TASK_NOTE, migrate } from '../src/core/db.ts';
import type { Session, LLMMessage } from '../src/core/types.ts';
import { appendMessage, buildContext, chatVisibleSql, isChatMessage, recentChatMessages, recentMessages, saveAssistantProtocol } from '../src/modules/memory.ts';

let passed = 0;
const group = { key: 'g:one', memoryShared: false } as Session;
const privateSession = { key: 'p:one', memoryShared: false } as Session;
function fixture() { const db = new DatabaseSync(':memory:'); migrate(db); return db; }
function test(name: string, fn: () => void) { fn(); passed++; console.log(`PASS ${name}`); }
function add(db: DatabaseSync, content: string, role: 'user' | 'assistant' | 'system' = 'user', extra: Record<string, unknown> = {}) {
  return appendMessage(db, { sessionKey: group.key, role, content, ...extra });
}
function texts(messages: LLMMessage[]) { return messages.filter(m => m.role !== 'system').map(m => m.role === 'user' ? m.content.match(/消息内容:\[([^]*)\]$/)?.[1] : m.content); }
function ctx(db: DatabaseSync, targetId: number, limit: number, extra = {}) { return buildContext(db, group, { targetId, limit, ...extra }); }

test('SQL先过滤再limit，系统/跳过/失败/主动任务不挤占N，真实失败user保留', () => {
  const db = fixture(); add(db, 'older'); const failed = add(db, '真实失败请求');
  add(db, FAILED_TASK_NOTE, 'assistant', { replyToId: failed, chatVisible: false });
  for (let i = 0; i < 30; i++) {
    add(db, '普通内部system', 'system');
    add(db, SKIPPED_TASK_NOTE, 'assistant', { chatVisible: false });
    add(db, '内部主动任务', 'user', { chatVisible: false });
  }
  const target = add(db, '本次目标');
  const out = ctx(db, target, 3, { maxTokens: 0 });
  assert.deepEqual(texts(out), ['older', '真实失败请求', '本次目标']);
  assert.equal(out.filter(m => m.role === 'system').length, 1);
  assert.match(out[0].content, /任务结束安全状态/);
  assert(!out.some(m => m.role === 'assistant'));
  assert.equal(recentMessages(db, group, 5).length, 5, '面板仍为原始行语义');
  assert.deepEqual(recentChatMessages(db, group, 3).map(m => m.content), ['older', '真实失败请求', '本次目标']);
  assert.equal((db.prepare(`SELECT count(*) n FROM messages WHERE ${chatVisibleSql(db)}`).get() as any).n, 3);
  db.close();
});

test('失败安全状态仅绑定当前聊天窗口，N=1当前目标不被迟到旧assistant挤掉', () => {
  const db = fixture(); const old = add(db, '窗外失败');
  add(db, FAILED_TASK_NOTE, 'assistant', { replyToId: old, chatVisible: false });
  const failed = add(db, '窗内失败');
  add(db, FAILED_TASK_NOTE, 'assistant', { replyToId: failed, chatVisible: false });
  const target = add(db, '当前目标');
  add(db, '迟到的旧assistant', 'assistant', { replyToId: old });
  const out = ctx(db, target, 2);
  assert.deepEqual(texts(out), ['窗内失败', '当前目标']);
  assert.match(out[0].content, new RegExp(`sourceId=${failed} 的请求`));
  assert(!out[0].content.includes(`sourceId=${old},`));
  const single = ctx(db, target, 1);
  assert.deepEqual(texts(single), ['当前目标']);
  assert.equal(single.length, 1); assert.equal(single.at(-1)?.sourceId, target);
  db.close();
});

test('真实user正文恰是内部marker仍完整保留，显式已发送assistant覆盖自动识别', () => {
  const db = fixture(); add(db, FAILED_TASK_NOTE); add(db, SKIPPED_TASK_NOTE);
  add(db, SKIPPED_TASK_NOTE, 'assistant', { chatVisible: true });
  const target = add(db, '现在');
  assert.deepEqual(texts(ctx(db, target, 4)), [FAILED_TASK_NOTE, SKIPPED_TASK_NOTE, SKIPPED_TASK_NOTE, '现在']);
  assert(isChatMessage({ role: 'user', content: FAILED_TASK_NOTE } as any));
  assert(!isChatMessage({ role: 'system', chat_visible: 1 }));
  assert(!isChatMessage({ role: 'assistant', content: 'internal', chat_visible: 0 }));
  db.close();
});

test('synthetic target末尾追加不占N，不包含未来user/当前或未来assistant', () => {
  const db = fixture(); const first = add(db, 'u1'); add(db, 'a1', 'assistant', { replyToId: first });
  const target = add(db, '主动调度', 'user', { chatVisible: false });
  const future = add(db, '未来用户'); add(db, '未来回复', 'assistant', { replyToId: future });
  add(db, '当前目标回复不可回灌', 'assistant', { replyToId: target });
  assert.deepEqual(texts(ctx(db, target, 2)), ['u1', 'a1', '主动调度']);
  assert.equal(ctx(db, target, 2).at(-1)?.sourceId, target);
  assert.deepEqual(texts(ctx(db, target, 0)), ['主动调度']);
  db.close();
});

test('聊天N条足量且长正文/零负NaN旧预算不裁token；未给maxTokens也支持', () => {
  const db = fixture(); const long = '完整正文'.repeat(50_000);
  add(db, long); add(db, long, 'assistant'); const target = add(db, '目标');
  for (const maxTokens of [0, -10, NaN, 1, 500]) {
    assert.deepEqual(texts(ctx(db, target, 3, { maxTokens })), [long, long, '目标']);
  }
  assert.deepEqual(texts(ctx(db, target, 2)), [long, '目标']);
  assert.deepEqual(texts(buildContext(db, group, { limit: 3 })), [long, long, '目标']);
  db.close();
});

test('reasoning/tool完整协议只占一个assistant聊天，scope强隔离且无预算裁剪', () => {
  const db = fixture(); const u = add(db, '旧user'); const a = add(db, '可见回复', 'assistant', { replyToId: u });
  const target = add(db, '目标'); const reasoning = '完整推理'.repeat(30_000); const args = JSON.stringify({ data: '完整参数'.repeat(20_000) });
  const protocol: LLMMessage[] = [
    { role: 'assistant', content: '', reasoning_content: reasoning, tool_calls: [{ id: 'call', type: 'function', function: { name: 'offline', arguments: args } }] },
    { role: 'tool', content: '完整工具结果'.repeat(20_000), tool_call_id: 'call' },
    { role: 'assistant', content: '协议最终回复', reasoning_content: '最终推理' },
  ];
  saveAssistantProtocol(db, a, 'scope', protocol);
  const out = ctx(db, target, 2, { providerScope: 'scope', maxTokens: 0 });
  assert.deepEqual(out.map(m => m.role), ['assistant', 'tool', 'assistant', 'user']);
  assert.equal(out[0].reasoning_content, reasoning); assert.equal(out[0].tool_calls?.[0].function.arguments, args);
  assert.equal(out[1].content, protocol[1].content); assert(out.slice(0, 3).every(m => m.sourceId === a));
  assert.deepEqual(texts(ctx(db, target, 2, { providerScope: 'other' })), ['可见回复', '目标']);
  assert.deepEqual(texts(ctx(db, target, 2)), ['可见回复', '目标']);
  db.close();
});

test('群私隔离、已删目标拒绝且孤儿/跨session/未来assistant不可进入上下文', () => {
  const db = fixture(); const gone = add(db, '已删'); const orphan = add(db, '孤儿回复', 'assistant', { replyToId: gone });
  db.prepare('DELETE FROM messages WHERE id=?').run(gone);
  const elsewhere = appendMessage(db, { sessionKey: privateSession.key, role: 'user', content: '私聊' });
  const forged = add(db, '非法跨会话回复', 'assistant'); db.prepare('UPDATE messages SET reply_to_id=? WHERE id=?').run(elsewhere, forged);
  const target = add(db, '群当前'); const future = add(db, '群未来'); add(db, '未来a', 'assistant', { replyToId: future });
  assert.deepEqual(texts(ctx(db, target, 99)), ['群当前']);
  assert.throws(() => ctx(db, gone, 10), /目标/); assert.throws(() => ctx(db, elsewhere, 10), /目标/);
  assert(!ctx(db, target, 99).some(m => m.sourceId === orphan));
  assert.deepEqual(recentChatMessages(db, privateSession, 99).map(m => m.content), ['私聊']);
  db.close();
});

test('shared总结严格按origin隔离群/私聊，历史未知shared绝不混读', () => {
  const db = fixture(); const shared = { ...group, memoryShared: true };
  appendMessage(db, { sessionKey: 'shared', role: 'user', content: '归属未知旧消息' });
  const u = appendMessage(db, { sessionKey: 'shared', originSessionKey: group.key, role: 'user', content: '本群' });
  appendMessage(db, { sessionKey: 'shared', role: 'assistant', content: '本群回复', replyToId: u });
  appendMessage(db, { sessionKey: 'shared', originSessionKey: 'g:two', role: 'user', content: '他群' });
  appendMessage(db, { sessionKey: 'shared', originSessionKey: privateSession.key, role: 'user', content: '私聊' });
  assert.deepEqual(recentChatMessages(db, shared, 99).map(m => m.content), ['本群', '本群回复']);
  assert.deepEqual(recentChatMessages(db, { ...privateSession, memoryShared: true }, 99).map(m => m.content), ['私聊']);
  assert.equal((db.prepare('SELECT origin_session_key FROM messages WHERE reply_to_id=?').get(u) as any).origin_session_key, group.key);
  db.close();
});

test('历史迁移精确标记内部行，不删除user原文，shared来源未知且重复迁移不覆盖显式值', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT,session_key TEXT,role TEXT,content TEXT,sender_id TEXT,sender_name TEXT,msg_id TEXT,sender_role TEXT,sender_title TEXT,dialog_tag TEXT,created_at INTEGER);`);
  const insert = db.prepare('INSERT INTO messages(session_key,role,content,sender_id,sender_name,msg_id,dialog_tag,created_at) VALUES(?,?,?,?,?,?,?,1)');
  insert.run(group.key, 'user', FAILED_TASK_NOTE, null, null, null, null);
  insert.run(group.key, 'assistant', FAILED_TASK_NOTE, null, null, null, null);
  insert.run(group.key, 'assistant', SKIPPED_TASK_NOTE, null, null, null, null);
  insert.run(group.key, 'assistant', '正常历史回复', null, null, null, null);
  insert.run(group.key, 'system', '内部', null, null, null, null);
  insert.run('shared', 'user', '主动调度', null, '系统调度任务', null, '[系统调度任务:主动发言]');
  insert.run('shared', 'user', '未知归属聊天', '123', null, '123', null);
  migrate(db);
  const rows = db.prepare('SELECT * FROM messages ORDER BY id').all() as any[];
  assert.deepEqual(rows.map(r => r.chat_visible), [1, 0, 0, 1, 0, 0, 1]);
  assert.equal(rows[0].content, FAILED_TASK_NOTE); assert.equal(rows[0].origin_session_key, group.key);
  assert.equal(rows[6].origin_session_key, null);
  db.prepare('UPDATE messages SET chat_visible=1 WHERE id=2').run(); migrate(db);
  assert.equal((db.prepare('SELECT chat_visible FROM messages WHERE id=2').get() as any).chat_visible, 1);
  db.close();
});
console.log(`\n上下文真实聊天计数离线回归：${passed}/${passed}；无真实DB/配置/网络访问。`);

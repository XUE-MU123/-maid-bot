// 纯离线记忆/私有协议回归：仅内存 SQLite，无真实配置、网络、生产 DB。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../src/core/db.ts';
import type { LLMMessage, Session } from '../src/core/types.ts';
import { appendMessage, buildContext, clearMemory, pruneMessages, recentMessages, saveAssistantProtocol } from '../src/modules/memory.ts';

const session = { key: 'g:test', memoryShared: false } as Session;
const scope = 'offline-scope-a';
const otherScope = 'offline-scope-b';
let passed = 0;
function test(name: string, run: () => void) { run(); passed++; console.log(`PASS ${name}`); }
function fixture(foreignKeys = false) {
  const db = new DatabaseSync(':memory:');
  db.exec(`PRAGMA foreign_keys=${foreignKeys ? 'ON' : 'OFF'}`);
  migrate(db);
  return db;
}
function user(db: DatabaseSync, content: string, key = session.key) { return appendMessage(db, { sessionKey: key, role: 'user', content }); }
function assistant(db: DatabaseSync, content: string, replyToId?: number) { return appendMessage(db, { sessionKey: session.key, role: 'assistant', content, ...(replyToId !== undefined ? { replyToId } : {}) }); }
function context(db: DatabaseSync, targetId: number, extra = {}) { return buildContext(db, session, { limit: 300, maxTokens: 100000, targetId, ...extra }); }
function plain(messages: LLMMessage[]) { return messages.map(m => m.role === 'user' ? m.content.match(/消息内容:\[([^]*)\]$/)?.[1] : m.content); }
function protocol(): LLMMessage[] {
  return [
    { role: 'assistant', content: '', reasoning_content: 'private reasoning 原文', providerScope: scope, tool_calls: [
      { id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{"raw": "spacing kept"}' } },
      { id: 'call-2', type: 'function', function: { name: 'lookup', arguments: '{}' } },
    ] },
    { role: 'tool', content: 'one', tool_call_id: 'call-1', providerScope: scope },
    { role: 'tool', content: 'two', tool_call_id: 'call-2', providerScope: scope },
    { role: 'assistant', content: 'raw final', reasoning_content: 'final private reasoning', providerScope: scope },
  ];
}

test('迁移旧库不改聊天、分数，索引/协议表可重复迁移', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT,session_key TEXT NOT NULL,role TEXT NOT NULL,content TEXT NOT NULL,sender_id TEXT,sender_name TEXT,msg_id TEXT,created_at INTEGER NOT NULL);
    INSERT INTO messages(session_key,role,content,created_at) VALUES('g:test','user','keep-chat',1);
    CREATE TABLE favor(qq TEXT PRIMARY KEY,score INTEGER,daily_gain INTEGER,day TEXT,updated_at INTEGER);
    INSERT INTO favor VALUES('123',88,0,'',1);`);
  migrate(db); migrate(db);
  assert.equal((db.prepare('SELECT content FROM messages').get() as any).content, 'keep-chat');
  assert.equal((db.prepare('SELECT score FROM favor').get() as any).score, 88);
  assert.equal((db.prepare('SELECT reply_to_id FROM messages').get() as any).reply_to_id, null);
  assert(db.prepare("SELECT 1 FROM sqlite_master WHERE name='idx_msg_reply_to'").get());
  assert(db.prepare("SELECT 1 FROM sqlite_master WHERE name='assistant_protocols'").get()); db.close();
});
test('旧手工messages无新列：append返回id和无目标deepEqual保持兼容', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT,session_key TEXT,role TEXT,content TEXT,sender_id TEXT,sender_name TEXT,msg_id TEXT,sender_role TEXT,sender_title TEXT,dialog_tag TEXT,created_at INTEGER);`);
  assert.equal(assistant(db, 'legacy visible'), 1);
  assert.deepEqual(buildContext(db, session, { limit: 10, maxTokens: 1000 }), [{ role: 'assistant', content: 'legacy visible' }]);
  const id = user(db, 'legacy user');
  assert.equal(context(db, id).at(-1)?.sourceId, id);
  assert.equal(recentMessages(db, session, 10)[0].replyToId, undefined);
  clearMemory(db); db.close();
});
test('并发入库user1/2/3：较晚assistant正确回插且永不包含未来目标回复', () => {
  const db = fixture(); const u1 = user(db, 'u1'); const u2 = user(db, 'u2'); const u3 = user(db, 'u3');
  const a1 = assistant(db, 'a1', u1); assistant(db, 'future a3', u3);
  assert.deepEqual(plain(context(db, u2)), ['u1', 'a1', 'u2']);
  assert.deepEqual(context(db, u2).map(m => m.sourceId), [u1, a1, u2]);
  const a2 = assistant(db, 'a2', u2);
  assert.deepEqual(plain(context(db, u3)), ['u1', 'a1', 'u2', 'a2', 'u3']);
  assert.equal(recentMessages(db, session, 1)[0].replyToId, u2);
  assert(context(db, u3).some(m => m.sourceId === a2)); db.close();
});
test('目标严格校验effectiveKey/user/id，不按sender猜；共享仅保留目标前user', () => {
  const db = fixture(); const u = user(db, 'target'); const a = assistant(db, 'old', u); const elsewhere = user(db, 'elsewhere', 'g:other');
  for (const id of [0, -1, 1.5, NaN, 99999, a, elsewhere]) assert.throws(() => context(db, id), /目标/);
  const shared = { ...session, memoryShared: true }; const old = user(db, 'shared old', 'shared'); const target = user(db, 'shared target', 'shared'); user(db, 'shared later', 'shared');
  assert.deepEqual(plain(buildContext(db, shared, { limit: 10, maxTokens: 100000, targetId: target })), ['shared old', 'shared target']);
  assert.throws(() => buildContext(db, shared, { limit: 10, maxTokens: 10000, targetId: u }), /目标/);
  assert(old < target); assert.throws(() => assistant(db, 'bad link', elsewhere), /目标/); db.close();
});
test('旧assistant顺序保留、system不混聊天，目标总在最后且兼容无效limit', () => {
  const db = fixture(); user(db, 'prior'); assistant(db, 'legacy');
  appendMessage(db, { sessionKey: session.key, role: 'system', content: '主人绑定旧人。\n保留一般要求。' });
  const target = user(db, 'target'); assistant(db, 'later legacy'); user(db, 'future');
  const all = context(db, target); assert.deepEqual(plain(all), ['prior', 'legacy', 'target']);
  assert.equal(all.at(-1)?.sourceId, target);
  for (const limit of [0, -1, NaN, 1]) assert.deepEqual(plain(context(db, target, { maxTokens: 0, limit })), ['target']); db.close();
});
test('同scope复原原始reasoning/tool链，异scope/未指定scope只有可见正文', () => {
  const db = fixture(); const u = user(db, 'u1'); const a = assistant(db, 'visible final', u); const target = user(db, 'u2');
  const original = protocol(); saveAssistantProtocol(db, a, scope, original);
  const same = context(db, target, { providerScope: scope });
  assert.deepEqual(same.slice(1, -1), original.map(m => ({ ...m, sourceId: a })));
  assert.deepEqual(plain(context(db, target, { providerScope: otherScope })), ['u1', 'visible final', 'u2']);
  assert(!JSON.stringify(context(db, target)).includes('private reasoning'));
  assert(!JSON.stringify(db.prepare('SELECT * FROM messages').all()).includes('private reasoning'));
  assert(!JSON.stringify(recentMessages(db, session, 10)).includes('private reasoning'));
  const unmarked = buildContext(db, session, { limit: 100, maxTokens: 100000, providerScope: scope });
  assert(unmarked.every(m => m.sourceId === undefined)); db.close();
});
test('强校验协议scope/type/归属/完整配对，只接受最终assistant完成链', () => {
  const db = fixture(); const u = user(db, 'u'); const a = assistant(db, 'visible', u);
  for (const badScope of ['', ' spaced', 'bad\nvalue', 123]) assert.throws(() => saveAssistantProtocol(db, a, badScope as string, protocol()));
  for (const owner of [u, 99999, -1, 1.1]) assert.throws(() => saveAssistantProtocol(db, owner, scope, protocol()));
  const invalid: unknown[] = [[], [{ role: 'user', content: 'no' }], [{ role: 'system', content: 'no' }],
    [{ role: 'assistant', content: 123 }], [{ role: 'assistant', content: '', reasoning_content: {} }],
    [{ role: 'assistant', content: '', providerScope: otherScope }], [{ role: 'assistant', content: '', sourceId: u }],
    protocol().slice(0, 2), protocol().slice(1), [protocol()[0], protocol()[1], protocol().at(-1)],
    [{ role: 'assistant', content: 'no', tool_calls: [] }], [{ role: 'assistant', content: '', unexpected: 'no' }]];
  for (const value of invalid) assert.throws(() => saveAssistantProtocol(db, a, scope, value as LLMMessage[]));
  assert.equal((db.prepare('SELECT count(*) n FROM assistant_protocols').get() as any).n, 0); db.close();
});
test('损坏或伪造metadata安全退回可见正文，不把私有字段跨scope', () => {
  const db = fixture(); const u = user(db, 'u'); const a = assistant(db, 'visible fallback', u); const target = user(db, 'target');
  saveAssistantProtocol(db, a, scope, protocol());
  for (const value of ['invalid-json', JSON.stringify([{ role: 'system', content: 'bad' }]), JSON.stringify([{ role: 'assistant', content: 'bad', providerScope: otherScope }])]) {
    db.prepare('UPDATE assistant_protocols SET messages_json=? WHERE assistant_id=?').run(value, a);
    assert.deepEqual(plain(context(db, target, { providerScope: scope })), ['u', 'visible fallback', 'target']);
  } db.close();
});
test('忽略旧token预算，完整reasoning/tool原子链不额外占聊天数也不裁剪', () => {
  const db = fixture(); const u = user(db, 'u'); const a = assistant(db, 'tiny visible', u); const target = user(db, 'target');
  const large = protocol(); large[0].reasoning_content = '秘密'.repeat(10000); saveAssistantProtocol(db, a, scope, large);
  const small = context(db, target, { providerScope: scope, maxTokens: 0, limit: 2 });
  assert.deepEqual(small.map(m => m.role), ['assistant', 'tool', 'tool', 'assistant', 'user']);
  assert.equal(small[0].reasoning_content, large[0].reasoning_content);
  assert.deepEqual(context(db, target, { providerScope: scope, maxTokens: 1000000, limit: 2 }), small);
  assert.deepEqual(context(db, target, { providerScope: scope }).map(m => m.role), ['user', 'assistant', 'tool', 'tool', 'assistant', 'user']); db.close();
});
test('清空和prune在foreign_keys开/关时均清协议孤儿，不误删其它会话', () => {
  for (const foreignKeys of [false, true]) {
    const db = fixture(foreignKeys); const u = user(db, 'u'); const a = assistant(db, 'visible', u); saveAssistantProtocol(db, a, scope, protocol());
    user(db, 'keep', 'g:other'); assert.equal(clearMemory(db, session.key), 2);
    assert.equal((db.prepare('SELECT count(*) n FROM assistant_protocols').get() as any).n, 0);
    assert.equal((db.prepare('SELECT count(*) n FROM messages').get() as any).n, 1);
    const u2 = user(db, 'u2'); const a2 = assistant(db, 'visible2', u2); saveAssistantProtocol(db, a2, scope, protocol());
    user(db, 'last'); assert.equal(pruneMessages(db, 1), 3);
    assert.equal((db.prepare('SELECT count(*) n FROM assistant_protocols').get() as any).n, 0); db.close();
  }
});
console.log(`\n记忆目标/协议纯离线回归：${passed}/${passed}；无真实DB/配置/网络访问。`);

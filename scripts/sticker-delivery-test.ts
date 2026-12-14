// Offline receipt/snapshot/replay regression: memory SQLite only, no config, real QQ/model, files or deployment.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../src/core/db.ts';
import type { Session, LLMMessage } from '../src/core/types.ts';
import { appendMessage, buildContext, clearMemory, pruneMessages, saveAssistantProtocol } from '../src/modules/memory.ts';
import { attachStickerDeliveries, recordStickerDelivery, stickerDeliveryContext, stickerContextForMessage, type StickerCard } from '../src/modules/sticker-delivery.ts';

const session = { key: 'g:delivery', memoryShared: false } as Session;
const assetId = 'a'.repeat(64), secondId = 'b'.repeat(64);
const card: StickerCard = { id: assetId, visual: '一只猫举爪，配字“好耶”', emotions: ['开心'], source: 'existing_library', modified: false };
let passed = 0;
function test(name: string, run: () => void) { run(); passed++; console.log(`PASS ${name}`); }
function fixture(foreignKeys = false) {
  const db = new DatabaseSync(':memory:'); migrate(db); db.exec(`PRAGMA foreign_keys=${foreignKeys ? 'ON' : 'OFF'}`);
  db.exec(`CREATE TABLE sticker_assets(id TEXT PRIMARY KEY,summary TEXT,description TEXT);
    CREATE TABLE gallery_media(original_hash TEXT PRIMARY KEY,mime TEXT,status TEXT,version INTEGER);
    CREATE TABLE sticker_uses(id TEXT PRIMARY KEY,session_key TEXT,asset_id TEXT,status TEXT,message_id TEXT);
    INSERT INTO sticker_assets VALUES('${assetId}','cat','old'),('${secondId}','dog','old');
    INSERT INTO gallery_media VALUES('${assetId}','image/png','ready',1),('${secondId}','image/gif','ready',1);`);
  return db;
}
function use(db: DatabaseSync, msgId = '100', key = session.key, status = 'sent', id = assetId) {
  db.prepare('INSERT INTO sticker_uses VALUES(?,?,?,?,?)').run(`${key}:${msgId}:${id}`, key, id, status, msgId);
}
function owner(db: DatabaseSync, key = session.key, origin?: string) {
  return appendMessage(db, { sessionKey: key, role: 'assistant', content: '原业务正文不改', ...(origin ? { originSessionKey: origin } : {}) });
}
function record(db: DatabaseSync, extra = {}) {
  recordStickerDelivery(db, { sessionKey: session.key, messageId: '100', assetId, imageIndex: 1, imageCount: 1, card, ...extra });
}
function count(db: DatabaseSync) { return Number((db.prepare('SELECT count(*) n FROM sticker_deliveries').get() as any).n); }
const block = (messages: LLMMessage[]) => messages.filter(m => m.content.startsWith('【已交付表情包内部事实】'));

test('reads do not migrate an empty database; plain assistant context has no block', () => {
  const db = new DatabaseSync(':memory:'); migrate(db); const a = owner(db);
  const before = db.prepare('SELECT name FROM sqlite_master ORDER BY name').all();
  assert.equal(stickerDeliveryContext(db, session.key, a), ''); assert.equal(stickerContextForMessage(db, session.key, '100'), '');
  assert.deepEqual(buildContext(db, session, { limit: 10 }), [{ role: 'assistant', content: '原业务正文不改' }]);
  assert.deepEqual(db.prepare('SELECT name FROM sqlite_master ORDER BY name').all(), before); db.close();
});
test('only exact successful receipt IDs/hashes/raster MIME accepted; failed uncertain have no facts', () => {
  const db = fixture();
  for (const [messageId, status] of [['1', 'failed'], ['2', 'uncertain'], ['3', 'reserved']]) {
    use(db, messageId, session.key, status); assert.throws(() => record(db, { messageId }), /成功回执/);
  }
  use(db);
  for (const messageId of ['0', '-0', '1.2', '9007199254740992', '100x', ' 100']) assert.throws(() => record(db, { messageId }));
  for (const extra of [{ assetId: '../bad' }, { imageIndex: 0 }, { imageCount: 0 }, { imageIndex: 2 }, { imageIndex: 1.1 }, { sessionKey: 'shared' }, { card: { ...card, modified: true } }, { card: { ...card, id: secondId } }, { card: { ...card, visual: '猫'.repeat(121) } }]) assert.throws(() => record(db, extra));
  db.prepare('UPDATE gallery_media SET mime=? WHERE original_hash=?').run('image/svg+xml', assetId);
  assert.throws(() => record(db), /格式未验证/);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='sticker_deliveries'").get(), undefined); db.close();
});
test('record before assistant then attach, exact message, immutable snapshot and idempotence', () => {
  const db = fixture(); use(db); record(db); assert.equal(count(db), 1);
  assert.equal(stickerContextForMessage(db, session.key, '100'), '');
  const a = owner(db); attachStickerDeliveries(db, { sessionKey: session.key, assistantId: a, messageIds: ['100', '100'] });
  record(db, { assistantId: a }); assert.equal(count(db), 1);
  const facts = stickerDeliveryContext(db, session.key, a); assert.match(facts, /猫举爪/); assert.match(facts, /未绘制\/修改/); assert.match(facts, /"messageId":"100"/);
  assert.equal(stickerContextForMessage(db, session.key, '100'), facts);
  assert.equal(stickerContextForMessage(db, session.key, '101'), '');
  db.prepare('UPDATE sticker_assets SET summary=?,description=? WHERE id=?').run('后来换描述的狗', 'changed', assetId);
  assert.equal(stickerDeliveryContext(db, session.key, a), facts);
  assert.throws(() => record(db, { card: { ...card, visual: '狗' } }), /不可覆盖/);
  assert.equal((db.prepare('SELECT content FROM messages WHERE id=?').get(a) as any).content, '原业务正文不改'); db.close();
});
test('no cross-session reuse or reassignment; shared origins exact and unknown shared blocked', () => {
  const db = fixture(); use(db); record(db);
  const other = owner(db, 'g:other');
  assert.throws(() => attachStickerDeliveries(db, { sessionKey: session.key, assistantId: other, messageIds: ['100'] }), /来源无效/);
  const shared = owner(db, 'shared', session.key), unknown = owner(db, 'shared');
  assert.throws(() => attachStickerDeliveries(db, { sessionKey: session.key, assistantId: unknown, messageIds: ['100'] }), /来源无效/);
  attachStickerDeliveries(db, { sessionKey: session.key, assistantId: shared, messageIds: ['100'] });
  assert(stickerDeliveryContext(db, session.key, shared)); assert.equal(stickerDeliveryContext(db, 'g:other', shared), '');
  const another = owner(db);
  assert.throws(() => attachStickerDeliveries(db, { sessionKey: session.key, assistantId: another, messageIds: ['100'] }), /已绑定/);
  // Even a manually corrupted matching delivery assistant_id cannot override the row's real origin.
  db.prepare('UPDATE messages SET origin_session_key=NULL WHERE id=?').run(shared);
  assert.equal(stickerDeliveryContext(db, session.key, shared), '');
  assert.equal(block(buildContext(db, { ...session, memoryShared: true }, { limit: 10 })).length, 0); db.close();
});
test('multiple image packet stores each exact card and one-based placement without whole-library injection', () => {
  const db = fixture(); use(db); use(db, '100', session.key, 'sent', secondId);
  const a = owner(db); record(db, { imageCount: 3 });
  record(db, { assetId: secondId, imageIndex: 3, imageCount: 3, card: { ...card, id: secondId, visual: '狗摇头', emotions: ['无语'] } });
  attachStickerDeliveries(db, { sessionKey: session.key, assistantId: a, messageIds: ['100'] });
  const facts = stickerDeliveryContext(db, session.key, a);
  assert.match(facts, /"imageIndex":1,"imageCount":3/); assert.match(facts, /"imageIndex":3,"imageCount":3/); assert.match(facts, /狗摇头/);
  assert.throws(() => record(db, { imageIndex: 2, imageCount: 2 }), /归属冲突/); db.close();
});
test('protocol replay appends system fact after complete tool atom for same/different/no provider scope', () => {
  const db = fixture(); const u = appendMessage(db, { sessionKey: session.key, role: 'user', content: '给表情' });
  const a = owner(db); use(db); record(db); attachStickerDeliveries(db, { sessionKey: session.key, assistantId: a, messageIds: ['100'] });
  const protocol: LLMMessage[] = [
    { role: 'assistant', content: '', reasoning_content: 'private', tool_calls: [{ id: 'call1', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
    { role: 'tool', content: 'tool result', tool_call_id: 'call1' }, { role: 'assistant', content: 'raw final' },
  ]; saveAssistantProtocol(db, a, 'scope-a', protocol);
  const target = appendMessage(db, { sessionKey: session.key, role: 'user', content: '接着聊' });
  const same = buildContext(db, session, { targetId: target, limit: 3, maxTokens: 0, providerScope: 'scope-a' });
  assert.deepEqual(same.map(m => m.role), ['user', 'assistant', 'tool', 'assistant', 'system', 'user']);
  assert.deepEqual(same.slice(1, 4), protocol.map(m => ({ ...m, providerScope: 'scope-a', sourceId: a })));
  assert.equal(same[4].sourceId, a); assert.equal(same[0].sourceId, u); assert.equal(block(same).length, 1);
  for (const providerScope of [undefined, 'scope-b']) {
    const fallback = buildContext(db, session, { targetId: target, limit: 2, providerScope });
    assert.deepEqual(fallback.map(m => m.role), ['assistant', 'system', 'user']); assert.equal(fallback[0].content, '原业务正文不改');
  }
  assert.equal(block(buildContext(db, session, { targetId: target, limit: 1, providerScope: 'scope-a' })).length, 0);
  const noTarget = buildContext(db, session, { limit: 2 }); assert(noTarget.every(m => m.sourceId === undefined)); db.close();
});
test('clear/prune cannot resurrect receipt records; FK on/off cleanup respects unrelated sessions', () => {
  for (const foreignKeys of [false, true]) {
    const db = fixture(foreignKeys); use(db); const a = owner(db); record(db, { assistantId: a });
    use(db, '101', 'g:other'); const other = owner(db, 'g:other'); record(db, { sessionKey: 'g:other', messageId: '101', assistantId: other });
    clearMemory(db, session.key); assert.equal(count(db), 1); assert.equal(stickerContextForMessage(db, session.key, '100'), '');
    assert(stickerDeliveryContext(db, 'g:other', other));
    owner(db, 'g:third'); pruneMessages(db, 1); assert.equal(count(db), 0);
    // Old receipt rows remain, but unbound receipt records are not auto-backfilled by replay/quote.
    assert.equal(stickerContextForMessage(db, 'g:other', '101'), '');
    use(db, '102'); record(db, { messageId: '102' }); clearMemory(db); assert.equal(count(db), 0); db.close();
  }
});
test('attach is atomic across message IDs and rejects a foreign effective bucket despite matching origin', () => {
  const db = fixture(); use(db); use(db, '101'); record(db); record(db, { messageId: '101' });
  const first = owner(db), next = owner(db);
  attachStickerDeliveries(db, { sessionKey: session.key, assistantId: first, messageIds: ['101'] });
  assert.throws(() => attachStickerDeliveries(db, { sessionKey: session.key, assistantId: next, messageIds: ['100', '101'] }), /已绑定/);
  assert.equal(stickerDeliveryContext(db, session.key, next), '');
  assert.equal((db.prepare('SELECT assistant_id FROM sticker_deliveries WHERE message_id=?').get('100') as any).assistant_id, null);
  const badBucket = owner(db, 'g:foreign', session.key);
  assert.throws(() => attachStickerDeliveries(db, { sessionKey: session.key, assistantId: badBucket, messageIds: ['100'] }), /来源无效/); db.close();
});
test('clear shared removes only shared-bound facts, not unrelated private-bucket facts', () => {
  const db = fixture(); use(db); const shared = owner(db, 'shared', session.key); record(db, { assistantId: shared });
  use(db, '101', 'p:other'); const direct = owner(db, 'p:other'); record(db, { sessionKey: 'p:other', messageId: '101', assistantId: direct });
  clearMemory(db, 'shared'); assert.equal(stickerDeliveryContext(db, session.key, shared), '');
  assert(stickerDeliveryContext(db, 'p:other', direct)); assert.equal(count(db), 1); db.close();
});
test('corrupted snapshot fails closed; no current asset edits can invent a replacement card', () => {
  const db = fixture(); use(db); const a = owner(db); record(db, { assistantId: a });
  for (const corrupt of ['{', JSON.stringify({ ...card, modified: true }), JSON.stringify({ ...card, id: secondId })]) {
    db.prepare('UPDATE sticker_deliveries SET card_json=?').run(corrupt);
    assert.equal(stickerDeliveryContext(db, session.key, a), ''); assert.equal(block(buildContext(db, session, { limit: 10 })).length, 0);
  } db.close();
});
test('old sent use + old null-msg_id assistant never guesses binding by timestamp/position', () => {
  const db = fixture(); use(db); const a = owner(db);
  assert.equal(stickerDeliveryContext(db, session.key, a), ''); assert.equal(stickerContextForMessage(db, session.key, '100'), '');
  assert.equal(block(buildContext(db, session, { limit: 10 })).length, 0); db.close();
});
console.log(`\n表情交付内部事实纯离线回归：${passed}/${passed}；无真实DB/配置/QQ/模型/部署访问。`);

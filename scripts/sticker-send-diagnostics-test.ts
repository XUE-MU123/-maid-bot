// Memory-only diagnostics regressions. No production DB/config, network, model, QQ or worker.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createCanvas } from '@napi-rs/canvas';
import type { VisionMediaStore } from '../src/core/vision-media.ts';
import { configureGalleryMedia, prepareGalleryMedia } from '../src/core/gallery-media.ts';
import { initStickers, syncStickerDescription, getStickerConfig, setStickerConfig } from '../src/modules/stickers.ts';
import { initStickerUses, offerStickers, allowedStickerCount, stickerSendBlock, reserveStickersDetailed,
  reserveStickers, reservedStickerFailure, validReservedStickers, settleStickers, parseStickerChoice,
  type StickerFailureCode, type StickerFailure } from '../src/modules/sticker-send.ts';

const databases: DatabaseSync[] = [], observed = new Set<StickerFailureCode>();
let passed = 0;
const session = 'g:diagnostic';
function code(value: StickerFailure | undefined, expected: StickerFailureCode) {
  assert.equal(value?.code, expected); assert(value?.message); observed.add(expected);
  assert.doesNotMatch(value.message, /SELECT|INSERT|UPDATE|synthetic-secret|api.?key|SQLITE/i);
}
function store() {
  const values = new Map<string, Buffer>();
  let beforeRead: (() => void) | undefined;
  const media = { save: (id: string, body: Buffer) => { values.set(id, Buffer.from(body)); return true; },
    read: (id: string) => { const callback = beforeRead; beforeRead = undefined; callback?.(); const body = values.get(id); return body ? { body: Buffer.from(body), mime: 'image/png' } : null; } } as VisionMediaStore;
  return { values, media, onRead: (fn: () => void) => { beforeRead = fn; } };
}
async function fixture(n = 2) {
  const db = new DatabaseSync(':memory:'); databases.push(db); initStickers(db); initStickerUses(db);
  const original = store(), thumbnail = store();
  configureGalleryMedia(db, { originalStore: original.media, thumbnailStore: thumbnail.media, localLoader: null });
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const canvas = createCanvas(12, 12), ctx = canvas.getContext('2d');
    ctx.fillStyle = `rgb(${i * 40 + 10},90,130)`; ctx.fillRect(0, 0, 12, 12);
    const body = canvas.toBuffer('image/png'), id = createHash('sha256').update(body).digest('hex');
    assert(await prepareGalleryMedia(db, id, body)); ids.push(id);
    syncStickerDescription(db, id, `简述：猫${i}\n分类：表情包\n情绪：开心\n大概内容：一只猫。`);
  }
  const base = { ...getStickerConfig(db), probability: 100, cooldownSeconds: 0, hourlyLimit: 0, repeatSeconds: 0, maxPerReply: 10 };
  setStickerConfig(db, base);
  const offer = offerStickers(db, session);
  return { db, ids, original, thumbnail, base, offer,
    config: (patch: Partial<typeof base>) => setStickerConfig(db, { ...base, ...patch }) };
}
const rows = (db: DatabaseSync) => db.prepare('SELECT * FROM sticker_uses ORDER BY rowid').all();
function use(db: DatabaseSync, id: string, at = Date.now(), target = session, status = 'sent') {
  db.prepare('INSERT INTO sticker_uses(id,session_key,asset_id,status,created_at,updated_at) VALUES(?,?,?,?,?,?)')
    .run(`test-${Math.random()}`, target, id, status, at, at);
}
async function test(name: string, fn: () => unknown | Promise<unknown>) { await fn(); passed++; console.log('PASS ' + name); }
const savedFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('Network prohibited in diagnostics tests'); };
try {
  await test('quoted and inline control examples cannot decline or select real attachments',()=>{
    const id='a'.repeat(64);
    for(const example of ['> [meme=none]','说明：`[meme=none]`表示不选。']){
      const parsed=parseStickerChoice(example+'\n给你这张[meme='+id+']');
      assert.deepEqual(parsed.ids,[id]);assert.equal(parsed.declined,undefined);assert(parsed.text.includes(example));
    }
    assert.equal(parseStickerChoice('[meme=none][meme='+id+']').declined,true,'direct contradictory commands conservatively decline');
  });
  await test('pure diagnostic before schema exists performs no migrations', () => {
    const db = new DatabaseSync(':memory:'); databases.push(db);
    const before = db.prepare('SELECT * FROM sqlite_master').all();
    assert.equal(stickerSendBlock(db, session, false), undefined);
    assert.equal(reservedStickerFailure(db, [], { ids: new Set(), proactive: false, prompt: '' }, session), undefined);
    assert.deepEqual(db.prepare('SELECT * FROM sqlite_master').all(), before);
  });
  await test('deterministic mode priority and probability-zero explicit bypass only', async () => {
    const f = await fixture();
    f.config({ enabled: false, ordinaryEnabled: false, probability: 0, maxPerReply: 0 }); code(stickerSendBlock(f.db, session, false), 'DISABLED');
    f.config({ ordinaryEnabled: false, probability: 0, maxPerReply: 0 }); code(stickerSendBlock(f.db, session, false), 'ORDINARY_DISABLED');
    f.config({ proactiveEnabled: false, probability: 0 }); code(stickerSendBlock(f.db, session, true), 'PROACTIVE_DISABLED');
    f.config({ probability: 0, maxPerReply: 0 }); code(stickerSendBlock(f.db, session, false), 'AUTO_PROBABILITY_ZERO');
    code(stickerSendBlock(f.db, session, false, true), 'MAX_PER_REPLY_ZERO');
    f.config({ probability: 0 }); assert.equal(stickerSendBlock(f.db, session, false, true), undefined);
    const explicit = { ...f.offer, explicit: true };
    assert.equal((await reserveStickersDetailed(f.db, session, explicit, [f.ids[0]!], () => true)).attachments.length, 1);
    f.config({ probability: 0, cooldownSeconds: 100, hourlyLimit: 1 });
    code(stickerSendBlock(f.db, session, false, true), 'COOLDOWN');
    f.config({ probability: 0, hourlyLimit: 1 }); code(stickerSendBlock(f.db, session, false, true), 'HOURLY_LIMIT');
    const before = rows(f.db); stickerSendBlock(f.db, session, false, true); assert.deepEqual(rows(f.db), before);
    assert.equal(allowedStickerCount(f.db, session, false, Date.now(), true), 0);
  });
  await test('diagnostics remain usable under query-only and never initialize reserved status', async () => {
    const f = await fixture();
    const a = await reserveStickers(f.db, session, f.offer, [f.ids[0]!], () => true);
    const before = rows(f.db); f.db.exec('PRAGMA query_only=ON');
    assert.equal(stickerSendBlock(f.db, session, false), undefined);
    assert.equal(reservedStickerFailure(f.db, a, f.offer, session), undefined);
    assert.deepEqual(rows(f.db), before); f.db.exec('PRAGMA query_only=OFF');
    const fresh = new DatabaseSync(':memory:'); databases.push(fresh); initStickers(fresh);
    fresh.exec("CREATE TABLE sticker_uses(id TEXT,session_key TEXT,asset_id TEXT,status TEXT,created_at INTEGER,updated_at INTEGER); INSERT INTO sticker_uses VALUES('held','g:diagnostic','asset','reserved',1000,1000)");
    const held = rows(fresh); stickerSendBlock(fresh, session, false); assert.deepEqual(rows(fresh), held);
  });
  await test('legacy numeric boundaries, failure rows and distinct sessions are unchanged', async () => {
    const f = await fixture(), now = 10_000_000;
    f.config({ maxPerReply: 1000, hourlyLimit: 99999, cooldownSeconds: 0.25 });
    assert.equal(allowedStickerCount(f.db, session, false, now), 1000);
    use(f.db, f.ids[0]!, now - 250); assert.equal(stickerSendBlock(f.db, session, false, false, now), undefined);
    use(f.db, f.ids[0]!, now - 249); code(stickerSendBlock(f.db, session, false, false, now), 'COOLDOWN');
    f.config({ maxPerReply: 1000, hourlyLimit: 3 }); assert.equal(allowedStickerCount(f.db, session, false, now), 1);
    use(f.db, f.ids[0]!, now, 'g:other'); use(f.db, f.ids[0]!, now, session, 'failed');
    assert.equal(allowedStickerCount(f.db, session, false, now), 1);
    use(f.db, f.ids[0]!, now - 3_600_000); assert.equal(allowedStickerCount(f.db, session, false, now), 1);
  });
  await test('empty/unallowed/card/session/anchor failures do not consume frequency', async () => {
    const f = await fixture();
    code((await reserveStickersDetailed(f.db, session, f.offer, [], () => true)).failure, 'NO_SELECTION');
    code((await reserveStickersDetailed(f.db, session, f.offer, ['f'.repeat(64)], () => true)).failure, 'SELECTION_UNALLOWED');
    code((await reserveStickersDetailed(f.db, session, { ...f.offer, cards: new Map() }, f.ids, () => true)).failure, 'SELECTION_UNALLOWED');
    code((await reserveStickersDetailed(f.db, 'g:other', f.offer, f.ids, () => true)).failure, 'SESSION_MISMATCH');
    code((await reserveStickersDetailed(f.db, session, f.offer, f.ids, () => false)).failure, 'ANCHOR_INVALID');
    code((await reserveStickersDetailed(f.db, session, f.offer, f.ids, () => { throw new Error('synthetic-secret'); })).failure, 'INTERNAL');
    assert.equal(rows(f.db).length, 0);
  });
  await test('each asset metadata failure and local unreadability is precise', async () => {
    for (const [sql, expected] of [
      ['DELETE FROM sticker_assets WHERE id=?', 'ASSET_MISSING'],
      ['UPDATE sticker_assets SET enabled=0 WHERE id=?', 'ASSET_DISABLED'],
      ["UPDATE sticker_assets SET category='user' WHERE id=?", 'ASSET_MOVED'],
      ["UPDATE gallery_media SET status='unavailable' WHERE original_hash=?", 'ASSET_NOT_READY'],
    ] as const) {
      const f = await fixture(); f.db.prepare(sql).run(f.ids[0]!);
      code((await reserveStickersDetailed(f.db, session, f.offer, [f.ids[0]!], () => true)).failure, expected);
      assert.equal(rows(f.db).length, 0);
    }
    for (const corrupt of [false, true]) {
      const f = await fixture();
      if (corrupt) f.original.values.set(f.ids[0]!, Buffer.from('not verified bytes')); else f.original.values.delete(f.ids[0]!);
      const result = await reserveStickersDetailed(f.db, session, f.offer, [f.ids[0]!], () => true);
      code(result.failure, 'MEDIA_UNAVAILABLE'); assert.doesNotMatch(result.failure!.message, /损坏|冷却/);
      assert.equal(rows(f.db).length, 0);
    }
  });
  await test('hot rechecks after read preserve card snapshot and deny invalid anchors/settings/assets', async () => {
    for (const action of ['disable', 'move', 'anchor', 'metadata'] as const) {
      const f = await fixture(); let valid = true;
      f.original.onRead(() => {
        if (action === 'disable') f.config({ enabled: false });
        if (action === 'move') f.db.prepare("UPDATE sticker_assets SET category='user' WHERE id=?").run(f.ids[0]!);
        if (action === 'anchor') valid = false;
        if (action === 'metadata') f.db.prepare("UPDATE sticker_assets SET summary='changed' WHERE id=?").run(f.ids[0]!);
      });
      const result = await reserveStickersDetailed(f.db, session, f.offer, [f.ids[0]!], () => valid);
      if (action === 'metadata') { assert.equal(result.attachments[0]?.card, f.offer.cards!.get(f.ids[0]!)); assert.equal(result.attachments[0]?.summary, '猫0'); }
      else { code(result.failure, action === 'disable' ? 'DISABLED' : action === 'move' ? 'ASSET_MOVED' : 'ANCHOR_INVALID'); assert.equal(rows(f.db).length, 0); }
    }
  });
  await test('repeat blocked, partial success, array compatibility and atomic rollback', async () => {
    const f = await fixture(); use(f.db, f.ids[0]!); f.config({ repeatSeconds: 1000 });
    code((await reserveStickersDetailed(f.db, session, f.offer, [f.ids[0]!], () => true)).failure, 'REPEAT_BLOCKED');
    const result = await reserveStickersDetailed(f.db, session, f.offer, f.ids, () => true);
    assert.equal(result.attachments.length, 1); assert.equal(result.attachments[0]!.id, f.ids[1]); assert.equal(result.failure, undefined);
    settleStickers(f.db, result.attachments, 'failed'); f.config({});
    assert.equal((await reserveStickers(f.db, session, f.offer, [f.ids[0]!], () => true)).length, 1);
    const g = await fixture();
    g.db.exec("CREATE TRIGGER reject_second BEFORE INSERT ON sticker_uses WHEN (SELECT COUNT(*) FROM sticker_uses)>0 BEGIN SELECT RAISE(ABORT,'synthetic-secret'); END;");
    code((await reserveStickersDetailed(g.db, session, g.offer, g.ids, () => true)).failure, 'INTERNAL');
    assert.equal(rows(g.db).length, 0); assert.equal(g.db.prepare('SELECT 1 AS ok').get()?.ok, 1);
  });
  await test('reserved gate excludes own rows, never mutates frequency, and catches all hot gates', async () => {
    const f = await fixture();
    const a = (await reserveStickersDetailed(f.db, session, f.offer, f.ids, () => true)).attachments; assert.equal(a.length, 2);
    f.config({ cooldownSeconds: 1000, repeatSeconds: 1000, hourlyLimit: 2 });
    const before = rows(f.db); assert.equal(reservedStickerFailure(f.db, a, f.offer, session), undefined);
    assert(validReservedStickers(f.db, a, f.offer, session)); assert.deepEqual(rows(f.db), before);
    f.config({ enabled: false }); code(reservedStickerFailure(f.db, a, f.offer, session), 'DISABLED');
    f.config({ maxPerReply: 1 }); code(reservedStickerFailure(f.db, a, f.offer, session), 'MAX_PER_REPLY_EXCEEDED');
    f.config({}); f.db.prepare('UPDATE sticker_assets SET enabled=0 WHERE id=?').run(f.ids[0]!);
    code(reservedStickerFailure(f.db, a, f.offer, session), 'ASSET_DISABLED');
    f.db.prepare("UPDATE sticker_assets SET enabled=1,category='user' WHERE id=?").run(f.ids[0]!);
    code(reservedStickerFailure(f.db, a, f.offer, session), 'ASSET_MOVED');
    f.db.prepare("UPDATE sticker_assets SET category='meme' WHERE id=?").run(f.ids[0]!);
    f.db.prepare("UPDATE gallery_media SET status='unavailable' WHERE original_hash=?").run(f.ids[0]!);
    code(reservedStickerFailure(f.db, a, f.offer, session), 'ASSET_NOT_READY');
    f.db.prepare("UPDATE gallery_media SET status='ready' WHERE original_hash=?").run(f.ids[0]!);
    code(reservedStickerFailure(f.db, [{ ...a[0]!, body: Buffer.from('bad') }], f.offer, session), 'MEDIA_UNAVAILABLE');
    code(reservedStickerFailure(f.db, a, f.offer, 'g:wrong'), 'SESSION_MISMATCH');
    use(f.db, f.ids[0]!); f.config({ cooldownSeconds: 1000, repeatSeconds: 1000, hourlyLimit: 2 });
    code(reservedStickerFailure(f.db, a, f.offer, session), 'COOLDOWN');
    f.config({ repeatSeconds: 1000, hourlyLimit: 2 }); code(reservedStickerFailure(f.db, a, f.offer, session), 'REPEAT_BLOCKED');
    f.config({ hourlyLimit: 2 }); code(reservedStickerFailure(f.db, a, f.offer, session), 'HOURLY_LIMIT');
  });
  await test('unknown DB failures sanitized and fail closed on all diagnostics APIs', async () => {
    const f = await fixture(); const a = await reserveStickers(f.db, session, f.offer, [f.ids[0]!], () => true); f.db.close();
    code(stickerSendBlock(f.db, session, false), 'INTERNAL');
    code(reservedStickerFailure(f.db, a, f.offer, session), 'INTERNAL');
    code((await reserveStickersDetailed(f.db, session, f.offer, f.ids, () => true)).failure, 'INTERNAL');
    assert(!validReservedStickers(f.db, a, f.offer, session));
  });
  assert.equal(observed.size, 19, 'every exported failure code is exercised');
  console.log(`sticker send diagnostics ${passed}/${passed}; failure codes=${observed.size}; production/network/model/QQ=0`);
} catch (error) { console.error(error); process.exitCode = 1; }
finally { globalThis.fetch = savedFetch; for (const db of databases) { try { db.close(); } catch { /* closed fixture */ } } }

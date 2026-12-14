// Entirely offline. Production DB/cache/media are never opened; only mkdtemp paths are used.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { configureGalleryMedia, galleryReady, prepareGalleryMedia, readGalleryMedia, startGalleryMediaPreparation } from '../src/core/gallery-media.ts';
import { createVisionMediaStore } from '../src/core/vision-media.ts';
import type { VisionMediaStore } from '../src/core/vision-media.ts';

const sha = (body: Buffer) => createHash('sha256').update(body).digest('hex');
const root = fs.mkdtempSync(join(tmpdir(), 'gallery-media-test-'));
const databases: DatabaseSync[] = [];
const db = (path = ':memory:') => { const connection = new DatabaseSync(path); databases.push(connection); return connection; };
function png(width = 640, height = 480, color = '#3278ba') {
  const canvas = createCanvas(width, height); const ctx = canvas.getContext('2d');
  ctx.fillStyle = color; ctx.fillRect(0, 0, width, height); return canvas.toBuffer('image/png');
}
function memoryStore(): VisionMediaStore & { values: Map<string, Buffer>; reads: number; saves: number; fail: boolean } {
  return { values: new Map(), reads: 0, saves: 0, fail: false,
    read(hash) { this.reads++; const body = this.values.get(hash); return body ? { body: Buffer.from(body), mime: 'image/png' } : null; },
    save(hash, body) { this.saves++; if (this.fail) return false; this.values.set(hash, Buffer.from(body)); return true; },
  };
}
function isolated(options: { localLoader?: (hash: string) => Promise<{ body: Buffer; mime: string } | null> } = {}) {
  const connection = db(), original = memoryStore(), thumbnail = memoryStore();
  configureGalleryMedia(connection, { originalStore: original, thumbnailStore: thumbnail, localLoader: null, ...options });
  return { connection, original, thumbnail };
}
function successTables(connection: DatabaseSync) {
  connection.exec(`CREATE TABLE images(fingerprint TEXT PRIMARY KEY,desc TEXT,desc_at INTEGER);
    CREATE TABLE vision_sources(fingerprint TEXT,scope TEXT,content_hash TEXT);
    CREATE TABLE vision_descriptions(content_hash TEXT,scope TEXT,description TEXT);`);
}
function success(connection: DatabaseSync, hash: string, fingerprint: string, scope = 's', description = 'recognized') {
  connection.prepare('INSERT INTO images VALUES(?,?,1)').run(fingerprint, description);
  connection.prepare('INSERT INTO vision_sources VALUES(?,?,?)').run(fingerprint, scope, hash);
  connection.prepare('INSERT INTO vision_descriptions VALUES(?,?,?)').run(hash, scope, description);
}
let cases = 0, networks = 0;
const previousFetch = globalThis.fetch;
globalThis.fetch = async () => { networks++; throw new Error('Network is forbidden'); };
async function test(name: string, run: () => Promise<void> | void) {
  try { await run(); cases++; console.log('ok - ' + name); } catch (error) { throw new Error(name, { cause: error }); }
}
const body = png(), hash = sha(body);
try {
  await test('new table is lazy and galleryReady is pure SQL', async () => {
    const { connection, original, thumbnail } = isolated();
    assert.equal(galleryReady(connection, hash), false);
    assert.equal(connection.prepare("SELECT 1 FROM sqlite_master WHERE name='gallery_media'").get(), undefined);
    assert.equal(original.reads + thumbnail.reads + original.saves + thumbnail.saves, 0);
    assert.equal(await readGalleryMedia(connection, hash, 'thumbnail'), null);
    assert.equal(connection.prepare("SELECT 1 FROM sqlite_master WHERE name='gallery_media'").get(), undefined);
  });
  await test('prepare decodes original and publishes bounded content-addressed thumbnail', async () => {
    const { connection, original, thumbnail } = isolated();
    assert.equal(await prepareGalleryMedia(connection, hash, body), true);
    assert.equal(galleryReady(connection, hash), true);
    const row = connection.prepare('SELECT * FROM gallery_media').get()!;
    assert.equal(row.original_hash, hash); assert.equal(row.width, 640); assert.equal(row.height, 480);
    assert.equal(row.thumbnail_width, 320); assert.equal(row.thumbnail_height, 240);
    assert.equal(row.thumbnail_hash, sha(thumbnail.values.get(String(row.thumbnail_hash))!));
    const image = await readGalleryMedia(connection, hash, 'thumbnail');
    assert.equal(image?.mime, 'image/png'); const decoded = await loadImage(image!.body);
    assert.equal(decoded.width, 320); assert.equal(decoded.height, 240);
    assert.deepEqual((await readGalleryMedia(connection, hash, 'original'))?.body, body);
    const n = original.reads + thumbnail.reads;
    assert.equal(galleryReady(connection, hash), true); assert.equal(original.reads + thumbnail.reads, n);
    const saves = original.saves + thumbnail.saves;
    assert.equal(await prepareGalleryMedia(connection, hash), true);
    assert.equal(original.saves + thumbnail.saves, saves, 'ready original is not regenerated');
  });
  await test('small originals are never upscaled; tall images fit 320x240', async () => {
    for (const [w, h, tw, th] of [[2, 3, 2, 3], [100, 800, 30, 240]]) {
      const { connection } = isolated(), bytes = png(w, h);
      assert.equal(await prepareGalleryMedia(connection, sha(bytes), bytes), true);
      const row = connection.prepare('SELECT * FROM gallery_media').get()!;
      assert.equal(row.thumbnail_width, tw); assert.equal(row.thumbnail_height, th);
    }
  });
  await test('hash/path/magic/8MiB mismatches fail without publishing', async () => {
    const { connection, original, thumbnail } = isolated();
    for (const invalid of ['', '../' + hash, hash.toUpperCase(), hash + '\n', '/etc/passwd', 'a'.repeat(63)]) {
      assert.equal(await prepareGalleryMedia(connection, invalid, body), false);
      assert.equal(galleryReady(connection, invalid), false);
      assert.equal(await readGalleryMedia(connection, invalid, 'original'), null);
    }
    assert.equal(await prepareGalleryMedia(connection, '0'.repeat(64), body), false);
    for (const bytes of [Buffer.from('<svg/>'), Buffer.alloc(0), Buffer.alloc(8 * 1024 * 1024 + 1)])
      assert.equal(await prepareGalleryMedia(connection, sha(bytes), bytes), false);
    assert.equal(original.saves + thumbnail.saves, 0);
  });
  await test('oversized header and native decode failures remain unavailable', async () => {
    const { connection, original, thumbnail } = isolated();
    const bomb = Buffer.from(body); bomb.writeUInt32BE(100_000, 16); bomb.writeUInt32BE(100_000, 20);
    assert.equal(await prepareGalleryMedia(connection, sha(bomb), bomb), false);
    const broken = body.subarray(0, 33);
    assert.equal(await prepareGalleryMedia(connection, sha(broken), broken), false);
    assert.equal(original.saves + thumbnail.saves, 0);
    assert.equal(connection.prepare("SELECT COUNT(*) AS n FROM gallery_media WHERE status='ready'").get()!.n, 0);
  });
  await test('known raster magic still requires native decoded pixels and valid frame bounds', async () => {
    const { connection, original } = isolated();
    const broken = Buffer.from(body); // Preserve PNG structure but damage compressed pixel bytes.
    let p = 8;
    while (p + 12 <= broken.length) {
      const n = broken.readUInt32BE(p);
      if (broken.toString('latin1', p + 4, p + 8) === 'IDAT') { broken.fill(0xff, p + 8, p + 8 + n); break; }
      p += n + 12;
    }
    assert.equal(await prepareGalleryMedia(connection, sha(broken), broken), false);
    const gif = Buffer.from('R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64');
    const frame = gif.indexOf(0x2c); gif.writeUInt16LE(65535, frame + 5);
    assert.equal(await prepareGalleryMedia(connection, sha(gif), gif), false);
    assert.equal(original.saves, 0);
  });
  await test('static JPEG and WebP generate PNG thumbnails and preserve original MIME', async () => {
    const canvas = createCanvas(70, 30); canvas.getContext('2d').fillRect(0, 0, 70, 30);
    for (const mime of ['image/jpeg', 'image/webp'] as const) {
      const bytes = canvas.toBuffer(mime), { connection } = isolated();
      assert.equal(await prepareGalleryMedia(connection, sha(bytes), bytes), true);
      assert.equal((await readGalleryMedia(connection, sha(bytes), 'original'))?.mime, mime);
      assert.equal((await readGalleryMedia(connection, sha(bytes), 'thumbnail'))?.mime, 'image/png');
    }
  });
  await test('save failure is unavailable and can subsequently retry', async () => {
    const { connection, original, thumbnail } = isolated(); thumbnail.fail = true;
    assert.equal(await prepareGalleryMedia(connection, hash, body), false);
    assert.equal(galleryReady(connection, hash), false);
    assert.equal(connection.prepare('SELECT status FROM gallery_media').get()!.status, 'unavailable');
    assert.equal(original.values.size, 1, 'original is retained, never deleted');
    thumbnail.fail = false; assert.equal(await prepareGalleryMedia(connection, hash), true);
    assert.equal(galleryReady(connection, hash), true);
  });
  await test('local recovery is offline and verifies recovered SHA', async () => {
    let calls = 0;
    const good = isolated({ localLoader: async requested => { calls++; assert.equal(requested, hash); return { body, mime: 'image/png' }; } });
    assert.equal(await prepareGalleryMedia(good.connection, hash), true); assert.equal(calls, 1);
    const wrong = isolated({ localLoader: async () => ({ body: png(9, 9), mime: 'image/png' }) });
    assert.equal(await prepareGalleryMedia(wrong.connection, hash), false); assert.equal(wrong.original.saves, 0);
    const failing = isolated({ localLoader: async () => { throw new Error('cache unavailable'); } });
    assert.equal(await prepareGalleryMedia(failing.connection, hash), false);
  });
  await test('HTTP-style reads never recover, prepare, save or access cache', async () => {
    let loads = 0;
    const { connection, original, thumbnail } = isolated({ localLoader: async () => { loads++; return { body, mime: 'image/png' }; } });
    assert.equal(await prepareGalleryMedia(connection, hash, body), true);
    const saves = original.saves + thumbnail.saves;
    const row = connection.prepare('SELECT * FROM gallery_media').get()!;
    thumbnail.values.delete(String(row.thumbnail_hash));
    assert.equal(galleryReady(connection, hash), true, 'SQL-only does not inspect files');
    assert.equal(await readGalleryMedia(connection, hash, 'thumbnail'), null);
    assert.equal(galleryReady(connection, hash), false);
    assert.equal(loads, 0); assert.equal(original.saves + thumbnail.saves, saves);
    assert.equal(original.values.size, 1);
  });
  await test('response bytes SHA and metadata are checked, injected MIME is not trusted', async () => {
    const { connection, original, thumbnail } = isolated();
    assert.equal(await prepareGalleryMedia(connection, hash, body), true);
    original.values.set(hash, png(1, 1));
    assert.equal(await readGalleryMedia(connection, hash, 'original'), null);
    assert.equal(galleryReady(connection, hash), false);
    original.values.set(hash, body); assert.equal(await prepareGalleryMedia(connection, hash), true);
    const row = connection.prepare('SELECT * FROM gallery_media').get()!;
    thumbnail.values.set(String(row.thumbnail_hash), body);
    assert.equal(await readGalleryMedia(connection, hash, 'thumbnail'), null);
    assert.equal(galleryReady(connection, hash), false);
  });
  await test('memory DB without injected stores fails closed without cwd storage', async () => {
    const connection = db(); assert.equal(await prepareGalleryMedia(connection, hash, body), false);
    assert.equal(galleryReady(connection, hash), false);
  });
  await test('file DB stores live next to main DB and survive reconnect without rewrite', async () => {
    const directory = join(root, 'file-db'); fs.mkdirSync(directory, { mode: 0o700 });
    const path = join(directory, 'gallery.sqlite'), connection = db(path);
    assert.equal(await prepareGalleryMedia(connection, hash, body), true);
    const row = connection.prepare('SELECT * FROM gallery_media').get()!;
    const originalPath = join(directory, 'vision-media', hash + '.bin');
    const thumbnailPath = join(directory, 'gallery-thumbnails', String(row.thumbnail_hash) + '.bin');
    const before = fs.statSync(thumbnailPath);
    assert.equal(fs.statSync(originalPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(join(directory, 'gallery-thumbnails')).mode & 0o777, 0o700);
    const reopened = db(path);
    assert.equal(galleryReady(reopened, hash), true);
    assert.equal(await prepareGalleryMedia(reopened, hash), true);
    assert.equal(fs.statSync(thumbnailPath).ino, before.ino); assert.equal(fs.statSync(thumbnailPath).mtimeMs, before.mtimeMs);
  });
  await test('real controlled cache loader recovers only local hash-matching bytes', async () => {
    const project = join(root, 'cache-project'); fs.mkdirSync(project, { mode: 0o700 });
    const data = join(project, 'data'), cache = join(project, 'cache');
    fs.mkdirSync(data, { mode: 0o700 }); fs.mkdirSync(cache, { mode: 0o700 });
    fs.writeFileSync(join(cache, 'old-image.png'), body, { mode: 0o600 });
    const connection = db(join(data, 'maid.sqlite'));
    assert.equal(await prepareGalleryMedia(connection, hash), true);
    assert.deepEqual((await readGalleryMedia(connection, hash, 'original'))?.body, body);
    assert.equal(fs.existsSync(join(cache, 'old-image.png')), true);
  });
  await test('symlink, hardlink and permissive thumbnail stores fail closed', async () => {
    for (const mode of ['symlink', 'hardlink', 'permissions']) {
      const directory = join(root, mode); fs.mkdirSync(directory, { mode: 0o700 });
      const original = createVisionMediaStore(join(directory, 'original'));
      const thumbnailDirectory = join(directory, 'thumbnail'); fs.mkdirSync(thumbnailDirectory, { mode: 0o700 });
      const thumbnail = createVisionMediaStore(thumbnailDirectory);
      const connection = db(); configureGalleryMedia(connection, { originalStore: original, thumbnailStore: thumbnail, localLoader: null });
      assert.equal(await prepareGalleryMedia(connection, hash, body), true);
      const row = connection.prepare('SELECT * FROM gallery_media').get()!;
      const target = join(thumbnailDirectory, String(row.thumbnail_hash) + '.bin');
      if (mode === 'permissions') fs.chmodSync(target, 0o644);
      else {
        // Move only this disposable test fixture, never application media.
        const other = join(directory, 'fixture.bin'); fs.renameSync(target, other);
        if (mode === 'symlink') fs.symlinkSync(other, target); else fs.linkSync(other, target);
      }
      assert.equal(await readGalleryMedia(connection, hash, 'thumbnail'), null);
      assert.equal(galleryReady(connection, hash), false);
      assert.equal(await prepareGalleryMedia(connection, hash), false, 'unsafe existing media is never overwritten');
      assert.equal(fs.existsSync(target), true);
    }
  });
  await test('read-only connection can read ready files but cannot publish media', async () => {
    const path = join(root, 'read-only.sqlite'), writable = db(path);
    const original = memoryStore(), thumbnail = memoryStore();
    configureGalleryMedia(writable, { originalStore: original, thumbnailStore: thumbnail, localLoader: null });
    assert.equal(await prepareGalleryMedia(writable, hash, body), true);
    const connection = new DatabaseSync(path, { readOnly: true }); databases.push(connection);
    configureGalleryMedia(connection, { originalStore: original, thumbnailStore: thumbnail, localLoader: null });
    assert.equal(galleryReady(connection, hash), true);
    assert.deepEqual((await readGalleryMedia(connection, hash, 'original'))?.body, body);
    const saves = original.saves + thumbnail.saves, other = png(7, 7);
    assert.equal(await prepareGalleryMedia(connection, sha(other), other), false);
    assert.equal(original.saves + thumbnail.saves, saves);
    assert.equal(connection.prepare('SELECT COUNT(*) AS n FROM gallery_media').get()!.n, 1);
  });
  await test('background enumerates only exact successful source/scope/description and bounded batch', async () => {
    const { connection, original, thumbnail } = isolated(); successTables(connection);
    const good = png(10, 10), badScope = png(11, 11), badDesc = png(12, 12), legacy = png(13, 13);
    success(connection, sha(good), 'good'); success(connection, sha(badScope), 'bad-scope');
    success(connection, sha(badDesc), 'bad-desc');
    connection.prepare("UPDATE vision_sources SET scope='other' WHERE fingerprint='bad-scope'").run();
    connection.prepare("UPDATE images SET desc='stale' WHERE fingerprint='bad-desc'").run();
    connection.prepare("INSERT INTO images VALUES('legacy','legacy description',1)").run();
    for (const bytes of [good, badScope, badDesc, legacy]) original.values.set(sha(bytes), bytes);
    const worker = startGalleryMediaPreparation(connection); await worker.ready; worker.stop();
    assert.equal(galleryReady(connection, sha(good)), true);
    for (const bytes of [badScope, badDesc, legacy]) assert.equal(galleryReady(connection, sha(bytes)), false);
    assert.equal(thumbnail.values.size, 1);
    const saves = original.saves + thumbnail.saves;
    const restarted = startGalleryMediaPreparation(connection); await restarted.ready; restarted.stop();
    assert.equal(original.saves + thumbnail.saves, saves);
    assert.equal(connection.prepare('SELECT attempts FROM gallery_media').get()!.attempts, 1, 'fresh ready rows are not repeatedly decoded');
    const boundedDb = db(), source = memoryStore(), target = memoryStore(); successTables(boundedDb);
    for (let i = 1; i <= 5; i++) { const bytes = png(i, i); source.values.set(sha(bytes), bytes); success(boundedDb, sha(bytes), String(i)); }
    const boundedWorker = startGalleryMediaPreparation(boundedDb, { originalStore: source, thumbnailStore: target, localLoader: null, batchSize: 2 });
    await boundedWorker.ready; boundedWorker.stop();
    assert.equal(boundedDb.prepare("SELECT COUNT(*) AS n FROM gallery_media WHERE status='ready'").get()!.n, 2);
  });
  await test('independent sticker assets remain offline worker candidates after imagebook clear', async () => {
    const { connection, original, thumbnail } = isolated(); successTables(connection);
    connection.exec('CREATE TABLE sticker_assets(id TEXT PRIMARY KEY)');
    connection.prepare('INSERT INTO sticker_assets VALUES(?)').run(hash);
    original.values.set(hash, body);
    let worker = startGalleryMediaPreparation(connection); await worker.ready; worker.stop();
    assert.equal(galleryReady(connection, hash), true);
    const row = connection.prepare('SELECT thumbnail_hash FROM gallery_media WHERE original_hash=?').get(hash)!;
    thumbnail.values.delete(String(row.thumbnail_hash));
    connection.prepare('UPDATE gallery_media SET checked_at=0 WHERE original_hash=?').run(hash);
    worker = startGalleryMediaPreparation(connection); await worker.ready; worker.stop();
    assert.equal(galleryReady(connection, hash), true);
    assert(await readGalleryMedia(connection, hash, 'thumbnail'));
    assert.equal(connection.prepare('SELECT COUNT(*) AS n FROM images').get()!.n, 0);
  });
  await test('old empty schema starts safely and stop prevents queued startup', async () => {
    const connection = db(), worker = startGalleryMediaPreparation(connection); await worker.ready; worker.stop();
    assert.equal(galleryReady(connection, hash), false);
    const cancelled = db(), stopped = startGalleryMediaPreparation(cancelled); stopped.stop(); await stopped.ready;
    assert.equal(cancelled.prepare("SELECT 1 FROM sqlite_master WHERE name='gallery_media'").get(), undefined);
  });
  await test('concurrent same-hash preparation shares one job', async () => {
    let loads = 0;
    const { connection, original } = isolated({ localLoader: async () => { loads++; await Promise.resolve(); return { body, mime: 'image/png' }; } });
    assert.deepEqual(await Promise.all(Array.from({ length: 8 }, () => prepareGalleryMedia(connection, hash))), Array(8).fill(true));
    assert.equal(loads, 1); assert.equal(original.saves, 1);
  });
  await test('global decoder concurrency and per-DB pending queues are bounded', async () => {
    let activeLoads = 0, maxLoads = 0;
    const releases: Array<() => void> = [];
    const bytes = Array.from({ length: 20 }, (_, n) => png(n + 20, 10));
    const byHash = new Map(bytes.map(b => [sha(b), b]));
    const { connection } = isolated({ localLoader: async requested => {
      activeLoads++; maxLoads = Math.max(maxLoads, activeLoads);
      await new Promise<void>(done => releases.push(done)); activeLoads--;
      return { body: byHash.get(requested)!, mime: 'image/png' };
    } });
    const jobs = bytes.map(b => prepareGalleryMedia(connection, sha(b)));
    assert.equal(maxLoads, 2);
    assert.equal(await jobs[19], false, 'overflow fails closed without allocating another decode');
    // Flush controllable local reads until every accepted job has settled.
    let finished = false; const all = Promise.all(jobs).then(result => { finished = true; return result; });
    while (!finished) { for (const release of releases.splice(0)) release(); await new Promise<void>(done => setImmediate(done)); }
    const results = await all;
    assert.equal(results.filter(Boolean).length, 16); assert.equal(maxLoads, 2);
  });
  await test('stop cancels queued preparation and in-flight work never touches a closed DB', async () => {
    const connection = new DatabaseSync(':memory:'), original = memoryStore(), thumbnail = memoryStore();
    let entered!: () => void, release!: () => void;
    const enteredPromise = new Promise<void>(done => { entered = done; });
    const gate = new Promise<void>(done => { release = done; });
    successTables(connection); success(connection, hash, 'pending');
    const worker = startGalleryMediaPreparation(connection, { originalStore: original, thumbnailStore: thumbnail,
      localLoader: async () => { entered(); await gate; return { body, mime: 'image/png' }; } });
    await enteredPromise;
    const other = png(3, 7), pending = prepareGalleryMedia(connection, sha(other));
    worker.stop(); connection.close(); release();
    await worker.ready; assert.equal(await pending, false);
    assert.equal(original.saves + thumbnail.saves, 0);
    assert.equal(await prepareGalleryMedia(connection, hash, body), false);
  });
  await test('GIF original bytes remain available with first-frame PNG thumbnail', async () => {
    const bytes = Buffer.from('R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64');
    const { connection } = isolated(); assert.equal(await prepareGalleryMedia(connection, sha(bytes), bytes), true);
    const original = await readGalleryMedia(connection, sha(bytes), 'original');
    assert.equal(original?.mime, 'image/gif'); assert.deepEqual(original?.body, bytes);
    assert.equal((await readGalleryMedia(connection, sha(bytes), 'thumbnail'))?.mime, 'image/png');
  });
  assert.equal(networks, 0);
  console.log(`gallery-media-test: ${cases} offline cases passed; network calls=${networks}`);
} finally {
  globalThis.fetch = previousFetch;
  for (const connection of databases.reverse()) connection.close();
  // Exact disposable mkdtemp root, verified before removing test fixtures only.
  assert.equal(resolve(root).startsWith(resolve(tmpdir()) + '/gallery-media-test-'), true);
  fs.rmSync(root, { recursive: true, force: true });
}

// Offline gallery materialization. This module never fetches URLs, invokes AI, or deletes media.
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import type { DB } from './db.ts';
import { createVisionMediaStore } from './vision-media.ts';
import type { VisionMedia, VisionMediaStore } from './vision-media.ts';
import { createGalleryLocalLoader } from './local-image.ts';

const HASH = /^[a-f0-9]{64}$/;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_PIXELS = 40_000_000;
const VERSION = 1;
const CHECK_INTERVAL = 60 * 60 * 1000;
const sha = (body: Buffer) => createHash('sha256').update(body).digest('hex');
const validHash = (hash: unknown): hash is string => typeof hash === 'string' && hash.length === 64 && HASH.test(hash);
export interface GalleryMediaOptions {
  /** Trusted host-injected stores, not request-controlled paths. Memory DBs otherwise do no filesystem IO. */
  originalStore?: VisionMediaStore;
  thumbnailStore?: VisionMediaStore;
  /** Offline, bounded local-cache recovery only; null explicitly disables recovery. */
  localLoader?: ((hash: string) => Promise<VisionMedia | null>) | null;
  batchSize?: number;
  intervalMs?: number;
}
interface Context {
  original?: VisionMediaStore;
  thumbnail?: VisionMediaStore;
  local?: (hash: string) => Promise<VisionMedia | null>;
  jobs: Map<string, Promise<boolean>>;
  batch: number;
  interval: number;
  epoch: number;
  stopped: boolean;
}
interface QueuedPreparation { io: Context; run(): Promise<boolean>; resolve(value: boolean): void }
// One bounded decoder queue across all connections, including direct post-vision calls.
const queue: QueuedPreparation[] = [];
let active = 0;
function pump(): void {
  while (active < 2 && queue.length) {
    const task = queue.shift()!; active++;
    void task.run().then(task.resolve, () => task.resolve(false)).finally(() => { active--; pump(); });
  }
}
interface MediaRow {
  original_hash: string; thumbnail_hash: string | null; status: string; version: number;
  width: number; height: number; thumbnail_width: number; thumbnail_height: number;
  mime: string; thumbnail_mime: string; byte_length: number; thumbnail_byte_length: number;
  checked_at: number;
}
const contexts = new WeakMap<DB, Context>();
const workers = new WeakMap<DB, { stop(): void; ready: Promise<void> }>();
const bounded = (value: number | undefined, fallback: number, max: number) => Number.isFinite(value)
  ? Math.max(1, Math.min(max, Math.floor(value!))) : fallback;

/** Configure before starting the worker/preparing. Options are host-only, never HTTP input. */
export function configureGalleryMedia(db: DB, options: GalleryMediaOptions): void {
  const previous = contexts.get(db);
  if (workers.has(db) || previous?.jobs.size) throw new Error('Gallery media is already active');
  const main = (db.prepare('PRAGMA database_list').all() as Array<{ name: string; file: string }>).find(row => row.name === 'main');
  const directory = main?.file ? dirname(main.file) : undefined;
  contexts.set(db, {
    original: options.originalStore ?? (directory ? createVisionMediaStore(join(directory, 'vision-media')) : undefined),
    thumbnail: options.thumbnailStore ?? (directory ? createVisionMediaStore(join(directory, 'gallery-thumbnails')) : undefined),
    local: options.localLoader === null ? undefined : options.localLoader
      ?? (directory ? createGalleryLocalLoader(join(dirname(directory), 'cache')) : undefined),
    jobs: new Map(), batch: bounded(options.batchSize, 24, 64),
    interval: Math.max(30_000, bounded(options.intervalMs, 60_000, 3_600_000)), epoch: 0, stopped: false,
  });
}
function context(db: DB): Context {
  if (!contexts.has(db)) configureGalleryMedia(db, {});
  return contexts.get(db)!;
}
function schema(db: DB): void {
  db.exec(`CREATE TABLE IF NOT EXISTS gallery_media (
    original_hash TEXT PRIMARY KEY,
    thumbnail_hash TEXT,
    width INTEGER NOT NULL DEFAULT 0, height INTEGER NOT NULL DEFAULT 0,
    thumbnail_width INTEGER NOT NULL DEFAULT 0, thumbnail_height INTEGER NOT NULL DEFAULT 0,
    mime TEXT NOT NULL DEFAULT '', thumbnail_mime TEXT NOT NULL DEFAULT '',
    byte_length INTEGER NOT NULL DEFAULT 0, thumbnail_byte_length INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK(status IN ('ready','unavailable')),
    version INTEGER NOT NULL DEFAULT 1,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, checked_at INTEGER NOT NULL DEFAULT 0
  ); CREATE INDEX IF NOT EXISTS idx_gallery_media_status ON gallery_media(status,updated_at);
  CREATE TABLE IF NOT EXISTS gallery_cache_evictions (original_hash TEXT PRIMARY KEY);`);
}
function rowFor(db: DB, hash: string): MediaRow | undefined {
  try { return db.prepare('SELECT * FROM gallery_media WHERE original_hash=?').get(hash) as unknown as MediaRow | undefined; }
  catch { return undefined; }
}
function unavailable(db: DB, hash: string): void {
  try { db.prepare("UPDATE gallery_media SET status='unavailable',updated_at=?,checked_at=? WHERE original_hash=?")
    .run(Date.now(), Date.now(), hash); } catch { /* read-only databases remain read-only */ }
}

/** Pure SQL predicate: intentionally does not migrate, stat, read, decode, or repair. */
export function galleryReady(db: DB, hash: string): boolean {
  if (!validHash(hash)) return false;
  try { return !!db.prepare("SELECT 1 FROM gallery_media WHERE original_hash=? AND status='ready' AND version=? AND length(thumbnail_hash)=64").get(hash, VERSION); }
  catch { return false; }
}

// Read dimensions before handing bytes to a native decoder. Only known raster encodings
// are admitted; header dimensions and decoded dimensions must agree. No SVG/AVIF/etc.
function header(body: Buffer): { width: number; height: number; mime: string } | null {
  if (!Buffer.isBuffer(body) || !body.length || body.length > MAX_BYTES) return null;
  let width = 0, height = 0, mime = '';
  if (body.length >= 33 && body.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    && body.readUInt32BE(8) === 13 && body.toString('latin1', 12, 16) === 'IHDR') {
    width = body.readUInt32BE(16); height = body.readUInt32BE(20); mime = 'image/png';
    // APNG may allocate many frames despite a small IHDR; only static PNG is admitted.
    let p = 8, ended = false;
    while (p + 12 <= body.length) {
      const length = body.readUInt32BE(p), type = body.toString('latin1', p + 4, p + 8);
      if (length > body.length - p - 12 || type === 'acTL' || type === 'fcTL' || type === 'fdAT') return null;
      p += length + 12;
      if (type === 'IEND') { ended = length === 0; break; }
    }
    if (!ended) return null;
  } else if (body.length >= 13 && ['GIF87a', 'GIF89a'].includes(body.toString('latin1', 0, 6))) {
    width = body.readUInt16LE(6); height = body.readUInt16LE(8); mime = 'image/gif';
    // Reject out-of-canvas frame descriptors and a large animation before native
    // decoding (some decoders eagerly allocate multiple frames).
    let p = 13 + ((body[10]! & 128) ? 3 * (1 << ((body[10]! & 7) + 1)) : 0), frames = 0;
    const blocks = () => { while (p < body.length) { const n = body[p++]!; if (!n) return true; p += n; } return false; };
    let ended = false;
    while (p < body.length) {
      const marker = body[p++]!;
      if (marker === 0x3b) { ended = true; break; }
      if (marker === 0x21) { p++; if (!blocks()) return null; }
      else if (marker === 0x2c) {
        if (p + 9 > body.length) return null;
        const x = body.readUInt16LE(p), y = body.readUInt16LE(p + 2);
        const w = body.readUInt16LE(p + 4), h = body.readUInt16LE(p + 6), packed = body[p + 8]!;
        if (!w || !h || x + w > width || y + h > height || ++frames * width * height > MAX_PIXELS || frames > 256) return null;
        p += 9 + ((packed & 128) ? 3 * (1 << ((packed & 7) + 1)) : 0);
        p++; if (!blocks()) return null;
      } else return null;
    }
    if (!ended || !frames) return null;
  } else if (body.length >= 30 && body.toString('latin1', 0, 4) === 'RIFF' && body.toString('latin1', 8, 12) === 'WEBP') {
    if (body.readUInt32LE(4) + 8 !== body.length) return null;
    const chunk = body.toString('latin1', 12, 16);
    if (chunk === 'VP8X') {
      // Animated WebP can have unbounded aggregate decoded frames; GIF first-frame remains supported.
      if (body[20]! & 2) return null;
      width = 1 + body.readUIntLE(24, 3); height = 1 + body.readUIntLE(27, 3);
    } else if (chunk === 'VP8L' && body[20] === 0x2f) {
      const bits = body.readUInt32LE(21); width = 1 + (bits & 0x3fff); height = 1 + ((bits >>> 14) & 0x3fff);
    } else if (chunk === 'VP8 ' && body.subarray(23, 26).equals(Buffer.from([0x9d, 1, 0x2a]))) {
      width = body.readUInt16LE(26) & 0x3fff; height = body.readUInt16LE(28) & 0x3fff;
    } else return null;
    mime = 'image/webp';
  } else if (body.length >= 4 && body[0] === 255 && body[1] === 216) {
    let p = 2;
    while (p < body.length) {
      if (body[p++] !== 255) return null;
      while (body[p] === 255) p++;
      const marker = body[p++];
      if (marker === undefined || marker === 0xda || marker === 0xd9) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (p + 2 > body.length) return null;
      const n = body.readUInt16BE(p); if (n < 2 || p + n > body.length) return null;
      if ([0xc0, 0xc1, 0xc2].includes(marker)) {
        if (n < 8) return null;
        height = body.readUInt16BE(p + 3); width = body.readUInt16BE(p + 5); break;
      }
      p += n;
    }
    mime = 'image/jpeg';
  }
  return width > 0 && height > 0 && width * height <= MAX_PIXELS && width <= 40_000 && height <= 40_000
    ? { width, height, mime } : null;
}
function verified(store: VisionMediaStore | undefined, hash: string): VisionMedia | null {
  if (!store || !validHash(hash)) return null;
  try {
    const result = store.read(hash);
    if (!result || !Buffer.isBuffer(result.body) || !result.body.length || result.body.length > MAX_BYTES || sha(result.body) !== hash) return null;
    const info = header(result.body);
    return info ? { body: result.body, mime: info.mime } : null;
  } catch { return null; }
}
function validatePngPixels(body: Buffer, width: number, height: number): void {
  // Skia may accept a PNG header and silently draw transparent pixels after an
  // IDAT failure. Validate bounded decompression as well as native loadImage.
  const channels = new Map([[0, 1], [2, 3], [3, 1], [4, 2], [6, 4]]).get(body[25]!);
  const depth = body[24]!;
  if (!channels || ![1, 2, 4, 8, 16].includes(depth) || body[26] !== 0 || body[27] !== 0 || body[28]! > 1) throw new Error('Invalid PNG encoding');
  const lengths: number[] = [];
  const pass = (x: number, y: number, dx: number, dy: number) => {
    const w = Math.max(0, Math.ceil((width - x) / dx)), h = Math.max(0, Math.ceil((height - y) / dy));
    if (w && h) for (let row = 0; row < h; row++) lengths.push(1 + Math.ceil(w * channels * depth / 8));
  };
  if (!body[28]) pass(0, 0, 1, 1);
  else for (const args of [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]) pass(args[0]!, args[1]!, args[2]!, args[3]!);
  const expected = lengths.reduce((sum, n) => sum + n, 0), chunks: Buffer[] = [];
  let p = 8;
  while (p + 12 <= body.length) {
    const length = body.readUInt32BE(p), type = body.toString('latin1', p + 4, p + 8);
    if (type === 'IDAT') chunks.push(body.subarray(p + 8, p + 8 + length));
    p += length + 12; if (type === 'IEND') break;
  }
  const raw = inflateSync(Buffer.concat(chunks), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('Invalid PNG pixels');
  p = 0;
  for (const length of lengths) { if (raw[p]! > 4) throw new Error('Invalid PNG filter'); p += length; }
}
async function decode(body: Buffer) {
  const info = header(body); if (!info) throw new Error('Invalid or oversized image');
  if (info.mime === 'image/png') validatePngPixels(body, info.width, info.height);
  const image = await loadImage(body);
  await image.decode();
  if (image.width !== info.width || image.height !== info.height || image.width * image.height > MAX_PIXELS) throw new Error('Image dimension mismatch');
  return { image, ...info };
}
function metadataMatches(row: MediaRow, original: VisionMedia | null, thumbnail: VisionMedia | null): boolean {
  if (!original || !thumbnail) return false;
  const a = header(original.body), b = header(thumbnail.body);
  return !!a && !!b && a.width === row.width && a.height === row.height && b.width === row.thumbnail_width
    && b.height === row.thumbnail_height && b.width <= 320 && b.height <= 240 && a.mime === row.mime
    && b.mime === 'image/png' && row.thumbnail_mime === b.mime && original.body.length === row.byte_length
    && thumbnail.body.length === row.thumbnail_byte_length;
}

/** Fixed-store read only. Never loads cache, generates a thumbnail, or decodes an image. */
export async function readGalleryMedia(db: DB, hash: string, kind: 'thumbnail' | 'original'): Promise<VisionMedia | null> {
  if (!validHash(hash) || !['thumbnail', 'original'].includes(kind)) return null;
  const row = rowFor(db, hash);
  if (!row || row.status !== 'ready' || row.version !== VERSION || !validHash(row.thumbnail_hash)) return null;
  const io = context(db);
  const result = verified(kind === 'original' ? io.original : io.thumbnail, kind === 'original' ? hash : row.thumbnail_hash);
  const info = result ? header(result.body) : null;
  if (!result || !info || info.mime !== (kind === 'original' ? row.mime : row.thumbnail_mime)
    || result.body.length !== (kind === 'original' ? row.byte_length : row.thumbnail_byte_length)
    || info.width !== (kind === 'original' ? row.width : row.thumbnail_width)
    || info.height !== (kind === 'original' ? row.height : row.thumbnail_height)) {
    unavailable(db, hash); return null;
  }
  return result;
}

/** Call only for successfully described originals. Byte input is snapshotted and SHA checked. */
export function prepareGalleryMedia(db: DB, hash: string, bytes?: Buffer): Promise<boolean> {
  if (!validHash(hash)) return Promise.resolve(false);
  const io = context(db);
  if (io.stopped) return Promise.resolve(false);
  const pending = io.jobs.get(hash); if (pending) return pending;
  // Fail before snapshotting oversized buffers; at most 16 queued jobs / 128 MiB
  // input snapshots per DB, 32 queued globally, and two native decoders globally.
  if (io.jobs.size >= 16 || queue.length >= 32 || (bytes !== undefined && (!Buffer.isBuffer(bytes) || bytes.length > MAX_BYTES))) return Promise.resolve(false);
  const snapshot = bytes === undefined ? undefined : Buffer.from(bytes), epoch = io.epoch;
  const alive = () => !io.stopped && io.epoch === epoch;
  const job = new Promise<boolean>(resolve => { queue.push({ io, resolve, run: async () => {
    if (!alive()) return false;
    try { return await prepare(db, io, hash, snapshot, alive); }
    catch { if (alive()) unavailable(db, hash); return false; }
  } }); }).finally(() => { io.jobs.delete(hash); });
  io.jobs.set(hash, job); pump(); return job;
}
async function prepare(db: DB, io: Context, hash: string, bytes: Buffer | undefined, alive: () => boolean): Promise<boolean> {
  if (!alive()) return false;
  schema(db);
  // Do not publish media if this connection cannot persist the corresponding state.
  db.prepare(`INSERT INTO gallery_media(original_hash,status,created_at,updated_at,attempts) VALUES(?,'unavailable',?,?,1)
    ON CONFLICT(original_hash) DO UPDATE SET attempts=attempts+1,updated_at=excluded.updated_at`).run(hash, Date.now(), Date.now());
  if (!io.original || !io.thumbnail || (bytes !== undefined && (!Buffer.isBuffer(bytes) || !header(bytes) || sha(bytes) !== hash))) {
    unavailable(db, hash); return false;
  }
  const previous = rowFor(db, hash);
  if (previous?.status === 'ready' && previous.version === VERSION && validHash(previous.thumbnail_hash)) {
    const original = verified(io.original, hash), thumbnail = verified(io.thumbnail, previous.thumbnail_hash);
    if (metadataMatches(previous, original, thumbnail)) {
      // Restart/idempotency only decodes the tiny thumbnail, never the ready original.
      await decode(thumbnail!.body);
      if (!alive()) return false;
      if (!metadataMatches(previous, verified(io.original, hash), verified(io.thumbnail, previous.thumbnail_hash))) {
        unavailable(db, hash); return false;
      }
      db.prepare('UPDATE gallery_media SET checked_at=? WHERE original_hash=?').run(Date.now(), hash);
      return true;
    }
    unavailable(db, hash);
  }
  let body = bytes ?? verified(io.original, hash)?.body;
  if (!body && io.local) {
    const recovered = await io.local(hash);
    if (!alive()) return false;
    if (recovered && Buffer.isBuffer(recovered.body) && recovered.body.length <= MAX_BYTES && sha(recovered.body) === hash) body = Buffer.from(recovered.body);
  }
  if (!body || !header(body) || sha(body) !== hash) { unavailable(db, hash); return false; }
  const decoded = await decode(body);
  if (!alive()) return false;
  const scale = Math.min(1, 320 / decoded.width, 240 / decoded.height);
  const width = Math.max(1, Math.round(decoded.width * scale)), height = Math.max(1, Math.round(decoded.height * scale));
  const canvas = createCanvas(width, height);
  canvas.getContext('2d').drawImage(decoded.image, 0, 0, width, height);
  const thumb = canvas.toBuffer('image/png'), thumbnailHash = sha(thumb);
  await decode(thumb);
  if (!alive()) return false;
  if (!io.original.save(hash, body) || !io.thumbnail.save(thumbnailHash, thumb)) { unavailable(db, hash); return false; }
  const storedOriginal = verified(io.original, hash), storedThumbnail = verified(io.thumbnail, thumbnailHash);
  if (!storedOriginal || !storedThumbnail) { unavailable(db, hash); return false; }
  await decode(storedThumbnail.body);
  if (!alive()) return false;
  // Decoding yields to the event loop: recheck publication after that final await.
  if (!verified(io.original, hash) || !verified(io.thumbnail, thumbnailHash)) { unavailable(db, hash); return false; }
  const now = Date.now();
  db.prepare(`UPDATE gallery_media SET thumbnail_hash=?,width=?,height=?,thumbnail_width=?,thumbnail_height=?,
    mime=?,thumbnail_mime='image/png',byte_length=?,thumbnail_byte_length=?,status='ready',version=?,updated_at=?,checked_at=? WHERE original_hash=?`)
    .run(thumbnailHash, decoded.width, decoded.height, width, height, decoded.mime, body.length, thumb.length, VERSION, now, now, hash);
  return true;
}

/** Startup + bounded serial batches. Exact source/scope/hash/description success binding.
 * Ready originals are never decoded again: hourly bounded integrity reads + tiny thumbnail decode.
 * stop cancels queued jobs and prevents in-flight jobs touching stores/DB after awaits.
 */
export function startGalleryMediaPreparation(db: DB, options?: GalleryMediaOptions): { stop(): void; ready: Promise<void> } {
  const existing = workers.get(db); if (existing) return existing;
  if (options) configureGalleryMedia(db, options);
  const io = context(db);
  io.stopped = false;
  let stopped = false, running = false;
  const pass = async () => {
    if (stopped || running) return;
    running = true;
    try {
      schema(db);
      // Independent imported/manual assets survive imagebook cache clearing. Include
      // their exact content hashes in the same bounded offline integrity worker.
      const hasAssets = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sticker_assets'").get();
      const assetSource = hasAssets ? " UNION SELECT id AS hash FROM sticker_assets WHERE length(id)=64 AND id NOT GLOB '*[^0-9a-f]*'" : '';
      const restoredSticker = hasAssets ? " OR EXISTS(SELECT 1 FROM sticker_assets s WHERE s.id=c.hash AND s.category='meme')" : '';
      const hashes = db.prepare(`WITH candidates AS (
        SELECT DISTINCT v.content_hash AS hash FROM vision_sources v
          JOIN vision_descriptions d ON d.content_hash=v.content_hash AND d.scope=v.scope
          JOIN images i ON i.fingerprint=v.fingerprint AND i.desc=d.description
          WHERE i.desc_at>0 AND length(trim(i.desc))>0 AND length(trim(d.description))>0
            AND length(v.content_hash)=64 AND v.content_hash NOT GLOB '*[^0-9a-f]*'
          ${assetSource}
        ) SELECT c.hash FROM candidates c LEFT JOIN gallery_media g ON g.original_hash=c.hash
        WHERE (NOT EXISTS(SELECT 1 FROM gallery_cache_evictions e WHERE e.original_hash=c.hash)${restoredSticker})
          AND (g.original_hash IS NULL OR g.status!='ready' OR g.version!=? OR g.checked_at<?)
        ORDER BY COALESCE(g.updated_at,0),c.hash LIMIT ?`).all(VERSION, Date.now() - CHECK_INTERVAL, io.batch) as Array<{ hash: string }>;
      for (const { hash } of hashes) { if (stopped) break; await prepareGalleryMedia(db, hash); }
    } catch { /* Empty/old/read-only DB or unavailable storage: retry on the next batch. */ }
    finally { running = false; }
  };
  const ready = Promise.resolve().then(pass);
  const timer = setInterval(() => { void pass(); }, io.interval); timer.unref();
  const worker = { ready, stop() {
    if (stopped) return;
    stopped = true; io.stopped = true; io.epoch++; clearInterval(timer); workers.delete(db);
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i]!.io === io) queue.splice(i, 1)[0]!.resolve(false);
  } };
  workers.set(db, worker); return worker;
}

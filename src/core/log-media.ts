// Private, bounded log-image registry. Never log an input URL/path or expose metadata.
import { createHmac, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns';
import type { LookupAddress } from 'node:dns';
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import type { RequestOptions } from 'node:https';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { BlockList, isIP } from 'node:net';
import { join, resolve, sep } from 'node:path';

export interface LogImage { id: string }
export interface LogMediaBytes { body: Buffer; mime: string }
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_RECORDS = 2048;
const MAX_DISK_BYTES = 128 * 1024 * 1024;
const MAX_ACTIVE = 4;
const TIMEOUT_MS = 8000;
const RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const ID = /^[a-f0-9]{64}$/;
const HOSTS = new Set(['multimedia.nt.qq.com.cn', 'gchat.qpic.cn', 'c2cpicdw.qpic.cn']);
const PROJECT_CACHE = resolve(process.cwd(), 'cache');
const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(network, prefix, 'ipv4');
// Only IPv6 global unicast is considered, minus special-purpose/documentation ranges.
for (const [network, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) blocked.addSubnet(network, prefix, 'ipv6');
const global6 = new BlockList(); global6.addSubnet('2000::', 3, 'ipv6');
export function isPublicLogMediaAddress(address: string): boolean {
  const family = isIP(address);
  return family === 4 ? !blocked.check(address, 'ipv4')
    : family === 6 && global6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}
function safeUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string' || !raw || raw.length > 4096 || /[\x00-\x20\x7f\\]/.test(raw)) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || !HOSTS.has(u.hostname) || u.username || u.password || u.port || u.hash) return null;
    // Reject ambiguous parser normalization, empty credentials and *all* explicit ports.
    const authority = /^https:\/\/([^/?#]+)/i.exec(raw)?.[1];
    if (!authority || !HOSTS.has(authority.toLowerCase())) return null;
    return u;
  } catch { return null; }
}
export function logMediaMime(body: Buffer): string | null {
  if (body.length < 12) return null;
  if (body.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && body.subarray(12, 16).toString() === 'IHDR') return 'image/png';
  if (body[0] === 255 && body[1] === 216 && body[2] === 255) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(body.subarray(0, 6).toString())) return 'image/gif';
  if (body.subarray(0, 4).toString() === 'RIFF' && body.subarray(8, 12).toString() === 'WEBP' && ['VP8 ', 'VP8L', 'VP8X'].includes(body.subarray(12, 16).toString())) return 'image/webp';
  return null;
}

/** Injection boundary for offline tests; production always uses native DNS + HTTPS. */
export interface LogMediaTransport {
  resolve: (hostname: string, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;
  request: (options: RequestOptions, callback: (response: IncomingMessage) => void) => ClientRequest;
}
const nativeTransport: LogMediaTransport = {
  resolve: (hostname, callback) => lookup(hostname, { all: true, verbatim: true }, callback),
  request,
};
function download(url: URL, transport: LogMediaTransport, signal?: AbortSignal): Promise<LogMediaBytes> {
  return new Promise((done, fail) => {
    let settled = false;
    let req: ClientRequest | undefined;
    let response: IncomingMessage | undefined;
    const finish = (value?: LogMediaBytes) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      if (!value) { response?.destroy(); req?.destroy(); fail(new Error('Image unavailable')); }
      else done(value);
    };
    const abort = () => finish();
    const timer = setTimeout(abort, TIMEOUT_MS);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) { finish(); return; }
    transport.resolve(url.hostname, (error, addresses) => {
      if (settled) return;
      if (error || !addresses.length || addresses.some(a => !isPublicLogMediaAddress(a.address) || isIP(a.address) !== a.family)) { finish(); return; }
      const pinned = addresses[0]!;
      // The socket's actual lookup is this already validated IP, not a second DNS query.
      const fixedLookup: NonNullable<RequestOptions['lookup']> = (_hostname, options, callback) => {
        if (options.all) callback(null, [pinned]);
        else callback(null, pinned.address, pinned.family);
      };
      try {
        req = transport.request({ protocol: 'https:', hostname: url.hostname, servername: url.hostname,
          port: 443, method: 'GET', path: url.pathname + url.search, lookup: fixedLookup,
          agent: false, rejectUnauthorized: true, maxHeaderSize: 16 * 1024,
          headers: { accept: 'image/png,image/jpeg,image/webp,image/gif', 'accept-encoding': 'identity' },
        }, incoming => {
          response = incoming;
          if (settled) { incoming.destroy(); return; }
          const mime = String(incoming.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
          const length = incoming.headers['content-length'];
          const encoding = incoming.headers['content-encoding'];
          if (incoming.statusCode !== 200 || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mime)
            || (encoding !== undefined && encoding !== 'identity')
            || (length !== undefined && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES))) { finish(); return; }
          let size = 0;
          const chunks: Buffer[] = [];
          incoming.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BYTES) { finish(); return; }
            chunks.push(chunk);
          });
          incoming.once('error', abort); incoming.once('aborted', abort);
          incoming.once('end', () => {
            if (settled) return;
            const body = Buffer.concat(chunks);
            if (logMediaMime(body) !== mime || (length !== undefined && Number(length) !== size)) finish();
            else finish({ body, mime });
          });
        });
        req.once('error', abort); req.end();
      } catch { finish(); }
    });
  });
}

interface Entry { id: string; url?: string; size: number; metadataBytes: number; createdAt: number }
export interface LogMediaRegistry {
  register: (input: { url?: string; file?: string; body?: Buffer }) => LogImage | null;
  load: (id: string, signal?: AbortSignal) => Promise<LogMediaBytes | null>;
}
/** Separate cache roots/transports exist for tests, never from HTTP/user configuration. */
export function createLogMediaRegistry(options: { cacheDir?: string; transport?: LogMediaTransport; now?: () => number } = {}): LogMediaRegistry {
  const cache = resolve(options.cacheDir ?? PROJECT_CACHE);
  const directory = join(cache, 'log-media');
  const transport = options.transport ?? nativeTransport;
  const now = options.now ?? Date.now;
  let entries = new Map<string, Entry>();
  let diskBytes = 0;
  let active = 0;
  let initialized = false;
  let key: Buffer;
  function privateDirectory(): void {
    mkdirSync(cache, { recursive: true });
    if (realpathSync(cache) !== cache) throw new Error('Invalid cache');
    mkdirSync(directory, { mode: 0o700 });
  }
  function readBounded(path: string, maximum: number, verifyCacheFile = false): Buffer {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size < 1 || info.size > maximum) throw new Error('Invalid file');
      if (verifyCacheFile) {
        // Re-check the opened inode, not just the pathname checked before open.
        // Linux /proc/self/fd resolves the descriptor after any concurrent rename.
        const opened = realpathSync(`/proc/self/fd/${fd}`);
        if (!opened.startsWith(cache + sep) || opened.startsWith(directory + sep) || info.nlink !== 1) throw new Error('Invalid file');
      }
      const body = Buffer.alloc(info.size + 1);
      let size = 0;
      while (size < body.length) { const n = readSync(fd, body, size, body.length - size, null); if (!n) break; size += n; }
      if (size !== info.size) throw new Error('Invalid file');
      return body.subarray(0, size);
    } finally { closeSync(fd); }
  }
  /** Only exact, verified private registry files may be deleted. Never key/source files. */
  function removeFiles(id: string): void {
    if (!ID.test(id) || realpathSync(directory) !== directory || lstatSync(directory).isSymbolicLink()) throw new Error('Invalid registry');
    const targets: string[] = [];
    for (const extension of ['json', 'bin']) {
      const target = resolve(directory, `${id}.${extension}`);
      if (target !== join(directory, `${id}.${extension}`)) throw new Error('Invalid registry');
      try {
        const info = lstatSync(target);
        if (!info.isFile() || info.isSymbolicLink() || realpathSync(target) !== target) throw new Error('Invalid registry');
        targets.push(target);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    for (const target of targets) unlinkSync(target);
  }
  function removeEntry(entry: Entry): void {
    removeFiles(entry.id);
    entries.delete(entry.id);
    diskBytes -= entry.metadataBytes + entry.size;
  }
  function pruneExpired(): void {
    const cutoff = now() - RETENTION_MS;
    for (const entry of entries.values()) if (entry.createdAt <= cutoff) removeEntry(entry);
  }
  function ensureCapacity(addedRecords: number, addedBytes: number, protectedId?: string): boolean {
    pruneExpired();
    while (entries.size + addedRecords > MAX_RECORDS || diskBytes + addedBytes > MAX_DISK_BYTES) {
      const oldest = [...entries.values()].find(entry => entry.id !== protectedId);
      if (!oldest) return false;
      removeEntry(oldest);
    }
    return true;
  }
  function init(): void {
    if (initialized) return;
    try { privateDirectory(); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    if (lstatSync(directory).isSymbolicLink() || realpathSync(directory) !== directory || !lstatSync(directory).isDirectory()) throw new Error('Invalid registry');
    const keyPath = join(directory, 'key');
    let nextKey: Buffer;
    try { nextKey = readBounded(keyPath, 32); } catch {
      nextKey = randomBytes(32); writeFileSync(keyPath, nextKey, { flag: 'wx', mode: 0o600 });
    }
    if (nextKey.length !== 32) throw new Error('Invalid registry');
    const names = readdirSync(directory);
    // Corrupt/external overgrowth still fails closed; normal FIFO never reaches this.
    if (names.length > MAX_RECORDS * 2 + 1) throw new Error('Registry full');
    const files = new Map<string, { size: number; mtimeMs: number }>();
    for (const name of names) {
      if (!/^[a-f0-9]{64}\.(?:json|bin)$/.test(name)) continue;
      const info = lstatSync(join(directory, name));
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('Invalid registry');
      files.set(name, { size: info.size, mtimeMs: info.mtimeMs });
    }
    const pending: Entry[] = [];
    for (const [name, info] of files) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      try {
        const meta = JSON.parse(readBounded(join(directory, name), 8192).toString()) as Record<string, unknown>;
        if (meta.id !== id || (meta.url !== undefined && !safeUrl(meta.url))) continue;
        const size = files.get(id + '.bin')?.size ?? 0;
        if (size > MAX_BYTES || (!size && typeof meta.url !== 'string')) continue;
        // Backward compatible with the original registry; new files persist order.
        const createdAt = typeof meta.createdAt === 'number' && Number.isFinite(meta.createdAt)
          ? meta.createdAt : info.mtimeMs;
        pending.push({ id, ...(typeof meta.url === 'string' ? { url: meta.url } : {}), size,
          metadataBytes: info.size, createdAt });
      } catch { /* Bad entries are removed below, never surfaced or logged. */ }
    }
    pending.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    const nextEntries = new Map(pending.map(entry => [entry.id, entry]));
    let nextBytes = nextKey.length + pending.reduce((sum, entry) => sum + entry.metadataBytes + entry.size, 0);
    // Clean crash-orphan/corrupt registry files, not unrelated files or the secret key.
    for (const name of files.keys()) if (!nextEntries.has(name.slice(0, 64))) removeFiles(name.slice(0, 64));
    for (const entry of nextEntries.values()) {
      if (entry.createdAt > now() - RETENTION_MS && nextEntries.size <= MAX_RECORDS && nextBytes <= MAX_DISK_BYTES) continue;
      removeFiles(entry.id); nextEntries.delete(entry.id); nextBytes -= entry.metadataBytes + entry.size;
    }
    // Commit only after all checks/cleanup succeeded; retries cannot double count.
    entries = nextEntries; diskBytes = nextBytes; key = nextKey; initialized = true;
  }
  function persist(id: string, url?: string, body?: Buffer): Entry | null {
    const createdAt = Math.max(now(), ([...entries.values()].at(-1)?.createdAt ?? 0) + 1);
    const metadata = JSON.stringify({ id, ...(url ? { url } : {}), createdAt });
    const metadataBytes = Buffer.byteLength(metadata);
    const addedBytes = (body?.length ?? 0) + metadataBytes;
    if (!ensureCapacity(1, addedBytes)) return null;
    const binary = join(directory, id + '.bin');
    if (body) writeFileSync(binary, body, { flag: 'wx', mode: 0o600 });
    try { writeFileSync(join(directory, id + '.json'), metadata, { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (body) removeFiles(id); throw error; }
    const entry = { id, ...(url ? { url } : {}), size: body?.length ?? 0, metadataBytes, createdAt };
    entries.set(id, entry); diskBytes += addedBytes;
    return entry;
  }
  function register(input: { url?: string; file?: string; body?: Buffer }): LogImage | null {
    try {
      if (!input || typeof input !== 'object') return null;
      // Host-only verified attachment bytes, never exposed as an HTTP/user input.
      if (input.body !== undefined) {
        if (input.url !== undefined || input.file !== undefined || !Buffer.isBuffer(input.body)
          || !input.body.length || input.body.length > MAX_BYTES || !logMediaMime(input.body)) return null;
        init(); pruneExpired();
        const id = createHmac('sha256', key).update('file\0').update(input.body).digest('hex');
        return entries.has(id) || persist(id, undefined, input.body) ? { id } : null;
      }
      // If both are supplied, a local file must still pass all file checks.
      if (input.file !== undefined) {
        if (typeof input.file !== 'string' || !input.file || input.file.length > 4096 || /[\x00-\x1f\x7f]/.test(input.file)) return null;
        const path = resolve(input.file);
        if (!path.startsWith(cache + sep) || path.startsWith(directory + sep) || input.file.split(/[\\/]/).includes('..')) return null;
        init(); pruneExpired();
        const actual = realpathSync(path);
        if (actual !== path || !actual.startsWith(cache + sep) || actual.startsWith(directory + sep)) return null;
        const body = readBounded(actual, MAX_BYTES, true);
        if (!logMediaMime(body)) return null;
        const id = createHmac('sha256', key).update('file\0').update(body).digest('hex');
        return entries.has(id) || persist(id, undefined, body) ? { id } : null;
      }
      const url = safeUrl(input.url);
      if (!url) return null;
      init(); pruneExpired();
      const source = url.href;
      const id = createHmac('sha256', key).update('url\0').update(source).digest('hex');
      return entries.has(id) || persist(id, source) ? { id } : null;
    } catch { return null; }
  }
  async function load(id: string, signal?: AbortSignal): Promise<LogMediaBytes | null> {
    if (!ID.test(id) || signal?.aborted || active >= MAX_ACTIVE) return null;
    active++;
    try {
      init(); pruneExpired();
      const entry = entries.get(id);
      if (!entry) return null;
      if (entry.size) {
        const body = readBounded(join(directory, id + '.bin'), MAX_BYTES);
        const mime = logMediaMime(body);
        return mime ? { body, mime } : null;
      }
      const url = safeUrl(entry.url);
      if (!url) return null;
      const result = await download(url, transport, signal);
      // No waiting queue / shared in-flight request: each disconnect cancels its work.
      pruneExpired();
      if (signal?.aborted || entries.get(id) !== entry) return null;
      if (!entry.size && ensureCapacity(0, result.body.length, id) && entries.get(id) === entry) {
        try {
          writeFileSync(join(directory, id + '.bin'), result.body, { flag: 'wx', mode: 0o600 });
          entry.size = result.body.length; diskBytes += entry.size;
        } catch { /* Races/cache failure do not fail a safe response. */ }
      }
      return result;
    } catch { return null; }
    finally { active--; }
  }
  return { register, load };
}
const defaultRegistry = createLogMediaRegistry();
/** Synchronous low-cost registration: remote URLs are NEVER fetched here. */
export function registerLogMedia(input: { url?: string; file?: string; body?: Buffer }): LogImage | null { return defaultRegistry.register(input); }
export function loadLogMedia(id: string, signal?: AbortSignal): Promise<LogMediaBytes | null> { return defaultRegistry.load(id, signal); }

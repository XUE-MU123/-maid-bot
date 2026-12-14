// Offline content-addressed image storage. No download, AI, logging, TTL, or media deletion.
// Linux /proc/self/fd is required; unsupported platforms fail closed.
import { createHash, randomBytes } from 'node:crypto';
import {
  constants, closeSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readSync, realpathSync, renameSync, statfsSync, unlinkSync, writeSync,
} from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { isAbsolute, join, parse, resolve, sep } from 'node:path';

export interface VisionMedia { body: Buffer; mime: string }
export interface VisionMediaStore {
  save(hash: string, body: Buffer): boolean;
  read(hash: string): VisionMedia | null;
}
const MAX_BYTES = 8 * 1024 * 1024;
const MIN_FREE = 512n * 1024n * 1024n;
const HASH = /^[a-f0-9]{64}$/;
const NOFOLLOW = constants.O_NOFOLLOW;
const DIRECTORY = constants.O_DIRECTORY;
const pause = new Int32Array(new SharedArrayBuffer(4));
const sha256 = (body: Buffer): string => createHash('sha256').update(body).digest('hex');
const fdPath = (fd: number): string => '/proc/self/fd/' + fd;
const stat = (path: string): BigIntStats => lstatSync(path, { bigint: true });
const fstat = (fd: number): BigIntStats => fstatSync(fd, { bigint: true });
const same = (a: BigIntStats, b: BigIntStats): boolean => a.dev === b.dev && a.ino === b.ino;
const code = (error: unknown): string | undefined => (error as NodeJS.ErrnoException)?.code;
function requireSafe(condition: unknown): asserts condition {
  if (!condition) throw new Error('Unavailable media');
}
function imageMime(body: Buffer): string | null {
  // Magic sniffing, not a decoder. SVG/HTML and unknown formats are never served.
  if (body.length >= 33 && body.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    && body.readUInt32BE(8) === 13 && body.toString('latin1', 12, 16) === 'IHDR'
    && body.readUInt32BE(16) > 0 && body.readUInt32BE(20) > 0) return 'image/png';
  if (body.length >= 4 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) return 'image/jpeg';
  if (body.length >= 13 && ['GIF87a', 'GIF89a'].includes(body.toString('latin1', 0, 6))
    && body.readUInt16LE(6) > 0 && body.readUInt16LE(8) > 0) return 'image/gif';
  if (body.length >= 16 && body.toString('latin1', 0, 4) === 'RIFF'
    && body.toString('latin1', 8, 12) === 'WEBP'
    && ['VP8 ', 'VP8L', 'VP8X'].includes(body.toString('latin1', 12, 16))) return 'image/webp';
  return null;
}
interface Directory { fd: number; path: string; identity: BigIntStats }
function checkDirectories(directories: Directory[]): void {
  for (const directory of directories) {
    const current = stat(directory.path);
    requireSafe(current.isDirectory() && same(current, directory.identity)
      && same(fstat(directory.fd), directory.identity)
      && realpathSync(fdPath(directory.fd)) === directory.path);
  }
  const leaf = directories.at(-1)!;
  requireSafe((fstat(leaf.fd).mode & 0o7777n) === 0o700n);
}
function closeDirectories(directories: Directory[]): void {
  for (const directory of directories.reverse()) {
    try { closeSync(directory.fd); } catch { /* fail closed, never log private paths */ }
  }
}
function openDirectories(directory: string, create: boolean): Directory[] {
  requireSafe(process.platform === 'linux' && NOFOLLOW && DIRECTORY);
  const root = parse(directory).root;
  const components = directory.slice(root.length).split(sep).filter(Boolean);
  // Inspect the entire existing chain before creating anything. Never normalize
  // a symlink ancestor into a different apparently safe path.
  let inspected = root;
  for (const component of components) {
    inspected = join(inspected, component);
    try { requireSafe(stat(inspected).isDirectory()); }
    catch (error) { if (code(error) === 'ENOENT') break; throw error; }
  }
  const directories: Directory[] = [];
  try {
    const rootFd = openSync(root, constants.O_RDONLY | DIRECTORY | NOFOLLOW);
    directories.push({ fd: rootFd, path: root, identity: fstat(rootFd) });
    for (const component of components) {
      const parent = directories.at(-1)!;
      const path = join(parent.path, component);
      const anchored = join(fdPath(parent.fd), component);
      let fd: number;
      try { fd = openSync(anchored, constants.O_RDONLY | DIRECTORY | NOFOLLOW); }
      catch (error) {
        if (!create || code(error) !== 'ENOENT') throw error;
        // Pinned descriptors prevent a replaced ancestor symlink redirecting mkdir/open.
        for (const d of directories) requireSafe(same(stat(d.path), d.identity)
          && realpathSync(fdPath(d.fd)) === d.path);
        try { mkdirSync(anchored, { mode: 0o700 }); }
        catch (mkdirError) { if (code(mkdirError) !== 'EEXIST') throw mkdirError; }
        fd = openSync(anchored, constants.O_RDONLY | DIRECTORY | NOFOLLOW);
        try { fsyncSync(parent.fd); } catch (syncError) { closeSync(fd); throw syncError; }
      }
      directories.push({ fd, path, identity: fstat(fd) });
      const entry = directories.at(-1)!;
      requireSafe(entry.identity.isDirectory() && same(stat(path), entry.identity)
        && realpathSync(fdPath(fd)) === path);
    }
    checkDirectories(directories);
    return directories;
  } catch (error) { closeDirectories(directories); throw error; }
}
function fileSafe(fd: number, path: string, anchored: string, directories: Directory[]): BigIntStats {
  checkDirectories(directories);
  const info = fstat(fd);
  requireSafe(info.isFile() && info.nlink === 1n && info.uid === BigInt(process.getuid!())
    && (info.mode & 0o7777n) === 0o600n && same(stat(anchored), info)
    && realpathSync(fdPath(fd)) === path);
  return info;
}
function readFrom(directories: Directory[], hash: string): VisionMedia | null {
  let fd: number | undefined;
  try {
    checkDirectories(directories);
    const directory = directories.at(-1)!;
    const name = hash + '.bin';
    const anchored = join(fdPath(directory.fd), name);
    const before = stat(anchored);
    requireSafe(before.isFile() && before.nlink === 1n && before.size > 0n && before.size <= BigInt(MAX_BYTES));
    fd = openSync(anchored, constants.O_RDONLY | NOFOLLOW | constants.O_NONBLOCK);
    const info = fileSafe(fd, join(directory.path, name), anchored, directories);
    requireSafe(same(before, info) && info.size > 0n && info.size <= BigInt(MAX_BYTES));
    const body = Buffer.alloc(Number(info.size));
    let offset = 0;
    while (offset < body.length) {
      const count = readSync(fd, body, offset, body.length - offset, offset);
      requireSafe(count > 0); offset += count;
    }
    requireSafe(readSync(fd, Buffer.alloc(1), 0, 1, offset) === 0);
    const after = fileSafe(fd, join(directory.path, name), anchored, directories);
    requireSafe(same(info, after) && info.size === after.size
      && info.mtimeNs === after.mtimeNs && info.ctimeNs === after.ctimeNs);
    const mime = imageMime(body);
    requireSafe(mime && sha256(body) === hash);
    return { body, mime };
  } catch { return null; }
  finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* no logging */ } } }
}
function exists(path: string): boolean {
  try { stat(path); return true; } catch (error) { if (code(error) === 'ENOENT') return false; throw error; }
}
function removeOwnedTemporary(path: string | undefined, identity: BigIntStats | undefined): void {
  if (!path || !identity) return;
  try {
    const current = stat(path);
    if (current.isFile() && current.nlink === 1n && same(current, identity)) unlinkSync(path);
  } catch { /* A crash/failed cleanup may leave an inert temp/lock; never touch other files. */ }
}

/** Only call save after successful image description. Reads never create directories.
 * Existing invalid targets are not repaired/overwritten. No age-based eviction.
 * Per-hash exclusive sidecars serialize publishers because Node has no renameat2
 * RENAME_NOREPLACE. A crashed writer's lock fails closed; a committed valid .bin
 * remains readable/idempotent even with a stale lock or low free space.
 */
export function createVisionMediaStore(directory?: string): VisionMediaStore {
  const input = directory ?? resolve(process.cwd(), 'data/vision-media');
  // Reject traversal before resolve() can hide it, including explicitly supplied fd paths.
  const safeInput = typeof input === 'string' && input.length > 0 && !input.includes('\0')
    && !input.includes('\\') && !input.split('/').includes('..');
  const path = safeInput ? resolve(input) : '';
  const usable = safeInput && isAbsolute(path) && path !== parse(path).root;
  return {
    read(hash) {
      if (!usable || typeof hash !== 'string' || hash.length !== 64 || !HASH.test(hash)) return null;
      let directories: Directory[] = [];
      try { directories = openDirectories(path, false); return readFrom(directories, hash); }
      catch { return null; }
      finally { closeDirectories(directories); }
    },
    save(hash, body) {
      if (!usable || typeof hash !== 'string' || hash.length !== 64 || !HASH.test(hash) || !Buffer.isBuffer(body)
        || body.length === 0 || body.length > MAX_BYTES) return false;
      let directories: Directory[] = [];
      let lockFd: number | undefined, tempFd: number | undefined;
      let lockPath: string | undefined, tempPath: string | undefined;
      let lockIdentity: BigIntStats | undefined, tempIdentity: BigIntStats | undefined;
      try {
        // Snapshot first: callers may supply a Buffer backed by shared memory.
        const bytes = Buffer.from(body);
        if (!imageMime(bytes) || sha256(bytes) !== hash) return false;
        directories = openDirectories(path, true);
        const leaf = directories.at(-1)!;
        const anchored = fdPath(leaf.fd);
        const destination = join(anchored, hash + '.bin');
        const existing = (): boolean => {
          if (!readFrom(directories, hash)) return false;
          // A contender may observe rename before the original writer's directory fsync.
          fsyncSync(leaf.fd); checkDirectories(directories); return true;
        };
        if (exists(destination)) return existing();
        const lock = join(anchored, '.' + hash + '.lock');
        const deadline = performance.now() + 100;
        for (;;) {
          checkDirectories(directories);
          try {
            lockFd = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
            lockPath = lock; lockIdentity = fstat(lockFd);
            fchmodSync(lockFd, 0o600);
            fileSafe(lockFd, join(path, '.' + hash + '.lock'), lock, directories);
            break;
          } catch (error) {
            if (lockFd !== undefined || code(error) !== 'EEXIST') throw error;
            if (exists(destination)) return existing();
            let waiting: BigIntStats;
            try { waiting = stat(lock); }
            catch (waitError) { if (code(waitError) === 'ENOENT') continue; throw waitError; }
            requireSafe(waiting.isFile() && waiting.nlink === 1n && waiting.size === 0n
              && waiting.uid === BigInt(process.getuid!()) && (waiting.mode & 0o7777n) === 0o600n);
            // Do not block the bot on a crashed publisher or long-running contender.
            if (Date.now() - Number(waiting.mtimeMs) > 1000 || performance.now() >= deadline) return false;
            Atomics.wait(pause, 0, 0, 10);
          }
        }
        if (exists(destination)) return existing();
        checkDirectories(directories);
        const space = statfsSync(anchored, { bigint: true });
        if (space.bavail * space.bsize < MIN_FREE) return false;
        const tempName = '.' + hash + '.' + randomBytes(16).toString('hex') + '.tmp';
        tempPath = join(anchored, tempName);
        tempFd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
        tempIdentity = fstat(tempFd);
        fchmodSync(tempFd, 0o600);
        fileSafe(tempFd, join(path, tempName), tempPath, directories);
        let offset = 0;
        while (offset < bytes.length) {
          const count = writeSync(tempFd, bytes, offset, bytes.length - offset, offset);
          requireSafe(count > 0); offset += count;
        }
        fsyncSync(tempFd);
        const written = fileSafe(tempFd, join(path, tempName), tempPath, directories);
        requireSafe(written.size === BigInt(bytes.length));
        // All cooperating saves hold this exact exclusive lock through rename+dir fsync.
        fileSafe(lockFd, join(path, '.' + hash + '.lock'), lock, directories);
        if (exists(destination)) return existing();
        renameSync(tempPath, destination);
        tempPath = undefined;
        fsyncSync(leaf.fd);
        return readFrom(directories, hash) !== null;
      } catch { return false; }
      finally {
        for (const fd of [tempFd, lockFd]) if (fd !== undefined) {
          try { closeSync(fd); } catch { /* no sensitive diagnostics */ }
        }
        // Only our own unpublished temp/lock are removed; .bin files are never deleted.
        removeOwnedTemporary(tempPath, tempIdentity);
        removeOwnedTemporary(lockPath, lockIdentity);
        closeDirectories(directories);
      }
    },
  };
}

export function saveVisionMedia(hash: string, body: Buffer): boolean {
  return createVisionMediaStore().save(hash, body);
}
export function readVisionMedia(hash: string): VisionMedia | null {
  return createVisionMediaStore().read(hash);
}

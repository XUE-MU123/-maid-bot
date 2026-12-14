// Entirely offline. Only disposable isolated directories are modified.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createVisionMediaStore, readVisionMedia, saveVisionMedia } from '../src/core/vision-media.ts';

const sha = (body: Buffer): string => createHash('sha256').update(body).digest('hex');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1kAAAAASUVORK5CYII=', 'base64');
const hash = sha(png);
const script = fileURLToPath(import.meta.url);
if (process.argv[2] === '--child') {
  const gate = process.argv[4]!;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(gate)) Atomics.wait(pause, 0, 0, 5);
  process.exit(createVisionMediaStore(process.argv[3]!).save(hash, png) ? 0 : 2);
}
const root = fs.mkdtempSync(join(tmpdir(), 'vision-media-test-'));
const storePath = join(root, 'store');
const store = createVisionMediaStore(storePath);
let cases = 0;
function test(name: string, run: () => void): void {
  try { run(); cases++; } catch (error) { throw new Error(name, { cause: error }); }
}
function isolated(name: string) {
  const directory = join(root, name); fs.mkdirSync(directory, { mode: 0o700 });
  return { directory, store: createVisionMediaStore(directory), file: join(directory, hash + '.bin') };
}
function put(file: string, body = png): void { fs.writeFileSync(file, body, { mode: 0o600 }); }
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('Unexpected network'); };
try {
  test('reads do not create paths', () => {
    assert.equal(store.read(hash), null); assert.equal(fs.existsSync(storePath), false);
  });
  test('strict hash, body, magic, and size validation', () => {
    for (const invalid of ['', '../' + hash, hash.toUpperCase(), hash + '.bin', hash + '\n', '/etc/passwd', 'a'.repeat(63)]) {
      assert.equal(store.save(invalid, png), false); assert.equal(store.read(invalid), null);
    }
    for (const body of [Buffer.alloc(0), Buffer.from('<svg/>'), Buffer.alloc(8 * 1024 * 1024 + 1)])
      assert.equal(store.save(sha(body), body), false);
    assert.equal(store.save('0'.repeat(64), png), false);
    assert.equal(store.save(hash, null as unknown as Buffer), false);
    assert.equal(fs.existsSync(storePath), false);
  });
  test('save/read permissions and inode-preserving idempotency', () => {
    assert.equal(store.save(hash, png), true);
    const file = join(storePath, hash + '.bin'); const before = fs.statSync(file);
    assert.equal(before.mode & 0o777, 0o600); assert.equal(before.nlink, 1);
    assert.equal(fs.statSync(storePath).mode & 0o777, 0o700);
    assert.equal(store.read(hash)?.mime, 'image/png'); assert.deepEqual(store.read(hash)?.body, png);
    assert.equal(store.save(hash, png), true);
    assert.equal(fs.statSync(file).ino, before.ino); assert.equal(fs.statSync(file).mtimeMs, before.mtimeMs);
    assert.deepEqual(fs.readdirSync(storePath), [hash + '.bin']);
    const result = store.read(hash)!; result.body.fill(0);
    assert.deepEqual(store.read(hash)?.body, png);
  });
  test('accepted raster MIME magic, exact 8 MiB allowed', () => {
    const jpeg = Buffer.from([255, 216, 255, 224]);
    const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.from([1, 0, 1, 0, 0, 0, 0])]);
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([8, 0, 0, 0]), Buffer.from('WEBPVP8L')]);
    for (const [body, mime] of [[jpeg, 'image/jpeg'], [gif, 'image/gif'], [webp, 'image/webp']] as const) {
      assert.equal(store.save(sha(body), body), true); assert.equal(store.read(sha(body))?.mime, mime);
    }
    const exact = Buffer.alloc(8 * 1024 * 1024); png.copy(exact);
    assert.equal(store.save(sha(exact), exact), true); assert.equal(store.read(sha(exact))?.body.length, exact.length);
  });
  test('stale temporaries ignored, never garbage collected', () => {
    const item = isolated('stale'); const temp = join(item.directory, '.' + hash + '.old.tmp');
    put(temp); assert.equal(item.store.read(hash), null);
    assert.equal(item.store.save(hash, png), true); assert.equal(fs.existsSync(temp), true);
    fs.utimesSync(item.file, new Date(0), new Date(0)); assert.deepEqual(item.store.read(hash)?.body, png);
  });
  test('corruption and hash mismatch fail closed without overwrite', () => {
    const item = isolated('corrupt'); put(item.file, Buffer.from('corrupt'));
    const before = fs.statSync(item.file).ino;
    assert.equal(item.store.read(hash), null); assert.equal(item.store.save(hash, png), false);
    assert.equal(fs.statSync(item.file).ino, before); assert.equal(fs.readFileSync(item.file).toString(), 'corrupt');
    const mismatch = isolated('mismatch'); const changed = Buffer.from(png); changed[changed.length - 1] ^= 1;
    put(mismatch.file, changed); assert.equal(mismatch.store.read(hash), null);
    assert.equal(mismatch.store.save(hash, png), false); assert.deepEqual(fs.readFileSync(mismatch.file), changed);
  });
  test('symlink media and hardlink media rejected', () => {
    const outside = join(root, 'external.bin'); put(outside);
    const sym = isolated('symlink-file'); fs.symlinkSync(outside, sym.file);
    assert.equal(sym.store.read(hash), null); assert.equal(sym.store.save(hash, png), false);
    const hard = isolated('hardlink-file'); fs.linkSync(outside, hard.file);
    assert.equal(hard.store.read(hash), null); assert.equal(hard.store.save(hash, png), false);
    assert.deepEqual(fs.readFileSync(outside), png);
  });
  test('symlink directory and every existing ancestor rejected before mkdir', () => {
    const external = join(root, 'external'); fs.mkdirSync(external, { mode: 0o700 });
    const alias = join(root, 'alias'); fs.symlinkSync(external, alias, 'dir');
    for (const directory of [alias, join(alias, 'missing', 'store')]) {
      const linked = createVisionMediaStore(directory);
      assert.equal(linked.save(hash, png), false); assert.equal(linked.read(hash), null);
    }
    assert.deepEqual(fs.readdirSync(external), []);
  });
  test('traversal and external fd directories rejected', () => {
    const fd = fs.openSync(storePath, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      for (const directory of [root + '/unused/../escape', '/proc/self/fd/' + fd, root + '/bad\0path']) {
        const invalid = createVisionMediaStore(directory);
        assert.equal(invalid.save(hash, png), false); assert.equal(invalid.read(hash), null);
      }
    } finally { fs.closeSync(fd); }
    assert.equal(fs.existsSync(join(root, 'escape')), false);
  });
  test('unsafe directory/file permissions and special file rejected', () => {
    const dir = isolated('permissions'); fs.chmodSync(dir.directory, 0o755);
    assert.equal(dir.store.save(hash, png), false); assert.equal(dir.store.read(hash), null);
    fs.chmodSync(dir.directory, 0o700); put(dir.file); fs.chmodSync(dir.file, 0o644);
    assert.equal(dir.store.read(hash), null); assert.equal(dir.store.save(hash, png), false);
    const special = isolated('not-file'); fs.mkdirSync(special.file);
    assert.equal(special.store.read(hash), null); assert.equal(special.store.save(hash, png), false);
  });
  test('low disk and statfs failure reject only new writes', () => {
    const original = fs.statfsSync;
    try {
      fs.statfsSync = ((...args: Parameters<typeof fs.statfsSync>) => {
        const result = Reflect.apply(original, fs, args);
        return { ...result, bavail: 1n, bsize: 4096n };
      }) as typeof fs.statfsSync; syncBuiltinESMExports();
      const low = isolated('low-disk'); assert.equal(low.store.save(hash, png), false);
      assert.deepEqual(fs.readdirSync(low.directory), []);
      assert.equal(store.save(hash, png), true); assert.deepEqual(store.read(hash)?.body, png);
      fs.statfsSync = (() => { throw new Error('simulated disk failure'); }) as typeof fs.statfsSync;
      syncBuiltinESMExports(); assert.equal(low.store.save(hash, png), false);
      assert.deepEqual(store.read(hash)?.body, png);
    } finally { fs.statfsSync = original; syncBuiltinESMExports(); }
  });
  test('directory replacement during publication cannot redirect write', () => {
    const item = isolated('replacement'); const moved = item.directory + '-moved';
    const external = join(root, 'replacement-outside'); fs.mkdirSync(external, { mode: 0o700 });
    const original = fs.statfsSync;
    try {
      fs.statfsSync = ((...args: Parameters<typeof fs.statfsSync>) => {
        const result = Reflect.apply(original, fs, args);
        fs.renameSync(item.directory, moved); fs.symlinkSync(external, item.directory, 'dir');
        return result;
      }) as typeof fs.statfsSync; syncBuiltinESMExports();
      assert.equal(item.store.save(hash, png), false);
      assert.deepEqual(fs.readdirSync(external), []); assert.deepEqual(fs.readdirSync(moved), []);
    } finally { fs.statfsSync = original; syncBuiltinESMExports(); }
  });
  test('partial write failure leaves no final or temporary file', () => {
    const item = isolated('write-fail'); const original = fs.writeSync;
    try {
      fs.writeSync = (() => { throw new Error('simulated write failure'); }) as typeof fs.writeSync;
      syncBuiltinESMExports(); assert.equal(item.store.save(hash, png), false);
      assert.deepEqual(fs.readdirSync(item.directory), []);
    } finally { fs.writeSync = original; syncBuiltinESMExports(); }
  });
  test('fsync failure never publishes half a file', () => {
    const item = isolated('sync-fail'); const original = fs.fsyncSync;
    try {
      fs.fsyncSync = (() => { throw new Error('simulated fsync failure'); }) as typeof fs.fsyncSync;
      syncBuiltinESMExports(); assert.equal(item.store.save(hash, png), false);
      assert.deepEqual(fs.readdirSync(item.directory), []);
    } finally { fs.fsyncSync = original; syncBuiltinESMExports(); }
  });
  test('failure after atomic rename leaves only complete committed media', () => {
    const item = isolated('commit-fail'); const original = fs.renameSync;
    try {
      fs.renameSync = ((...args: Parameters<typeof fs.renameSync>) => {
        Reflect.apply(original, fs, args); throw new Error('simulated crash after rename');
      }) as typeof fs.renameSync;
      syncBuiltinESMExports(); assert.equal(item.store.save(hash, png), false);
    } finally { fs.renameSync = original; syncBuiltinESMExports(); }
    assert.deepEqual(item.store.read(hash)?.body, png); assert.equal(item.store.save(hash, png), true);
    assert.deepEqual(fs.readdirSync(item.directory), [hash + '.bin']);
  });
  test('stale crash lock is conservative, committed media remains usable', () => {
    const item = isolated('stale-lock'); const lock = join(item.directory, '.' + hash + '.lock');
    put(lock, Buffer.alloc(0)); fs.utimesSync(lock, new Date(0), new Date(0));
    assert.equal(item.store.save(hash, png), false);
    assert.equal(item.store.read(hash), null); assert.equal(fs.existsSync(lock), true);
    put(item.file); assert.equal(item.store.save(hash, png), true); assert.deepEqual(item.store.read(hash)?.body, png);
  });
  test('default exports resolve lazily against current cwd', () => {
    const cwd = process.cwd(); const isolatedCwd = join(root, 'default-cwd'); fs.mkdirSync(isolatedCwd, { mode: 0o700 });
    try {
      process.chdir(isolatedCwd); assert.equal(readVisionMedia(hash), null);
      assert.equal(saveVisionMedia(hash, png), true); assert.deepEqual(readVisionMedia(hash)?.body, png);
      assert.equal(fs.existsSync(join(isolatedCwd, 'data/vision-media', hash + '.bin')), true);
    } finally { process.chdir(cwd); }
  });
  const concurrent = join(root, 'concurrent'); const gate = join(root, 'gate');
  const workers = Array.from({ length: 8 }, () => new Promise<boolean>((done, fail) => {
    const child = spawn(process.execPath, [script, '--child', concurrent, gate], { stdio: ['ignore', 'ignore', 'pipe'] });
    let errorOutput = ''; child.stderr.on('data', (chunk: Buffer) => { errorOutput += chunk.toString(); });
    child.on('error', fail); child.on('exit', (code) => code === 0 || code === 2
      ? done(code === 0) : fail(new Error('concurrent writer failed: ' + errorOutput)));
  }));
  put(gate, Buffer.alloc(0)); const results = await Promise.all(workers); cases++;
  assert(results.some(Boolean), 'at least one publisher must commit');
  assert.equal(createVisionMediaStore(concurrent).save(hash, png), true, 'post-publication retry is idempotent');
  assert.deepEqual(createVisionMediaStore(concurrent).read(hash)?.body, png);
  assert.deepEqual(fs.readdirSync(concurrent), [hash + '.bin']);
  console.log('vision-media-test: ' + cases + ' offline cases passed (including 8 concurrent processes)');
} finally {
  globalThis.fetch = originalFetch;
  // This path is the exact disposable root returned by mkdtempSync above, not application data.
  assert.equal(resolve(root).startsWith(resolve(tmpdir()) + '/vision-media-test-'), true);
  fs.rmSync(root, { recursive: true, force: true });
}

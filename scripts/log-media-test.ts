// Offline isolation: mock DNS/HTTPS only, temporary cache/gateway, never bot/config/external network.
// Run: node scripts/log-media-test.ts
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createServer, request } from 'node:http';
import type { ClientRequest, IncomingMessage, Server } from 'node:http';
import type { RequestOptions } from 'node:https';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, linkSync, openSync, ftruncateSync, closeSync, unlinkSync, rmSync, realpathSync, readdirSync, statSync, readFileSync, existsSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createLogMediaRegistry, isPublicLogMediaAddress } from '../src/core/log-media.ts';
import type { LogMediaTransport } from '../src/core/log-media.ts';
import { serveLogImage } from '../src/server/log-images.ts';
import { apr1, createGateway } from '../src/server/panel-auth-gateway.ts';

const directory = realpathSync(mkdtempSync(join(tmpdir(), 'maid-log-media-test-')));
const cache = join(directory, 'cache'); mkdirSync(cache);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==', 'base64');
const source = join(cache, 'rendered.png'); writeFileSync(source, png);
const url = 'https://multimedia.nt.qq.com.cn/download?fileid=fixture&rkey=BACKEND_ONLY_SECRET';
let checks = 0;
async function check(name: string, fn: () => unknown | Promise<unknown>) { await fn(); console.log(`ok ${++checks} - ${name}`); }
interface Fixture { status?: number; mime?: string; body?: Buffer; length?: string; encoding?: string; addresses?: string[]; redirect?: string; stalled?: boolean; dnsError?: boolean; hangDns?: boolean }
function mock(fixture: Fixture = {}) {
  let resolves = 0; let requests = 0; let destroyed = 0;
  let lastOptions: RequestOptions | undefined;
  const streams: IncomingMessage[] = [];
  const transport: LogMediaTransport = {
    resolve(hostname, callback) {
      resolves++; assert.equal(hostname, 'multimedia.nt.qq.com.cn');
      if (fixture.hangDns) return;
      queueMicrotask(() => callback(fixture.dnsError ? new Error('PRIVATE URL LEAK') : null,
        (fixture.addresses ?? ['1.1.1.1']).map(address => ({ address, family: address.includes(':') ? 6 : 4 }))));
    },
    request(options, callback) {
      requests++; lastOptions = options;
      const client = new EventEmitter() as ClientRequest;
      client.destroy = (() => { destroyed++; return client; }) as ClientRequest['destroy'];
      client.end = (() => {
        queueMicrotask(() => {
          // Exercise lookup after simulated DNS rebind: no second resolver is invoked.
          (options.lookup as Function)('multimedia.nt.qq.com.cn', {}, (error: Error | null, address: string, family: number) => {
            assert.equal(error, null); assert.equal(address, fixture.addresses?.[0] ?? '1.1.1.1'); assert.equal(family, address.includes(':') ? 6 : 4);
          });
          (options.lookup as Function)('multimedia.nt.qq.com.cn', { all: true }, (error: Error | null, addresses: unknown[]) => { assert.equal(error, null); assert.equal(addresses.length, 1); });
          const stream = new PassThrough() as unknown as IncomingMessage;
          stream.statusCode = fixture.status ?? 200;
          stream.headers = { 'content-type': fixture.mime ?? 'image/png', ...(fixture.length ? { 'content-length': fixture.length } : {}), ...(fixture.redirect ? { location: fixture.redirect } : {}), ...(fixture.encoding ? { 'content-encoding': fixture.encoding } : {}) };
          streams.push(stream); callback(stream);
          if (!fixture.stalled) (stream as unknown as PassThrough).end(fixture.body ?? png);
        });
        return client;
      }) as ClientRequest['end'];
      return client;
    },
  };
  return { transport, release: () => streams.forEach(stream => (stream as unknown as PassThrough).end(fixture.body ?? png)), get resolves() { return resolves; }, get requests() { return requests; }, get destroyed() { return destroyed; }, get options() { return lastOptions; } };
}
let fixtureCounter = 0;
function registry(fixture: Fixture = {}) {
  const m = mock(fixture); const root = join(directory, 'fixture-' + fixtureCounter++);
  return { ...m, mock: m, registry: createLogMediaRegistry({ cacheDir: root, transport: m.transport }) };
}
const servers: Server[] = [];
async function listen(server: Server) {
  servers.push(server);
  await new Promise<void>((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  const address = server.address(); assert(address && typeof address === 'object'); return address.port;
}
const ORIGIN = 'https://log-image.example.test:3211';
function call(port: number, path: string, method = 'GET', headers: Record<string, string> = {}, body?: string): Promise<{ status: number; headers: import('node:http').IncomingHttpHeaders; body: Buffer }> {
  return new Promise((done, fail) => {
    const req = request({ hostname: '127.0.0.1', port, path, method, headers: { host: 'log-image.example.test:3211', 'x-forwarded-proto': 'https', ...headers } }, res => {
      const chunks: Buffer[] = []; res.on('data', c => chunks.push(c)); res.once('error', fail);
      res.once('end', () => done({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
    }); req.once('error', fail); req.setTimeout(2000, () => req.destroy(new Error('Fixture timeout'))); req.end(body);
  });
}
try {
  await check('strict QQ HTTPS allowlist, bounded URL/path and URL credentials/ports reject', () => {
    const r = registry().registry;
    for (const bad of ['http://multimedia.nt.qq.com.cn/x', 'https://multimedia.nt.qq.com.cn:444/x', 'https://multimedia.nt.qq.com.cn:443/x', 'https://@gchat.qpic.cn/x', 'https://u:p@multimedia.nt.qq.com.cn/x',
      'https://127.0.0.1/x', 'https://2130706433/x', 'https://[::1]/x', 'file:///etc/passwd', 'data:image/png;base64,x',
      'https://gchat.qpic.cn.evil.test/x', 'https://evil.gchat.qpic.cn/x', 'https://gchat.qpic.cn./x', 'https://gchat.qpic.cn/x#frag',
      'https://gchat.qpic.cn/\\@127.0.0.1', 'https://gchat.qpic.cn/' + 'a'.repeat(4096), ' https://gchat.qpic.cn/x']) assert.equal(r.register({ url: bad }), null, bad);
    for (const host of ['multimedia.nt.qq.com.cn', 'gchat.qpic.cn', 'c2cpicdw.qpic.cn']) assert(r.register({ url: `https://${host}/x` }));
    assert.equal(r.register({ file: 'x'.repeat(5000) }), null);
  });
  const m = mock(); const r = createLogMediaRegistry({ cacheDir: cache, transport: m.transport });
  const remote = r.register({ url })!;
  await check('registration is synchronous, opaque, lazy and stable with no DNS/HTTPS', () => {
    assert.match(remote.id, /^[a-f0-9]{64}$/); assert.deepEqual(r.register({ url }), remote);
    assert.equal(m.resolves, 0); assert.equal(m.requests, 0); assert.deepEqual(Object.keys(remote), ['id']);
    assert.equal(statSync(join(cache, 'log-media', remote.id + '.json')).mode & 0o777, 0o600);
    assert.equal(statSync(join(cache, 'log-media')).mode & 0o777, 0o700);
  });
  const local = r.register({ file: source })!;
  await check('host-only attachment bytes deduplicate with verified files and preserve private media', async () => {
    assert.deepEqual(r.register({ body: png }), local);
    assert.deepEqual((await r.load(local.id))?.body, png);
    assert.equal(r.register({ body: Buffer.from('<svg/>') }), null);
    assert.equal(r.register({ body: Buffer.alloc(8 * 1024 * 1024 + 1) }), null);
    assert.equal(r.register({ body: png, url }), null);
    assert.equal(r.register({ body: png, file: source }), null);
  });
  await check('local cache regular files copied persistently; traversal/outside/symlinks reject', () => {
    assert(local); assert.equal(r.register({ file: join(cache, '..', 'outside.png') }), null);
    const outside = join(directory, 'outside.png'); writeFileSync(outside, png);
    assert.equal(r.register({ file: outside }), null); assert.equal(r.register({ file: cache }), null);
    const hardlink = join(cache, 'hardlink.png'); linkSync(outside, hardlink); assert.equal(r.register({ file: hardlink }), null);
    const link = join(cache, 'link.png'); symlinkSync(outside, link); assert.equal(r.register({ file: link }), null);
    const linkedInside = join(cache, 'linked-inside.png'); symlinkSync(source, linkedInside); assert.equal(r.register({ file: linkedInside }), null);
    const svg = join(cache, 'not-image.png'); writeFileSync(svg, '<svg/>'); assert.equal(r.register({ file: svg }), null);
    assert.equal(r.register({ file: join(cache, 'log-media', local.id + '.bin') }), null);
    const tooBig = join(cache, 'large.png'); writeFileSync(tooBig, Buffer.alloc(8 * 1024 * 1024 + 1)); assert.equal(r.register({ file: tooBig }), null);
    const symlinkCache = join(directory, 'symlink-cache'); symlinkSync(cache, symlinkCache); assert.equal(createLogMediaRegistry({ cacheDir: symlinkCache }).register({ url }), null);
  });
  await check('persistent registration survives new process, original rendered file deletion', async () => {
    // Verified exact intended fixture file before deletion.
    assert.equal(source, join(directory, 'cache', 'rendered.png')); unlinkSync(source);
    const next = createLogMediaRegistry({ cacheDir: cache, transport: m.transport });
    assert.deepEqual(next.register({ url }), remote); assert.deepEqual((await next.load(local.id))?.body, png);
    const script = `import {createLogMediaRegistry} from './src/core/log-media.ts'; const r=createLogMediaRegistry({cacheDir:process.argv[1]});const b=await r.load(process.argv[2]); if(!b||b.body.toString('base64')!==process.argv[3])process.exit(1);`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, cache, local.id, png.toString('base64')], { cwd: process.cwd(), encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
  });
  await check('IP policy blocks private/reserved/mapped IPv6 and accepts public globals', () => {
    for (const ip of ['0.1.2.3', '10.1.2.3', '100.64.1.2', '127.0.0.1', '169.254.169.254', '172.16.2.3', '192.168.1.2', '192.0.2.1', '198.18.1.2', '198.51.100.2', '203.0.113.1', '224.1.2.3', '255.255.255.255', '::', '::1', '::ffff:127.0.0.1', '::ffff:1.1.1.1', 'fc00::1', 'fe80::1', 'ff02::1', '2001:db8::1', '2002:7f00:1::1', '64:ff9b::7f00:1']) assert(!isPublicLogMediaAddress(ip), ip);
    for (const ip of ['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111']) assert(isPublicLogMediaAddress(ip), ip);
  });
  await check('DNS SSRF and mixed DNS answers never reach request adapter', async () => {
    for (const addresses of [['127.0.0.1'], ['169.254.169.254'], ['::1'], ['::ffff:127.0.0.1'], ['1.1.1.1', '10.0.0.1'], []]) {
      const f = registry({ addresses }); const id = f.registry.register({ url })!;
      assert.equal(await f.registry.load(id.id), null); assert.equal(f.mock.requests, 0);
    }
    const f = registry({ dnsError: true }); assert.equal(await f.registry.load(f.registry.register({ url })!.id), null);
  });
  await check('fixed validated DNS lookup, original TLS hostname, identity bytes and disk cache reuse', async () => {
    const value = await r.load(remote.id); assert.deepEqual(value?.body, png); assert.equal(value?.mime, 'image/png');
    assert.equal(m.resolves, 1); assert.equal(m.requests, 1); assert.equal(m.options?.hostname, 'multimedia.nt.qq.com.cn');
    assert.equal(m.options?.servername, 'multimedia.nt.qq.com.cn'); assert.equal(m.options?.agent, false); assert.equal(m.options?.rejectUnauthorized, true);
    assert.equal(m.options?.port, 443); assert.equal(m.options?.path, '/download?fileid=fixture&rkey=BACKEND_ONLY_SECRET');
    assert.deepEqual((await r.load(remote.id))?.body, png); assert.equal(m.requests, 1);
  });
  await check('redirects denied including allowlisted destinations, no second request', async () => {
    for (const redirect of ['http://127.0.0.1/secret', 'https://gchat.qpic.cn/safe', 'https://example.com/x']) {
      const f = registry({ status: 302, redirect }); assert.equal(await f.registry.load(f.registry.register({ url })!.id), null); assert.equal(f.mock.requests, 1); assert(f.mock.destroyed);
    }
  });
  await check('MIME + magic reject SVG, HTML, mismatches, compressed bytes and length abuse', async () => {
    for (const fixture of [
      { mime: 'image/svg+xml', body: Buffer.from('<svg/>') }, { mime: 'text/html', body: png },
      { mime: 'image/png', body: Buffer.from('<html>SECRET URL</html>') }, { mime: 'image/jpeg', body: png },
      { encoding: 'gzip' }, { length: 'nonsense' }, { length: '10' }, { status: 404 },
      { length: String(8 * 1024 * 1024 + 1) }, { body: Buffer.alloc(8 * 1024 * 1024 + 1) },
    ]) { const f = registry(fixture); assert.equal(await f.registry.load(f.registry.register({ url })!.id), null); }
    for (const [mime, body] of [['image/jpeg', Buffer.from([255,216,255,224,...Array(12).fill(0)])], ['image/gif', Buffer.from('GIF89a' + '\0'.repeat(10))], ['image/webp', Buffer.from('RIFFxxxxWEBPVP8 ')] ] as const) {
      const f = registry({ mime, body }); assert.equal((await f.registry.load(f.registry.register({ url })!.id))?.mime, mime);
    }
  });
  await check('unknown/invalid IDs do not DNS/fetch and failed responses contain no input', async () => {
    const f = registry(); for (const id of ['', '../key', 'x'.repeat(5000), 'a'.repeat(64)]) assert.equal(await f.registry.load(id), null);
    assert.equal(f.mock.requests, 0); assert.equal(f.mock.resolves, 0);
  });
  await check('global concurrency has no waiting queue and abort frees slots/destroys requests', async () => {
    const f = registry({ stalled: true }); const id = f.registry.register({ url })!;
    const controllers = Array.from({ length: 4 }, () => new AbortController());
    const promises = controllers.map(c => f.registry.load(id.id, c.signal));
    await new Promise<void>(done => setImmediate(done));
    assert.equal(f.mock.requests, 4); assert.equal(await f.registry.load(id.id), null);
    controllers.forEach(c => c.abort()); assert((await Promise.all(promises)).every(v => v === null)); assert.equal(f.mock.destroyed, 4);
    const c = new AbortController(); c.abort(); assert.equal(await f.registry.load(id.id, c.signal), null);
  });
  await check('eight second total deadline covers stalled DNS (no external request)', async () => {
    const f = registry({ hangDns: true }); const start = Date.now();
    assert.equal(await f.registry.load(f.registry.register({ url })!.id), null);
    assert(Date.now() - start >= 7900 && Date.now() - start < 10000); assert.equal(f.mock.requests, 0);
  });
  await check('FIFO admits new images at 2048 records, retains stable key and order after restart', async () => {
    const root = join(directory, 'fifo'); const clock = () => 1_800_000_000_000;
    const reg = createLogMediaRegistry({ cacheDir: root, now: clock });
    const ids = Array.from({ length: 2048 }, (_, n) => reg.register({ url: url + '&n=' + n })!.id);
    const store = join(root, 'log-media'); const key = readFileSync(join(store, 'key'));
    assert(reg.register({ url: url + '&n=2048' })); assert.equal(await reg.load(ids[0]!), null);
    assert.equal(existsSync(join(store, ids[0] + '.json')), false); assert.equal(existsSync(join(store, ids[1] + '.json')), true);
    const next = createLogMediaRegistry({ cacheDir: root, now: clock }); assert(next.register({ url: url + '&n=2049' }));
    assert.equal(await next.load(ids[1]!), null); assert.equal(existsSync(join(store, ids[2] + '.json')), true);
    assert.deepEqual(readFileSync(join(store, 'key')), key); assert.equal(readdirSync(store).length, 2049);
  });
  await check('14-day TTL deletes only private copies, keeps key/source, and survives restart', async () => {
    const root = join(directory, 'ttl'); mkdirSync(root); const original = join(root, 'original.png'); writeFileSync(original, png);
    let time = 1_800_000_000_000; const clock = () => time;
    const reg = createLogMediaRegistry({ cacheDir: root, now: clock }); const image = reg.register({ file: original })!;
    const store = join(root, 'log-media'); const key = readFileSync(join(store, 'key'));
    time += 14 * 24 * 60 * 60 * 1000 + 10;
    assert.equal(await reg.load(image.id), null); assert.equal(existsSync(join(store, image.id + '.bin')), false);
    assert(existsSync(original)); assert.deepEqual(readFileSync(join(store, 'key')), key);
    assert.deepEqual(reg.register({ file: original }), image); // key did not rotate
    time += 14 * 24 * 60 * 60 * 1000 + 10;
    const next = createLogMediaRegistry({ cacheDir: root, now: clock }); assert.equal(await next.load(image.id), null);
    assert(next.register({ url })); assert(existsSync(original)); assert.deepEqual(readFileSync(join(store, 'key')), key);
  });
  await check('legacy metadata without createdAt remains readable and expires by mtime', async () => {
    const root = join(directory, 'legacy'); mkdirSync(root); const original = join(root, 'original.png'); writeFileSync(original, png);
    let time = 1_800_000_000_000; const reg = createLogMediaRegistry({ cacheDir: root, now: () => time });
    const image = reg.register({ file: original })!; const metadata = join(root, 'log-media', image.id + '.json');
    writeFileSync(metadata, JSON.stringify({ id: image.id })); utimesSync(metadata, time / 1000, time / 1000);
    const next = createLogMediaRegistry({ cacheDir: root, now: () => time }); assert.deepEqual((await next.load(image.id))?.body, png);
    time += 14 * 24 * 60 * 60 * 1000 + 1;
    assert.equal(await next.load(image.id), null); assert(existsSync(original));
  });
  await check('crash-orphan cleanup recovers disk budget without deleting key or source files', () => {
    const root = join(directory, 'disk-budget'); const reg = createLogMediaRegistry({ cacheDir: root }); const image = reg.register({ url })!;
    const store = join(root, 'log-media'); const key = readFileSync(join(store, 'key'));
    for (let n = 0; n < 17; n++) {
      const id = String(n).padStart(64, 'a'); const fd = openSync(join(store, id + '.bin'), 'wx', 0o600);
      try { ftruncateSync(fd, 8 * 1024 * 1024); } finally { closeSync(fd); }
    }
    assert(createLogMediaRegistry({ cacheDir: root }).register({ url: url + '&new=1' }));
    assert.equal(readdirSync(store).length, 3); assert(existsSync(join(store, image.id + '.json'))); assert.deepEqual(readFileSync(join(store, 'key')), key);
  });
  await check('128MiB budget evicts oldest on registration and download caching', async () => {
    const root = join(directory, 'bytes'); mkdirSync(root); const original = join(root, 'rendered.png');
    const huge = Buffer.alloc(8 * 1024 * 1024); png.copy(huge);
    const transport = mock({ body: huge }); const reg = createLogMediaRegistry({ cacheDir: root, transport: transport.transport });
    const ids: string[] = [];
    for (let n = 0; n < 16; n++) { huge.writeUInt32BE(n, huge.length - 4); writeFileSync(original, huge); ids.push(reg.register({ file: original })!.id); }
    const store = join(root, 'log-media'); assert.equal(existsSync(join(store, ids[0] + '.bin')), false);
    const remote = reg.register({ url })!; assert(await reg.load(remote.id));
    assert.equal(existsSync(join(store, ids[1] + '.bin')), false); assert(existsSync(original));
    const total = readdirSync(store).reduce((sum, name) => sum + statSync(join(store, name)).size, 0);
    assert(total <= 128 * 1024 * 1024); assert(existsSync(join(store, remote.id + '.bin')));
  });
  await check('active download evicted by TTL cannot recreate orphan blobs', async () => {
    const root = join(directory, 'active-evict'); let time = 1_800_000_000_000;
    const transport = mock({ stalled: true }); const reg = createLogMediaRegistry({ cacheDir: root, transport: transport.transport, now: () => time });
    const image = reg.register({ url })!; const pending = reg.load(image.id);
    await new Promise<void>(done => setImmediate(done)); time += 14 * 24 * 60 * 60 * 1000 + 10;
    assert(reg.register({ url: url + '&new=1' })); transport.release(); assert.equal(await pending, null);
    assert.equal(existsSync(join(root, 'log-media', image.id + '.bin')), false);
    const fifoRoot = join(directory, 'active-fifo'); const delayed = mock({ stalled: true });
    const fifo = createLogMediaRegistry({ cacheDir: fifoRoot, transport: delayed.transport }); const oldest = fifo.register({ url })!;
    const active = fifo.load(oldest.id); await new Promise<void>(done => setImmediate(done));
    for (let n = 0; n < 2048; n++) assert(fifo.register({ url: url + '&fifo=' + n }));
    delayed.release(); assert.equal(await active, null);
    assert.equal(existsSync(join(fifoRoot, 'log-media', oldest.id + '.bin')), false);
  });
  await check('same-id parallel downloads return bytes and persist exactly one cached copy', async () => {
    const root = join(directory, 'parallel-copy'); const transport = mock({ stalled: true });
    const reg = createLogMediaRegistry({ cacheDir: root, transport: transport.transport }); const image = reg.register({ url })!;
    const pending = [reg.load(image.id), reg.load(image.id)]; await new Promise<void>(done => setImmediate(done)); transport.release();
    const results = await Promise.all(pending); results.forEach(result => assert.deepEqual(result?.body, png));
    assert.equal(readdirSync(join(root, 'log-media')).length, 3);
    assert.deepEqual((await reg.load(image.id))?.body, png); assert.equal(transport.requests, 2);
  });
  await check('failed initialization retries do not commit partial maps or byte accounting', async () => {
    const root = join(directory, 'init-retry'); const first = createLogMediaRegistry({ cacheDir: root }); const image = first.register({ url })!;
    const store = join(root, 'log-media'); const poison = join(store, 'f'.repeat(64) + '.bin'); symlinkSync(source, poison);
    const next = createLogMediaRegistry({ cacheDir: root }); assert.equal(next.register({ url: url + '&new=1' }), null);
    // Verify exact registry fixture path before unlinking the deliberately hostile symlink.
    assert.equal(poison, join(directory, 'init-retry', 'log-media', 'f'.repeat(64) + '.bin')); unlinkSync(poison);
    assert.deepEqual(next.register({ url }), image); assert(next.register({ url: url + '&new=1' }));
    assert.equal(readdirSync(store).length, 3);
  });
  let upstreamCalls = 0; let lastAccept: string | undefined;
  const upstreamPort = await listen(createServer((req, res) => { upstreamCalls++; lastAccept = req.headers.accept; void serveLogImage(req, res, new URL(req.url!, 'http://local'), r.load); }));
  const web = join(directory, 'web'); mkdirSync(join(web, 'assets'), { recursive: true }); writeFileSync(join(web, 'index.html'), '<!doctype html>fixture');
  const credentials = join(directory, 'htpasswd'); writeFileSync(credentials, `fixture:${apr1('fixture-password', 'fixture')}\n`);
  const port = await listen(createGateway({ publicOrigin: ORIGIN, webRoot: web, htpasswdPath: credentials, upstreamPort }));
  const path = '/api/log-images/' + local.id;
  await check('temporary gateway rejects unauthenticated image requests before upstream access', async () => {
    for (const suffix of ['', '?thumb=1']) { const reply = await call(port, path + suffix); assert.equal(reply.status, 401); assert(!reply.body.includes(png)); }
    assert.equal(upstreamCalls, 0);
  });
  await check('route aborts in-flight load when browser disconnects', async () => {
    let begun!: () => void; let cancelled!: () => void;
    const begin = new Promise<void>(done => { begun = done; });
    const abort = new Promise<void>(done => { cancelled = done; });
    const cancelPort = await listen(createServer((req, res) => {
      void serveLogImage(req, res, new URL(req.url!, 'http://local'), (_id, signal) => new Promise(done => {
        signal!.addEventListener('abort', () => { cancelled(); done(null); }, { once: true }); begun();
      }));
    }));
    const client = request({ hostname: '127.0.0.1', port: cancelPort, path }); client.on('error', () => {}); client.end();
    await begin; client.destroy(); await abort;
  });
  const login = await call(port, '/api/auth/login', 'POST', { origin: ORIGIN, 'content-type': 'application/json' }, JSON.stringify({ username: 'fixture', password: 'fixture-password' }));
  assert.equal(login.status, 200); const cookie = login.headers['set-cookie']![0]!.split(';')[0]!;
  await check('authenticated gateway proxies safe original/thumbnail bytes, private/no-store/nosniff', async () => {
    for (const suffix of ['', '?thumb=1']) {
      const reply = await call(port, path + suffix, 'GET', { cookie });
      assert.equal(reply.status, 200); assert.deepEqual(reply.body, png); assert.equal(reply.headers['content-type'], 'image/png');
      assert.equal(reply.headers['cache-control'], 'private, no-store'); assert.equal(reply.headers['x-content-type-options'], 'nosniff');
      assert(!JSON.stringify(reply.headers).includes('BACKEND_ONLY_SECRET')); assert(!JSON.stringify(reply.headers).includes(directory));
    }
    assert(lastAccept?.startsWith('image/png'));
  });
  await check('image endpoint is GET-only at gateway, even with valid cookie/CSRF', async () => {
    const csrf = JSON.parse(login.body.toString()).csrfToken; const count = upstreamCalls;
    for (const method of ['HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS']) assert.equal((await call(port, path, method, { cookie, origin: ORIGIN, 'x-csrf-token': csrf })).status, 405);
    assert.equal(upstreamCalls, count);
  });
  await check('unknown IDs and arbitrary URL query/traversal get fixed non-leaking errors', async () => {
    for (const bad of ['/api/log-images/' + 'a'.repeat(64), path + '?url=http://127.0.0.1/secret', path + '?thumb=2', path + '?thumb=1&thumb=1', '/api/log-images/notid']) {
      const reply = await call(port, bad, 'GET', { cookie }); assert.equal(reply.status, 404); assert.equal(reply.body.toString(), 'Not found');
      assert(!reply.body.toString().includes(directory)); assert(!reply.body.toString().includes('rkey'));
    }
    assert.equal((await call(port, '/api/log-images/%2e%2e/key', 'GET', { cookie })).status, 400);
  });
  console.log(`PASS ${checks} isolated log-media checks (no external network)`);
} finally {
  await Promise.all(servers.map(server => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); })));
  // Only delete the exact private fixture root we created and resolved above.
  assert(directory.startsWith(realpathSync(tmpdir()) + '/maid-log-media-test-')); assert.equal(realpathSync(directory), directory);
  rmSync(directory, { recursive: true, force: true });
}

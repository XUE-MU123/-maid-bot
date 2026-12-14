// 完全离线：真实 node:http 解析器 + 内存 Duplex；不建 TCP 连接、不访问 DNS/QQ/模型。
import assert from 'node:assert/strict';
import http from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { LookupAddress } from 'node:dns';
import { Duplex, Readable } from 'node:stream';
import { gzipSync, brotliCompressSync, deflateSync } from 'node:zlib';
import { mock } from 'node:test';
import { createWebReader, WEB_TIMEOUT_MS } from '../src/modules/web-reader.ts';
import type { WebReaderDeps } from '../src/modules/web-reader.ts';
import type { ToolResult } from '../src/core/types.ts';

let checks = 0;
async function test(name: string, fn: () => Promise<void>) {
  await fn(); checks++; console.log('PASS ' + name);
}
const turn = () => new Promise<void>(resolve => setImmediate(resolve));
async function flushIO(count = 4) { for (let i = 0; i < count; i++) await turn(); }
function document(result: ToolResult): { text: string } {
  assert.equal(result.ok, true, result.content);
  return JSON.parse(result.content.slice(result.content.indexOf('\n') + 1));
}

/** 唯一的“连接”实现。Agent.createConnection 总是返回它，绝不调用 net.connect。 */
class MemorySocket extends Duplex {
  connecting = false;
  private started = false;
  private readonly chunks: Buffer[];
  private readonly finish: boolean;
  constructor(chunks: Buffer[], finish: boolean) { super(); this.chunks = chunks; this.finish = finish; }
  _read() {}
  _write(_chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    callback();
    if (this.started) return;
    this.started = true;
    setImmediate(() => {
      if (this.destroyed) return;
      for (const chunk of this.chunks) this.push(chunk);
      if (this.finish) this.push(null);
    });
  }
  setTimeout() { return this; }
  setNoDelay() { return this; }
  setKeepAlive() { return this; }
}

type Encoding = 'gzip' | 'br' | 'deflate';
interface Page {
  text: string;
  encoding?: Encoding;
  chunked?: boolean;
  truncate?: number;
  stalled?: boolean;
  fragmentBytes?: number;
}
function network(page: Page) {
  const sockets: MemorySocket[] = [];
  const responses: IncomingMessage[] = [];
  const stages = new Set<Readable>();
  const stageCloses: Promise<void>[] = [];
  const observed = new WeakSet<Readable>();
  let lookups = 0, requests = 0;
  // 只旁观 pipe 目标，以确认超时后 meter/解压器均关闭；转发参数、返回值不变。
  function observePipes(source: Readable) {
    if (observed.has(source)) return;
    observed.add(source);
    const originalPipe = source.pipe.bind(source);
    source.pipe = ((destination: NodeJS.WritableStream, options?: { end?: boolean }) => {
      if (destination instanceof Readable && !stages.has(destination)) {
        stages.add(destination);
        stageCloses.push(new Promise<void>(resolve => destination.once('close', resolve)));
        observePipes(destination);
      }
      return originalPipe(destination, options);
    }) as typeof source.pipe;
  }
  const plain = Buffer.from(page.text);
  const compressed = page.encoding === 'gzip' ? gzipSync(plain)
    : page.encoding === 'br' ? brotliCompressSync(plain)
      : page.encoding === 'deflate' ? deflateSync(plain) : plain;
  const sent = compressed.subarray(0, page.stalled ? Math.max(1, compressed.length - 2)
    : Math.max(0, compressed.length - (page.truncate ?? 0)));
  let body = sent;
  if (page.chunked) {
    const chunks: Buffer[] = [];
    for (let i = 0; i < sent.length; i += 5) {
      const piece = sent.subarray(i, i + 5);
      chunks.push(Buffer.from(piece.length.toString(16) + '\r\n'), piece, Buffer.from('\r\n'));
    }
    chunks.push(Buffer.from('0\r\n\r\n'));
    body = Buffer.concat(chunks);
  }
  const header = Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\n'
    + (page.chunked ? 'Transfer-Encoding: chunked\r\n' : `Content-Length: ${compressed.length}\r\n`)
    + (page.encoding ? `Content-Encoding: ${page.encoding}\r\n` : '')
    + 'Connection: close\r\n\r\n');
  const chunks = [header];
  for (let i = 0; i < body.length; i += page.fragmentBytes ?? 7)
    chunks.push(body.subarray(i, i + (page.fragmentBytes ?? 7)));
  const agent = new http.Agent({ keepAlive: false });
  agent.createConnection = () => {
    const socket = new MemorySocket(chunks, !page.stalled);
    sockets.push(socket);
    return socket;
  };
  const deps: WebReaderDeps = {
    lookup: async () => { lookups++; return [{ address: '8.8.8.8', family: 4 }]; },
    request: (url, options, callback) => {
      assert.equal(url.protocol, 'http:', 'HTTP fixture must never fall through to a real HTTPS connection');
      requests++;
      return http.request(url, { ...options, agent }, response => {
        responses.push(response);
        observePipes(response);
        callback(response);
      });
    },
  };
  return { deps, sockets, responses, stages, stageCloses, close: () => agent.destroy(),
    requests: () => requests, lookups: () => lookups };
}

const publicUrl = 'http://example.com/offline-test';
const text = '真实 HTTP 解析：中文 😀 / café / 日本語\n' + '正文 abc123 '.repeat(30);
for (const encoding of [undefined, 'gzip', 'br', 'deflate'] as const) {
  await test('真实HTTP分片保留完整UTF8正文：' + (encoding ?? 'identity'), async () => {
    const n = network({ text, encoding, fragmentBytes: 1 });
    try {
      assert.equal(document(await createWebReader(n.deps)(publicUrl)).text, text.trim());
      assert.equal(n.requests(), 1); assert.equal(n.lookups(), 1);
      await flushIO();
      assert(n.sockets.every(socket => socket.destroyed));
    } finally { n.close(); }
  });
}
await test('真实HTTP chunked framing跨片读取并解压gzip', async () => {
  const n = network({ text, encoding: 'gzip', chunked: true, fragmentBytes: 1 });
  try { assert.equal(document(await createWebReader(n.deps)(publicUrl)).text, text.trim()); }
  finally { n.close(); }
});
await test('接管前已经截断的gzip及时失败，不等待15秒deadline', async () => {
  const n = network({ text, encoding: 'gzip', truncate: 2 });
  mock.timers.enable({ apis: ['setTimeout'] });
  let pending: Promise<ToolResult> | undefined;
  try {
    let settled = false;
    pending = createWebReader(n.deps)(publicUrl).then(result => { settled = true; return result; });
    await flushIO(8);
    assert.equal(n.responses.length, 1);
    assert(n.responses[0].errored, 'Fixture must exercise an already-errored IncomingMessage');
    assert.equal(settled, true, 'Truncated gzip must settle without advancing the deadline clock');
    const result = await pending;
    assert.equal(result.ok, false); assert.doesNotMatch(result.content, /15 秒/);
    assert(n.sockets.every(socket => socket.destroyed));
  } finally {
    mock.timers.tick(WEB_TIMEOUT_MS + 1);
    n.close();
    if (pending) await pending;
    mock.timers.reset();
    await flushIO();
  }
});
await test('四路gzip响应超时关闭解压器与socket，并归还全部并发位', async () => {
  const stalled = network({ text, encoding: 'gzip', stalled: true });
  const success = network({ text: '超时后的新读取成功' });
  const pending: Promise<ToolResult>[] = [];
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    for (let i = 0; i < 4; i++) pending.push(createWebReader(stalled.deps)(publicUrl));
    await flushIO(8);
    assert.equal(stalled.responses.length, 4);
    assert.equal([...stalled.stages].filter(stage => stage.constructor.name === 'Gunzip').length, 4);
    const overflow = await createWebReader(stalled.deps)(publicUrl);
    assert.equal(overflow.ok, false); assert.match(overflow.content, /繁忙/);
    assert.equal(stalled.lookups(), 4);
    mock.timers.tick(WEB_TIMEOUT_MS + 1);
    for (const result of await Promise.all(pending)) {
      assert.equal(result.ok, false); assert.match(result.content, /15 秒/);
    }
    await Promise.all(stalled.stageCloses);
    await flushIO();
    assert([...stalled.stages].every(stage => stage.destroyed), 'All decoder/meter stages must close');
    assert(stalled.sockets.every(socket => socket.destroyed));
    assert(stalled.responses.every(response => response.destroyed));
    const retried = await Promise.all(Array.from({ length: 4 }, () => createWebReader(success.deps)(publicUrl)));
    for (const result of retried) assert.equal(document(result).text, '超时后的新读取成功');
    assert.equal(success.requests(), 4, 'All four concurrency slots must be reusable');
  } finally {
    mock.timers.tick(WEB_TIMEOUT_MS + 1);
    stalled.close(); success.close();
    await Promise.allSettled(pending);
    mock.timers.reset();
    await flushIO();
  }
});
await test('慢DNS超时仍占并发位，实际解析完成才释放且绝不迟发请求', async () => {
  const releases: Array<(addresses: LookupAddress[]) => void> = [];
  const pending: Promise<ToolResult>[] = [];
  let requests = 0;
  const deps: WebReaderDeps = {
    lookup: () => new Promise(resolve => releases.push(resolve)),
    request: () => { requests++; throw new Error('Timed out DNS must never initiate HTTP'); },
  };
  const success = network({ text: '慢DNS清理后的新读取成功' });
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    for (let i = 0; i < 4; i++) pending.push(createWebReader(deps)(publicUrl));
    assert.equal(releases.length, 4);
    mock.timers.tick(WEB_TIMEOUT_MS + 1);
    for (const result of await Promise.all(pending)) {
      assert.equal(result.ok, false); assert.match(result.content, /15 秒/);
    }
    const blocked = await createWebReader(deps)(publicUrl);
    assert.equal(blocked.ok, false); assert.match(blocked.content, /繁忙/);
    assert.equal(releases.length, 4, 'Expired callers must not allow more unresolved DNS work');
    releases[0]([{ address: '8.8.8.8', family: 4 }]);
    await flushIO();
    const next = createWebReader(deps)(publicUrl); pending.push(next);
    assert.equal(releases.length, 5, 'Settling one actual DNS job must release exactly one slot');
    const stillBlocked = await createWebReader(deps)(publicUrl);
    assert.equal(stillBlocked.ok, false); assert.match(stillBlocked.content, /繁忙/);
    mock.timers.tick(WEB_TIMEOUT_MS + 1);
    assert.equal((await next).ok, false);
    for (const release of releases) release([{ address: '8.8.8.8', family: 4 }]);
    await flushIO();
    assert.equal(requests, 0, 'No expired DNS result may cause a delayed HTTP request');
    const retried = await Promise.all(Array.from({ length: 4 }, () => createWebReader(success.deps)(publicUrl)));
    for (const result of retried) assert.equal(document(result).text, '慢DNS清理后的新读取成功');
    assert.equal(success.requests(), 4);
  } finally {
    mock.timers.tick(WEB_TIMEOUT_MS + 1);
    for (const release of releases) release([{ address: '8.8.8.8', family: 4 }]);
    success.close();
    await Promise.allSettled(pending);
    mock.timers.reset();
    await flushIO();
  }
});
console.log(`web-reader-http-test ${checks}/${checks}; real TCP connections=0; real DNS/QQ/model requests=0`);

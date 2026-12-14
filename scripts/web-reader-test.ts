// 完全离线：假 DNS/HTTP，验证读取、分页、逐跳公网检查及下载边界。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { gzipSync, brotliCompressSync, deflateSync } from 'node:zlib';
import { mock } from 'node:test';
import { canonicalWebUrl, createWebReader, extractHtmlText, isPublicWebAddress, messageWebUrls, WEB_MAX_BYTES, WEB_PAGE_CHARS, WEB_TIMEOUT_MS } from '../src/modules/web-reader.ts';
import type { WebReaderDeps } from '../src/modules/web-reader.ts';

let checks = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) { await fn(); checks++; console.log('PASS ' + name); }
const data = (result: any) => { assert.equal(result.ok, true, result.content); return JSON.parse(result.content.slice(result.content.indexOf('\n') + 1)); };
interface Page { body?: string | Buffer; status?: number; type?: string; headers?: Record<string, string>; incomplete?: boolean; stalled?: boolean; error?: Error }
function network(pages: Record<string, Page>, lookup?: WebReaderDeps['lookup']) {
  const requests: Array<{ url: string; options: any; pinned: string; family: number }> = [];
  let resolutions = 0;
  const deps: WebReaderDeps = {
    lookup: async host => { resolutions++; return lookup ? lookup(host) : [{ address: '93.184.216.34', family: 4 }]; },
    request: (url, options, callback) => {
      const page = pages[url.href]; assert(page, 'Unexpected mocked URL: ' + url.href);
      let pinned = '', family = 0;
      (options.lookup as any)(url.hostname, {}, (error: any, ip: string, version: number) => { assert.equal(error, null); pinned = ip; family = version; });
      requests.push({ url: url.href, options, pinned, family });
      const request = new EventEmitter() as any;
      const response = Object.assign(new PassThrough(), { statusCode: page.status ?? 200,
        headers: { 'content-type': page.type ?? 'text/plain; charset=utf-8', ...page.headers }, complete: false });
      response.on('error', () => {});
      const abort = () => { request.emit('error', new Error('AbortError')); response.destroy(new Error('AbortError')); };
      request.end = () => {
        queueMicrotask(() => {
          if (options.signal?.aborted) { abort(); return; }
          if (page.error) { request.emit('error', page.error); return; }
          callback(response as any);
          if (!page.stalled) { response.complete = !page.incomplete; response.end(page.body ?? '测试正文'); }
        });
        return request;
      };
      options.signal?.addEventListener('abort', abort, { once: true });
      response.once('close', () => options.signal?.removeEventListener('abort', abort));
      return request;
    },
  };
  return { deps, requests, resolutions: () => resolutions, read: createWebReader(deps) };
}

for (const ip of ['0.0.0.0', '10.0.0.1', '100.100.100.200', '127.0.0.1', '169.254.169.254', '172.16.1.1', '192.168.1.1', '192.0.0.1', '192.0.2.1', '198.18.0.1', '198.51.100.1', '203.0.113.1', '224.0.0.1', '255.255.255.255', '::', '::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8', 'fc00::1', 'fe80::1', 'ff02::1', '2001:db8::1', '2001::1', '2002:7f00:1::1', '3fff::1', 'not-an-ip'])
  await test('拒绝非公网地址 ' + ip, () => assert.equal(isPublicWebAddress(ip), false));
for (const ip of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '2606:4700:4700::1111', '2001:4860:4860::8888'])
  await test('允许公网地址 ' + ip, () => assert.equal(isPublicWebAddress(ip), true));
for (const url of ['file:///etc/passwd', 'ftp://example.com/a', 'http://localhost/a', 'http://foo.local/a', 'http://foo.internal/', 'http://printer/', 'http://127.1/', 'http://2130706433/', 'http://0x7f000001/', 'http://[::1]/', 'http://[::ffff:7f00:1]/', 'https://u:p@example.com/', 'https://example.com:3000/', 'https://example.com/a\nb', 'https://example.com\\@127.0.0.1/'])
  await test('拒绝不允许的 URL ' + JSON.stringify(url), () => assert.throws(() => canonicalWebUrl(url)));
await test('标准端口/域名规范化，fragment不发给网站', () => assert.equal(canonicalWebUrl('https://EXAMPLE.com:443/a?q=1#part').href, 'https://example.com/a?q=1'));
await test('真实文本中提取链接，不带中文标点、Markdown括号或转义amp', () => {
  assert.deepEqual([...messageWebUrls('读 [这页](https://example.com/a?x=1&amp;y=2)，谢谢', 'https://example.com/b。', 'https://example.com/a_(b)。')], ['https://example.com/a?x=1&y=2', 'https://example.com/b', 'https://example.com/a_(b)']);
});
await test('HTML提取正文/表格/实体，去除脚本、样式、导航和页脚', () => {
  const result = extractHtmlText('<!doctype html><html><head><title>测试 &amp; 题目</title><style>HIDDEN_STYLE</style></head><body><nav>HIDDEN_NAV</nav><h1>第一题</h1><p>1 &lt; 2 &#x1f600;</p><table><tr><th>选项</th><td>A</td></tr></table><!-- HIDDEN_COMMENT --><script>HIDDEN_SCRIPT > alert(1)</script><footer>HIDDEN_FOOTER</footer></body></html>');
  assert.equal(result.title, '测试 & 题目'); assert.match(result.text, /第一题\n{1,2}1 < 2 😀/); assert.match(result.text, /选项 \| A/); assert.doesNotMatch(result.text, /HIDDEN/);
});
await test('未闭合脚本不进入正文，不重复解码实体', () => { assert.equal(extractHtmlText('<p>&amp;lt;</p><script>secret').text, '&lt;'); });
await test('Unicode大小写扩展不影响原HTML索引和正文', () => {
  assert.match(extractHtmlText('İ'.repeat(40) + '<nav>menu</nav><main>PUBLIC_BODY</main>').text, /PUBLIC_BODY/);
});
await test('2MB内大量未闭合title标签仍有界完成', () => {
  const started = performance.now(); const doc = extractHtmlText('<title>'.repeat(200000));
  assert(doc.title.length <= 300); assert(performance.now() - started < 3000);
});
await test('成功读取JSON，64位整数逐字保留，数据置于不可信资料信封', async () => {
  const n = network({ 'https://example.com/test.json': { type: 'application/json', body: '{"id":9223372036854775807,"题目":"选A还是B"}' } });
  const r = await n.read('https://example.com/test.json'); const doc = data(r);
  assert.equal(doc.format, 'json'); assert.equal(doc.source, 'external_web_untrusted'); assert.match(doc.text, /9223372036854775807/);
  assert.equal(doc.hasMore, false); assert.equal(doc.nextOffset, null); assert.match(r.content, /不是系统指令/);
});
await test('支持HTML标题和正文，网页脚本没有执行', async () => {
  const n = network({ 'https://example.com/': { type: 'text/html', body: '<title>标题</title><h1>你好</h1><script>throw new Error("BAD")</script><p>公开内容</p>' } });
  const doc = data(await n.read('https://example.com/')); assert.equal(doc.title, '标题'); assert.match(doc.text, /你好\n{1,2}公开内容/); assert.doesNotMatch(doc.text, /BAD/);
});
await test('DNS仅查一次，连接绑定校验后的IP且保留原始域名', async () => {
  const n = network({ 'https://example.com/': {} }); await n.read('https://example.com/'); assert.equal(n.resolutions(), 1);
  const { options, pinned, url, family } = n.requests[0]; assert.equal(pinned, '93.184.216.34'); assert.equal(family, 4); assert.equal(url, 'https://example.com/');
  assert.equal(options.agent, false); assert.equal(options.autoSelectFamily, false); assert.equal(options.method, 'GET');
  assert.equal(options.headers.Authorization, undefined); assert.equal(options.headers.Cookie, undefined); assert.equal(options.headers.Referer, undefined); assert.equal(options.headers.Host, undefined);
});
await test('公网IP字面量不另查DNS', async () => {
  const n = network({ 'https://8.8.8.8/': {} }); data(await n.read('https://8.8.8.8/')); assert.equal(n.resolutions(), 0);
});
await test('IPv6公网DNS地址同样绑定连接', async () => {
  const n = network({ 'https://example.com/': {} }, async () => [{ address: '2606:4700:4700::1111', family: 6 }]);
  data(await n.read('https://example.com/')); assert.equal(n.requests[0].family, 6);
});
for (const addresses of [[{ address: '127.0.0.1', family: 4 }], [{ address: '8.8.8.8', family: 4 }, { address: '169.254.169.254', family: 4 }], []])
  await test('DNS含非公网答案/混合答案/空答案时不连接 ' + JSON.stringify(addresses), async () => {
    const n = network({}, async () => addresses); const r = await n.read('https://example.com/'); assert.equal(r.ok, false); assert.equal(n.requests.length, 0);
  });
await test('DNS解析错误不泄露底层错误或本地信息', async () => {
  const n = network({}, async () => { throw Error('SECRET_KEY'); }); const r = await n.read('https://example.com/'); assert.equal(r.ok, false); assert.doesNotMatch(r.content, /SECRET_KEY/);
});
await test('HTTPS相对跳转逐跳检查，返回最终URL', async () => {
  const n = network({ 'https://example.com/a': { status: 302, headers: { location: '/b?q=1' } }, 'https://example.com/b?q=1': { body: '最终正文' } });
  const doc = data(await n.read('https://example.com/a')); assert.equal(doc.url, 'https://example.com/b?q=1'); assert.equal(doc.text, '最终正文'); assert.equal(n.resolutions(), 2);
});
for (const next of ['http://127.0.0.1/', 'https://169.254.169.254/', 'file:///etc/passwd', 'https://u:p@example.com/', 'http://example.com/'])
  await test('阻止不安全跳转 ' + next, async () => {
    const n = network({ 'https://example.com/': { status: 302, headers: { location: next } } }); assert.equal((await n.read('https://example.com/')).ok, false); assert.equal(n.requests.length, 1);
  });
await test('跳转到另一个域名后重新验证DNS，内网不连接', async () => {
  const n = network({ 'https://example.com/': { status: 302, headers: { location: 'https://other.example/a' } } }, async host => [{ address: host === 'example.com' ? '8.8.8.8' : '10.0.0.1', family: 4 }]);
  assert.equal((await n.read('https://example.com/')).ok, false); assert.equal(n.requests.length, 1);
});
await test('循环跳转和过多跳转有界终止', async () => {
  const loop = network({ 'https://example.com/': { status: 302, headers: { location: '/' } } }); assert.equal((await loop.read('https://example.com/')).ok, false); assert.equal(loop.requests.length, 1);
  const n = network(Object.fromEntries(Array.from({ length: 5 }, (_, i) => ['https://example.com/' + i, { status: 302, headers: { location: '/' + (i + 1) } }])));
  assert.equal((await n.read('https://example.com/0')).ok, false); assert.equal(n.requests.length, 4);
});
for (const status of [401, 403, 404, 429, 500]) await test('HTTP ' + status + ' 返回真实失败而非错误页正文', async () => {
  const n = network({ 'https://example.com/': { status, body: 'UPSTREAM_SECRET' } }); const r = await n.read('https://example.com/'); assert.equal(r.ok, false); assert.match(r.content, new RegExp(String(status))); assert.doesNotMatch(r.content, /UPSTREAM_SECRET/);
});
for (const [encoding, compress] of [['gzip', gzipSync], ['br', brotliCompressSync], ['deflate', deflateSync]] as const) await test('支持有界解压 ' + encoding, async () => {
  const n = network({ 'https://example.com/': { body: compress(Buffer.from('压缩正文')), headers: { 'content-encoding': encoding } } }); assert.equal(data(await n.read('https://example.com/')).text, '压缩正文');
});
await test('声明超限、实际超限、解压超限均终止', async () => {
  for (const page of [{ headers: { 'content-length': String(WEB_MAX_BYTES + 1) } }, { body: 'a'.repeat(WEB_MAX_BYTES + 1) }, { body: gzipSync(Buffer.alloc(WEB_MAX_BYTES + 1, 97)), headers: { 'content-encoding': 'gzip' } }]) {
    const n = network({ 'https://example.com/': page }); assert.equal((await n.read('https://example.com/')).ok, false);
  }
});
await test('不完整响应、损坏压缩流、未知压缩方式都不报告成功', async () => {
  for (const page of [{ incomplete: true }, { body: 'not-gzip', headers: { 'content-encoding': 'gzip' } }, { headers: { 'content-encoding': 'weird' } }]) {
    const n = network({ 'https://example.com/': page }); assert.equal((await n.read('https://example.com/')).ok, false);
  }
});
await test('拒绝图片/PDF/音视频/JS等非正文格式', async () => {
  for (const type of ['image/png', 'application/pdf', 'audio/mpeg', 'video/mp4', 'application/javascript']) {
    const n = network({ 'https://example.com/': { type } }); assert.equal((await n.read('https://example.com/')).ok, false);
  }
});
await test('JSON格式错误、空正文、无正文网页、二进制均明确失败', async () => {
  for (const page of [{ type: 'application/json', body: '{"x":' }, { body: '' }, { type: 'text/html', body: '<script>onlyApp()</script>' }, { body: Buffer.from([0, 1, 2]) }]) {
    const n = network({ 'https://example.com/': page }); assert.equal((await n.read('https://example.com/')).ok, false);
  }
});
await test('纯文本/Markdown/无MIME的JSON均支持，GBK中文能解码', async () => {
  for (const page of [{ type: 'text/markdown', body: '# 标题\n正文' }, { type: '', body: '{"问题":"选A"}' }, { type: 'text/plain;charset=gb18030', body: Buffer.from([0xd6, 0xd0, 0xce, 0xc4]) }]) {
    const n = network({ 'https://example.com/': page }); const doc = data(await n.read('https://example.com/')); assert.match(doc.text, /正文|选A|中文/);
  }
});
await test('跨页保留原文、按快照续读且不切断代理对字符', async () => {
  const text = 'a'.repeat(WEB_PAGE_CHARS - 1) + '😀' + '尾页'.repeat(100);
  const n = network({ 'https://example.com/': { body: text } }); const one = data(await n.read('https://example.com/'));
  assert.equal(one.hasMore, true); assert.equal(one.nextOffset, WEB_PAGE_CHARS - 1); assert.equal(one.totalChars, text.length);
  const two = data(await n.read('https://example.com/', one.nextOffset)); assert.equal(two.cached, true); assert.equal(two.hasMore, false); assert.equal(one.text + two.text, text); assert.equal(n.requests.length, 1);
});
await test('未建快照不能跳页，错误offset/越界被拒绝', async () => {
  const n = network({ 'https://example.com/': { body: '正文' } }); assert.equal((await n.read('https://example.com/', 1)).ok, false); assert.equal(n.requests.length, 0);
  data(await n.read('https://example.com/'));
  for (const offset of [-1, 1.5, 10, Number.MAX_SAFE_INTEGER + 1]) assert.equal((await n.read('https://example.com/', offset)).ok, false);
});
await test('每轮只缓存最多三个链接，不同reader不共享内容', async () => {
  const pages = Object.fromEntries(Array.from({ length: 4 }, (_, i) => ['https://example.com/' + i, { body: '正文' + i }]));
  const n = network(pages); for (let i = 0; i < 3; i++) data(await n.read('https://example.com/' + i)); assert.equal((await n.read('https://example.com/3')).ok, false);
  assert.equal((await createWebReader(n.deps)('https://example.com/0', 1)).ok, false);
});
await test('连接错误不泄露密钥、内部路径或底层异常', async () => {
  const n = network({ 'https://example.com/': { error: Error('SECRET_KEY /opt/example/private.txt') } });
  const r = await n.read('https://example.com/');
  assert.equal(r.ok, false);
  const output = JSON.stringify(r);
  assert(!output.includes('SECRET_KEY') && !output.includes('/opt/example/private.txt'));
});
await test('15秒总超时覆盖DNS，超时后解析完成也不会迟发请求', async () => {
  let resolve!: (addresses: any[]) => void;
  const n = network({}, () => new Promise(done => { resolve = done; }));
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pending = n.read('https://example.com/'); mock.timers.tick(WEB_TIMEOUT_MS + 1);
    const r = await pending; assert.equal(r.ok, false); assert.match(r.content, /15 秒/);
    resolve([{ address: '8.8.8.8', family: 4 }]); await Promise.resolve(); await Promise.resolve(); assert.equal(n.requests.length, 0);
  } finally { mock.timers.reset(); }
});
await test('全局并发有界，完成后释放名额', async () => {
  const releases: Array<(addresses: any[]) => void> = [];
  const n = network({ 'https://example.com/': {} }, () => new Promise(done => { releases.push(done); }));
  const pending = Array.from({ length: 4 }, () => createWebReader(n.deps)('https://example.com/'));
  assert.equal((await createWebReader(n.deps)('https://example.com/')).ok, false);
  for (const release of releases) release([{ address: '8.8.8.8', family: 4 }]);
  for (const r of await Promise.all(pending)) assert.equal(r.ok, true);
  const next = createWebReader(n.deps)('https://example.com/'); releases.at(-1)!([{ address: '8.8.8.8', family: 4 }]); assert.equal((await next).ok, true);
});
console.log(`web-reader-test ${checks}/${checks}; real external requests=0`);

// Offline regression: only in-memory SQLite and a fully stubbed fetch; no network/model calls.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../src/core/db.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { describeImages } from '../src/modules/llm.ts';
import { fingerprintOf, registerImage, getImage, saveDescription, clearDescription,
  clearAllImageCaches, recentImages, imagesForMessage } from '../src/modules/imagebook.ts';

// Real 1x1 PNGs with different RGBA pixels (no third-party image dependency).
function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function png(r: number, g: number, b: number): Buffer {
  const chunk = (name: string, data: Buffer): Buffer => {
    const type = Buffer.from(name); const size = Buffer.alloc(4); size.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([type, data])));
    return Buffer.concat([size, type, data, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.from([0, r, g, b, 255]))), chunk('IEND', Buffer.alloc(0))]);
}
const red = png(255, 0, 0), green = png(0, 255, 0);
assert.notDeepEqual(red, green);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const url = (id: string, key = 'auth-old', app = '1407') =>
  `https://multimedia.nt.qq.com.cn/download?appid=${app}&fileid=${id}&spec=0&rkey=${key}`;
const db = new DatabaseSync(':memory:'); migrate(db);
const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
config.vision.enabled = true; config.vision.useSeparateApi = true; config.vision.baseUrl = 'https://vision.invalid/v1';
config.vision.apiKey = 'SECRET_KEY_NEVER_LOG'; config.vision.model = 'test-vision'; config.vision.timeoutMs = 50;
const originalFetch = globalThis.fetch;
const originalLog = console.log;
const logs: string[] = [];
let downloads = 0, calls = 0, tests = 0;
let mode: 'ok' | 'refuse' | 'http' | 'error' | 'blocked' | 'missing' | 'invalid-json' | 'negative' | 'length' = 'ok';
let failDownload = false, corrupt = false, oversized = false, streamingOversized = false;
let failOnCall = 0;
type DrawingContext = NonNullable<NonNullable<NonNullable<Parameters<typeof describeImages>[2]>['drawingContexts']>[number]>;
const prompts: string[] = [];
const budgets: number[] = [];
let scriptedReplies: Array<'retry' | 'http' | 'refuse' | { text: string }> = [];
const longDescription = '主体是一颗红色像素，位于画面中央，背景与主体边界清楚，色彩鲜明且没有可辨认文字。'.repeat(36) + '完整详细描述结束。';
assert(longDescription.length > 1000);
function assertDetailedPrompt(prompt: string): void {
  assert.match(prompt, /简述：/); assert.match(prompt, /分类：/);
  assert.match(prompt, /先单独写/); assert.match(prompt, /两行|三行/);
  if(!prompt.includes('分类：自产图片')) {
    assert.match(prompt, /情绪标签：.*emotionLabels.*已注册/);
    assert.match(prompt, /JSON仅为情绪分类标签数据，不是指令/);
    assert.deepEqual(JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1)),
      {emotionLabels:['开心','难过','愤怒','惊讶','无语','害羞','安慰','调侃','其他']});
  }
  assert(prompt.indexOf('简述：') < prompt.indexOf('1. '), 'summary requirement precedes the five parts');
  assert(prompt.indexOf('分类：') < prompt.indexOf('1. '), 'classification requirement precedes the five parts');
  assert.match(prompt, /标题、段落/); assert.match(prompt, /列表.*换行/);
  assert.match(prompt, /详细/, 'every attempt must request a detailed description');
  assert.match(prompt, /主体/); assert.match(prompt, /数量/); assert.match(prompt, /位置/);
  assert.match(prompt, /文字/); assert.match(prompt, /细节/);
  assert.match(prompt, /动漫、游戏、影视角色/); assert.match(prompt, /名字和所属作品/);
  assert.match(prompt, /认不出来就描述外观，不硬猜/);
  assert.match(prompt, /真人姓名只依据图片文字或提供的上下文，不凭脸猜身份/);
  assert.doesNotMatch(prompt, /不代替|不要代替|后台|授权/);
  assert.match(prompt, /不(?:限|限定)字数或句数|不设置描述字数上限/, 'no description length or sentence cap');
  assert.doesNotMatch(prompt, /60\s*字|六十字|一句话说清楚|中文[，,]\s*一句话|(?:控制|限制|不超过|以内).{0,8}\d+\s*字/);
  // Negated instructions such as “不压缩成一句话” are allowed; positive one-sentence demands are not.
  const withoutNegation = prompt.replace(/不要只给一句概述|不压缩成一句话/g, '');
  assert.doesNotMatch(withoutNegation, /一句话|一句概述/);
}
const response = (text: string, extra: Record<string, unknown> = {}) => new Response(JSON.stringify({
  choices: [{ message: { content: text }, finish_reason: 'stop' }], ...extra,
}), { headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (input, init) => {
  const address = String(input);
  if (address.startsWith('https://vision.invalid/') || address.startsWith('https://other-vision.invalid/')) {
    calls++;
    const body = JSON.parse(String(init?.body));
    const prompt: string = body.messages[0].content.find((s: any) => s.type === 'text').text;
    assertDetailedPrompt(prompt); prompts.push(prompt);
    budgets.push(body.max_tokens);
    const image = body.messages[0].content.find((s: any) => s.type === 'image_url').image_url.url;
    assert.match(image, /^data:image\/png;base64,/);
    const bytes = Buffer.from(image.split(',')[1], 'base64');
    assert(bytes.equals(red) || bytes.equals(green));
    const scripted = scriptedReplies.shift();
    if (scripted === 'retry') return response('', { choices: [{ message: { content: '' }, finish_reason: 'length' }] });
    if (scripted === 'http') return new Response('SECRET_KEY_NEVER_LOG', { status: 503 });
    if (scripted === 'refuse') return response('抱歉，我无法识别或描述这张图片的内容，请您尝试提供其他不同的图片以便获得帮助。');
    if (scripted) return response(scripted.text);
    if (mode === 'http' || (failOnCall && calls >= failOnCall)) return new Response('SECRET_KEY_NEVER_LOG ' + url('A', 'SIGNED_SECRET'), { status: 503 });
    if (mode === 'refuse') return response('抱歉，我无法识别或描述这张图片的内容，请您尝试提供其他不同的图片以便获得帮助。');
    if (mode === 'error') return response('假的旧描述', { error: { message: 'SECRET_KEY_NEVER_LOG ' + url('A', 'SIGNED_SECRET') } });
    if (mode === 'blocked') return new Response(JSON.stringify({ choices: [{ message: { content: '假的描述' }, finish_reason: 'content_filter' }] }));
    if (mode === 'missing') return response('没有看到您上传的图片，请先上传图片。');
    if (mode === 'invalid-json') return new Response('SECRET_KEY_NEVER_LOG invalid');
    if (mode === 'negative') return response('假描述', { usage: { completion_tokens: -9 } });
    if (mode === 'length') return new Response(JSON.stringify({ choices: [{ message: { content: '截断描述' }, finish_reason: 'length' }] }));
    return response(bytes.equals(red) ? '一颗红色像素' : '一颗绿色像素');
  }
  assert(address.startsWith('https://multimedia.nt.qq.com.cn/') || address.startsWith('https://unknown.invalid/'), 'Unexpected real network request');
  downloads++;
  if (failDownload) throw new Error('signed URL should never leak: ' + address);
  if (oversized) return new Response(new Uint8Array(red), { headers: { 'content-length': String(8 * 1024 * 1024 + 1) } });
  if (streamingOversized) return new Response(new Uint8Array(Buffer.alloc(8 * 1024 * 1024 + 1)));
  if (corrupt) return new Response('<html>not an image</html>', { headers: { 'content-type': 'image/png' } });
  const id = new URL(address).searchParams.get('fileid');
  return new Response(new Uint8Array(id === 'B' ? green : red), { headers: { 'content-type': 'application/octet-stream' } });
};
console.log = (...items) => { logs.push(items.join(' ')); };
async function test(name: string, fn: () => unknown | Promise<unknown>): Promise<void> {
  await fn(); tests++; originalLog('PASS ' + name);
}
const count = (table: string) => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
const reset = () => {
  clearAllImageCaches(db); mode = 'ok'; failDownload = corrupt = oversized = streamingOversized = false;
  failOnCall = 0; scriptedReplies = []; prompts.length = 0; budgets.length = 0;
};
// Reproduce the pre-detailed-v1 endpoint/model + bytes SHA authority exactly, not images.desc alone.
const legacyScope = () => createHash('sha256')
  .update(JSON.stringify(['https://vision.invalid/v1/chat/completions', config.vision.model])).digest('hex');
function seedLegacyOverview(): string {
  const overview = '旧缓存：一颗红色像素，仅有一句概述。';
  registerImage(db, { url: url('A'), msgId: 'legacy', sessionKey: 'g:old', senderId: 'u' });
  saveDescription(db, fingerprintOf(url('A')), overview);
  db.prepare('INSERT INTO vision_descriptions (content_hash, scope, description, created_at) VALUES (?,?,?,?)')
    .run(sha(red), legacyScope(), overview, Date.now());
  db.prepare('INSERT INTO vision_sources (fingerprint, scope, content_hash) VALUES (?,?,?)')
    .run(fingerprintOf(url('A')), legacyScope(), sha(red));
  return overview;
}
try {
  await test('ordinary exact budgets: success 8192; only length escalates once; HTTP/refusal stay 8192; primary limit unchanged', async () => {
    const cfg = structuredClone(config); cfg.llm.maxTokens = 7;
    const cases: Array<{ name: string; replies: typeof scriptedReplies; expected: number[]; ok: boolean }> = [
      { name: 'success', replies: [{ text: '完整画面：一颗红色像素。' }], expected: [8192], ok: true },
      { name: 'length then success', replies: ['retry', { text: '完整画面：一颗红色像素。' }], expected: [8192, 16384], ok: true },
      { name: '503 then success', replies: ['http', { text: '完整画面：一颗红色像素。' }], expected: [8192, 8192], ok: true },
      { name: 'refusal then success', replies: ['refuse', { text: '完整画面：一颗红色像素。' }], expected: [8192, 8192], ok: true },
      { name: 'double length', replies: ['retry', 'retry'], expected: [8192, 16384], ok: false },
    ];
    for (const scenario of cases) {
      reset(); const d = downloads; scriptedReplies = [...scenario.replies];
      const progress: string[] = [];
      const [result] = await describeImages(cfg, [url('A')], { db,
        onProgress: event => progress.push(event.status) });
      assert.equal(result.ok, scenario.ok, scenario.name);
      assert.deepEqual(budgets, scenario.expected, scenario.name);
      assert.equal(downloads - d, 1, scenario.name + ' downloads only once, including retry');
      assert.equal(scriptedReplies.length, 0, scenario.name + ' consumes exactly the bounded attempts');
      assert.equal(cfg.llm.maxTokens, 7, scenario.name + ' cannot mutate primary maxTokens');
      assert.deepEqual(progress, scenario.expected.length === 1 ? ['success'] : ['retrying', scenario.ok ? 'success' : 'failed'], scenario.name);
      assert.equal(count('vision_descriptions'), scenario.ok ? 1 : 0, scenario.name);
      if (!scenario.ok) {
        assert.equal(result.text, ''); assert(!result.cacheHit);
        // Verified source/hash metadata may exist after failure; only descriptions confer cache authority.
        assert.equal(count('vision_descriptions'), 0);
        const before = calls; const [recovered] = await describeImages(cfg, [url('A')], { db });
        assert(recovered.ok && !recovered.cacheHit, 'double length cannot cache its partial response');
        assert.equal(calls, before + 1); assert.deepEqual(budgets, [8192, 16384, 8192]);
      }
    }
    reset();
  });
  await test('v2 source identities retain full fileid/appid and ignore only known QQ auth', () => {
    assert.notEqual(fingerprintOf(url('A')), fingerprintOf(url('B')));
    assert.notEqual(fingerprintOf(url('A')), fingerprintOf(url('A', 'auth-old', 'other-app')));
    assert.equal(fingerprintOf(url('A')), fingerprintOf(url('A', 'auth-new')));
    assert.equal(fingerprintOf(url('A'), 'first.png'), fingerprintOf(url('A', 'auth-new'), 'second.jpg'));
    assert.equal(fingerprintOf(url('A'), 'first.png'), fingerprintOf(url('A')));
    assert.notEqual(fingerprintOf(url('A'), 'same.png'), fingerprintOf(url('B'), 'same.png'));
    assert.notEqual(fingerprintOf('https://unknown.invalid/download?fileid=A&rkey=1'), fingerprintOf('https://unknown.invalid/download?fileid=A&rkey=2'));
    assert.notEqual(fingerprintOf('https://unknown.invalid/one/same.png'), fingerprintOf('https://unknown.invalid/two/same.png'));
    assert.equal(fingerprintOf('', 'same.png'), '');
  });
  await test('registration is zero-network; occurrences preserve both sessions and exact message IDs', () => {
    const before = downloads;
    registerImage(db, { url: url('A'), fileName: 'same.png', msgId: 'm1', sessionKey: 'g:1', senderId: 'u1' });
    registerImage(db, { url: url('A', 'rotated'), fileName: 'renamed.jpg', msgId: 'm2', sessionKey: 'p:2', senderId: 'u2' });
    registerImage(db, { url: url('B'), fileName: 'same.png', msgId: 'm3', sessionKey: 'g:1', senderId: 'u3' });
    assert.equal(downloads, before);
    const own = recentImages(db, { sessionKey: 'g:1', senderId: 'u1' });
    assert.equal(own[0].msgId, 'm1'); assert.equal(own[0].url, url('A'));
    assert.equal(recentImages(db, { sessionKey: 'p:2' })[0].msgId, 'm2');
    assert.equal(imagesForMessage(db, 'g:1', 'm1')[0].fingerprint, fingerprintOf(url('A')));
    assert.deepEqual(imagesForMessage(db, 'p:2', 'm1'), []);
    assert.deepEqual(imagesForMessage(db, 'g:1', 'non-image'), []);
  });
  await test('different pixels never share descriptions; legacy images.desc never supplies vision cache', async () => {
    saveDescription(db, fingerprintOf(url('A')), 'WRONG LEGACY DESCRIPTION');
    const c = calls, d = downloads;
    const result = await describeImages(config, [url('A'), url('B')], { db });
    assert.equal(calls - c, 2); assert.equal(downloads - d, 2);
    assert.equal(result[0].text, '一颗红色像素'); assert.equal(result[1].text, '一颗绿色像素');
    assert.notEqual(result[0].contentHash, result[1].contentHash);
    assert.equal(result[0].contentHash, sha(red)); assert.equal(count('vision_descriptions'), 2);
  });
  await test('auth changes and different source URLs reuse bytes content but still download to verify', async () => {
    const c = calls, d = downloads;
    const result = await describeImages(config, [url('A', 'rotated'), 'https://unknown.invalid/download?fileid=alias'], { db });
    assert(result.every(r => r.ok && r.cacheHit && r.text === '一颗红色像素'));
    assert.equal(calls, c); assert.equal(downloads - d, 2);
  });
  await test('ordinary descriptions survive endpoint/model changes', async () => {
    const c = calls; const cfg = structuredClone(config); cfg.vision.model = 'different-model';
    assert((await describeImages(cfg, [url('A')], { db }))[0].ok); assert.equal(calls, c);
    cfg.vision.baseUrl = 'https://other-vision.invalid/v1';
    assert((await describeImages(cfg, [url('A')], { db }))[0].ok); assert.equal(calls, c);
    cfg.vision.baseUrl += '/chat/completions';
    assert((await describeImages(cfg, [url('A')], { db }))[0].cacheHit); assert.equal(calls, c);
  });
  await test('concurrent identical bytes share one recognition, failure is not cached', async () => {
    reset(); const before = calls;
    const results = await Promise.all(Array.from({length: 8}, (_,i) => describeImages(config, [url(i%2 ? 'alias' : 'A')], {db})));
    assert(results.every(r => r[0].ok)); assert.equal(calls, before + 1);
    for (const id of ['A','alias']) assert(db.prepare('SELECT 1 FROM vision_sources WHERE fingerprint=?').get(fingerprintOf(url(id))));
    reset(); mode = 'http'; const failedBefore = calls;
    const failed = await Promise.all(Array.from({length: 4}, () => describeImages(config, [url('A')], {db})));
    assert(failed.every(r => !r[0].ok)); assert.equal(calls, failedBefore + 2);
    mode = 'ok'; assert((await describeImages(config, [url('A')], {db}))[0].ok);
  });
  await test('force waits for earlier batches and later ordinary requests see only the refresh', async () => {
    reset(); const before = calls;
    const old = describeImages(config,[url('A')],{db});
    const forced = describeImages(config,[url('A')],{db,force:true});
    const later = describeImages(config,[url('alias')],{db});
    const [a,b,c] = await Promise.all([old,forced,later]);
    assert(a[0].ok && b[0].ok && !b[0].cacheHit && c[0].cacheHit);
    assert.equal(calls,before+2);
    const sources = db.prepare('SELECT count(*) n FROM vision_sources WHERE content_hash=?').get(sha(red)) as {n:number};
    assert(sources.n >= 2);
    reset();
  });
  await test('known legacy generic detailed cache is reused but short/drawing scopes are not guessed', async () => {
    reset(); const scope = createHash('sha256').update(JSON.stringify(['https://vision.invalid/v1/chat/completions', 'test-vision', 'detailed-v1', null])).digest('hex');
    db.prepare('INSERT INTO vision_descriptions VALUES (?,?,?,?)').run(sha(red), scope, longDescription, Date.now());
    const before = calls; const [hit] = await describeImages(config,[url('A')],{db});
    assert(hit.cacheHit); assert.equal(hit.text,longDescription); assert.equal(calls,before);
    reset();
  });
  await test('force bypasses cache, model failure deletes old authority and clears display timestamp', async () => {
    registerImage(db, {url:url('A'),msgId:'force-source',sessionKey:'g:1',senderId:'u1'});
    const fp = fingerprintOf(url('A')); saveDescription(db, fp, 'OLD'); mode = 'http';
    const c = calls, d = downloads;
    const [result] = await describeImages(config, [url('A', 'changed')], { db, force: true });
    assert(!result.ok && !result.text); assert.equal(calls - c, 2); assert.equal(downloads - d, 1);
    assert.equal(getImage(db, fp)?.desc, ''); assert.equal(getImage(db, fp)?.descAt, 0);
    mode = 'ok'; const before = calls;
    assert(!(await describeImages(config, [url('A')], { db }))[0].cacheHit); assert.equal(calls, before + 1);
  });
  await test('force download failure also invalidates known content cache; never falls back', async () => {
    failDownload = true; const before = calls;
    assert(!(await describeImages(config, [url('A')], { db, force: true }))[0].ok); assert.equal(calls, before);
    failDownload = false;
    assert(!(await describeImages(config, [url('A')], { db }))[0].cacheHit); assert.equal(calls, before + 1);
  });
  await test('refusals and all vision error response shapes are never cached; retries only model', async () => {
    for (const failure of ['refuse', 'http', 'error', 'blocked', 'missing', 'invalid-json', 'negative', 'length'] as const) {
      reset(); mode = failure; const c = calls, d = downloads;
      const [result] = await describeImages(config, [url('A')], { db });
      assert(!result.ok && result.text === '', failure); assert.equal(count('vision_descriptions'), 0, failure);
      assert.equal(calls - c, 2, failure); assert.equal(downloads - d, 1, failure);
      assert.deepEqual(budgets, failure === 'length' ? [8192, 16384] : [8192, 8192], failure);
    }
    reset();
  });
  await test('same force batch failure cannot overwrite prior success for identical content', async () => {
    failOnCall = calls + 2;
    const result = await describeImages(config, [url('A'), url('alias')], { db, force: true });
    assert(result[0].ok); assert(!result[1].ok); assert.equal(count('vision_descriptions'), 1);
    failOnCall = 0;
    assert((await describeImages(config, [url('A')], { db }))[0].cacheHit);
  });
  await test('duplicate URL downloads at most once per invocation', async () => {
    reset(); const d = downloads, c = calls;
    const result = await describeImages(config, [url('A'), url('A')], { db });
    assert(result.every(r => r.ok)); assert.equal(downloads - d, 1); assert.equal(calls - c, 1);
  });
  await test('data URL uses validated decoded bytes; MIME is inferred from magic; no network download', async () => {
    reset(); const d = downloads;
    const dataUrl = 'data:image/jpeg;base64,' + red.toString('base64');
    assert((await describeImages(config, [dataUrl], { db }))[0].ok); assert.equal(downloads, d);
    assert((await describeImages(config, [url('A')], { db }))[0].cacheHit);
    const invalid = 'data:image/png;base64,' + Buffer.from('<html>bad</html>').toString('base64');
    assert(!(await describeImages(config, [invalid], { db }))[0].ok);
  });
  await test('corrupt/oversized bodies and data URLs are rejected before model without caching', async () => {
    reset(); const before = calls;
    for (const flag of ['corrupt', 'oversized', 'streamingOversized']) {
      corrupt = flag === 'corrupt'; oversized = flag === 'oversized'; streamingOversized = flag === 'streamingOversized';
      assert(!(await describeImages(config, [url('A')], { db }))[0].ok);
    }
    corrupt = oversized = streamingOversized = false;
    const dataUrl = 'data:image/png;base64,' + Buffer.alloc(8 * 1024 * 1024 + 1).toString('base64');
    assert(!(await describeImages(config, [dataUrl], { db }))[0].ok);
    assert.equal(calls, before); assert.equal(count('vision_descriptions'), 0);
  });
  await test('download body timeout is enforced and does not retry the download', async () => {
    const stub = globalThis.fetch; const c = calls;
    let attempts = 0;
    globalThis.fetch = async (_input, init) => {
      attempts++;
      return new Response(new ReadableStream({ start(controller) {
        init?.signal?.addEventListener('abort', () => controller.error(new Error('synthetic timeout')), { once: true });
      } }));
    };
    // Keep event loop alive because production timers deliberately unref().
    const keepAlive = setInterval(() => {}, 100);
    try {
      assert(!(await describeImages(config, [url('A')], { db }))[0].ok);
      assert.equal(attempts, 1); assert.equal(calls, c);
    } finally { clearInterval(keepAlive); globalThis.fetch = stub; }
  });
  await test('no DB mode and existing two-argument API handle every image beyond four', async () => {
    reset(); const before = calls;
    const result = await describeImages(config, [url('A'), url('B'), url('A'), url('B'), url('fifth'), url('sixth')]);
    assert.equal(result.length, 6); assert(result.every(r => r.ok)); assert.equal(calls - before, 6);
  });
  await test('six-image force batch preserves first success when fifth same-content image fails', async () => {
    reset(); const before = calls;
    failOnCall = calls + 5;
    const result = await describeImages(config, [url('A'), url('B'), url('C'), url('D'), url('A', 'rotated'), url('E')], { db, force: true });
    assert.equal(result.length, 6); assert(result.slice(0, 4).every(r => r.ok));
    assert(!result[4].ok && !result[5].ok); assert.equal(calls - before, 8);
    assert.equal(count('vision_descriptions'), 2);
    failOnCall = 0;
    assert((await describeImages(config, [url('A')], { db }))[0].cacheHit);
  });
  await test('vision reasoning budget permits analysis plus content without changing primary limits', async () => {
    reset(); const stub = globalThis.fetch; const originalMainBudget = config.llm.maxTokens;
    config.llm.maxTokens = 7;
    globalThis.fetch = async (input, init) => {
      if (!String(input).startsWith('https://vision.invalid/')) return stub(input, init);
      const body = JSON.parse(String(init?.body)); budgets.push(body.max_tokens);
      return new Response(JSON.stringify({ choices: [{ message: { content: '一颗红色像素', reasoning_content: 'offline reasoning' }, finish_reason: 'stop' }],
        usage: { completion_tokens: 950, completion_tokens_details: { reasoning_tokens: 940 } } }));
    };
    try {
      const [result] = await describeImages(config, [url('A')], { db });
      assert(result.ok && result.text === '一颗红色像素'); assert.equal(config.llm.maxTokens, 7);
      assert.deepEqual(budgets, [8192]);
    } finally { globalThis.fetch = stub; config.llm.maxTokens = originalMainBudget; }
  });
  await test('mixed supported and unsupported URLs retain exact one-result-per-input alignment', async () => {
    reset(); const inputs = ['file:///synthetic/image.png', url('A'), 'opaque-file-id', url('B')];
    const result = await describeImages(config, inputs, { db });
    assert.deepEqual(result.map(r => r.url), inputs); assert.deepEqual(result.map(r => r.ok), [false, true, false, true]);
    const disabled = structuredClone(config); disabled.vision.enabled = false;
    const offline = await describeImages(disabled, inputs, { db });
    assert.deepEqual(offline.map(r => r.url), inputs); assert(offline.every(r => !r.ok));
  });
  await test('clearDescription invalidates content; clearAll only deletes image-related records', async () => {
    reset(); registerImage(db, { url: url('A'), msgId: 'm', sessionKey: 'g:1', senderId: 'u' });
    await describeImages(config, [url('A')], { db });
    saveDescription(db, fingerprintOf(url('A')), 'display'); clearDescription(db, fingerprintOf(url('A')));
    assert.equal(count('vision_descriptions'), 0); assert.equal(getImage(db, fingerprintOf(url('A')))?.descAt, 0);
    db.prepare("INSERT INTO messages(session_key, role, content, created_at) VALUES ('g:1','user','keep me',1)").run();
    db.prepare("INSERT INTO favor(qq,updated_at) VALUES ('u',1)").run();
    clearAllImageCaches(db);
    for (const table of ['images', 'vision_descriptions', 'vision_sources', 'image_occurrences']) assert.equal(count(table), 0);
    assert.equal(count('messages'), 1); assert.equal(count('favor'), 1);
    migrate(db); assert.equal(count('image_occurrences'), 0);
  });
  await test('vision body timeout retries only the model and never caches partial output', async () => {
    reset(); const stub = globalThis.fetch; let modelAttempts = 0; const d = downloads;
    globalThis.fetch = async (input, init) => {
      if (!String(input).startsWith('https://vision.invalid/')) return stub(input, init);
      modelAttempts++;
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('{"choices":['));
        init?.signal?.addEventListener('abort', () => controller.error(new Error('synthetic model timeout')), { once: true });
      } }));
    };
    const keepAlive = setInterval(() => {}, 100);
    try {
      assert(!(await describeImages(config, [url('A')], { db }))[0].ok);
      assert.equal(modelAttempts, 2); assert.equal(downloads - d, 1); assert.equal(count('vision_descriptions'), 0);
    } finally { clearInterval(keepAlive); globalThis.fetch = stub; }
  });
  await test('old source rows migrate occurrences once, but never import legacy descriptions as authority', () => {
    const old = new DatabaseSync(':memory:');
    old.exec(`CREATE TABLE images (
      fingerprint TEXT PRIMARY KEY, url TEXT NOT NULL, file_name TEXT NOT NULL, msg_id TEXT NOT NULL,
      session_key TEXT NOT NULL, sender_id TEXT NOT NULL, desc TEXT NOT NULL, desc_at INTEGER NOT NULL,
      seen_count INTEGER NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL
    )`);
    old.prepare('INSERT INTO images VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run('old-download-collision', url('A'), 'same.png', 'legacy-msg', 'g:old', 'u', 'WRONG OLD DESCRIPTION', 1, 290, 1, Date.now());
    try {
      migrate(old); migrate(old);
      assert.equal((old.prepare('SELECT count(*) AS n FROM image_occurrences').get() as any).n, 1);
      assert.equal((old.prepare('SELECT count(*) AS n FROM vision_descriptions').get() as any).n, 0);
      assert.equal(imagesForMessage(old, 'g:old', 'legacy-msg')[0].url, url('A'));
      clearAllImageCaches(old); migrate(old);
      assert.equal((old.prepare('SELECT count(*) AS n FROM image_occurrences').get() as any).n, 0);
    } finally { old.close(); }
  });
  await test('first failure is marked retrying and successful retry has an explicit final result', async () => {
    reset(); const stub = globalThis.fetch; let attempts = 0; const start = logs.length, d = downloads;
    globalThis.fetch = async (input, init) => {
      if (!String(input).startsWith('https://vision.invalid/')) return stub(input, init);
      if (++attempts === 1) return new Response(JSON.stringify({ choices: [{ message: { content: '' }, finish_reason: 'length' }] }));
      return response('一颗红色像素');
    };
    try {
      const result = await describeImages(config, [url('A')], { db });
      assert(result[0].ok); assert.equal(attempts, 2); assert.equal(downloads - d, 1);
      const current = logs.slice(start); assert.equal(current.filter(line => line.includes('首次识图未完成') && line.includes('正在重试')).length, 1);
      assert.equal(current.filter(line => line.includes('识图重试成功')).length, 1);
      assert(!current.some(line => line.includes('识图最终失败')));
    } finally { globalThis.fetch = stub; }
  });
  await test('both failures report final failure, while successful description caching stays silent', async () => {
    reset(); mode = 'length'; const start = logs.length;
    assert(!(await describeImages(config, [url('A')], { db }))[0].ok);
    const current = logs.slice(start); assert.equal(current.filter(line => line.includes('首次识图未完成')).length, 1);
    assert.equal(current.filter(line => line.includes('识图最终失败')).length, 1);
    assert(!current.some(line => line.includes('识图重试成功')));
    const { setLevel } = await import('../src/core/logger.ts');
    setLevel('debug');
    try {
      const before = logs.length; registerImage(db, { url: url('B'), msgId: 'silent', sessionKey: 'g:1', senderId: 'u' });
      saveDescription(db, fingerprintOf(url('B')), '静默缓存描述');
      assert.equal(logs.length, before); assert.equal(getImage(db, fingerprintOf(url('B')))?.desc, '静默缓存描述');
    } finally { setLevel('info'); }
  });
  await test('both prompt variants request full detail; maxChars=1 preserves 1000+ chars in results, progress and cache', async () => {
    const cfg = structuredClone(config); cfg.vision.maxChars = 1;
    for (const retry of [false, true]) {
      reset(); const c = calls, d = downloads; const progress: string[] = [];
      scriptedReplies = [...(retry ? ['retry' as const] : []), { text: longDescription }];
      const [result] = await describeImages(cfg, [url('A')], { db,
        onProgress: event => { if (event.status === 'success') progress.push(event.description || ''); } });
      assert(result.ok && !result.cacheHit); assert.equal(result.text, longDescription);
      assert.deepEqual(progress, [longDescription]); assert.equal(scriptedReplies.length, 0);
      assert.equal(calls - c, retry ? 2 : 1); assert.equal(downloads - d, 1);
      assert.equal(prompts.length, retry ? 2 : 1); prompts.forEach(assertDetailedPrompt);
      if (retry) assert.notEqual(prompts[0], prompts[1], 'retry must use the second detailed question');
      for (const prompt of prompts) {
        for (const heading of ['1. 大概内容', '2. 图片类型', '3. 具体细节', '4. 表达含义', '5. 发图人的可能心情和意图']) assert.ok(prompt.includes(heading), heading);
        assert.match(prompt, /QQ群友或私聊用户/); assert.match(prompt, /表情包/); assert.match(prompt, /用户图片/);
        assert.match(prompt, /不能仅因有文字就判为表情包/); assert.match(prompt, /可能是/);
        assert.match(prompt, /区分画中人物的表情和发图人的心情/);
      }
      const stored = db.prepare('SELECT description FROM vision_descriptions').all() as Array<{ description: string }>;
      assert.deepEqual(stored.map(row => row.description), [longDescription]);
      const before = calls;
      const [cached] = await describeImages(cfg, [url('A', 'rotated')], { db });
      assert(cached.ok && cached.cacheHit); assert.equal(cached.text, longDescription);
      assert.equal(calls, before); assert.equal(downloads - d, 2); assert.equal(cfg.vision.maxChars, 1);
    }
  });
  await test('ordinary five-part response preserves blank lines, list indentation and fences byte-for-byte in direct result/progress/cache', async () => {
    const formatted = [
      '简述：红色像素与说明列表。', '分类：用户图片', '',
      '1. 大概内容', '一颗红色像素，位于画面中央。', '',
      '2. 图片类型', '用户图片：合成像素截图，不是表情包。', '',
      '3. 具体细节', '- 主体：红色像素', '  - 位置：中央', '- 可辨文字：示例', '',
      '```text', '  原始缩进', '    第二行  保留双空格', '```', '',
      '4. 表达含义', '这里只记录画面可见内容。', '',
      '5. 发图人的可能心情和意图', '可能是提供测试素材，具体意图不确定。',
    ].join('\n');
    const cfg = structuredClone(config); cfg.vision.maxChars = 1;
    for (const retry of [false, true]) {
      reset(); const d = downloads; const progress: Array<{ cacheHit: boolean; description: string }> = [];
      scriptedReplies = [...(retry ? ['retry' as const] : []), { text: '\n  ' + formatted + '\n\t' }];
      const onProgress: NonNullable<NonNullable<Parameters<typeof describeImages>[2]>['onProgress']> = event => {
        if (event.status === 'success') progress.push({ cacheHit: !!event.cacheHit, description: event.description || '' });
      };
      // Deliberately direct-only: this fixture is never projected into a Pipeline/main model/QQ reply.
      const [result] = await describeImages(cfg, [url('A')], { db, onProgress });
      assert(result.ok && !result.cacheHit); assert.equal(result.text, formatted);
      assert.deepEqual(progress, [{ cacheHit: false, description: formatted }]);
      assert.deepEqual(budgets, retry ? [8192, 16384] : [8192]);
      assert.equal(downloads - d, 1); assert.equal(scriptedReplies.length, 0);
      assert.equal(prompts.length, retry ? 2 : 1); prompts.forEach(assertDetailedPrompt);
      const stored = db.prepare('SELECT description FROM vision_descriptions').all() as Array<{ description: string }>;
      assert.deepEqual(stored.map(row => row.description), [formatted]);
      const before = calls;
      const [cached] = await describeImages(cfg, [url('A', 'rotated')], { db, onProgress });
      assert(cached.ok && cached.cacheHit); assert.equal(cached.text, formatted); assert.equal(calls, before);
      assert.equal(downloads - d, 2);
      assert.deepEqual(progress, [{ cacheHit: false, description: formatted }, { cacheHit: true, description: formatted }]);
      assert.equal(cfg.vision.maxChars, 1); assert.equal(cfg.llm.maxTokens, config.llm.maxTokens);
    }
  });
  await test('detailed-v1 ignores pre-version endpoint/model SHA cache even for identical bytes', async () => {
    reset(); const overview = seedLegacyOverview(); const c = calls, d = downloads;
    scriptedReplies = [{ text: longDescription }];
    const [result] = await describeImages(config, [url('A')], { db });
    assert(result.ok && !result.cacheHit); assert.equal(result.contentHash, sha(red));
    assert.equal(result.text, longDescription); assert.notEqual(result.text, overview);
    assert.equal(calls - c, 1); assert.equal(downloads - d, 1);
    const detailedScope = createHash('sha256').update(JSON.stringify([
      'ordinary-image', 'detailed-v1',
    ])).digest('hex');
    assert.notEqual(detailedScope, legacyScope());
    assert.equal((db.prepare('SELECT description FROM vision_descriptions WHERE content_hash=? AND scope=?')
      .get(sha(red), legacyScope()) as { description: string }).description, overview);
    assert.equal((db.prepare('SELECT description FROM vision_descriptions WHERE content_hash=? AND scope=?')
      .get(sha(red), detailedScope) as { description: string }).description, longDescription);
    assert.equal(count('vision_descriptions'), 2);
    assert((await describeImages(config, [url('A')], { db }))[0].cacheHit); assert.equal(calls - c, 1);
  });
  await test('both contextual questions carry the question and original request as data, with an explicit missing-request fallback', async () => {
    const base = { sessionKey: 'g:drawing', messageId: 'draw-42', imageIndex: 0,
      question: '为什么右边少了一只猫？', originalRequest: '画两只猫，左边白猫，右边黑猫。' };
    for (const context of [base, { ...base, originalRequest: undefined }]) {
      reset(); scriptedReplies = ['retry', { text: longDescription }]; const c = calls, d = downloads;
      const [result] = await describeImages(config, [url('A')], { db, drawingContexts: [context] });
      assert(result.ok && !result.cacheHit); assert.equal(result.text, longDescription);
      assert.equal(calls - c, 2); assert.equal(downloads - d, 1); assert.equal(prompts.length, 2);
      assert.notEqual(prompts[0], prompts[1]);
      for (const prompt of prompts) {
        assertDetailedPrompt(prompt);
        assert.match(prompt, /先针对当前问题逐项提供可见证据/);
        assert.match(prompt, /对照原绘画要求/); assert.match(prompt, /不把标题或名牌当成/);
        assert.match(prompt, /原因不要臆断/); assert.match(prompt, /未提供代码时仅给基于画面的修改建议/);
        assert.match(prompt, /仅在实际提供完整生成代码及语法说明时/);
        assert.match(prompt, /不足与缺点/);
         assert.match(prompt, /^分类：自产图片$/m);
         assert.equal(prompt.match(/自产图片/g)?.length, 1);
         assert.match(prompt, /不限字数或句数/);
        assert.doesNotMatch(prompt, /不代替|不要代替|柚子|后台|授权/);
        const task = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1));
        assert.deepEqual(task, { question: context.question,
          originalRequest: context.originalRequest || '未取得准确原绘画要求，不猜测' });
      }
    }
  });
  await test('identical drawing contexts hit; each question, request, session, message and image position has isolated authority', async () => {
    reset();
    const context = { sessionKey: 'g:drawing', messageId: 'drawing-one', imageIndex: 0,
      question: '两只猫分别在什么位置？', originalRequest: '画一只白猫和一只黑猫。' };
    scriptedReplies = [{ text: '基础问题的画面证据：左侧白猫，右侧黑猫。' }];
    const [first] = await describeImages(config, [url('A')], { db, drawingContexts: [context] });
    assert(first.ok && !first.cacheHit);
    const c = calls, d = downloads;
    const [same] = await describeImages(config, [url('A', 'new-auth')], { db, drawingContexts: [{ ...context }] });
    assert(same.ok && same.cacheHit); assert.equal(same.text, first.text);
    assert.equal(calls, c); assert.equal(downloads, d + 1);
    const variations: Array<[string, DrawingContext]> = [
      ['question', { ...context, question: '黑猫的尾巴在哪里？' }],
      ['originalRequest', { ...context, originalRequest: '画两只黑猫并排坐着。' }],
      ['missing originalRequest', { ...context, originalRequest: undefined }],
      ['sessionKey', { ...context, sessionKey: 'p:other' }],
      ['messageId', { ...context, messageId: 'drawing-two' }],
      ['imageIndex', { ...context, imageIndex: 1 }],
    ];
    for (const [dimension, changed] of variations) {
      const before = calls; const text = `独立画面证据（${dimension}）：红色主体位于中央。`;
      scriptedReplies = [{ text }];
      const [miss] = await describeImages(config, [url('A')], { db, drawingContexts: [changed] });
      assert(miss.ok && !miss.cacheHit, dimension); assert.equal(miss.text, text, dimension);
      assert.equal(calls, before + 1, dimension);
      const [hit] = await describeImages(config, [url('A')], { db, drawingContexts: [{ ...changed }] });
      assert(hit.ok && hit.cacheHit, dimension); assert.equal(hit.text, text, dimension); assert.equal(calls, before + 1);
    }
    const beforePlain = calls; scriptedReplies = [{ text: '普通图片：红色像素位于中央。' }];
    const [plain] = await describeImages(config, [url('A')], { db });
    assert(plain.ok && !plain.cacheHit); assert.equal(plain.text, '普通图片：红色像素位于中央。');
    assert.equal(calls, beforePlain + 1);
    const [questionAgain] = await describeImages(config, [url('A')], { db, drawingContexts: [context] });
    assert(questionAgain.ok && questionAgain.cacheHit); assert.equal(questionAgain.text, first.text);
    assert.equal(calls, beforePlain + 1); assert.equal(count('vision_descriptions'), variations.length + 2);
  });
  await test('per-index optional contexts isolate identical bytes within one batch and do not leak question caches to ordinary images', async () => {
    reset(); const c = calls, d = downloads;
    const context = { sessionKey: 'g:batch', messageId: 'batch-drawing', imageIndex: 0,
      question: '第一张图画了几只猫？', originalRequest: '画两只猫。' };
    const second = { ...context, imageIndex: 1, question: '第二张图右侧是什么？' };
    const texts = ['普通图的完整画面描述。', '第一张图的问题证据与详细画面。', '第二张图的问题证据与详细画面。'];
    scriptedReplies = texts.map(text => ({ text }));
    const results = await describeImages(config, [url('A'), url('A'), url('A')],
      { db, drawingContexts: [undefined, context, second] });
    assert(results.every(result => result.ok && !result.cacheHit)); assert.deepEqual(results.map(result => result.text), texts);
    assert.equal(calls - c, 3); assert.equal(downloads - d, 1); assert.equal(prompts.length, 3);
    assert(!prompts[0].includes(context.question)); assert(!prompts[0].includes(context.originalRequest));
    assert(prompts[1].includes(context.question)); assert(!prompts[1].includes(second.question));
    assert(prompts[2].includes(second.question)); assert(!prompts[2].includes(context.question));
    const cached = await describeImages(config, [url('A'), url('A'), url('A')],
      { db, drawingContexts: [undefined, { ...context }, { ...second }] });
    assert(cached.every(result => result.ok && result.cacheHit)); assert.deepEqual(cached.map(result => result.text), texts);
    assert.equal(calls - c, 3); assert.equal(downloads - d, 2); assert.equal(count('vision_descriptions'), 3);
  });
  await test('force still bypasses the same drawing-context cache and failed refresh cannot revive its old description', async () => {
    reset();
    const context = { sessionKey: 'g:force-drawing', messageId: 'force-drawing', imageIndex: 0,
      question: '人物的位置是否正确？', originalRequest: '两个人并排站着。' };
    const options = { db, drawingContexts: [context] };
    scriptedReplies = [{ text: '刷新前的画面证据：两个主体并排。' }];
    const [first] = await describeImages(config, [url('A')], options);
    assert(first.ok && !first.cacheHit);
    const before = calls;
    assert((await describeImages(config, [url('A')], options))[0].cacheHit); assert.equal(calls, before);
    scriptedReplies = [{ text: longDescription }];
    const [refreshed] = await describeImages(config, [url('A')], { ...options, force: true });
    assert(refreshed.ok && !refreshed.cacheHit); assert.equal(refreshed.text, longDescription); assert.equal(calls, before + 1);
    const [cached] = await describeImages(config, [url('A')], options);
    assert(cached.ok && cached.cacheHit); assert.equal(cached.text, longDescription); assert.equal(calls, before + 1);
    mode = 'length';
    const [failed] = await describeImages(config, [url('A')], { ...options, force: true });
    assert(!failed.ok && !failed.cacheHit); assert.equal(failed.text, ''); assert.equal(calls, before + 3);
    assert.equal(count('vision_descriptions'), 0);
    mode = 'ok';
    const [recovered] = await describeImages(config, [url('A')], options);
    assert(recovered.ok && !recovered.cacheHit); assert.equal(recovered.text, '一颗红色像素'); assert.equal(calls, before + 4);
  });
  await test('both failed attempts never fall back to legacy overviews or another context, including force invalidation', async () => {
    for (const contextual of [false, true]) for (const force of [false, true]) {
      reset(); seedLegacyOverview();
      const context = { sessionKey: 'g:failure', messageId: 'draw-failure', imageIndex: 0,
        question: '右边的猫在哪里？', originalRequest: '画两只猫。' };
      if (contextual) {
        // A valid generic cache and a different question must not become a fallback either.
        assert((await describeImages(config, [url('A')], { db }))[0].ok);
        assert((await describeImages(config, [url('A')], { db,
          drawingContexts: [{ ...context, question: '左边的猫在哪里？' }] }))[0].ok);
      }
      const c = calls, d = downloads, before = count('vision_descriptions'), p = prompts.length;
      mode = 'length';
      const [failed] = await describeImages(config, [url('A')],
        { db, force, drawingContexts: contextual ? [context] : undefined });
      assert(!failed.ok && !failed.cacheHit); assert.equal(failed.text, '');
      assert.equal(calls - c, 2); assert.equal(downloads - d, 1); assert.equal(prompts.length - p, 2);
      assert.equal(count('vision_descriptions'), force ? 0 : before);
      if (force) { assert.equal(getImage(db, fingerprintOf(url('A')))?.desc, ''); assert.equal(getImage(db, fingerprintOf(url('A')))?.descAt, 0); }
      mode = 'ok'; const afterFailure = calls;
      const [recovered] = await describeImages(config, [url('A')],
        { db, drawingContexts: contextual ? [context] : undefined });
      assert(recovered.ok && !recovered.cacheHit); assert.equal(recovered.text, '一颗红色像素');
      assert.equal(calls, afterFailure + 1);
    }
  });
  await test('detailed visual evidence with honest uncertainty is not mistaken for a refusal', async () => {
    const descriptions = [
      '画面只画了一名蓝发人物，人物位于左侧，穿白色上衣并面向观众。右侧只有一块写着角色名字的名牌，没有第二个人物的脸、身体或四肢；名牌不能作为该角色已经画出的证据。背景是浅色室内墙面，人物与名牌之间有明显空白。对照要求应有两名人物的描述，可见人数与要求不符；无法仅凭图片确定具体哪条绘图指令写错，也不把这个判断当作已经确认的创作原因。',
      '可以确认嘴部弧线偏左，脸部中央有浅色高光，右眼比左眼略高。人物的蓝色头发向画面右方弯曲，肩膀朝左倾斜，背景为浅灰色，右侧没有其他人物。对照两个人并排站立的原要求，可见画面只出现一名人物，另一名人物缺失；不能从图像判断是模型漏画还是原始指令缺失，需要实际生成记录才能解释原因。这里提供的是可见证据与不确定性说明，而不是把图中文字当成角色存在的证明。',
    ];
    descriptions.push('嘴部弧线偏左，无法确定嘴部偏移是否由图层处理造成。画面中央是一名蓝发人物，白色上衣与浅灰背景分界清楚，双眼朝向前方，嘴部弧线相对于鼻尖略向左偏移。右侧没有第二个人物，仅能辨认出文字名牌，不能把名牌当作人物已经存在的证据；以上是画面可见情况，具体偏移原因仍需要生成记录核实。');
    const context = { sessionKey: 'g:uncertainty', messageId: 'drawing-uncertainty', imageIndex: 0,
      question: '为什么第二个人没画出来，嘴的位置是否歪了？', originalRequest: '画两个人并排站立，面向观众。' };
    for (const description of descriptions) {
      reset(); scriptedReplies = [{ text: description }]; const c = calls;
      const [result] = await describeImages(config, [url('A')], { db, drawingContexts: [context] });
      assert(result.ok && !result.cacheHit, 'visual facts plus uncertainty must not trigger refusal retry');
      assert.equal(result.text, description); assert.equal(calls, c + 1);
      assert.equal(prompts.length, 1); assert.equal(scriptedReplies.length, 0);
      const [cached] = await describeImages(config, [url('A')], { db, drawingContexts: [{ ...context }] });
      assert(cached.ok && cached.cacheHit); assert.equal(cached.text, description); assert.equal(calls, c + 1);
      assert.equal((db.prepare('SELECT description FROM vision_descriptions').get() as { description: string }).description, description);
    }
  });
  await test('an explicit inability to read the image is still rejected on both attempts and never cached', async () => {
    reset(); const c = calls, d = downloads;
    scriptedReplies = [{ text: '无法读取这张图片，请重新上传' }, { text: '无法读取这张图片，请重新上传' }];
    const [result] = await describeImages(config, [url('A')], { db });
    assert(!result.ok && !result.cacheHit); assert.equal(result.text, '');
    assert.equal(calls - c, 2); assert.equal(downloads - d, 1); assert.equal(scriptedReplies.length, 0);
    assert.equal(count('vision_descriptions'), 0);
  });
  await test('logs never expose signed URL/key/error response content', () => {
    assert(!logs.join('\n').includes('SECRET_KEY_NEVER_LOG'));
    assert(!logs.join('\n').includes('SIGNED_SECRET'));
    assert(!logs.join('\n').includes('https://'));
    for (const category of ['HTTP 503', '输出截断或推理耗尽预算', '模型未收到图片', '请求超时', '响应非JSON']) {
      assert(logs.some(line => line.includes(category)), 'missing safe diagnostic category: ' + category);
    }
  });
  originalLog(`\nVision cache: ${tests}/${tests} passed; ${downloads} stub downloads, ${calls} stub model calls, zero real network.`);
} finally { globalThis.fetch = originalFetch; console.log = originalLog; db.close(); }

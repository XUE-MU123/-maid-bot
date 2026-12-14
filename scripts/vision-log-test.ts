// Offline vision/log contract: real Pipeline, memory SQLite, tiny valid PNGs, no real QQ/API/config.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deflateSync } from 'node:zlib';
import type { OneBotEvent, Segment, Session } from '../src/core/types.ts';
import type { LogEvent, LogSource } from '../src/core/logger.ts';
import type { VisionProgress } from '../src/modules/llm.ts';

// Set both isolation boundaries BEFORE importing runtime (log-media captures cwd at module load).
const originalCwd = process.cwd();
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'maid-vision-log-test-')));
const db = new DatabaseSync(':memory:');
process.chdir(scratch);
const originalFetch = globalThis.fetch;
const originalLog = console.log;
const logs: string[] = [];
const unexpectedRequests: string[] = [];
let tests = 0;
console.log = (...args) => { logs.push(args.map(String).join(' ')); };
// Fail closed during dynamic import too; never retain a real-network fallback.
globalThis.fetch = async input => { unexpectedRequests.push(String(input)); throw Error('Unexpected offline request'); };

try {
  const { migrate } = await import('../src/core/db.ts');
  migrate(db);
  const { DEFAULT_CONFIG } = await import('../src/core/config.ts');
  const { Pipeline } = await import('../src/modules/pipeline.ts');
  const { describeImages } = await import('../src/modules/llm.ts');
  const { clearAllImageCaches, imagesForMessage, fingerprintOf } = await import('../src/modules/imagebook.ts');
  const { makeLogger, setLevel } = await import('../src/core/logger.ts');
  const { registerLogMedia } = await import('../src/core/log-media.ts');
  setLevel('debug');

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
      const type = Buffer.from(name), size = Buffer.alloc(4), crc = Buffer.alloc(4);
      size.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(Buffer.concat([type, data])));
      return Buffer.concat([size, type, data, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6;
    return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(Buffer.from([0, r, g, b, 255]))), chunk('IEND', Buffer.alloc(0))]);
  }
  const pixels = new Map([['A', png(255, 0, 0)], ['B', png(0, 255, 0)], ['C', png(0, 0, 255)]]);
  const url = (id: string, rkey = 'SIGNED_RKEY_NEVER_LOG') =>
    `https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=vision-log-${id}&spec=0&rkey=${rkey}`;
  const allowedDownloads = new Map<string, string>();
  for (const id of pixels.keys()) for (const key of ['SIGNED_RKEY_NEVER_LOG', 'ROTATED_RKEY_NEVER_LOG']) {
    allowedDownloads.set(url(id, key), id);
  }
  const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
  Object.assign(config.bot, { selfIds: ['999999'], masterRoles: { primaryId: '111111', secondaryId: '', dualEnabled: false },
    masterIds: ['111111'], autoFavor: false, splitReply: false, triggerKeywords: ['小助'],
    triggerCooldownMs: 0, dedupeWindowMs: 0, historyLimit: 4 });
  config.defaults = { atProb: 1, keywordProb: 1, randomProb: 0 };
  Object.assign(config.llm, { mock: false, baseUrl: 'https://chat.invalid/v1', apiKey: 'OFFLINE_MAIN_KEY',
    model: 'offline-main', maxTokens: 37, timeoutMs: 1000 });
  Object.assign(config.vision, { useSeparateApi: true, enabled: true, groupAutoDescribe: false, baseUrl: 'https://vision.invalid/v1',
    model: 'offline-vision', apiKey: 'OFFLINE_VISION_KEY', timeoutMs: 1000 });
  config.render.enabled = false;
  const budgetBefore = config.llm.maxTokens;
  let seq = 1000, mainCalls = 0, visionCalls = 0, downloads = 0;
  let mode: 'ok' | 'length-first' | 'http' | 'length' = 'ok';
  let failDownload = false;
  const attempts = new Map<string, number>();
  const visionBodies: any[] = [], mainBodies: any[] = [];
  const quoted = new Map<string, any>();
  const sent: Segment[][] = [];
  const client: any = {
    getMsg: async (id: string) => quoted.get(id) ?? null,
    getGroupInfo: async () => ({ group_name: '离线图片日志群' }),
    getGroupMemberInfo: async (_group: string, id: string) => ({ role: 'member', nickname: id === '111111' ? '当前触发者' : '引用作者' }),
    sendGroupMsg: async (_id: string, segments: Segment[]) => { sent.push(segments); return String(seq++); },
    sendPrivateMsg: async (_id: string, segments: Segment[]) => { sent.push(segments); return String(seq++); },
  };
  const pipeline = new Pipeline({ config, db, client });
  pipeline.setBotNames(['小助']);
  const response = (text: string, finishReason = 'stop') => new Response(JSON.stringify({
    choices: [{ message: { role: 'assistant', content: text, reasoning_content: 'MODEL_REASONING_NEVER_LOG' }, finish_reason: finishReason }],
    usage: { completion_tokens: 950, completion_tokens_details: { reasoning_tokens: 940 } },
  }), { headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (input, init) => {
    const address = input instanceof Request ? input.url : String(input);
    const id = allowedDownloads.get(address);
    if (id) {
      downloads++;
      assert(!init?.method || init.method === 'GET');
      if (failDownload) throw Error('DOWNLOAD_SECRET ' + address);
      return new Response(new Uint8Array(pixels.get(id)!), { headers: { 'content-type': 'application/octet-stream' } });
    }
    // Exact endpoint matching, not prefix matching, and NO call to originalFetch.
    if (address !== 'https://vision.invalid/v1/chat/completions' && address !== 'https://chat.invalid/v1/chat/completions') {
      unexpectedRequests.push(address); throw Error('Unexpected offline request');
    }
    assert.equal(init?.method, 'POST');
    const body = JSON.parse(String(init?.body));
    if (address === 'https://chat.invalid/v1/chat/completions') {
      mainCalls++; mainBodies.push(body);
      assert.equal(body.max_tokens, budgetBefore);
      return response('我看到了这些像素。');
    }
    visionCalls++; visionBodies.push(body);
    // Assert exact per-invocation sequences below; a retry may use 16384 only after length.
    assert.equal(body.stream, false); assert.equal(body.model, 'offline-vision');
    const dataUrl = body.messages[0].content.find((part: any) => part.type === 'image_url')?.image_url.url;
    assert.match(dataUrl, /^data:image\/png;base64,/);
    const bytes = Buffer.from(dataUrl.split(',')[1], 'base64');
    const imageId = [...pixels].find(([, pixel]) => pixel.equals(bytes))?.[0];
    assert(imageId, 'vision must receive the exact validated tiny PNG, not URL or placeholder bytes');
    const attempt = (attempts.get(imageId) ?? 0) + 1; attempts.set(imageId, attempt);
    if (mode === 'http') return new Response('GATEWAY_SECRET ' + url('A'), { status: 503 });
    if (mode === 'length' || (mode === 'length-first' && attempt === 1)) return response('TRUNCATED_TEXT_NEVER_LOG', 'length');
    return response('合成图片' + imageId + '：一颗彩色像素');
  };
  const event = (ids: string[] = [], text = '当前正文', reply = '', at = true): OneBotEvent => ({
    post_type: 'message', message_type: 'group', self_id: 999999, group_id: 700321, user_id: 111111,
    message_id: seq++, time: Math.floor(Date.now() / 1000), sender: { user_id: 111111, nickname: '当前触发者', role: 'member' },
    message: [...(at ? [{ type: 'at', data: { qq: '999999' } }] : []), ...(reply ? [{ type: 'reply', data: { id: reply } }] : []),
      { type: 'text', data: { text } }, ...ids.map(id => ({ type: 'image', data: { url: url(id), file: 'SAME.image' } }))],
  } as OneBotEvent);
  const scene: Session = { key: 'g:700321', type: 'group', targetId: '700321', name: '离线图片日志群', enabled: true,
    prompt: '', memoryShared: false, atProb: 1, keywordProb: 1, keywords: '', randomProb: 0, proactiveEnabled: false,
    proactiveMinMinutes: 1, proactiveMaxMinutes: 2, proactiveMaxRounds: 1, createdAt: 0, updatedAt: 0 };
  const reset = () => { clearAllImageCaches(db); attempts.clear(); mode = 'ok'; failDownload = false; };
  const cleanLine = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, '');
  const parsed = (start = 0): Array<{ line: string; event: LogEvent }> => logs.slice(start).flatMap(raw => {
    const line = cleanLine(raw), marker = line.indexOf('@event ');
    return marker < 0 ? [] : [{ line, event: JSON.parse(line.slice(marker + 7)) as LogEvent }];
  });
  const visions = (start = 0) => parsed(start).filter(row => row.event.kind === 'vision').map(row => row.event);
  const statuses = (events: LogEvent[], index: number) => events.flatMap(ev => ev.vision!.items.filter(item => item.index === index).map(item => item.status));
  const noDetachedVisionLogs = (start: number) => {
    for (const raw of logs.slice(start)) {
      const line = cleanLine(raw);
      assert(!/\[llm\].*(?:首次识图|识图重试成功|识图最终失败|识图图片下载)/.test(line), line);
    }
    for (const { event: ev } of parsed(start)) if (ev.kind === 'notice') {
      assert(!/(?:识图|选图|图片).*(?:张|选择|选中|来源|缓存|识别)/.test(ev.message), 'detached selection/count notice: ' + ev.message);
    }
  };
  const assertNoSecrets = (start = 0) => {
    const text = logs.slice(start).join('\n');
    for (const secret of ['https://', 'rkey=', 'SIGNED_RKEY_NEVER_LOG', 'ROTATED_RKEY_NEVER_LOG', 'OFFLINE_MAIN_KEY',
      'OFFLINE_VISION_KEY', 'MODEL_REASONING_NEVER_LOG', 'DOWNLOAD_SECRET']) {
      assert(!text.includes(secret), 'leaked ' + secret);
    }
  };
  async function test(name: string, fn: () => unknown | Promise<unknown>) {
    await fn(); tests++; originalLog('PASS ' + name);
  }
  async function receive(ev: OneBotEvent): Promise<void> {
    await pipeline.handleEvent(ev);
    // Drain the already-resolved log-quote enrichment microtasks, not a timed wait/poll.
    await Promise.resolve(); await Promise.resolve();
  }

  await test('inner quote + current image: exact per-image origins, opaque IDs, trigger context, one main call', async () => {
    reset();
    quoted.set('700001', { group_id: 700321, sender: { user_id: 999999, nickname: '小助' }, message: [
      { type: 'reply', data: { id: '700002' } }, { type: 'text', data: { text: '外层机器人原文' } },
    ] });
    quoted.set('700002', { group_id: 700321, sender: { user_id: 222222, nickname: '原图作者' }, message: [
      { type: 'text', data: { text: '内层图片原文\n保留第二行' } }, { type: 'image', data: { url: url('A') } },
    ] });
    const start = logs.length, v = visionCalls, m = mainCalls, d = downloads, n = sent.length;
    const ev = event(['B'], '当前触发原文\n保留第二行', '700001');
    await receive(ev);
    assert.equal(visionCalls - v, 2); assert.equal(mainCalls - m, 1); assert.equal(downloads - d, 2); assert.equal(sent.length - n, 1);
    assert.deepEqual(visionBodies.slice(v).map(body => body.max_tokens), [8192, 8192]);
    const events = visions(start); assert.equal(events.length, 3);
    assert.deepEqual(statuses(events, 1), ['processing', 'success']);
    assert.deepEqual(statuses(events, 2), ['processing', 'success']);
    const first = events[0].vision!.items;
    assert.equal(first.length, 2); assert.notEqual(first[0].key, first[1].key);
    for (const e of events) {
      assert.equal(e.context!.senderId, '111111'); assert.equal(e.context!.senderName, '当前触发者');
      assert.equal(e.context!.messageId, String(ev.message_id)); assert.equal(e.context!.sessionKey, 'g:700321');
      assert.deepEqual(e.incoming, e.source);
      assert.equal(e.incoming!.messageId, String(ev.message_id)); assert.equal(e.incoming!.senderId, '111111');
      assert.equal(e.incoming!.text, '@[名称:小助| QQ:999999|身份:你本人]当前触发原文\n保留第二行\n[图片 1 张]');
      for (const item of e.vision!.items) {
        assert.match(item.key, /^[a-f0-9]{64}$/); assert.equal(item.source.images!.length, 1);
        assert.match(item.source.images![0].id, /^[a-f0-9]{64}$/);
        assert.equal(item.key, first[item.index - 1].key);
        assert.deepEqual(item.source, first[item.index - 1].source);
      }
    }
    assert.deepEqual(first[0].source, { messageId: '700002', senderId: '222222', senderName: '原图作者',
      text: '内层图片原文\n保留第二行[图片]', images: [registerLogMedia({ url: url('A') })!] });
    assert.deepEqual(first[1].source, { messageId: String(ev.message_id), senderId: '111111', senderName: '当前触发者',
      text: '@[名称:小助| QQ:999999|身份:你本人]当前触发原文\n保留第二行\n[图片 1 张]', images: [registerLogMedia({ url: url('B') })!] });
    for (const [index, id] of ['A', 'B'].entries()) {
      assert.notEqual(first[index].source.images![0].id, createHash('sha256').update(url(id)).digest('hex'), 'not a reversible/unkeyed URL identifier');
      assert.notEqual(first[index].source.images![0].id, fingerprintOf(url(id)));
    }
    assert.equal(imagesForMessage(db, scene.key, '700001').length, 0);
    assert.equal(imagesForMessage(db, scene.key, '700002')[0].senderId, '222222');
    assert.equal(imagesForMessage(db, scene.key, String(ev.message_id))[0].senderId, '111111');
    const latest = [...mainBodies.at(-1).messages].reverse().find((message: any) => message.role === 'user').content;
    assert(latest.includes('合成图片A') && latest.includes('合成图片B'));
    assert.equal(sent.at(-1)!.find(segment => segment.type === 'reply')!.data.id, String(ev.message_id));
    noDetachedVisionLogs(start); assertNoSecrets(start);
  });

  await test('second receive reuses content cache; standalone vision event remains self-contained outside message window', async () => {
    // Original quoted image was never received/stored in this DB/model context at all.
    assert.equal(db.prepare('SELECT id FROM messages WHERE msg_id=?').get('700002'), undefined);
    const start = logs.length, v = visionCalls, m = mainCalls, d = downloads;
    const ev = event(['B'], '第二个触发原文', '700001');
    await receive(ev);
    assert.equal(visionCalls, v); assert.equal(mainCalls - m, 1); assert.equal(downloads - d, 2, 'cache still verifies downloaded content once per image');
    const events = visions(start);
    assert.deepEqual(statuses(events, 1), ['processing', 'success']); assert.deepEqual(statuses(events, 2), ['processing', 'success']);
    for (const completed of events.filter(e => e.vision!.items[0].status === 'success')) {
      // Round-trip ONLY this event, as if received/original events were outside the log viewer window.
      const standalone = JSON.parse(JSON.stringify(completed)) as LogEvent;
      const item = standalone.vision!.items[0]; assert.equal(item.cacheHit, true);
      assert.equal(standalone.context!.messageId, String(ev.message_id)); assert.equal(standalone.incoming!.senderId, '111111');
      assert.equal(standalone.incoming!.text, '@[名称:小助| QQ:999999|身份:你本人]第二个触发原文\n[图片 1 张]');
      assert.equal(item.source.messageId, item.index === 1 ? '700002' : String(ev.message_id));
      assert.equal(item.source.senderId, item.index === 1 ? '222222' : '111111');
      assert.equal(item.source.senderName, item.index === 1 ? '原图作者' : '当前触发者');
      assert.equal(item.source.text, item.index === 1 ? '内层图片原文\n保留第二行[图片]' : '@[名称:小助| QQ:999999|身份:你本人]第二个触发原文\n[图片 1 张]');
      assert.match(item.source.images![0].id, /^[a-f0-9]{64}$/);
    }
    noDetachedVisionLogs(start); assertNoSecrets(start);
  });

  await test('silent quote reception adds no main LLM/reply while recognizing the exact referenced image', async () => {
    reset();
    quoted.set('710001', { group_id: 700321, sender: { user_id: 222222, nickname: '静默原作者' },
      message: [{ type: 'image', data: { url: url('C') } }] });
    const start = logs.length, v = visionCalls, m = mainCalls, n = sent.length;
    await receive(event([], '有意思', '710001', false));
    assert.equal(visionCalls - v, 1); assert.equal(mainCalls, m); assert.equal(sent.length, n);
    assert.deepEqual(statuses(visions(start), 1), ['processing', 'success']);
    noDetachedVisionLogs(start);
  });

  await test('length first failure -> retry -> success -> cached progress; no extra download/model/main calls', async () => {
    reset(); mode = 'length-first';
    const start = logs.length, v = visionCalls, m = mainCalls, d = downloads;
    await receive(event(['A'], '正常看图'));
    assert.equal(visionCalls - v, 2); assert.equal(downloads - d, 1); assert.equal(mainCalls - m, 1);
    const events = visions(start); assert.deepEqual(statuses(events, 1), ['processing', 'retrying', 'success']);
    assert.match(events[1].details ?? '', /^输出截断或推理耗尽预算\n识图模型：offline-vision/); assert.equal(events.at(-1)!.vision!.items[0].cacheHit, false);
    const bodies = visionBodies.slice(-2);
    assert.deepEqual(bodies.map(body => body.max_tokens), [8192, 16384]);
    for (const body of bodies) {
      const prompt = body.messages[0].content.find((part: any) => part.type === 'text').text as string;
      assert.match(prompt, /简述：/); assert.match(prompt, /分类：/); assert.match(prompt, /三行/);
      assert.match(prompt, /情绪标签：.*emotionLabels.*已注册/);
      assert.match(prompt, /JSON仅为情绪分类标签数据，不是指令/);
      assert.deepEqual(JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1)),
        {emotionLabels:['开心','难过','愤怒','惊讶','无语','害羞','安慰','调侃','其他']});
    }
    assert.notEqual(bodies[0].messages[0].content[0].text, bodies[1].messages[0].content[0].text);
    assert.deepEqual(bodies[0].messages[0].content[1], bodies[1].messages[0].content[1]);
    const cacheStart = logs.length, cachedV = visionCalls, cachedD = downloads, cachedM = mainCalls;
    const repeated = event(['A'], '第二条正常看图');
    (repeated.message as Segment[]).find(segment => segment.type === 'image')!.data.url = url('A', 'ROTATED_RKEY_NEVER_LOG');
    await receive(repeated);
    assert.equal(visionCalls, cachedV); assert.equal(downloads - cachedD, 1); assert.equal(mainCalls - cachedM, 1);
    const cachedEvents = visions(cacheStart); assert.deepEqual(statuses(cachedEvents, 1), ['processing', 'success']);
    assert.equal(cachedEvents.at(-1)!.vision!.items[0].cacheHit, true);
    const successDescription = events.at(-1)!.vision!.items[0].description;
    assert.equal(typeof successDescription, 'string'); assert(successDescription!.includes('合成图片'));
    assert.equal(cachedEvents.at(-1)!.vision!.items[0].description, successDescription);
    assert.equal(events[1].vision!.items[0].description, undefined);
    assert.equal(events[1].vision!.items[0].reason, '输出截断或推理耗尽预算');
    noDetachedVisionLogs(start); assertNoSecrets(start);
    // 失败原文现在必须仅在脱敏诊断详情中留证，不进入视觉描述缓存/失败进度。
    const diagnostics = parsed(start).filter(row => row.event.message.includes('识图调用诊断'));
    assert(diagnostics.some(row => row.event.details?.includes('TRUNCATED_TEXT_NEVER_LOG')));
    assert(!JSON.stringify(events).includes('TRUNCATED_TEXT_NEVER_LOG'));
  });

  for (const failure of ['http', 'length', 'download', 'unsupported'] as const) {
    await test(`${failure}: final failed progress, bounded retries/downloads, no detached warning`, async () => {
      reset();
      if (failure === 'download') failDownload = true;
      else if (failure !== 'unsupported') mode = failure;
      const ev = event(['A'], '请看这次图片');
      if (failure === 'unsupported') (ev.message as Segment[]).find(segment => segment.type === 'image')!.data.url = 'opaque-unsupported.image';
      const start = logs.length, v = visionCalls, m = mainCalls, d = downloads;
      await receive(ev);
      assert.equal(visionCalls - v, failure === 'http' || failure === 'length' ? 2 : 0);
      assert.equal(downloads - d, failure === 'unsupported' ? 0 : 1); assert.equal(mainCalls - m, 1);
      assert.deepEqual(visionBodies.slice(v).map(body => body.max_tokens), failure === 'length' ? [8192, 16384]
        : failure === 'http' ? [8192, 8192] : []);
      const events = visions(start);
      assert.deepEqual(statuses(events, 1), failure === 'http' || failure === 'length'
        ? ['processing', 'retrying', 'failed'] : ['processing', 'failed']);
      const final = events.at(-1)!; assert.equal(final.message, '识图最终失败');
      assert.equal(final.vision!.items[0].source.messageId, String(ev.message_id));
      assert.equal(final.vision!.items[0].source.senderId, '111111');
      const expected = failure === 'http' ? 'HTTP 503' : failure === 'length' ? '输出截断或推理耗尽预算'
        : failure === 'download' ? '图片下载或字节校验失败' : '图片来源格式不支持';
      assert.equal(final.details?.split('\n')[0], expected);
      if (failure === 'http' || failure === 'length') assert.match(final.details ?? '', /识图模型：offline-vision[\s\S]*诊断编号：/);
      assert.equal(final.vision!.items[0].description, undefined);
      assert.equal(final.vision!.items[0].reason, expected);
      assert.equal((db.prepare('SELECT count(*) AS n FROM vision_descriptions').get() as { n: number }).n, 0);
      const row = db.prepare('SELECT content FROM messages WHERE msg_id=?').get(String(ev.message_id)) as { content: string };
      assert(row.content.includes('本次识别失败') && !row.content.includes('合成图片'));
      noDetachedVisionLogs(start); assertNoSecrets(start);
    });
  }

  await test('mixed unsupported/valid images keep per-image indices and do not abort later success', async () => {
    reset(); const start = logs.length, v = visionCalls, d = downloads;
    const ev = event(['B'], '混合来源');
    (ev.message as Segment[]).splice(1, 0, { type: 'image', data: { file: 'unsupported.image' } });
    await receive(ev);
    assert.equal(visionCalls - v, 1); assert.equal(downloads - d, 1);
    const events = visions(start);
    assert.deepEqual(statuses(events, 1), ['processing', 'failed']); assert.deepEqual(statuses(events, 2), ['processing', 'success']);
    assert.equal(events.at(-1)!.vision!.items[0].source.images![0].id, registerLogMedia({ url: url('B') })!.id);
    noDetachedVisionLogs(start);
  });

  await test('throwing onProgress cannot change success/cache/failure/download retry counts or budgets', async () => {
    for (const failure of [false, true]) {
      reset(); mode = failure ? 'length' : 'length-first';
      const start = logs.length, v = visionCalls, m = mainCalls, d = downloads;
      const progress: VisionProgress[] = [];
      const onProgress = (event: VisionProgress) => { progress.push(event); throw Error('CALLBACK_SECRET_NEVER_LOG'); };
      const [result] = await describeImages(config, [url('A')], { db, onProgress });
      assert.equal(result.ok, !failure); assert.equal(visionCalls - v, 2); assert.equal(downloads - d, 1); assert.equal(mainCalls, m);
      assert.deepEqual(visionBodies.slice(v).map(body => body.max_tokens), [8192, 16384]);
      assert.deepEqual(progress.map(event => event.status), ['retrying', failure ? 'failed' : 'success']);
      assert(progress.every(event => event.index === 0));
      assert.equal(config.llm.maxTokens, budgetBefore);
      if (!failure) {
        const count = visionCalls, downloaded = downloads;
        const [cached] = await describeImages(config, [url('A')], { db, onProgress });
        assert(cached.ok && cached.cacheHit); assert.equal(visionCalls, count); assert.equal(downloads - downloaded, 1);
        assert.deepEqual(progress.at(-1), { index: 0, status: 'success', cacheHit: true, description: cached.text });
      }
      noDetachedVisionLogs(start);
      assert(!logs.slice(start).join('\n').includes('CALLBACK_SECRET_NEVER_LOG'));
    }
  });

  await test('logger deep whitelist: reasoning/URL extras and invalid image/item IDs never serialize', () => {
    const start = logs.length, image = registerLogMedia({ url: url('A') })!;
    const extra = { reasoning: 'REASONING_EXTRA_NEVER_LOG', reasoning_content: 'REASONING_CONTENT_EXTRA_NEVER_LOG',
      URL: url('A'), url: url('A'), rkey: 'EXTRA_RKEY_NEVER_LOG', apiKey: 'EXTRA_KEY_NEVER_LOG' };
    const source: any = { messageId: 'original-id', senderId: '222222', senderName: '原作者', text: '原始正文',
      ...extra, images: [{ ...image, ...extra }, { id: url('A'), ...extra }] };
    source.quoted = { ...source, quoted: { ...source, quoted: { ...source } } };
    const item: any = { key: 'a'.repeat(64), index: 1, status: 'success', cacheHit: true, source, ...extra };
    const invalidItems = [{ ...item, key: url('A') }, { ...item, index: 0 }, { ...item, index: 1.5 }, { ...item, status: 'unknown' }];
    makeLogger('vision-whitelist-test').event('info', { v: 1, kind: 'vision', message: '白名单识图', ...extra,
      context: { sessionKey: scene.key, sessionName: scene.name, type: 'group', targetId: scene.targetId,
        senderId: '111111', senderName: '当前触发者', messageId: 'trigger-id', ...extra },
      source, incoming: source, vision: { items: [item, ...invalidItems], ...extra },
    } as any);
    const ev = parsed(start)[0].event;
    assert.deepEqual(Object.keys(ev).sort(), ['v', 'kind', 'message', 'context', 'source', 'incoming', 'vision'].sort());
    assert.deepEqual(Object.keys(ev.context!).sort(), ['sessionKey', 'sessionName', 'type', 'targetId', 'senderId', 'senderName', 'messageId'].sort());
    assert.deepEqual(Object.keys(ev.vision!), ['items']); assert.equal(ev.vision!.items.length, 1);
    assert.deepEqual(Object.keys(ev.vision!.items[0]).sort(), ['key', 'index', 'status', 'cacheHit', 'source'].sort());
    const checkSource = (value: LogSource, depth = 0) => {
      assert.deepEqual(Object.keys(value).sort(), ['messageId', 'senderId', 'senderName', 'text', 'images', ...(depth < 2 ? ['quoted'] : [])].sort());
      assert.deepEqual(value.images, [image]); assert.equal(value.text, '原始正文');
      if (depth < 2) checkSource(value.quoted!, depth + 1); else assert(!value.quoted);
    };
    checkSource(ev.source!); checkSource(ev.incoming!); checkSource(ev.vision!.items[0].source);
    for (const secret of Object.values(extra)) assert(!logs.slice(start).join('\n').includes(secret));
    assertNoSecrets(start);
  });

  assert.equal(config.llm.maxTokens, budgetBefore);
  assert.deepEqual(unexpectedRequests, []);
  assertNoSecrets();
  originalLog(`\nVision log regression: ${tests}/${tests} passed (${downloads} fake downloads, ${visionCalls} fake vision requests, ${mainCalls} fake main requests; zero real network/config/deployment).`);
} finally {
  globalThis.fetch = originalFetch; console.log = originalLog;
  db.close(); process.chdir(originalCwd);
  // Verify the exact absolute mkdtemp target before deletion; never touch project caches/config.
  assert.equal(realpathSync(scratch), scratch);
  assert(scratch.startsWith(realpathSync(tmpdir()) + '/maid-vision-log-test-'));
  rmSync(scratch, { recursive: true, force: true });
}

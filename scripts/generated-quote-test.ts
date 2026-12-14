// 独立离线集成回归：仅两个模型端点可 fetch；QQ/DB/cwd 均为本测试所有。
// node scripts/generated-quote-test.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { OneBotEvent, Segment } from '../src/core/types.ts';
import type { LogEvent } from '../src/core/logger.ts';

const previousCwd = process.cwd();
const temporaryCwd = mkdtempSync(join(tmpdir(), 'maid-generated-quote-'));
process.chdir(temporaryCwd);
// 必须在 chdir 后加载：渲染器等模块的 cache 根在模块初始化时捕获 cwd。
const { DEFAULT_CONFIG } = await import('../src/core/config.ts');
const { migrate } = await import('../src/core/db.ts');
const { Pipeline } = await import('../src/modules/pipeline.ts');
const { normalize } = await import('../src/onebot/normalize.ts');
const { ensureSession } = await import('../src/modules/session.ts');
const { registerImage } = await import('../src/modules/imagebook.ts');
const { generatedImageSources } = await import('../src/modules/generated-image-source.ts');
const { renderReplyImages } = await import('../src/modules/render/index.ts');
const { describeImages } = await import('../src/modules/llm.ts');
const { createVisionMediaStore } = await import('../src/core/vision-media.ts');

const db = new DatabaseSync(':memory:');
migrate(db);
const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
const self = '999999', group = '700321', sessionKey = 'g:' + group;
Object.assign(config.bot, { selfIds: [self], masterRoles: { primaryId: '111111', secondaryId: '', dualEnabled: false }, masterIds: ['111111'], autoFavor: false, splitReply: false, triggerCooldownMs: 0, dedupeWindowMs: 0, historyLimit: 200 });
Object.assign(config.llm, { mock: false, baseUrl: 'https://main.invalid/v1', apiKey: 'offline-main' });
Object.assign(config.vision, { useSeparateApi: true, enabled: true, groupAutoDescribe: false, baseUrl: 'https://vision.invalid/v1', apiKey: 'offline-vision', model: 'offline-vision', timeoutMs: 1000, maxChars: 1 });

interface Delivery { id: string; packet: Segment[]; bodies: Buffer[] }
interface VisionCall { prompt: string; hash: string; body: Buffer; description: string }
interface MainCall { messages: Array<{ role: string; content: string }> }
interface RawMessage { message_id?: number; message_type?: 'private' | 'group'; group_id?: number; user_id?: number; target_id?: number; sender?: { user_id: number; nickname?: string }; message: Segment[] }
const deliveries: Delivery[] = [], vision: VisionCall[] = [], main: MainCall[] = [], logEvents: LogEvent[] = [], blockedFetches: string[] = [];
const quoted = new Map<string, RawMessage>();
const originalFetch = globalThis.fetch, originalConsole = console.log;
let outgoing = '收到。', nextEvent = 100, nextSent = 10000, failSend = false;
const hash = (body: Buffer) => createHash('sha256').update(body).digest('hex');
const description = (digest: string) => '画面证据[' + digest + ']：蓝底圆形位于左侧，右侧三角形未画出，嘴部位置偏斜。' + '细节包括主体数量、表情、相对位置、边缘与文字可读性。'.repeat(60) + '详细识图完整末尾哨兵';
const response = (content: string) => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 40000, completion_tokens: 50 } }), { headers: { 'content-type': 'application/json' } });
console.log = (...args: unknown[]) => {
  for (const arg of args) if (typeof arg === 'string') {
    const marker = arg.indexOf('@event ');
    if (marker >= 0) {
      const json = arg.slice(marker + 7).replace(/\x1b\[[0-9;]*m/g, '');
      try { logEvents.push(JSON.parse(json) as LogEvent); } catch { /* 非事件控制台行 */ }
    }
  }
};
globalThis.fetch = async (input, init) => {
  const address = String(input);
  const request = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string | Array<{ type: string; text?: string; image_url?: { url: string } }> }> };
  if (address === 'https://vision.invalid/v1/chat/completions') {
    const content = request.messages?.[0]?.content;
    assert(Array.isArray(content), 'vision 必须接收多模态消息');
    const image = content.find(part => part.type === 'image_url')?.image_url?.url;
    assert(image && image.startsWith('data:image/'), '离线引用必须把真实本地图 bytes 传给 vision');
    const body = Buffer.from(image.slice(image.indexOf(',') + 1), 'base64');
    const digest = hash(body), text = description(digest);
    const prompt = content.find(part => part.type === 'text')?.text ?? '';
    let context:any={};try{context=JSON.parse(prompt.split('\n').at(-1)!);}catch{/* Ordinary vision prompt has no drawing JSON. */}
    const result = typeof context.sourceCode === 'string'
      ? text + '\n```' + context.codeKind + '\n' + context.sourceCode + '\n```' : text;
    vision.push({ prompt, hash: digest, body, description: text });
    return response(result);
  }
  if (address === 'https://main.invalid/v1/chat/completions') {
    main.push({ messages: request.messages as MainCall['messages'] });
    return response(outgoing);
  }
  blockedFetches.push(address);
  throw new Error('离线测试禁止其他 fetch: ' + address);
};
const client: any = {
  getStatus: () => ({ selfId: self }),
  getGroupInfo: async () => ({ group_name: '离线合成群' }),
  getGroupMemberInfo: async () => ({ role: 'member', nickname: '合成成员' }),
  getMsg: async (id: string) => { const value = quoted.get(id); if (!value) throw new Error('offline get_msg unavailable'); return value; },
  sendGroupMsg: async (_group: string, packet: Segment[]) => {
    if (failSend) throw new Error('offline send failed');
    const id = String(nextSent++);
    const bodies = packet.filter(part => part.type === 'image' && String(part.data.file).startsWith('base64://')).map(part => Buffer.from(String(part.data.file).slice(9), 'base64'));
    deliveries.push({ id, packet, bodies });
    // 故意只缓存文字，没有远程图 URL；必须由 exact successful delivery 找原图。
    quoted.set(id, { message_id: Number(id), group_id: Number(group), sender: { user_id: Number(self), nickname: '小助' }, message: [{ type: 'text', data: { text: '我画好了。（缓存不含图片）' } }] });
    return id;
  },
};
function fresh(): any { const value = new Pipeline({ config, db, client }); value.setBotNames(['小助']); return value; }
let pipeline = fresh();
function event(text: string, replyTo = '', groupId = group): OneBotEvent {
  return { post_type: 'message', message_type: 'group', self_id: Number(self), group_id: Number(groupId), user_id: 111111, message_id: nextEvent++, time: Math.floor(Date.now() / 1000), sender: { user_id: 111111, nickname: '离线用户', role: 'member' }, message: [{ type: 'at', data: { qq: self } }, ...(replyTo ? [{ type: 'reply', data: { id: replyTo } }] : []), { type: 'text', data: { text } }] } as OneBotEvent;
}
const svg = (color: string) => '```svg\n<svg xmlns="http://www.w3.org/2000/svg" width="240" height="180"><rect width="240" height="180" fill="' + color + '"/><circle cx="60" cy="80" r="30" fill="#eeeeee"/></svg>\n```';
const draw = '```draw\n@240x180 #384b61\nC 140,90 35 F #ffcc00\n```';
const latestUser = () => main.at(-1)!.messages.findLast(message => message.role === 'user')!.content;
const origins = (text: string): Array<{ messageId: string; senderId: string; imageIndex: number; creation: string; deliveredBytesMatch?: boolean }> => text.split('\n').filter(line => line.startsWith('【本次图片来源')).map(line => JSON.parse(line.slice(line.indexOf('】') + 1)));
const proofCount = () => Number(db.prepare('SELECT count(*) n FROM generated_image_deliveries').get()!.n);
async function create(text: string, answer: string): Promise<Delivery> {
  const request = event(text);
  quoted.set(String(request.message_id), { message_id: Number(request.message_id), group_id: Number(group), sender: { user_id: 111111 }, message: request.message as Segment[] });
  outgoing = answer;
  const before = deliveries.length;
  await pipeline.handleEvent(request);
  assert(deliveries.length > before, '应实际成功发图');
  outgoing = '我已经根据可见证据回答。';
  return deliveries.at(-1)!;
}
async function inspectOnly(text: string, id: string, groupId = group, instance = fresh()) {
  const msg = normalize(event(text, id, groupId), [self])!;
  const session = ensureSession(db, 'g:' + groupId, 'group', groupId, '离线会话', config.defaults);
  await instance.maybeDescribeImages(msg, session, true);
  return msg;
}
async function quote(text: string, id: string, instance = pipeline) {
  const before = main.length;
  await instance.handleEvent(event(text, id));
  assert(main.length > before, '引用必须进入主模型');
  return latestUser();
}
function cachedFiles(digest: string): string[] {
  const cache = join(temporaryCwd, 'cache');
  const directories = [cache, join(cache, 'log-media'), join(cache, 'vision-media')];
  const paths = directories.flatMap(directory => {
    try { return readdirSync(directory).filter(name => /\.(?:png|jpe?g|webp|gif|bin)$/i.test(name)).map(name => join(directory, name)); }
    catch { return []; }
  });
  const found = paths.filter(path => hash(readFileSync(path)) === digest);
  assert(found.length, '应存在真实渲染/日志缓存 ' + digest);
  for (const path of found) assert(resolve(path).startsWith(resolve(temporaryCwd) + '/'), '绝不能修改工作区/生产缓存');
  return found;
}
let passed = 0;
async function test(name: string, fn: () => Promise<void> | void) { await fn(); originalConsole('PASS ' + (++passed) + ' ' + name); }
try {
  let svgDelivery!: Delivery, drawDelivery!: Delivery;
  await test('真实 SVG 成功交付留下精确 delivery，但生成后绝不自动 vision', async () => {
    const before = vision.length;
    svgDelivery = await create('画蓝底左圆，右边再画一个三角形，这是原绘画要求哨兵', svg('#1256a0'));
    assert.equal(vision.length, before);
    assert.equal(svgDelivery.bodies.length, 1);
    const row = db.prepare('SELECT * FROM generated_image_deliveries WHERE msg_id=?').get(svgDelivery.id)!;
    assert.equal(row.session_key, sessionKey); assert.equal(row.sender_id, self); assert.equal(row.image_index, 1); assert.equal(row.image_count, 1); assert.equal(row.render_kind, 'svg');
    assert.equal(row.content_hash, hash(svgDelivery.bodies[0]!)); assert(!JSON.stringify(row).includes('<svg'));
  });
  await test('不引用自产图的后续普通文字也绝不 vision', async () => {
    const before = vision.length;
    await pipeline.handleEvent(event('谢谢，接着聊今天的安排'));
    assert.equal(vision.length, before);
  });
  await test('文字 get_msg 缓存仍取原图 bytes，原问题/要求到 vision，详细识图完整到主模型和成功日志', async () => {
    const before = vision.length, logsBefore = logEvents.length;
    const text = await quote('嘴巴为什么歪，为什么漏画右边的另一位？', svgDelivery.id);
    assert.equal(vision.length, before + 1);
    const call = vision.at(-1)!;
    assert.deepEqual(call.body, svgDelivery.bodies[0]);
    assert.match(call.prompt, /嘴巴为什么歪，为什么漏画右边的另一位？/);
    assert.match(call.prompt, /原绘画要求哨兵/); assert.match(call.prompt, /详细/); assert.doesNotMatch(call.prompt, /60 字以内|中文，一句话/);
    assert(call.description.length > 1000); assert(text.includes(call.description));
    assert.match(origins(text)[0]!.creation, /本地生成并成功发送/); assert.equal(origins(text)[0]!.deliveredBytesMatch, true);
    assert(logEvents.slice(logsBefore).some(log => log.kind === 'vision' && log.vision?.items.some(item => item.status === 'success' && item.description?.startsWith(call.description) && item.description.includes('```svg\n') && item.source.messageId === svgDelivery.id)));
    const row = db.prepare("SELECT content FROM messages WHERE role='user' ORDER BY id DESC LIMIT 1").get()!;
    assert(String(row.content).includes(call.description));
    assert.doesNotMatch(text,/```svg|<svg/);assert.doesNotMatch(String(row.content),/```svg|<svg/);
    const context=JSON.parse(call.prompt.split('\n').at(-1)!);
    assert.equal(context.codeKind,'svg');assert.equal(typeof context.sourceCode,'string');
    const raw=db.prepare('SELECT description FROM vision_descriptions').all();
    assert(raw.some(saved=>String(saved.description).includes(call.description)
      && String(saved.description).includes('```svg\n'+context.sourceCode)));
  });
  await test('DRAW 实际渲染发图，引用精确 DRAW 字节而不是上一张 SVG', async () => {
    const before = vision.length;
    drawDelivery = await create('请画黄色圆形 DRAW 原要求', draw);
    assert.equal(vision.length, before);
    assert.equal(db.prepare('SELECT render_kind FROM generated_image_deliveries WHERE msg_id=?').get(drawDelivery.id)!.render_kind, 'draw');
    await quote('逐处检查黄色圆形实际画面', drawDelivery.id);
    assert.deepEqual(vision.at(-1)!.body, drawDelivery.bodies[0]);
    assert.notEqual(vision.at(-1)!.hash, hash(svgDelivery.bodies[0]!));
  });
  await test('重建 pipeline 且 get_msg 全失联仍找正确原图，绝不以最近 DRAW 替代 SVG', async () => {
    const original = client.getMsg;
    client.getMsg = async () => { throw new Error('all get_msg offline'); };
    try {
      pipeline = fresh();
      const before = vision.length;
      const text = await quote('重建后检查原图的布局缺点', svgDelivery.id);
      assert.equal(vision.length, before + 1); assert.deepEqual(vision.at(-1)!.body, svgDelivery.bodies[0]);
      assert.equal(origins(text)[0]!.messageId, svgDelivery.id); assert.match(origins(text)[0]!.creation, /本地生成并成功发送/);
      assert.match(vision.at(-1)!.prompt, /未取得准确原绘画要求/);
    } finally { client.getMsg = original; }
  });
  await test('多图精确 hash 与位置不混，即使 imagebook 登记顺序颠倒', async () => {
    const delivery = await create('两张不同圆形，不要混位置', svg('#803388') + '\n' + draw);
    assert.equal(delivery.bodies.length, 2);
    assert.notEqual(hash(delivery.bodies[0]!), hash(delivery.bodies[1]!));
    const rows = db.prepare('SELECT image_index,image_count,content_hash FROM generated_image_deliveries WHERE msg_id=? ORDER BY image_index').all(delivery.id);
    assert.deepEqual(rows.map(row => [row.image_index, row.image_count, row.content_hash]), delivery.bodies.map((body, i) => [i + 1, 2, hash(body)]));
    for (const body of [...delivery.bodies].reverse()) registerImage(db, { url: 'generated-image:' + hash(body), msgId: delivery.id, sessionKey, senderId: self });
    const before = vision.length;
    const text = await quote('逐张检查各自的问题，按原始顺序', delivery.id, fresh());
    assert.deepEqual(vision.slice(before).map(call => call.hash), delivery.bodies.map(hash));
    assert.deepEqual(origins(text).map(origin => [origin.messageId, origin.imageIndex, origin.deliveredBytesMatch]), [[delivery.id, 1, true], [delivery.id, 2, true]]);
    const descriptions = vision.slice(before).map(call => call.description);
    assert(text.indexOf(descriptions[0]!) < text.indexOf(descriptions[1]!));
  });
  await test('混合 slot1 远端与 slot2 自产时按原位置排序，get_msg 数量矛盾不能借 proof', async () => {
    const instance = fresh(), request = normalize(event('混合消息精确位置'), [self])!;
    const session = ensureSession(db, sessionKey, 'group', group, '离线会话', config.defaults);
    const rendered = await renderReplyImages(svg('#d28514'), { svg: true, tables: false });
    const generated = instance.renderedImageSegment(rendered.images[0]!, rendered.generatedImages) as Segment;
    const remote = 'https://offline.invalid/forwarded.png';
    const packet: Segment[] = [{ type: 'image', data: { file: remote } }, generated];
    const id = await client.sendGroupMsg(group, packet) as string;
    instance.snapshotSentPacket({ session, msg: request }, packet, id);
    const proof = db.prepare('SELECT image_index,image_count FROM generated_image_deliveries WHERE msg_id=?').all(id);
    assert.deepEqual(proof.map(row => [row.image_index, row.image_count]), [[2, 2]]);
    const remoteGenerated = 'https://offline.invalid/generated-slot2.png';
    const raw: RawMessage = { message_id: Number(id), group_id: Number(group), sender: { user_id: Number(self) }, message: [{ type: 'image', data: { url: remote } }, { type: 'image', data: { url: remoteGenerated } }] };
    quoted.set(id, raw);
    const before = vision.length;
    const targets = await fresh().imagesFromQuoteChain(session, id) as Array<{ url: string; localImage?: { body: Buffer }; quotedOrigin: { imageIndex: number; imageCount: number } }>;
    assert.deepEqual(targets.map(target => target.quotedOrigin.imageIndex), [1, 2]);
    assert.equal(targets[0]!.url, remote); assert.equal(targets[0]!.localImage, undefined);
    assert.deepEqual(targets[1]!.localImage?.body, deliveries.at(-1)!.bodies[0]);
    quoted.set(id, { ...raw, message: [{ type: 'text', data: { text: '缓存未保存图片 URL' } }] });
    const partial = await inspectOnly('按原始位置检查已取得的图', id);
    assert.deepEqual(origins(partial.text).map(origin => origin.imageIndex), [2]);
    assert.match(partial.text, /共 2 张图片，本次仅取得第 2 张的来源，其余图片未取得/);
    assert.doesNotMatch(partial.text, /仅取得第 1 张/);
    assert.deepEqual(vision.at(-1)!.body, deliveries.at(-1)!.bodies[0]);
    const afterPartial = vision.length;
    quoted.set(id, { ...raw, message: [raw.message[1]!] });
    const conflict = await fresh().imagesFromQuoteChain(session, id) as typeof targets;
    assert.equal(conflict.length, 1); assert.equal(conflict[0]!.localImage, undefined);
    assert.equal(conflict[0]!.url, remoteGenerated); assert.equal(conflict[0]!.quotedOrigin.imageIndex, 1); assert.equal(conflict[0]!.quotedOrigin.imageCount, 1);
    assert.equal(afterPartial, before + 1); assert.equal(vision.length, afterPartial);
  });
  await test('llm 拒绝 localImages 错误 hash，不调用模型且不回退网络', async () => {
    const beforeVision = vision.length, beforeMain = main.length, beforeFetch = blockedFetches.length;
    const wrongHash = '0'.repeat(64);
    for (const url of ['generated-image:' + wrongHash, 'https://offline.invalid/no-fetch.png']) {
      const result = await describeImages(config, [url], { db, localImages: [{ body: svgDelivery.bodies[0]!, contentHash: wrongHash }] });
      assert.equal(result.length, 1); assert.equal(result[0]!.ok, false); assert.equal(result[0]!.text, '');
      assert.match(result[0]!.failureReason!, /字节校验失败/);
    }
    assert.equal(vision.length, beforeVision); assert.equal(main.length, beforeMain); assert.equal(blockedFetches.length, beforeFetch);
  });
  await test('跨会话同 ID、错误 sender、明确 get_msg 错 group 均不授权自产 bytes', async () => {
    const before = vision.length;
    assert.deepEqual(await generatedImageSources(db, 'g:654321', svgDelivery.id, [self]), []);
    assert.deepEqual(await generatedImageSources(db, sessionKey, svgDelivery.id, [self], '222222'), []);
    const cross = await inspectOnly('检查这张图片', svgDelivery.id, '654321');
    assert.equal(origins(cross.text).length, 0); assert.match(cross.text, /没有取得可用图片/);
    const original = quoted.get(svgDelivery.id)!;
    try {
      quoted.set(svgDelivery.id, { ...original, sender: { user_id: 222222 } });
      const wrongSender = await inspectOnly('检查这张图片', svgDelivery.id);
      assert(origins(wrongSender.text).every(origin => !/本地生成并成功发送/.test(origin.creation)));
      assert.match(wrongSender.text, /没有取得可用图片|没有获得可用图片内容/);
      quoted.set(svgDelivery.id, { ...original, group_id: 654321 });
      const wrongGroup = await inspectOnly('检查这张图片', svgDelivery.id);
      assert.equal(origins(wrongGroup.text).length, 0); assert.match(wrongGroup.text, /没有取得可用图片/);
    } finally { quoted.set(svgDelivery.id, original); }
    assert.equal(vision.length, before);
  });
  await test('私聊 self-sent get_msg 明确 target_id 错 peer，拒绝已有本地 delivery', async () => {
    const peer = '111111', id = '8765432', privateKey = 'p:' + peer;
    const row = db.prepare('SELECT * FROM generated_image_deliveries WHERE msg_id=?').get(svgDelivery.id)!;
    db.prepare('INSERT INTO generated_image_deliveries (session_key,msg_id,image_index,sender_id,image_count,content_hash,render_kind,source_msg_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(privateKey, id, row.image_index, row.sender_id, row.image_count, row.content_hash, row.render_kind, row.source_msg_id, row.created_at);
    assert((await generatedImageSources(db, privateKey, id, [self]))[0]!.local);
    quoted.set(id, { message_id: Number(id), message_type: 'private', user_id: Number(self), target_id: 222222, sender: { user_id: Number(self) }, message: [{ type: 'text', data: { text: '发给另一人的私聊图' } }] });
    const session = ensureSession(db, privateKey, 'private', peer, '离线私聊', config.defaults);
    const raw: OneBotEvent = { post_type: 'message', message_type: 'private', self_id: Number(self), user_id: Number(peer), message_id: nextEvent++, time: Math.floor(Date.now() / 1000), sender: { user_id: Number(peer), nickname: '离线用户' }, message: [{ type: 'reply', data: { id } }, { type: 'text', data: { text: '检查这张图片' } }] };
    const msg = normalize(raw, [self])!, instance = fresh(), before = vision.length;
    await instance.maybeDescribeImages(msg, session, true);
    assert.equal(origins(msg.text).length, 0); assert.match(msg.text, /没有取得可用图片/); assert.equal(vision.length, before);
    assert.equal(instance.deniedQuotes.has(JSON.stringify([privateKey, id])), true);
  });
  await test('本地图缺失/同名文件损坏不回最近图，主模型明确没有读到图片', async () => {
    const absent = await create('缺失缓存专用图', svg('#01624d'));
    const corrupt = await create('损坏缓存专用图', svg('#4d6201'));
    // 内容哈希不靠文件名：缺失图不保存任何原 bytes，原路径改成非图像。
    for (const missingPath of cachedFiles(hash(absent.bodies[0]!))) writeFileSync(missingPath, 'not an image: original bytes absent');
    // 发送日志也可能保存原字节；必须覆盖该 hash 的所有临时副本才是真缺失。
    for (const corruptPath of cachedFiles(hash(corrupt.bodies[0]!))) writeFileSync(corruptPath, drawDelivery.bodies[0]!); // 合法 PNG 但 hash 错，更不能冒认。
    registerImage(db, { url: 'generated-image:' + hash(drawDelivery.bodies[0]!), msgId: drawDelivery.id, sessionKey, senderId: self });
    for (const delivery of [absent, corrupt]) {
      const before = vision.length;
      const text = await quote('请检查这张图片的细节，不能猜', delivery.id, fresh());
      assert.equal(vision.length, before, '缺少已授权原 bytes 时不能调用 vision/最近图');
      assert.match(text, /识别失败|没有取得可用图片/); assert.match(text, /没有获得可用图片内容|未能读取/);
      assert.doesNotMatch(text, /详细识图完整末尾哨兵/);
      assert.equal(origins(text)[0]?.messageId, delivery.id);
    }
  });
  await test('cache/log-media 按真实 hash 取图，不信文件名；仅成功 delivery 授权', async () => {
    const digest = hash(svgDelivery.bodies[0]!);
    for (const path of cachedFiles(digest)) writeFileSync(path, 'original PNG no longer at any prior cache path');
    const local = join(temporaryCwd, 'cache', 'log-media'); mkdirSync(local, { recursive: true });
    // 故意使用与真实内容不同的合法哈希文件名。
    writeFileSync(join(local, 'f'.repeat(64) + '.bin'), svgDelivery.bodies[0]!);
    const sources = await generatedImageSources(db, sessionKey, svgDelivery.id, [self]);
    assert.equal(sources.length, 1); assert.deepEqual(sources[0]!.local?.body, svgDelivery.bodies[0]);
    assert.equal(sources[0]!.local?.contentHash, digest);
    assert.deepEqual(await generatedImageSources(db, sessionKey, '987654321', [self]), []);
    const n = proofCount(); failSend = true; outgoing = svg('#394f68');
    try { await pipeline.handleEvent(event('发送失败不能授权')); } finally { failSend = false; outgoing = '收到。'; }
    assert.equal(proofCount(), n);
  });
  await test('磁盘 DB 旁 vision-media 原图同样仅凭精确成功 delivery 恢复', async () => {
    const directory = join(temporaryCwd, 'isolated-db'); mkdirSync(directory, { recursive: true });
    const diskDb = new DatabaseSync(join(directory, 'test.sqlite'));
    try {
      migrate(diskDb);
      const body = drawDelivery.bodies[0]!, digest = hash(body);
      const row = db.prepare('SELECT * FROM generated_image_deliveries WHERE msg_id=?').get(drawDelivery.id)!;
      diskDb.prepare('INSERT INTO generated_image_deliveries (session_key,msg_id,image_index,sender_id,image_count,content_hash,render_kind,source_msg_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(row.session_key, row.msg_id, row.image_index, row.sender_id, row.image_count, row.content_hash, row.render_kind, row.source_msg_id, row.created_at);
      const store = createVisionMediaStore(join(directory, 'vision-media'));
      assert.equal(store.save(digest, body), true);
      for (const path of cachedFiles(digest)) writeFileSync(path, 'cache unavailable; only isolated vision-media retains bytes');
      const sources = await generatedImageSources(diskDb, sessionKey, drawDelivery.id, [self]);
      assert.deepEqual(sources[0]!.local?.body, body); assert.equal(sources[0]!.local?.contentHash, digest);
      assert.deepEqual(await generatedImageSources(diskDb, sessionKey, svgDelivery.id, [self]), []);
    } finally { diskDb.close(); }
  });
  await test('普通纯文字引用不误报图片失败，也不偷偷拿最近图', async () => {
    const id = '7654321'; quoted.set(id, { message_id: Number(id), group_id: Number(group), sender: { user_id: 222222 }, message: [{ type: 'text', data: { text: '明天八点开会，这是普通文字引用。' } }] });
    const before = vision.length;
    const text = await quote('看看这句话是什么意思', id, fresh());
    assert.equal(vision.length, before); assert.equal(origins(text).length, 0);
    assert.doesNotMatch(text, /识别失败|没有取得可用图片|未能读取这张图|没有获得可用图片内容/);
  });
  assert.deepEqual(blockedFetches, [], '任何非模型网络调用都应使本测试失败');
  originalConsole(`generated quote 离线集成：${passed}/${passed}；临时 cwd + 内存 DB + 真实 SVG/DRAW + fail-closed fetch`);
} finally {
  globalThis.fetch = originalFetch;
  console.log = originalConsole;
  db.close();
  process.chdir(previousCwd);
}

// node scripts/vision-code-e2e-test.ts
// 只在临时 cwd / 内存 SQLite 内运行：真实 SVG/DRAW、假 QQ、fail-closed fetch，无真实 API。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { OneBotEvent, Segment } from '../src/core/types.ts';
import type { LogEvent } from '../src/core/logger.ts';
import type { VisionMediaStore } from '../src/core/vision-media.ts';

const oldCwd = process.cwd(), oldFetch = globalThis.fetch, oldLog = console.log;
const temporaryCwd = mkdtempSync(join(tmpdir(), 'maid-vision-code-e2e-'));
process.chdir(temporaryCwd);
// 渲染器/cache 根在模块初始化时捕获 cwd；所有 runtime import 必须在 chdir 之后。
const { DEFAULT_CONFIG } = await import('../src/core/config.ts');
const { migrate } = await import('../src/core/db.ts');
const { Pipeline } = await import('../src/modules/pipeline.ts');
const { normalize } = await import('../src/onebot/normalize.ts');
const { ensureSession } = await import('../src/modules/session.ts');
const { renderReplyImages } = await import('../src/modules/render/index.ts');
const { verifiedGeneratedDelivery } = await import('../src/modules/image-provenance.ts');
const { resolveGeneratedImageCode, renderGeneratedCode } = await import('../src/modules/generated-image-code.ts');
const { describeImages } = await import('../src/modules/llm.ts');
const { listVisionGallery } = await import('../src/server/vision-gallery.ts');
const { configureGalleryMedia, prepareGalleryMedia, galleryReady } = await import('../src/core/gallery-media.ts');

type Kind = 'svg' | 'draw';
type Context = NonNullable<NonNullable<NonNullable<Parameters<typeof describeImages>[2]>['drawingContexts']>[number]>;
interface Art { kind: Kind; source: string; optimized: string; originalRequest: string }
interface Delivery { id: string; packet: Segment[]; bodies: Buffer[]; requestId: string; arts: Art[] }
interface Call { prompt: string; task?: any; request: any; body: Buffer; hash: string; text: string; art?: Art }
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const fence = (kind: Kind, code: string) => '```' + kind + '\n' + code + '```';
// 原回复 tags 层按行trim；此fixture已是实际送render的规范化完整源码。
// 优化输出仍故意使用缩进，以独立检验vision结果的逐字保真。
const svgSource = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240">\n<rect width="320" height="240" fill="#700321"/>\n<circle cx="80" cy="120" r="35" fill="#ffeedd"/>\n</svg>\n';
const drawSource = '@320x240 #284b61\nC 90,110 35 F #ffcc00\nL 65,125 105,130 #332211 3\n';
const svgArt: Art = { kind: 'svg', source: svgSource, optimized: svgSource.replace('cx="80"', 'cx="95"').replace('</svg>', '  <circle cx="235" cy="120" r="35" fill="#aaccff"/>\n</svg>'), originalRequest: '原要求SVG哨兵：左边一个浅色圆，右边再画一个蓝圆。' };
const drawArt: Art = { kind: 'draw', source: drawSource, optimized: drawSource.replace('105,130', '115,125') + 'C 235,110 35 F #aaccff\n', originalRequest: '原要求DRAW哨兵：两个圆并排，嘴部水平。' };
const db = new DatabaseSync(':memory:'); migrate(db);
// Explicit offline preparation: production retention intentionally skips memory
// databases, while gallery now only projects SQL-ready media. Keep both stores
// in memory so code fidelity coverage remains independent of any runtime cache.
function memoryMediaStore(): VisionMediaStore {
  const bytes = new Map<string, Buffer>();
  return {
    save(hash, body) { if (sha(body) !== hash) return false; bytes.set(hash, Buffer.from(body)); return true; },
    read(hash) { const body = bytes.get(hash); return body ? { body: Buffer.from(body), mime: 'image/png' } : null; },
  };
}
configureGalleryMedia(db, { originalStore: memoryMediaStore(), thumbnailStore: memoryMediaStore(), localLoader: null });
async function prepareGallery(delivery: Delivery, index = 0): Promise<void> {
  const body = delivery.bodies[index]!, hash = sha(body);
  assert(await prepareGalleryMedia(db, hash, body), '离线真实原图和缩略图必须先准备完成');
  assert(galleryReady(db, hash));
}
const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
const self = '999999', group = '700321', sessionKey = 'g:' + group;
Object.assign(config.bot, { selfIds: [self], masterRoles: { primaryId: '111111', secondaryId: '', dualEnabled: false }, masterIds: ['111111'], autoFavor: false, splitReply: false, triggerCooldownMs: 0, dedupeWindowMs: 0, historyLimit: 200 });
Object.assign(config.llm, { mock: false, baseUrl: 'https://main.invalid/v1', apiKey: 'offline-main', maxTokens: 256 });
Object.assign(config.vision, { useSeparateApi: true, enabled: true, groupAutoDescribe: false, baseUrl: 'https://vision.invalid/v1', apiKey: 'offline-vision', model: 'offline-coded-vision', timeoutMs: 1000, maxChars: 1 });
const calls: Call[] = [], mains: any[] = [], deliveries: Delivery[] = [], logs: LogEvent[] = [], blocked: string[] = [];
const quoted = new Map<string, any>(), artsByHash = new Map<string, Art>();
let nextEvent = 100, nextSend = 10000, outgoing = '已依据画面回答，优化代码可在后台查看。';
let activeArts: Art[] = [], activeRequest = '', mode: 'ok' | 'missing' | 'wrong-kind' | 'bad-syntax' | 'unclosed' | 'length' | 'length-first' | 'two-blocks' | 'network' | 'unsupported-path' | 'prose-code' = 'ok';
let unsupportedPath = 'A';
const inlineDraw = 'L 65,125 105,130 #332211 3';
const bareSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"><rect width="320" height="240" fill="#917346"/></svg>';
const proseCode = '定位原代码片段：`' + inlineDraw + '`，需要调整端点。\n原代码完整SVG片段：' + bareSvg + '\nC 235,110 35 F #aaccff\n';
const reply = (content: string, finish = 'stop') => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: finish }], usage: { prompt_tokens: 40000, completion_tokens: 200 } }), { headers: { 'content-type': 'application/json' } });
const evidence = '1. 实际画面：左圆位于左侧，右圆缺失，嘴线略倾斜。\n2. 回答用户问题：实际数量不足。\n3. 不足与缺点：右侧对象未画出。\n4. 原因与修改建议：在原代码上补全右圆并调整嘴线端点。\n5. 优化方案：以下为完整优化代码。\n';
const optimizedText = (art: Art) => evidence + fence(art.kind, art.optimized);
console.log = (...items: unknown[]) => {
  for (const item of items) if (typeof item === 'string') {
    const at = item.indexOf('@event ');
    if (at >= 0) try { logs.push(JSON.parse(item.slice(at + 7).replace(/\x1b\[[0-9;]*m/g, ''))); } catch { /* 非结构化日志 */ }
  }
};
globalThis.fetch = async (input, init) => {
  const address = String(input);
  if (address !== 'https://vision.invalid/v1/chat/completions' && address !== 'https://main.invalid/v1/chat/completions') {
    blocked.push(address); throw Error('Offline test forbids non-model fetch: ' + address);
  }
  const body = JSON.parse(String(init?.body ?? '{}'));
  if (address === 'https://main.invalid/v1/chat/completions') { assert.equal(body.max_tokens, 256); mains.push(body); return reply(outgoing); }
  const content = body.messages[0].content;
  const prompt = content.filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n');
  const image = content.find((part: any) => part.type === 'image_url')?.image_url?.url;
  assert.match(image, /^data:image\/png;base64,/);
  const bytes = Buffer.from(image.slice(image.indexOf(',') + 1), 'base64'), digest = sha(bytes), art = artsByHash.get(digest);
  // 有代码的请求必须真实带完整代码，不用“已附源码”口号作为替代。
  let task: any;
  try { task = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1)); } catch { /* 普通识图没有task JSON */ }
  const coded = art && task?.sourceCode === art.source && task?.codeKind === art.kind;
  let text = coded ? optimizedText(art) : '普通或无代码图片：左侧圆形、右侧空白的详细画面证据。';
  let finish = 'stop';
  if (coded) {
    if (mode === 'missing') text = evidence + '只建议增加圆形，没有返回代码。';
    if (mode === 'wrong-kind') text = evidence + fence(art.kind === 'svg' ? 'draw' : 'svg', art.kind === 'svg' ? drawArt.optimized : svgArt.optimized);
    if (mode === 'bad-syntax') text = evidence + fence(art.kind, art.kind === 'svg' ? '<svg><broken></svg>\n' : '@320x240 #284b61\nNOT_A_DRAW_COMMAND 12,34\n');
    if (mode === 'unclosed') text = evidence + '```' + art.kind + '\n' + art.optimized;
    if (mode === 'length' || (mode === 'length-first' && !calls.some(call => call.task?.question === task.question))) { text = optimizedText(art); finish = 'length'; }
    if (mode === 'two-blocks') text = optimizedText(art) + '\n' + fence(art.kind, art.optimized);
    if (mode === 'network') text = evidence + fence(art.kind, art.kind === 'svg' ? '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"><image href="https://forbidden.invalid/a.png" width="100" height="100"/></svg>\n' : '@320x240 #284b61\nI 100,100 80,80 https://forbidden.invalid/a.png\n');
    if (mode === 'unsupported-path') {
      const segments: Record<string, string> = { A: 'A 20 20 0 0 1 100 100', S: 'S 80 80 100 100', T: 'T 100 100' };
      const segment = segments[unsupportedPath.toUpperCase()]!;
      text = evidence + fence('draw', '@320x240 #284b61\nD "M 20 20 ' + (unsupportedPath === unsupportedPath.toLowerCase() ? segment.toLowerCase() : segment) + '" S #ffffff 3\n');
    }
    if (mode === 'prose-code') text = evidence + proseCode + fence(art.kind, art.optimized) + '\n尾部关键结论哨兵：右侧主体仍需对照原要求复核。';
  }
  calls.push({ prompt, task, request: body, body: bytes, hash: digest, text, art });
  return reply(text, finish);
};
const client: any = {
  getStatus: () => ({ selfId: self }), getGroupInfo: async () => ({ group_name: '离线代码识图群' }),
  getGroupMemberInfo: async () => ({ role: 'member', nickname: '离线用户' }),
  getMsg: async (id: string) => { const value = quoted.get(id); if (!value) throw Error('offline get_msg absent'); return value; },
  sendGroupMsg: async (_group: string, packet: Segment[]) => {
    const id = String(nextSend++);
    const bodies = packet.filter(segment => segment.type === 'image').map(segment => {
      assert.match(String(segment.data.file), /^base64:\/\//, '测试只发送真实本地渲染的图片');
      return Buffer.from(String(segment.data.file).slice(9), 'base64');
    });
    deliveries.push({ id, packet, bodies, requestId: activeRequest, arts: [...activeArts] });
    bodies.forEach((body, i) => { if (activeArts[i]) artsByHash.set(sha(body), activeArts[i]); });
    // 刻意丢失图片 URL 和源码：后续必须走 exact successful delivery + code side table。
    quoted.set(id, { message_id: Number(id), group_id: Number(group), sender: { user_id: Number(self) }, message: [{ type: 'text', data: { text: '我画好了，快照不保留源码。' } }] });
    return id;
  },
};
function fresh(): any { const pipeline = new Pipeline({ config, db, client }); pipeline.setBotNames(['小助']); return pipeline; }
let pipeline = fresh();
function event(text: string, id = ''): OneBotEvent {
  return { post_type: 'message', message_type: 'group', self_id: Number(self), group_id: Number(group), user_id: 111111, message_id: nextEvent++, time: Math.floor(Date.now() / 1000), sender: { user_id: 111111, nickname: '离线用户', role: 'member' }, message: [{ type: 'at', data: { qq: self } }, ...(id ? [{ type: 'reply', data: { id } }] : []), { type: 'text', data: { text } }] } as OneBotEvent;
}
const session = () => ensureSession(db, sessionKey, 'group', group, '离线会话', config.defaults);
const origin = (delivery: Delivery, i = 0) => ({ sessionKey, messageId: delivery.id, senderId: self, relation: 'quote' as const, imageIndex: i + 1, imageCount: delivery.bodies.length, originVerified: true });
const local = (delivery: Delivery, i = 0) => ({ body: delivery.bodies[i]!, contentHash: sha(delivery.bodies[i]!) });
const context = (delivery: Delivery, question: string, i = 0): Context => ({ sessionKey, messageId: delivery.id, imageIndex: i + 1, question, originalRequest: delivery.arts[i]!.originalRequest, sourceCode: delivery.arts[i]!.source, sourceCodeHash: sha(delivery.arts[i]!.source), codeKind: delivery.arts[i]!.kind });
const latestUser = () => mains.at(-1).messages.findLast((message: any) => message.role === 'user').content as string;
const cacheCount = () => Number(db.prepare('SELECT count(*) n FROM vision_descriptions').get()!.n);
const imageCount = () => deliveries.reduce((sum, delivery) => sum + delivery.bodies.length, 0);
function assertNoCode(value: unknown, arts: Art[]) {
  const text = JSON.stringify(value);
  for (const art of arts) {
    assert(!text.includes(JSON.stringify(art.source).slice(1, -1)), '原源码不能进入主模型/QQ');
    assert(!text.includes(JSON.stringify(art.optimized).slice(1, -1)), '优化源码不能进入主模型/QQ');
    assert(!text.includes(art.kind === 'svg' ? '<circle cx=' : 'C 235,110'), '不能仅去围栏、保留可执行图元');
  }
}
async function create(arts: Art[]): Promise<Delivery> {
  const request = event(arts.map(art => art.originalRequest).join('\n'));
  activeRequest = String(request.message_id);
  // 既有render入口按DRAW再SVG提取；slot必须绑定实际发送顺序而非回复文本顺序。
  activeArts = [...arts.filter(art => art.kind === 'draw'), ...arts.filter(art => art.kind === 'svg')];
  quoted.set(activeRequest, { message_id: request.message_id, group_id: Number(group), sender: request.sender, message: request.message });
  outgoing = '生成完成。\n' + arts.map(art => fence(art.kind, art.source)).join('\n');
  const before = imageCount(), v = calls.length;
  try { await pipeline.handleEvent(request); } finally { activeArts = []; activeRequest = ''; outgoing = '已依据画面回答，优化代码可在后台查看。'; }
  assert.equal(imageCount(), before + arts.length); assert.equal(calls.length, v, '生成后不自动 vision');
  return deliveries.findLast(delivery => delivery.requestId === String(request.message_id) && delivery.bodies.length)!;
}
async function quote(delivery: Delivery, question: string, instance = pipeline) {
  const before = mains.length, images = imageCount(), count = deliveries.length;
  await instance.handleEvent(event(question, delivery.id));
  assert.equal(mains.length, before + 1);
  assert.equal(imageCount(), images, '优化代码只能本地校验，不得自动出图发送');
  for (const message of mains.at(-1).messages) {
    // 原assistant_protocols合法回放原生成代码；本轮优化code在所有role一律禁止。
    for (const art of [svgArt, drawArt, ...delivery.arts]) assert(!String(message.content).includes(art.optimized), '优化代码不能进入任何主LLM消息');
    if (message.role !== 'system' && message.role !== 'assistant') assertNoCode(message.content, [svgArt, drawArt, ...delivery.arts]);
  }
  const storedUser = db.prepare("SELECT content FROM messages WHERE role='user' ORDER BY id DESC LIMIT 1").get()!;
  assertNoCode(storedUser.content, [svgArt, drawArt, ...delivery.arts]);
  assertNoCode(deliveries.slice(count).map(delivery => delivery.packet), [svgArt, drawArt, ...delivery.arts]);
  return latestUser();
}
async function direct(delivery: Delivery, question: string, i = 0, extra: Record<string, unknown> = {}) {
  return (await describeImages(config, ['generated-image:' + sha(delivery.bodies[i]!)], { db, localImages: [local(delivery, i)], drawingContexts: [context(delivery, question, i)], ...extra }))[0]!;
}
function codeOf(text: string, kind: Kind): string {
  const blocks = [...text.matchAll(/```(draw|svg)[\t ]*\r?\n([\s\S]*?)```/gi)];
  assert.equal(blocks.length, 1, '完整单一绘图代码块'); assert.equal(blocks[0]![1], kind); return blocks[0]![2]!;
}
function cacheFiles(): string[] { try { return readdirSync(join(temporaryCwd, 'cache')).filter(name => /\.(png|svg|webp)$/i.test(name)).sort(); } catch { return []; } }
let passed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) { await fn(); oldLog('PASS ' + (++passed) + ' ' + name); }
try {
  let svg!: Delivery, draw!: Delivery;
  await test('render → segment WeakMap → successful delivery snapshot 完整保存准确SVG源码与hash', async () => {
    const rendered = await renderReplyImages(fence('svg', svgArt.source), { svg: true, tables: false });
    assert.equal(rendered.generatedImages.length, 1); assert.equal(rendered.generatedImages[0]!.sourceCode, svgArt.source);
    assert.equal(rendered.generatedImages[0]!.sourceCodeHash, sha(svgArt.source));
    svg = await create([svgArt]);
    const proof = verifiedGeneratedDelivery(db, origin(svg), [self]);
    assert(proof); assert.equal(proof.contentHash, sha(svg.bodies[0]!)); assert.equal(proof.sourceCode, svgArt.source); assert.equal(proof.sourceCodeHash, sha(svgArt.source));
    const replay = await renderGeneratedCode('svg', proof.sourceCode!); assert(replay); assert.equal(sha(replay), proof.contentHash, '保存源码必须能复现准确交付像素');
    const row = db.prepare('SELECT * FROM generated_image_codes WHERE msg_id=? AND image_index=1').get(svg.id)!;
    assert.equal(row.source_code, svgArt.source); assert.equal(row.source_code_hash, sha(svgArt.source)); assert.equal(row.content_hash, sha(svg.bodies[0]!));
    // 若 snapshotSentPacket 或 renderedImageSegment 漏字段，这里直接失败，不靠恢复代码掩盖。
    assert.deepEqual(await resolveGeneratedImageCode(db, origin(svg), [self]), { kind: 'svg', sourceCode: svgArt.source, sourceCodeHash: sha(svgArt.source) });
  });
  await test('没有引用的后续文字不自动识图', async () => {
    const before = calls.length; await pipeline.handleEvent(event('谢谢，继续普通聊天')); assert.equal(calls.length, before);
  });
  await test('旧无code同问题缓存不能复用；普通8192、coded16384且准确问题/原要求/完整源码/语法到vision', async () => {
    const question = '嘴巴为什么歪，为什么右边少了另一位？';
    const plain = { ...context(svg, question), sourceCode: undefined, sourceCodeHash: undefined, codeKind: undefined };
    const old = (await describeImages(config, ['generated-image:' + sha(svg.bodies[0]!)], { db, localImages: [local(svg)], drawingContexts: [plain] }))[0]!;
    assert(old.ok); assert.equal(calls.at(-1)!.request.max_tokens, 8192); assert(!old.text.includes('```'));
    const v = calls.length, beforeCache = cacheCount(), beforeLogs = logs.length, files = cacheFiles();
    const text = await quote(svg, question); assert.equal(calls.length, v + 1); assert.equal(cacheCount(), beforeCache + 1);
    const call = calls.at(-1)!;
    assert.deepEqual(call.body, svg.bodies[0]); assert.equal(call.task.sourceCode, svgArt.source); assert(call.prompt.includes(question)); assert(call.prompt.includes(svgArt.originalRequest));
    assert.match(call.prompt, /svg|SVG/); assert.match(call.prompt, /语法|根元素/); assert.match(call.prompt, /完整/); assert.equal(call.request.max_tokens, 16384);
    const codedScope = sha(JSON.stringify(['https://vision.invalid/v1/chat/completions', config.vision.model, 'detailed-v1',
      [sessionKey, svg.id, 1, call.task.question, call.task.originalRequest, 'generated-code-v1', 'svg', sha(svgArt.source), sha(call.task.syntax)]]));
    const scoped = db.prepare('SELECT description FROM vision_descriptions WHERE content_hash=? AND scope=?').get(call.hash, codedScope);
    assert(scoped, '缓存authority必须包含coded子版本、准确sourcehash和实际语法hash'); assert.equal(codeOf(String(scoped.description), 'svg'), svgArt.optimized);
    assert.match(text, /优化.*代码|代码.*优化/); assert.match(text, /后台|保留在识图记录/); assert(!text.includes('```svg'));
    assert(logs.slice(beforeLogs).some(log => log.kind === 'vision' && log.vision?.items.some(item => item.status === 'success' && item.source.messageId === svg.id && codeOf(item.description || '', 'svg') === svgArt.optimized)));
    assert.deepEqual(cacheFiles(), files, 'vision代码校验不能写新渲染文件');
  });
  await test('vision result/cache/log/gallery 保留多行优化代码逐字保真，真实改动可严格本地渲染', async () => {
    const call = calls.at(-1)!;
    const stored = db.prepare('SELECT description FROM vision_descriptions WHERE content_hash=?').all(call.hash).map(row => String(row.description));
    const coded = stored.find(text => text.includes('```svg'))!; assert(coded); assert.equal(codeOf(coded, 'svg'), svgArt.optimized);
    await prepareGallery(svg);
    const gallery = listVisionGallery(db, new URLSearchParams('session=' + sessionKey));
    assert(gallery.items.some(item => item.msgId === svg.id && codeOf(item.description, 'svg') === svgArt.optimized));
    const result = await direct(svg, '完整result代码保真'); assert(result.ok); assert.equal(codeOf(result.text, 'svg'), svgArt.optimized);
    assert.notEqual(svgArt.source, svgArt.optimized);
    const optimized = await renderGeneratedCode('svg', codeOf(result.text, 'svg')); assert(optimized); assert.notEqual(sha(optimized), sha(svg.bodies[0]!));
    assert.equal(config.llm.maxTokens, 256, '视觉预算不得改主模型配置');
  });
  await test('相同图/code/question命中coded缓存，换问题不命中，重建pipeline不会丢源码', async () => {
    const question = '嘴巴为什么歪，为什么右边少了另一位？', before = calls.length;
    await quote(svg, question, fresh()); assert.equal(calls.length, before);
    await quote(svg, question + '请再列出改动依据', fresh()); assert.equal(calls.length, before + 1);
    assert.equal(calls.at(-1)!.task.sourceCode, svgArt.source);
  });
  await test('真实DRAW完整留存且syntax含实际图元规则，优化输出多行严格渲染成功', async () => {
    draw = await create([drawArt]);
    const proof = verifiedGeneratedDelivery(db, origin(draw), [self]); assert.equal(proof?.sourceCode, drawArt.source); assert.equal(proof?.sourceCodeHash, sha(drawArt.source));
    const before = calls.length; await quote(draw, '水平嘴线为什么倾斜，另一圆在哪里？'); assert.equal(calls.length, before + 1);
    const call = calls.at(-1)!; assert.deepEqual(call.body, draw.bodies[0]); assert.equal(call.task.sourceCode, drawArt.source); assert.notEqual(call.task.sourceCode, svgArt.source);
    assert.match(call.prompt, /@宽x高|首行/); assert.match(call.prompt, /C cx,cy/); assert.match(call.prompt, /L x1,y1/); assert.match(call.prompt, /A 起点x/); assert.equal(call.request.max_tokens, 16384);
    const result = await direct(draw, 'DRAW完整结果保真'); assert(result.ok); assert.equal(codeOf(result.text, 'draw'), drawArt.optimized);
    const png = await renderGeneratedCode('draw', codeOf(result.text, 'draw')); assert(png); assert.notEqual(sha(png), sha(draw.bodies[0]!));
  });
  await test('SVG/DRAW coded成功精确[16384]、length后成功精确[16384,16384]且两prompt要求简述分类和原五部分', async () => {
    for (const delivery of [svg, draw]) for (const retry of [false, true]) {
      const before = calls.length, count = cacheCount(), main = mains.length, images = imageCount();
      const question = 'coded预算精确序列-' + delivery.arts[0]!.kind + '-' + retry;
      const progress: any[] = [];
      mode = retry ? 'length-first' : 'ok';
      try {
        const result = await direct(delivery, question, 0, { onProgress: (event: any) => progress.push(event) });
        assert(result.ok && !result.cacheHit); assert.equal(result.text, optimizedText(delivery.arts[0]!));
        const batch = calls.slice(before);
        assert.deepEqual(batch.map(call => call.request.max_tokens), retry ? [16384, 16384] : [16384]);
        assert.deepEqual(progress.map(event => event.status), retry ? ['retrying', 'success'] : ['success']);
        assert.equal(progress.at(-1).description, result.text);
        for (const call of batch) {
          assert.match(call.prompt, /简述：/); assert.match(call.prompt, /分类：自产图片/); assert.match(call.prompt, /两行/);
          assert(call.prompt.indexOf('简述：') < call.prompt.indexOf('1. 实际画面'));
          assert(call.prompt.indexOf('分类：') < call.prompt.indexOf('1. 实际画面'));
          for (const heading of ['1. 实际画面', '2. 回答用户问题', '3. 不足与缺点', '4. 原因与修改建议', '5. 优化方案']) assert(call.prompt.includes(heading), heading);
        }
        if (retry) assert.notEqual(batch[0]!.prompt, batch[1]!.prompt);
        assert.equal(cacheCount(), count + 1); assert.equal(config.llm.maxTokens, 256);
        const cached = await direct(delivery, question);
        assert(cached.ok && cached.cacheHit); assert.equal(cached.text, result.text); assert.equal(calls.length, before + (retry ? 2 : 1));
        assert.equal(mains.length, main); assert.equal(imageCount(), images, 'direct-only retry never sends QQ or invokes main LLM');
      } finally { mode = 'ok'; }
    }
  });
  await test('多图每个slot绑定独立完整源码、kind、hash，不能串到相邻图', async () => {
    const pair = await create([svgArt, drawArt]), before = calls.length;
    await quote(pair, '按原顺序检查两图并分别给完整优化代码', fresh());
    const batch = calls.slice(before); assert.equal(batch.length, 2);
    pair.arts.forEach((art, i) => {
      assert.deepEqual(batch[i]!.body, pair.bodies[i]); assert.equal(batch[i]!.task.sourceCode, art.source); assert.notEqual(batch[i]!.task.sourceCode, pair.arts[1 - i]!.source);
      const proof = verifiedGeneratedDelivery(db, origin(pair, i), [self]); assert.equal(proof?.kind, art.kind); assert.equal(proof?.sourceCode, art.source); assert.equal(proof?.sourceCodeHash, sha(art.source));
    });
  });
  await test('相同pixels/question改源码hash必须隔离coded缓存（即使只是合法空白差别）', async () => {
    const first = await direct(draw, '源码hash缓存维度'); assert(first.ok && !first.cacheHit);
    const changed = { ...drawArt, source: drawArt.source + '\n' };
    artsByHash.set(sha(draw.bodies[0]!), changed);
    try {
      const before = calls.length;
      const [second] = await describeImages(config, ['generated-image:' + sha(draw.bodies[0]!)], { db, localImages: [local(draw)], drawingContexts: [{ ...context(draw, '源码hash缓存维度'), sourceCode: changed.source, sourceCodeHash: sha(changed.source) }] });
      assert(second?.ok && !second.cacheHit); assert.equal(calls.length, before + 1); assert.equal(calls.at(-1)!.task.sourceCode, changed.source);
    } finally { artsByHash.set(sha(draw.bodies[0]!), drawArt); }
  });
  await test('缺code/错kind/坏语法/截断/多块/外网资源一律失败两次且不缓存，随后可成功恢复', async () => {
    for (const delivery of [svg, draw]) for (const failure of ['missing', 'wrong-kind', 'bad-syntax', 'unclosed', 'length', 'two-blocks', 'network'] as const) {
      const before = calls.length, count = cacheCount(), progress: any[] = [], question = '输出校验-' + delivery.arts[0]!.kind + '-' + failure;
      mode = failure;
      const result = await direct(delivery, question, 0, { onProgress: (item: any) => progress.push(item) });
      assert.equal(result.ok, false, question); assert.equal(result.text, '', question); assert(!result.cacheHit, question);
      assert.equal(calls.length, before + 2, question + '仅重试模型两次'); assert.equal(cacheCount(), count, question + '失败不得写成功缓存');
      assert.deepEqual(calls.slice(before).map(call => call.request.max_tokens), [16384, 16384], question);
      assert.equal(config.llm.maxTokens, 256, question);
      assert.deepEqual(progress.map(item => item.status), ['retrying', 'failed'], question);
      mode = 'ok'; const recovery = await direct(delivery, question); assert(recovery.ok && !recovery.cacheHit, question + '失败后不能缓存命中');
      assert.equal(codeOf(recovery.text, delivery.arts[0]!.kind), delivery.arts[0]!.optimized);
    }
  });
  await test('DRAW D路径不支持A/S/T大小写均失败两次不缓存，不能用渲染成功掩盖图元误绘或跳过', async () => {
    for (const command of ['A', 'a', 'S', 's', 'T', 't']) {
      unsupportedPath = command; mode = 'unsupported-path';
      const before = calls.length, count = cacheCount(), progress: any[] = [];
      try {
        const result = await direct(draw, 'D路径不支持命令-' + command, 0, { onProgress: (item: any) => progress.push(item) });
        assert(!result.ok && !result.cacheHit); assert.equal(result.text, '');
        assert.equal(calls.length, before + 2); assert.equal(cacheCount(), count);
        assert.deepEqual(progress.map(item => item.status), ['retrying', 'failed']);
        assert.equal(await renderGeneratedCode('draw', codeOf(calls.at(-1)!.text, 'draw')), null, '独立严格渲染也必须拒绝D路径' + command);
      } finally { mode = 'ok'; }
    }
  });
  await test('vision prose含裸SVG/inline DRAW/裸图元时完整保留日志但主LLM与QQ投影全部剥离', async () => {
    const before = calls.length, logStart = logs.length, deliveriesStart = deliveries.length; mode = 'prose-code';
    let text: string;
    try { text = await quote(draw, '代码片段也必须隔离，结合原嘴线定位原因'); }
    finally { mode = 'ok'; }
    assert.equal(calls.length, before + 1);
    const call = calls.at(-1)!; assert(call.text.includes(proseCode)); assert.equal(codeOf(call.text, 'draw'), drawArt.optimized);
    assert(text!.includes('尾部关键结论哨兵：右侧主体仍需对照原要求复核。'), '剥离代码围栏不能吞掉围栏后的关键结论');
    for (const fragment of [inlineDraw, bareSvg, 'C 235,110 35 F #aaccff']) {
      assert(!text!.includes(fragment), '当前主LLM正文不能保留可执行代码片段');
      const users = mains.at(-1).messages.filter((message: any) => message.role === 'user');
      assert(users.every((message: any) => !String(message.content).includes(fragment)), '用户历史投影不能保留代码片段');
      assert(!JSON.stringify(deliveries.slice(deliveriesStart).map(delivery => delivery.packet)).includes(fragment), 'QQ不能发送代码片段');
    }
    assert(db.prepare('SELECT description FROM vision_descriptions WHERE description=?').get(call.text), '原始完整视觉结果必须保留在cache');
    assert(logs.slice(logStart).some(log => log.kind === 'vision' && log.vision?.items.some(item => item.status === 'success' && item.description === call.text)), '原始代码片段和完整优化代码必须在日志保真');
    await prepareGallery(draw);
    assert(listVisionGallery(db, new URLSearchParams('session=' + sessionKey)).items.some(item => item.description === call.text), 'gallery必须保留完整原结果');
  });
  await test('坏输出在真实pipeline也不泄漏到主LLM/QQ或触发额外图，日志记录最终失败', async () => {
    const before = calls.length, count = cacheCount(), logsBefore = logs.length; mode = 'missing';
    try { const text = await quote(svg, 'pipeline缺代码应失败两次'); assert.match(text, /识别失败|没有获得可用图片内容/); }
    finally { mode = 'ok'; }
    assert.equal(calls.length, before + 2); assert.equal(cacheCount(), count);
    assert(logs.slice(logsBefore).some(log => log.kind === 'vision' && log.vision?.items.some(item => item.status === 'failed')));
  });
  await test('去掉side table时精确协议+实际像素可恢复，不能用最近图或snapshot口号补源码', async () => {
    const saved = db.prepare('SELECT * FROM generated_image_codes WHERE msg_id=? AND image_index=1').get(svg.id)!;
    db.prepare('DELETE FROM generated_image_codes WHERE msg_id=? AND image_index=1').run(svg.id);
    assert.equal(verifiedGeneratedDelivery(db, origin(svg), [self])?.sourceCode, undefined);
    const resolved = await resolveGeneratedImageCode(db, origin(svg), [self]);
    assert.deepEqual(resolved, { kind: 'svg', sourceCode: svgArt.source, sourceCodeHash: sha(svgArt.source) });
    assert.equal(db.prepare('SELECT source_code_hash FROM generated_image_codes WHERE msg_id=?').get(svg.id)!.source_code_hash, saved.source_code_hash);
  });
  await test('源码字段真丢失且无精确协议时不借其他图；仍可普通视觉但不冒称完整优化代码', async () => {
    const brokenArt = { ...svgArt, source: svgArt.source.replace('#700321', '#736129'), originalRequest: '专用源码断链哨兵：画左圆右圆。' };
    const broken = await create([brokenArt]);
    const row = db.prepare('SELECT source_code FROM generated_image_codes WHERE msg_id=?').get(broken.id)!; assert.equal(row.source_code, brokenArt.source);
    db.prepare("UPDATE generated_image_codes SET source_code='',source_code_hash=? WHERE msg_id=?").run('0'.repeat(64), broken.id);
    const user = db.prepare("SELECT id FROM messages WHERE role='user' AND msg_id=?").get(broken.requestId)!;
    db.prepare('DELETE FROM assistant_protocols WHERE assistant_id IN (SELECT id FROM messages WHERE reply_to_id=?)').run(user.id);
    assert.equal(verifiedGeneratedDelivery(db, origin(broken), [self])?.sourceCode, undefined);
    assert.equal(await resolveGeneratedImageCode(db, origin(broken), [self]), null, '真正断链不得借其他delivery/最近图源码');
    const before = calls.length;
    const msg = normalize(event('断链情况下请检查这幅画', broken.id), [self])!;
    await fresh().maybeDescribeImages(msg, session(), true);
    assert.equal(calls.length, before + 1); const call = calls.at(-1)!;
    assert.deepEqual(call.body, broken.bodies[0]); assert.equal(call.task.sourceCode, undefined); assert.equal(call.request.max_tokens, 8192);
    assert(!msg.text.includes('已取得完整优化代码')); assertNoCode(msg.text, [brokenArt, svgArt, drawArt]);
    assert.equal(db.prepare('SELECT source_code FROM generated_image_codes WHERE msg_id=?').get(broken.id)!.source_code, '', '失败恢复不得伪造源码侧表');
  });
  assert.deepEqual(blocked, [], '任何图片/资源 fetch 即使被runtime捕获，也必须使本测试失败');
  oldLog(`vision code 离线E2E：${passed}/${passed}；${calls.length}次假视觉、${mains.length}次假主LLM、零真实QQ/API；仅临时cwd与内存SQLite。`);
} finally {
  globalThis.fetch = oldFetch; console.log = oldLog; db.close(); process.chdir(oldCwd);
}

// 离线绘图记忆/发送防漏回归，不连模型或 QQ；仅使用虚构账号。
import { testDir } from './test-workspace.ts';
import assert from 'node:assert/strict';
import { openDb } from '../src/core/db.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { Pipeline } from '../src/modules/pipeline.ts';
import { appendMessage, buildContext } from '../src/modules/memory.ts';
import { ensureSession } from '../src/modules/session.ts';
import { renderReplyImages } from '../src/modules/render/index.ts';
import { assistantHistoryText, sanitizeVisibleReply } from '../src/modules/render/content.ts';
import { parseTags } from '../src/modules/tags.ts';
import { normalize } from '../src/onebot/normalize.ts';
import type { OneBotEvent, Segment } from '../src/core/types.ts';

let passed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  await fn(); passed++; console.log('PASS ' + name);
}
const block = '```draw\n@400x400 #FFF\nT 200,100 "测试报告" #000 20 C\n' + 'C 200,250 30 F #F00\n'.repeat(130) + '```';
const full = '报告来了。\n' + block + '\n报告完毕。';
const tail = 'G 200,1660 150,44 "测试" #333 #FFF 22\nTB 200,300 120 "测试说明" #FFF 20 C\n```\n报告完毕。';
// 用合成文本验证没有语言标记的绘图围栏。
const diagramBody = [
  '@800x520 #EDF3FA',
  'STAR 650,140 32 F #F6C455',
  'R 400,350 500,170 S #37629A 4',
  'T 400,340 "测试星空图" #37629A 32 B',
];
const diagramReply = '下面是示意图。\n```\n' + diagramBody.join('\n')
  + '\n```\n示意图说明结束。';
await test('长图先摘要再限长，没有残缺围栏或图元', () => {
  const s = assistantHistoryText(full);
  assert(s.length <= 2000 && !s.includes('```') && !s.includes('C 200,250'));
  assert(s.includes('测试报告') && s.includes('报告完毕。'));
});
await test('旧库2000字符未闭合绘图也能隔离', () => {
  const s = assistantHistoryText(full.slice(0, 2000));
  assert(!s.includes('```') && !s.includes('C 200,250') && s.includes('测试报告'));
});
await test('TA/G续写裸图元被拦截，人话保留', () => assert.equal(sanitizeVisibleReply(tail), '报告完毕。'));
await test('颜色参数开头的续写被拦截', () => assert.equal(sanitizeVisibleReply('#243547 #7DCFFF 22\nT 100,100 "x" #FFF 20\n```\n结束'), '结束'));
await test('裸图元没有闭合围栏也不漏多行参数', () => assert.equal(sanitizeVisibleReply('T 100,100 "第一行\n后续内容" #FFF 20'), ''));
await test('折线图/网格/SVG路径/命名背景色裸指令全部隔离', () => {
  for (const line of ['LINECHART 200,300 100,100 "A:1,B:2"', 'GRID 200,300 100,100', 'D "M0 0 L10 10" F #FFF', 'BG red']) {
    assert.equal(sanitizeVisibleReply(line + '\n```\n结束'), '结束');
    assert(!assistantHistoryText(line).includes(line));
  }
});
await test('正常聊天/颜文字/普通代码不受影响', () => {
  const normal = '这是说明 (｡･ω･｡)\n```ts\nconst x = 1;\n```\n结束';
  assert.equal(sanitizeVisibleReply(normal), normal);
  assert.equal(assistantHistoryText('普通聊天'), '普通聊天');
});
await test('无语言普通代码围栏保留，即使内容形似图元', () => {
  const plain = '说明\n```\nC 1,2 20 F #FFF\n```\n后文';
  assert.equal(sanitizeVisibleReply(plain), plain);
  assert.equal(assistantHistoryText(plain), plain);
});
await test('外层普通代码中的绘图示例保留', () => {
  const example = '````markdown\n```draw\nC 1,2 20 F #FFF\n```\n````';
  assert.equal(sanitizeVisibleReply(example), example);
  assert.equal(assistantHistoryText(example), example);
});
await test('空格坐标/公式坐标/单颜色续写被隔离', () => {
  for (const line of ['C 200, 250 30 F #FFF', 'C cx-70,cy-30 30 F #FFF', '#FFF 20 C'])
    assert.equal(sanitizeVisibleReply(line + '\n```\n结束'), '结束');
});
await test('历史摘要再次读取幂等且用户原文不受影响', () => {
  const summary = assistantHistoryText(full);
  assert.equal(assistantHistoryText(summary), summary);
});
await test('超长普通代码不会被硬截出半截围栏', () => {
  const s = assistantHistoryText('说明\n```ts\n' + 'const x = 1;\n'.repeat(300) + '```');
  assert(!s.includes('```') && s.length <= 2000);
});
await test('无图/损坏图/达到张数上限都不返回绘图源码', async () => {
  for (const [source, opts] of [
    ['```draw\n```', {}],
    ['```svg\n<invalid\n```', {}],
    [block, { maxImages: 0 }],
    ['```draw\n@400x400 #FFF\nT 100,100 "x" #FFF 20', {}],
    ['```svg\n<svg/>\n```', { svg: false }],
    ['```mermaid\nA-->B\n```', { mermaid: false }],
  ] as const) {
    const r = await renderReplyImages(source, opts);
    assert(!r.text.includes('```') && !r.text.includes('@400x400') && !r.text.includes('<svg'));
  }
});

await test('裸围栏里的 draw 指令照常出图，正文只剩人话', async () => {
  const r = await renderReplyImages(diagramReply, {});
  assert.equal(r.images.length, 1);
  assert.equal(r.figureBlocks, 1);
  assert.deepEqual(r.figureFailures, []);
  assert(!r.text.includes('STAR') && !r.text.includes('```') && !r.text.includes('@800x520'));
  assert(r.text.includes('下面是示意图') && r.text.includes('示意图说明结束'));
});
await test('裸围栏绘图源码不进正文、不进上下文', () => {
  const clean = sanitizeVisibleReply(diagramReply);
  assert(!clean.includes('STAR 650,140') && !clean.includes('```'));
  const history = assistantHistoryText(diagramReply);
  assert(!history.includes('STAR 650,140') && !history.includes('```'));
  assert(history.includes('测试星空图'));
});
await test('```draw 首行写在围栏同一行也能出图', async () => {
  const r = await renderReplyImages('来\n```draw @300x200 #FFF\nC 150,100 40 F #F00\n```\n好', {});
  assert.equal(r.images.length, 1);
  assert(!r.text.includes('```'));
});
await test('未闭合的绘图块算作没画成，交给上层重写', async () => {
  const r = await renderReplyImages('来\n```draw\n@400x400 #FFF\nC 100,100 20 F #FFF', {});
  assert.equal(r.figureBlocks, 1);
  assert.equal(r.images.length, 0);
  assert(r.figureFailures.length === 1 && !r.text.includes('```'));
});

const db = openDb(testDir);
const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
config.bot.selfIds = ['999999'];
config.bot.masterRoles = { primaryId: '111111', secondaryId: '', dualEnabled: false };
config.bot.splitReply = false;
config.llm.mock = true;
const sent: Segment[][] = [];
const client: any = {
  getGroupInfo: async () => ({ group_name: '测试群' }),
  getGroupMemberInfo: async () => ({ role: 'member' }),
  sendGroupMsg: async (_id: string, segments: Segment[]) => { sent.push(segments); return String(sent.length); },
};
const pipeline: any = new Pipeline({ config, db, client });
pipeline.setBotNames(['测试机器人']);
let output = full;
let modelCalls = 0;
let queue: string[] = [];
let sequence = 1;
async function send(source: string) {
  output = source;
  queue = [];
  const event = {
    post_type: 'message', message_type: 'group', self_id: 999999,
    group_id: 700321, user_id: 111111, message_id: sequence++, time: Math.floor(Date.now()/1000),
    message: [{ type: 'at', data: { qq: '999999' } }, { type: 'text', data: { text: '测试' + sequence } }],
    sender: { user_id: 111111, nickname: '测试用户', role: 'member' },
  } as OneBotEvent;
  await pipeline.handleEvent(event);
  return sent.at(-1)!;
}
/** 一次触发里按顺序回不同的稿子，模拟模型第一次画错、重写后画对。 */
async function sendSeq(drafts: string[]) {
  queue = drafts.slice();
  const before = sent.length;
  const event = {
    post_type: 'message', message_type: 'group', self_id: 999999,
    group_id: 700321, user_id: 111111, message_id: sequence++, time: Math.floor(Date.now()/1000),
    message: [{ type: 'at', data: { qq: '999999' } }, { type: 'text', data: { text: '测试' + sequence } }],
    sender: { user_id: 111111, nickname: '测试用户', role: 'member' },
  } as OneBotEvent;
  const callsBefore = modelCalls;
  await pipeline.handleEvent(event);
  return { packets: sent.slice(before), calls: modelCalls - callsBefore };
}
pipeline.runModel = async () => { modelCalls++; return queue.length ? queue.shift()! : output; };
await test('整条流水线正常出图且入库摘要，无2000字代码截断', async () => {
  const segments = await send(full);
  assert(segments.some(s => s.type === 'image'));
  const latest = db.prepare("SELECT content FROM messages WHERE role='assistant' ORDER BY id DESC LIMIT 1").get() as {content:string};
  assert(latest.content.includes('测试报告') && !latest.content.includes('```'));
});
await test('旧记录运行时隔离但原始数据库不改', () => {
  const old = full.slice(0, 2000);
  const id = appendMessage(db, {sessionKey:'g:700321', role:'assistant', content:old});
  const session = ensureSession(db, 'g:700321', 'group', '700321', '测试群', config.defaults);
  const history = buildContext(db,session,{limit:20,maxTokens:30000});
  assert(history.every(m => !m.content.includes('```draw')));
  assert.equal((db.prepare('SELECT content FROM messages WHERE id=?').get(id) as {content:string}).content,old);
});
await test('用户长正文含绘图/身份词仍完整保留', () => {
  const original = '主人 老板 开发者\n' + full;
  appendMessage(db,{sessionKey:'g:700321', role:'user', content:original, senderId:'111111'});
  const session = ensureSession(db, 'g:700321', 'group', '700321', '测试群', config.defaults);
  const history = buildContext(db,session,{limit:20,maxTokens:30000});
  assert(history.some(m => m.role==='user' && m.content.includes(original)));
});
await test('下一轮裸代码不能发进群', async () => {
  const segments = await send(tail);
  const text = segments.filter(s=>s.type==='text').map(s=>s.data.text).join('');
  assert.equal(text,'报告完毕。');
  assert(segments.some(s=>s.type==='reply'));
});
await test('渲染关闭时仍不漏绘图源码，也不谎称出图成功', async () => {
  config.render.enabled = false;
  const segments = await send(block);
  assert(!segments.some(s=>s.type==='image'));
  const text = segments.filter(s=>s.type==='text').map(s=>s.data.text).join('');
  assert(!text.includes('```') && !text.includes('@400x400') && !text.includes('画好了'));
  config.render.enabled = true;
});
await test('渲染失败也不回退源码', async () => {
  const segments = await send('```svg\n<invalid\n```');
  const text = segments.filter(s=>s.type==='text').map(s=>s.data.text).join('');
  assert(!text.includes('<invalid') && !text.includes('```') && !text.includes('画好了'));
});
await test('裸围栏星空图走完整流水线：真出图，代码不进群', async () => {
  const { packets } = await sendSeq([diagramReply]);
  const text = packets.flat().filter(s => s.type === 'text').map(s => String(s.data.text ?? '')).join('');
  assert(packets.flat().some(s => s.type === 'image'));
  assert(!text.includes('```') && !text.includes('STAR') && !text.includes('@800x520'));
  assert(text.includes('示意图说明结束'));
});
await test('绘图失败会重写再发，群里看不到报错话术', async () => {
  const broken = '来啦\n```draw\n@400x400 #FFF\nC 100,100 20 F #FFF';
  const fixed = '已重画，以下是修订的图片。';
  const { packets, calls } = await sendSeq([broken, fixed + '\n' + block]);
  assert.equal(packets.length, 1);
  assert(packets[0]!.some(s => s.type === 'image'));
  assert.equal(calls, 2, '应当重写一次');
  const text = packets.flat().filter(s => s.type === 'text').map(s => String(s.data.text ?? '')).join('');
  assert.equal(text, fixed);
  assert(!/刚刚的绘图内容没处理好|再试一次/.test(text));
});
await test('重画失败且模型仍给出源码时只发送真实的失败说明', async () => {
  const broken = '来啦\n```draw\n@400x400 #FFF\nC 100,100 20 F #FFF';
  const { packets, calls } = await sendSeq([broken, broken, broken]);
  assert.equal(calls, 3, '首次、重画、失败说明');
  assert.equal(packets.length, 1);
  assert.deepEqual(packets[0]!.filter(s => s.type !== 'reply'), [{ type: 'text', data: { text: '这次图没画出来，图片没有发出。' } }]);
});
await test('表情包没选到也不能把已经画好的图丢掉', async () => {
  const session = ensureSession(db, 'g:700321', 'group', '700321', '测试群', config.defaults);
  const msg = normalize({
    post_type: 'message', message_type: 'group', self_id: 999999,
    group_id: 700321, user_id: 111111, message_id: 9001, time: Math.floor(Date.now() / 1000),
    message: [{ type: 'at', data: { qq: '999999' } }, { type: 'text', data: { text: '需要一张测试插图' } }],
    sender: { user_id: 111111, nickname: '测试用户', role: 'member' },
  } as OneBotEvent, config.bot.selfIds)!;
  const before = sent.length;
  const ctx: any = { config, db, client, msg, session, isMaster: false, note: () => {} };
  // direct 模式抽中了配图资格但模型只顾着画图、没选表情包 → 旧代码会把整个 packet 重建成纯文字。
  pipeline.stickerOffers.set(ctx, { ids: new Set(['a', 'b']), prompt: '', proactive: false, selectionMode: 'direct', required: true });
  const parsed = parseTags('测试图片已经绘制\n```draw\n@400x300 #FFF\nRR 200,150 200,80 F #88AADD\nRR 200,190 160,30 F #FFFFFF\n```\n说明结束');
  assert.equal((await pipeline.sendReply(ctx, parsed.text.trim(), parsed, msg, session)).sent, true);
  const packet = sent[sent.length - 1]!;
  assert(sent.length > before);
  assert(packet.some(s => s.type === 'image'), '画好的图必须还在');
  assert(!packet.some(s => s.type === 'text' && String(s.data.text).includes('```')));
});
await test('图片转发送段失败时只发失败说明，不保留成功话术', async () => {
  const drawDraft = '画好啦老大\n```draw\n@400x300 #FFF\nRR 200,150 180,80 F #88AADD\n```\n说明结束';
  const prose = '图片已绘制，但发送失败。';
  const original = pipeline.imageToSegment;
  pipeline.imageToSegment = () => null; // 模拟图片段转换失败（文件没了 / 太大）
  try {
    const { packets, calls } = await sendSeq([drawDraft, prose]);
    assert.equal(calls, 2, '应当重写');
    const text = packets.flat().filter(s => s.type === 'text').map(s => String(s.data.text ?? '')).join('');
    assert.equal(text, prose);
    assert(!text.includes('画好啦'));
  } finally {
    pipeline.imageToSegment = original;
  }
});
await test('本轮没图却说“图没加载出来”会被重写', async () => {
  const excuse = '图没加载出来，请再发一次。';
  const fixed = '看见你的文字了，这次聊文字就好。';
  const { packets, calls } = await sendSeq([excuse, fixed]);
  assert.equal(calls, 2, '应当重写');
  const text = packets.flat().filter(s => s.type === 'text').map(s => String(s.data.text ?? '')).join('');
  assert.equal(text, fixed);
  assert(!/加载|空白/.test(text));
});
await test('无图时仍可正常讨论地图加载', async () => {
  const reply = '游戏地图没加载出来，等一下再进。';
  const { packets, calls } = await sendSeq([reply]);
  assert.equal(calls, 1);
  assert(packets.flat().some(s => s.type === 'text' && s.data.text === reply));
});
await test('本轮确实带图时不受这条限制', async () => {
  const session = ensureSession(db, 'g:700321', 'group', '700321', '测试群', config.defaults);
  const msg = normalize({
    post_type: 'message', message_type: 'group', self_id: 999999,
    group_id: 700321, user_id: 111111, message_id: 9002, time: Math.floor(Date.now() / 1000),
    message: [{ type: 'image', data: { file: 'x.jpg' } }],
    sender: { user_id: 111111, nickname: '测试用户', role: 'member' },
  } as OneBotEvent, config.bot.selfIds)!;
  assert.equal(msg.images.length, 1);
  const ctx: any = { config, db, client, msg, session, isMaster: false, note: () => {} };
  const parsed = parseTags('这张图不清楚，我只看个大概喵');
  assert.equal((await pipeline.sendReply(ctx, parsed.text.trim(), parsed, msg, session)).sent, true);
});
await test('主动回复同样保存摘要', async () => {
  output=full;
  await pipeline.proactive('g:700321');
  const latest = db.prepare("SELECT content FROM messages WHERE role='assistant' ORDER BY id DESC LIMIT 1").get() as {content:string};
  assert(latest.content.includes('测试报告') && !latest.content.includes('```'));
});
db.close();
console.log(`结果：${passed}/${passed}`);

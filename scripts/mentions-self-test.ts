// 离线 @ 本人/多人回归：临时工作目录、内存DB、假QQ和假LLM，不读取生产配置。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { OneBotEvent, Segment } from '../src/core/types.ts';

const scratch = mkdtempSync(join(tmpdir(), 'maid-mentions-self-'));
process.chdir(scratch);
const { DEFAULT_CONFIG } = await import('../src/core/config.ts');
const { migrate } = await import('../src/core/db.ts');
const { normalize } = await import('../src/onebot/normalize.ts');
const { Pipeline } = await import('../src/modules/pipeline.ts');
const { buildSystemPrompt } = await import('../src/modules/prompt.ts');
const { ensureSession } = await import('../src/modules/session.ts');
const { decideTrigger } = await import('../src/modules/triggers.ts');
const BOT = '991001', OTHER = '991002', USER = '991003', GROUP = '992001';
const endpoint = 'https://mentions.invalid/v1/chat/completions';
const at = (qq: string): Segment => ({ type: 'at', data: { qq } });
const text = (value: string): Segment => ({ type: 'text', data: { text: value } });
let id = 0, passed = 0;
function event(message: unknown, user = USER, group = GROUP): OneBotEvent {
  return { post_type: 'message', message_type: 'group', self_id: Number(BOT),
    user_id: Number(user), group_id: Number(group), message_id: ++id, message,
    time: Math.floor(Date.now() / 1000), sender: { nickname: '合成群友', role: 'member' } } as OneBotEvent;
}
const databases: DatabaseSync[] = [];
const requests: any[] = [];
const savedFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  assert.equal(String(url), endpoint); assert.equal(init?.method, 'POST');
  requests.push(JSON.parse(String(init?.body)));
  return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '合成测试回复' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 40000, completion_tokens: 10 } }), { headers: { 'content-type': 'application/json' } });
};
function fixture() {
  const db = new DatabaseSync(':memory:'); migrate(db); databases.push(db);
  const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
  config.bot.selfIds = [BOT, '991009']; config.bot.autoFavor = false; config.bot.splitReply = false;
  config.bot.cooldownMs = 0; config.bot.triggerCooldownMs = 0; config.bot.dedupeWindowMs = 0;
  config.bot.triggerKeywords = ['合成关键词']; config.bot.historyLimit = 20;
  config.bot.masterRoles = { primaryId: '', secondaryId: '', dualEnabled: false }; config.bot.masterIds = [];
  config.defaults = { atProb: 1, keywordProb: 1, randomProb: 0 };
  config.persona.systemPrompt = '合成人格'; config.vision.enabled = false; config.render.enabled = false;
  config.llm.mock = false; config.llm.apiKey = 'offline-placeholder'; config.llm.baseUrl = endpoint.replace('/chat/completions', '');
  config.llm.model = 'offline-mentions'; config.llm.timeoutMs = 1000; config.llm.fallback = { baseUrl: '', apiKey: '', model: '' };
  const sent: Segment[][] = [], lookups: string[] = [];
  const client: any = {
    getGroupInfo: async () => ({ group_name: '合成群' }),
    getGroupMemberInfo: async (_group: string, qq: string) => {
      lookups.push(qq); return { role: 'member', nickname: qq === BOT ? '合成柚子' : '合成白米饭' };
    },
    getMsg: async () => null, getGroupMemberList: async () => [],
    sendGroupMsg: async (_target: string, segments: Segment[]) => { sent.push(segments); return String(1000 + sent.length); },
  };
  const pipeline = new Pipeline({ config, db, client }); pipeline.setBotNames(['合成柚子']);
  const session = ensureSession(db, `g:${GROUP}`, 'group', GROUP, '合成群', config.defaults);
  return { db, config, sent, pipeline, session, lookups };
}
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  await fn(); passed++; console.log(`PASS ${name}`);
}
try {
  await test('数组和CQ：双方提及及两种顺序均保留原位置', () => {
    for (const reverse of [false, true]) for (const cq of [false, true]) {
      const ids = reverse ? [OTHER, BOT] : [BOT, OTHER];
      const message = cq ? ids.map(qq => `[CQ:at,qq=${qq}] `).join('') + '找图里的问题'
        : [at(ids[0]), text(' '), at(ids[1]), text(' 找图里的问题')];
      const msg = normalize(event(message), [BOT])!;
      assert.equal(msg.text, `[at:${ids[0]}] [at:${ids[1]}] 找图里的问题`);
      assert.equal(msg.atSelf, true); assert.deepEqual(msg.atOthers, [OTHER]);
    }
  });
  await test('单独@、只有@、重复@及多个自身ID不丢失', () => {
    for (const cq of [false, true]) {
      const msg = normalize(event(cq ? `[CQ:at,qq=${BOT}][CQ:at,qq=991009][CQ:at,qq=${BOT}]`
        : [at(BOT), at('991009'), at(BOT)]), [BOT, '991009'])!;
      assert.equal(msg.text, `[at:${BOT}][at:991009][at:${BOT}]`);
      assert.equal(msg.atSelf, true); assert.deepEqual(msg.atOthers, []);
    }
  });
  await test('只@别人和@全体不误标为单独@本人', () => {
    const msg = normalize(event([at(OTHER), at('all'), text(' 内容')]), [BOT])!;
    assert.equal(msg.atSelf, false); assert.deepEqual(msg.atOthers, [OTHER, 'all']);
    assert.equal(msg.text, `[at:${OTHER}]@全体成员 内容`);
  });
  await test('当前情境明确三类；无@无新增说明；私聊无群提及判断', () => {
    const f = fixture();
    for (const [self, others, pattern] of [
      [true, [], /这条消息只 @ 了你本人/],
      [true, [OTHER], /同时 @ 了你本人和其他对象（991002）/],
      [false, [OTHER], /没有单独 @ 你本人/],
    ] as const) {
      const msg = { ...normalize(event([text('内容')]), [BOT])!, atSelf: self, atOthers: [...others] };
      const system = buildSystemPrompt({ config: f.config, db: f.db, session: f.session, msg, isMaster: false });
      assert.match(system, pattern); assert.doesNotMatch(system, /不是在叫你/);
      if (self) assert.doesNotMatch(system, /【自然参与群聊】/);
      const privateSystem = buildSystemPrompt({ config: f.config, db: f.db,
        session: { ...f.session, type: 'private' }, msg: { ...msg, type: 'private' }, isMaster: false });
      assert.doesNotMatch(privateSystem, /这条消息只 @|这条消息同时 @|没有单独 @ 你本人/);
    }
    const msg = normalize(event([text('内容')]), [BOT])!;
    const system = buildSystemPrompt({ config: f.config, db: f.db, session: f.session, msg, isMaster: false });
    assert.doesNotMatch(system, /这条消息只 @|这条消息同时 @|没有单独 @ 你本人/);
  });
  for (const reverse of [false, true]) for (const cq of [false, true]) {
    await test(`完整pipeline双方@保留正文和入库顺序：${reverse ? '别人在前' : '本人在前'}/${cq ? 'CQ' : '数组'}`, async () => {
      const f = fixture(); const ids = reverse ? [OTHER, BOT] : [BOT, OTHER];
      const ev = event(cq ? ids.map(qq => `[CQ:at,qq=${qq}] `).join('') + '一起分析'
        : [at(ids[0]), text(' '), at(ids[1]), text(' 一起分析')]);
      const before = requests.length; await f.pipeline.handleEvent(ev);
      assert.equal(requests.length, before + 1); assert.equal(f.sent.length, 1);
      const request = requests.at(-1), system = request.messages[0].content;
      assert.match(system, /同时 @ 了你本人和其他对象/); assert.match(system, /不能因为还 @ 了别人就说“不是叫我”/);
      assert.doesNotMatch(system, /【自然参与群聊】/);
      const current = request.messages.at(-1).content;
      assert(current.includes(`@[名称:合成柚子| QQ:${BOT}|身份:你本人]`));
      assert(current.includes(`@[名称:合成白米饭| QQ:${OTHER}|`));
      assert.equal(current.indexOf(`QQ:${ids[0]}`) < current.indexOf(`QQ:${ids[1]}`), true);
      assert.doesNotMatch(current, /\[at:/);
      const row = f.db.prepare("SELECT content FROM messages WHERE role='user'").get() as { content: string };
      assert.equal(row.content.indexOf(`QQ:${ids[0]}`) < row.content.indexOf(`QQ:${ids[1]}`), true);
      assert(row.content.includes('身份:你本人'));
      assert.equal(f.lookups.filter(qq => qq === BOT).length, 1, '自身标记不得额外查询成员或评分自身');
      assert.equal((f.db.prepare('SELECT COUNT(*) n FROM favor').get() as { n: number }).n, 0);
    });
  }
  await test('带正文的重复自身@均展开，不残留占位符', async () => {
    const f = fixture(); await f.pipeline.handleEvent(event([at(BOT), at(BOT), at('991009'), text(' 请回复')]));
    const request = requests.at(-1); assert.match(request.messages[0].content, /只 @ 了你本人/);
    const current = request.messages.at(-1).content;
    assert.equal(current.split(`QQ:${BOT}|身份:你本人`).length - 1, 2);
    assert(current.includes('QQ:991009|身份:你本人')); assert.doesNotMatch(current, /\[at:/);
    assert.equal(f.sent.length, 1);
  });
  for (const message of [[at(BOT), text(' \u200b')], ` [CQ:at,qq=${BOT}] `]) {
    await test('纯 @ 只接同群同人第一条正文，并引用正文消息', async () => {
      const f = fixture();
      const before = requests.length;
      const first = event(message);
      await f.pipeline.handleEvent(first);
      await f.pipeline.handleEvent(event([text('另一个群友')], OTHER));
      await f.pipeline.handleEvent(event([text('另一个群')], USER, '992002'));
      await f.pipeline.handleEvent(event([at(OTHER)]));
      await f.pipeline.handleEvent(first);
      assert.equal(requests.length, before);
      const body = event([text('这是我要问的正文')]);
      await f.pipeline.handleEvent(body);
      await f.pipeline.handleEvent(event([text('第二条普通消息')]));
      assert.equal(requests.length, before + 1);
      assert.equal(f.sent.length, 1);
      assert.equal(String(f.sent[0].find(segment => segment.type === 'reply')?.data.id), String(body.message_id));
      assert.match(requests.at(-1).messages.at(-1).content, /这是我要问的正文/);
      assert.match(requests.at(-1).messages[0].content, /这条是补发的正文/);
    });
  }
  await test('等待时间默认 20 秒，可以改为 1 秒，超时静默', async () => {
    const f = fixture();
    assert.equal(f.config.bot.bareMentionWaitSeconds, 20);
    f.config.bot.bareMentionWaitSeconds = 1;
    const before = requests.length;
    await f.pipeline.handleEvent(event([at(BOT)]));
    await new Promise(resolve => setTimeout(resolve, 1050));
    await f.pipeline.handleEvent(event('超过时限了'));
    assert.equal(requests.length, before);
    assert.equal(f.sent.length, 0);
  });
  await test('CQ 表情和 QQ 卡片都不算纯 @', async () => {
    const f = fixture();
    await f.pipeline.handleEvent(event(`[CQ:at,qq=${BOT}][CQ:face,id=1]`));
    await f.pipeline.handleEvent(event([at(BOT), { type: 'json', data: { data: '{}' } }]));
    assert.equal(f.sent.length, 2);
  });
  await test('自身@不占他人十个展开额度，且次轮历史保留双方@', async () => {
    const f = fixture(); const others = Array.from({ length: 10 }, (_, i) => String(994000 + i));
    await f.pipeline.handleEvent(event([...others.map(at), at(BOT), text(' 一起分析')]));
    const first = requests.at(-1).messages.at(-1).content;
    for (const qq of [...others, BOT]) assert(first.includes(`QQ:${qq}|`));
    assert.doesNotMatch(first, /\[at:/);
    await f.pipeline.handleEvent(event([at(BOT), text(' 接着聊')]));
    const history = requests.at(-1).messages.filter((m: any) => m.role === 'user');
    assert.equal(history.length, 2); assert(history[0].content.includes(`QQ:${BOT}|身份:你本人`));
    for (const qq of others) assert(history[0].content.includes(`QQ:${qq}|`));
  });
  await test('只@别人不触发；昵称含关键词不误触发；引用自身的提示不被否定', async () => {
    const f = fixture(); f.config.bot.triggerKeywords = ['合成白米饭'];
    const before = requests.length; await f.pipeline.handleEvent(event([at(OTHER), text(' 你好')]));
    assert.equal(requests.length, before); assert.equal(f.sent.length, 0);
    const msg = normalize(event([at(OTHER), text(' 你好')]), [BOT])!;
    assert.equal(decideTrigger(msg, f.session, f.config, [], { quotedIsSelf: false }).hit, false);
    const system = buildSystemPrompt({ config: f.config, db: f.db, session: f.session,
      msg: { ...msg, replyTo: '123' }, isMaster: false, quotedIsSelf: true });
    assert.match(system, /没有单独 @ 你本人/); assert.match(system, /对方引用（回复）了你之前说过的话/);
    assert.doesNotMatch(system, /不是在叫你|【自然参与群聊】/);
  });
  await test('第3项对象辨认原文保留；提供baseline时校验其余prompt逐字不改', () => {
    const after = readFileSync(new URL('../src/modules/prompt.ts', import.meta.url), 'utf8');
    assert(after.includes('被 @ 或被引用叫来回应，不等于语句中的每个“你”或被批评者都是你；结合消息作者、引用对象、前文和只读引用资料，分清谁在对谁说话，不冒认别人的经历、关系或情绪。'));
    if (process.env.BASELINE_PROMPT) {
      const before = readFileSync(process.env.BASELINE_PROMPT, 'utf8');
      const strip = (source: string) => source.slice(0, source.indexOf('    // ', source.indexOf('  if (msg) {')))
        + source.slice(source.indexOf("    if (isGroup && opts.triggerKind === 'random'"));
      assert.equal(strip(after), strip(before));
    }
  });
  console.log(`\n${passed}/${passed} passed; fake QQ/LLM only; scratch=${scratch}`);
} finally {
  globalThis.fetch = savedFetch; for (const db of databases) db.close();
}

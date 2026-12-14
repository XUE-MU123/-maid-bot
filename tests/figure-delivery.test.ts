import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createCanvas } from '@napi-rs/canvas';
import { migrate } from '../src/core/db.ts';

// No live QQ, model, renderer, or data directory is touched by these tests.
const cwd = process.cwd();
const scratch = mkdtempSync(join(tmpdir(), 'figure-delivery-'));
process.chdir(scratch);
const { Pipeline } = await import('../src/modules/pipeline.ts');
const { appendMessage, buildContext } = await import('../src/modules/memory.ts');
const { parseTags } = await import('../src/modules/tags.ts');
const { renderReplyImages } = await import('../src/modules/render/index.ts');
const png = createCanvas(1800, 100).toBuffer('image/png');
const realFetch = globalThis.fetch;
const mindmap = '```mermaid\nmindmap\n  root((根))\n    分支\n      子节点\n```';
const sequence = '好嘞老大~抽子这就给您再画一张时序图，您快看看这次能不能稳稳当当地发出来嘛\n```mermaid\nsequenceDiagram\n    participant L as 老大\n    participant Y as 抽子\n    L->>Y: 检查图片渲染成功\n```';
let caseId = 0;

function makeFixture(model: Array<string | Error>, sendError?: Error, allSendsFail = false) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  migrate(db);
  db.prepare('INSERT INTO sessions (key,type,target_id,created_at,updated_at) VALUES (?,?,?,?,?)').run('p:123', 'private', '123', 1, 1);
  const session = { key: 'p:123', targetId: '123', type: 'private', enabled: true, memoryShared: true };
  const msg = { type: 'private', senderId: '123', senderName: '老大', sessionKey: session.key, messageId: String(++caseId), images: [] };
  const addUser = (text: string, origin = session.key) => appendMessage(db, { sessionKey: 'shared', originSessionKey: origin, role: 'user', content: text, msgId: msg.messageId });
  const sourceId = addUser('请画一张图');
  const config = { bot: { globalAutoReply: true, splitReply: false, selfIds: ['456'] }, render: { enabled: true, tables: true, svg: true, mermaid: true, maxImages: 3 } };
  const ctx = { session, msg, summaryAnchorId: sourceId };
  const sent = [] as Array<Array<{type: string; data: {text?: string}}>>;
  const guides: string[] = [];
  const client = { sendPrivateMsg: async (_id: string, packet: typeof sent[number]) => {
    sent.push(packet);
    if (allSendsFail || sendError && packet.some(seg => seg.type === 'image')) throw sendError ?? Error('disconnected');
    return '-200';
  } };
  // Exercise the actual send/repair pipeline; replace only the outbound model call.
  const p = new Pipeline({ db, client, config } as unknown as ConstructorParameters<typeof Pipeline>[0]) as any;
  p.runModel = async (_ctx: unknown, messages: Array<{role: string; content: string}>) => {
    assert.equal(ctx.drawRepairOnly, true);
    guides.push(messages.at(-1)!.content);
    const next = model.shift();
    if (next instanceof Error) throw next;
    assert.notEqual(next, undefined, 'unexpected additional model call');
    return next;
  };
  return { db, session, sent, guides, addUser, sourceId,
    async run(text: string) {
      const parsed = parseTags(text);
      const out = await p.sendWithReplyRepair(ctx, parsed.text, parsed, msg, session, []);
      p.rememberFigureDelivery(ctx, out.figure);
      return out;
    },
    context(targetId: number, s = session) { return buildContext(db, s as any, { limit: 1, targetId }); },
  };
}

async function withRenderer(fn: (count: () => number) => Promise<void>, fail = false) {
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return fail ? new Response('There can be only one root', { status: 400 }) : new Response(Uint8Array.from(png));
  };
  try { await fn(() => calls); } finally { globalThis.fetch = realFetch; }
}

try {
  await test('绘图块保留缩进，块内的标签不变成指令', () => {
    const example = mindmap.replace('分支', '分支 [禁言 123]');
    const parsed = parseTags(`${example}[增加好感 123 1]`);
    assert.equal(parsed.text, example);
    assert.deepEqual(parsed.actions, []);
    assert.equal(parsed.favorAdd?.delta, 1);
  });

  await test('图二的时序图首稿直接出图，并记录得到回执', async () => withRenderer(async () => {
    const f = makeFixture([]);
    try {
      const out = await f.run(sequence);
      assert.deepEqual(out.figure, { status: 'accepted', count: 1 });
      assert.equal(f.guides.length, 0);
      assert.equal(f.sent.length, 1);
      assert.equal(f.sent[0].filter(seg => seg.type === 'image').length, 1);
      const next = f.addUser('刚才发了吗');
      const history = f.context(next);
      assert.ok(history.some(m => m.role === 'system' && /发送服务已确认接收 1 张图/.test(m.content)));
      assert.ok(!f.context(f.sourceId).some(m => /框架记录的出图/.test(m.content)));
      assert.ok(!f.context(next, { ...f.session, key: 'p:someone-else' }).some(m => /框架记录的出图/.test(m.content)));
    } finally { f.db.close(); }
  }));

  await test('两次出图都失败：把远端原因告知 AI，并发出 AI 的纯文字说明', async () => withRenderer(async count => {
    const explanation = '老大，这次思维导图渲染失败了，没能把图发出来。';
    const f = makeFixture([mindmap, explanation]);
    try {
      const out = await f.run(mindmap);
      assert.deepEqual(out.figure, { status: 'render_failed', noticeSent: true });
      assert.equal(count(), 4); // each render may retry its HTTP request once
      assert.equal(f.guides.length, 2); // one redraw, then one text-only explanation
      assert.match(f.guides[0], /HTTP 400.*only one root/);
      assert.match(f.guides[1], /流程已经结束.*只发一句纯文字/);
      assert.deepEqual(f.sent, [[{ type: 'text', data: { text: explanation } }]]);
      const next = f.addUser('刚才到底发了吗');
      assert.ok(f.context(next).some(m => m.role === 'system' && /绘图失败，没有发送这次的图片。已发出文字说明/.test(m.content)));
      f.db.prepare('DELETE FROM messages WHERE id=?').run(f.sourceId);
      assert.ok(!f.context(next).some(m => /框架记录的出图/.test(m.content)));
    } finally { f.db.close(); }
  }, true));

  await test('真实渲染报错后，重画成功只发送图片成品', async () => {
    let calls = 0;
    globalThis.fetch = async () => ++calls <= 2
      ? new Response('Renderer temporarily unavailable', { status: 503 }) : new Response(Uint8Array.from(png));
    const f = makeFixture([mindmap.replace('根', '修正后的根')]);
    try {
      const out = await f.run(mindmap.replace('根', '首次的根'));
      assert.deepEqual(out.figure, { status: 'accepted', count: 1 });
      assert.equal(f.guides.length, 1);
      assert.match(f.guides[0], /HTTP 503/);
      assert.equal(f.sent.length, 1);
      assert.ok(f.sent[0].some(seg => seg.type === 'image'));
    } finally { f.db.close(); globalThis.fetch = realFetch; }
  });

  await test('重画没给出绘图、或失败说明不可用时，用固定短句兜底', async () => withRenderer(async count => {
    for (const bad of [Error('model timeout'), '   ', '跳过', `${mindmap}\n这次没能画出图，也没发出图`, '已经把图发给你啦']) {
      const f = makeFixture(['图已经画好啦', bad]);
      try {
        const out = await f.run(mindmap);
        assert.deepEqual(out.figure, { status: 'render_failed', noticeSent: true });
        assert.deepEqual(f.sent, [[{ type: 'text', data: { text: '这次图没画出来，图片没有发出。' } }]]);
      } finally { f.db.close(); }
    }
    assert.equal(count(), 10); // only the initial draft called the renderer in each case
  }, true));

  await test('区分发送失败和回执未知；都不重发图，通知发不出也记录事实', async () => withRenderer(async () => {
    for (const [error, status, label] of [
      [Object.assign(Error('rejected'), { delivery: 'failed' }), 'send_failed', '图已画出，但发送失败'],
      [Error('timed out'), 'send_uncertain', '发出与否未确认'],
    ] as const) {
      const f = makeFixture([''], error, status === 'send_failed');
      try {
        const out = await f.run(sequence);
        assert.deepEqual(out.figure, { status, noticeSent: status !== 'send_failed' });
        assert.equal(f.guides.length, 1);
        assert.equal(f.sent.length, 2);
        assert.ok(f.sent[0].some(seg => seg.type === 'image'));
        assert.ok(f.sent[1].every(seg => seg.type === 'text'));
        assert.ok(f.context(f.addUser('发了吗')).some(m => m.role === 'system' && m.content.includes(label)));
      } finally { f.db.close(); }
    }
  }));

  await test('成功的 Mermaid 不给失败的本地图顶数', async () => withRenderer(async () => {
    const out = await renderReplyImages(`${mindmap}\n\n\`\`\`draw\n@500x500 #fff`, { mermaid: true });
    assert.equal(out.images.length, 1);
    assert.equal(out.generatedImages.length, 0);
    assert.equal(out.figureBlocks, 2);
    assert.equal(out.figureFailures.length, 1);
  }));
} finally {
  process.chdir(cwd);
  rmSync(scratch, { recursive: true, force: true });
}

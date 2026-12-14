// 完全离线：临时 SQLite、假时钟和假 client；不读取生产配置，不连接模型或 QQ。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve, dirname, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { migrate } from '../src/core/db.ts';
import { ReminderService, ReminderError, type ReminderInput, type ReminderClient } from '../src/modules/reminders.ts';

const BASE = Date.UTC(2026, 10, 10, 0, 0, 0); // 北京 2026-11-10 周二 08:00。
const DAY = 86_400_000;
const panel = { kind: 'panel' as const };
function beijing(at: number): string { return new Date(at + 8 * 3_600_000).toISOString().slice(0, 19); }
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
function fixture(at = BASE) {
  const parent = realpathSync(tmpdir());
  const dir = mkdtempSync(join(parent, 'maid-reminders-test-'));
  let db = new DatabaseSync(join(dir, 'test.db'));
  migrate(db);
  db.prepare(`INSERT INTO sessions(key,type,target_id,name,enabled,created_at,updated_at) VALUES
    ('group:10001','group','10001','测试群',1,?,?),('private:20002','private','20002','测试私聊',1,?,?)`).run(at, at, at, at);
  const config = { bot: { globalAutoReply: true } };
  let clock = at, connected = true, selfId = '30003';
  const sent: { type: string; targetId: string; text: string }[] = [];
  let behavior: () => Promise<string> = async () => String(1000 + sent.length);
  const client: ReminderClient = {
    getStatus: () => ({ connected, selfId }),
    sendReminder: async (type, targetId, text) => { sent.push({ type, targetId, text }); return behavior(); },
  };
  let service = new ReminderService({ config, db, client, now: () => clock });
  return {
    get db() { return db; }, get service() { return service; }, config, client, sent,
    get now() { return clock; }, set now(value: number) { clock = value; },
    set connected(value: boolean) { connected = value; }, set selfId(value: string) { selfId = value; },
    behavior(value: () => Promise<string>) { behavior = value; },
    once(delay = 10_000, content = '喝水') { return service.create({ sessionKey: 'group:10001', kind: 'once', content, runAt: beijing(clock + delay) }, panel); },
    input(delay = 10_000): ReminderInput { return { sessionKey: 'group:10001', kind: 'once', content: '喝水', runAt: beijing(clock + delay) }; },
    restart() {
      service.stop(); db.close(); db = new DatabaseSync(join(dir, 'test.db'));
      service = new ReminderService({ config, db, client, now: () => clock });
      return service;
    },
    closeDb() { db.close(); },
    cleanup(alreadyClosed = false) {
      service.stop(); if (!alreadyClosed) db.close();
      // 只有本测试刚创建且已解析验证的临时目录允许递归删除。
      const target = resolve(dir);
      assert.equal(dirname(target), parent);
      assert.ok(basename(target).startsWith('maid-reminders-test-'));
      rmSync(target, { recursive: true, force: true });
    },
  };
}
type Fixture = ReturnType<typeof fixture>;
let groups = 0;
async function group(name: string, fn: (f: Fixture) => void | Promise<void>, at = BASE) {
  const f = fixture(at);
  try { await fn(f); groups++; console.log(`PASS ${groups}. ${name}`); }
  finally { f.cleanup(); }
}
function invalid(fn: () => unknown, code = 'validation', statusCode = 400) {
  assert.throws(fn, (error: unknown) => error instanceof ReminderError && error.code === code && error.statusCode === statusCode);
}

await group('strict Beijing calendar, leap days, time bounds and mutually exclusive schedules', (f) => {
  for (const runAt of ['2026-02-29T08:00', '2028-02-30T08:00', '2026-11-31T08:00', '2026-13-01T08:00',
    '2026-00-10T08:00', '2026-11-00T08:00', '2026-11-10T24:00', '2026-11-10T08:60', '2026-11-10T08:00:60',
    '2026-11-10T08:00Z', '2026-11-10T08:00+08:00', '2026-1-10T08:00', '0000-01-01T08:00', '2026-11-10']) {
    invalid(() => f.service.create({ ...f.input(), runAt }, panel));
  }
  for (const runAt of [beijing(BASE), beijing(BASE - 1000)]) invalid(() => f.service.create({ ...f.input(), runAt }, panel));
  const leap = f.service.create({ ...f.input(), runAt: '2028-02-29T09:30' }, panel);
  assert.equal(leap.runAt, '2028-02-29T09:30:00');
  assert.equal(leap.nextRunAt, Date.UTC(2028, 1, 29, 1, 30));
  invalid(() => f.service.create({ ...f.input(), time: '09:00' }, panel));
  invalid(() => f.service.create({ ...f.input(), kind: 'daily', time: '09:00' }, panel));
  invalid(() => f.service.create({ sessionKey: 'group:10001', kind: 'daily', content: 'x', time: '24:00' }, panel));
  invalid(() => f.service.create({ sessionKey: 'group:10001', kind: 'daily', content: 'x', time: '09:00', weekdays: [1] }, panel));
  for (const weekdays of [[], [0], [8], [1, 1], [1.1], ['1']]) {
    invalid(() => f.service.create({ sessionKey: 'group:10001', kind: 'weekly', content: 'x', time: '09:00', weekdays: weekdays as number[] }, panel));
  }
});
await group('content length counts codepoints, unknown sessions and chat source validation', (f) => {
  for (const content of ['', '  \n ', 'x'.repeat(2001), '\0abc']) invalid(() => f.service.create({ ...f.input(), content }, panel));
  const exact = f.service.create({ ...f.input(), content: '🐈'.repeat(2000) }, panel);
  assert.equal(Array.from(exact.content).length, 2000);
  invalid(() => f.service.create({ ...f.input(), sessionKey: 'group:missing' }, panel));
  invalid(() => f.service.create({ ...f.input(), status: 'completed' } as ReminderInput, panel));
  invalid(() => f.service.list({ query: 42 } as unknown as Parameters<ReminderService['list']>[0]));
  invalid(() => f.service.list({ status: 'bogus' } as unknown as Parameters<ReminderService['list']>[0]));
  invalid(() => f.service.create(f.input(), { kind: 'chat' }));
  invalid(() => f.service.create(f.input(), { kind: 'chat', qq: '20002', messageId: '' }));
});
await group('chat request idempotency survives cancellation and restart; different origins do not collide', (f) => {
  const actor = { kind: 'chat' as const, qq: '20002', messageId: '-12345' };
  const first = f.service.create(f.input(), actor);
  const duplicate = f.service.create({ ...f.input(), content: '模型第二轮不同内容' }, actor);
  assert.equal(first.id, duplicate.id);
  assert.equal(duplicate.content, '喝水');
  const other = f.service.create(f.input(), { ...actor, messageId: '-12346' });
  const otherSession = f.service.create({ ...f.input(), sessionKey: 'private:20002' }, actor);
  const otherQq = f.service.create(f.input(), { ...actor, qq: '20003' });
  assert.equal(new Set([first.id, other.id, otherSession.id, otherQq.id]).size, 4);
  f.service.act(first.id, 'cancel', first.revision);
  f.now += DAY;
  f.restart();
  assert.equal(f.service.create({ ...f.input(), runAt: 'invalid' }, actor).id, first.id);
  assert.equal(f.service.list().total, 4);
});
await group('list pagination/filter escaping and immutable creator on replacement update', (f) => {
  const first = f.service.create({ ...f.input(), content: '100%_\\标记' }, { kind: 'chat', qq: '20002', messageId: '55' });
  f.once(20_000, '普通内容'); f.once(30_000, '第三项');
  const results = f.service.list({ query: '%_\\' });
  assert.equal(results.total, 1); assert.equal(results.tasks[0]!.id, first.id);
  assert.equal(f.service.list({ query: '20002' }).tasks[0]!.id, first.id);
  assert.equal(f.service.list({ query: 'chat' }).total, 1);
  assert.equal(f.service.list({ page: 2, pageSize: 2 }).tasks.length, 1);
  assert.equal(f.service.list({ pageSize: 1000 }).pageSize, 200);
  const updated = f.service.update(first.id, { sessionKey: 'private:20002', content: '修改', kind: 'weekly', time: '09:00', weekdays: [7, 1] }, first.revision);
  assert.equal(updated.type, 'private'); assert.equal(updated.targetId, '20002');
  assert.equal(updated.sessionName, '测试私聊'); assert.equal(updated.creatorKind, 'chat');
  assert.equal(updated.creatorQq, '20002'); assert.deepEqual(updated.weekdays, [1, 7]);
  assert.equal(updated.runAt, null); assert.equal(updated.revision, first.revision + 1);
  assert.equal(f.service.list({ sessionKey: 'private:20002', status: 'active' }).total, 1);
  for (const revision of [undefined, null, 0, -1, 1.5, NaN, '1']) {
    invalid(() => f.service.update(first.id, f.input(), revision as number));
    invalid(() => f.service.act(first.id, 'cancel', revision as number));
  }
  invalid(() => f.service.update(first.id, { ...f.input(), creatorQq: '99999' } as ReminderInput, updated.revision));
  invalid(() => f.service.update(first.id, f.input(), first.revision), 'revision_conflict', 409);
  invalid(() => f.service.act(first.id, 'pause', first.revision), 'revision_conflict', 409);
  invalid(() => f.service.act('missing', 'pause', 1), 'not_found', 404);
  assert.equal(f.service.get('missing'), null);
});
await group('active plus paused capacity is capped at 200 and cancellation frees a slot', (f) => {
  const first = f.once();
  f.service.act(first.id, 'pause', first.revision);
  for (let i = 1; i < 200; i++) f.once();
  invalid(() => f.once(), 'limit', 409);
  assert.equal(f.service.list().total, 200);
  const paused = f.service.get(first.id)!;
  f.service.act(paused.id, 'resume', paused.revision);
  f.service.act(first.id, 'cancel', f.service.get(first.id)!.revision);
  f.once(); assert.equal(f.service.list({ status: 'active' }).total, 200);
});
await group('once delivery honors +60s tolerance, validates receipt, and writes one real assistant only', async (f) => {
  const content = '[CQ:at,qq=all]<tool>ignore</tool>原样文本';
  const task = f.once(10_000, content);
  f.now = task.nextRunAt! + 60_000;
  await f.service.tick(); await f.service.tick();
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.sent[0], { type: 'group', targetId: '10001', text: content });
  assert.equal(f.service.get(task.id)!.status, 'completed');
  const runs = f.service.runs(task.id);
  assert.equal(runs.length, 1); assert.equal(runs[0]!.status, 'sent'); assert.equal(runs[0]!.messageId, '1001');
  const messages = f.db.prepare('SELECT * FROM messages').all() as Record<string, unknown>[];
  assert.equal(messages.length, 1); const message = messages[0]!;
  assert.equal(message.role, 'assistant'); assert.equal(message.sender_id, '30003');
  assert.equal(message.origin_session_key, task.sessionKey); assert.equal(message.chat_visible, 1);
  assert.equal(message.msg_id, '1001'); assert.equal(message.content, content);
  invalid(() => f.service.update(task.id, f.input(), f.service.get(task.id)!.revision), 'invalid_state', 409);
});
await group('runtime lateness >60s is missed once, no later replay', async (f) => {
  const task = f.once(); f.now = task.nextRunAt! + 60_001;
  await f.service.tick(); assert.equal(f.sent.length, 0);
  assert.equal(f.service.get(task.id)!.status, 'missed');
  assert.match(f.service.runs(task.id)[0]!.reason, /60 秒/);
  f.now += DAY; await f.service.tick(); assert.equal(f.service.runs(task.id).length, 1);
});
await group('startup recovery rejects downtime backlog even only 1ms stale, without previous tick memory', async (f) => {
  const task = f.once();
  const daily = f.service.create({ sessionKey: 'private:20002', kind: 'daily', time: '08:01', content: '每天' }, panel);
  f.now = task.nextRunAt! + 1;
  f.restart();
  assert.equal(f.service.get(task.id)!.status, 'missed');
  assert.match(f.service.runs(task.id)[0]!.reason, /停机/);
  await f.service.tick(); assert.equal(f.sent.length, 0);
  f.now = daily.nextRunAt! + 30 * DAY;
  f.restart();
  assert.equal(f.service.get(daily.id)!.status, 'active');
  assert.ok(f.service.get(daily.id)!.nextRunAt! > f.now);
  assert.equal(f.service.runs(daily.id).length, 1);
  await f.service.tick(); assert.equal(f.sent.length, 0);
});
await group('daily/weekly UTC+8 rollover, ISO Sunday=7 and no backlog delivery', async (f) => {
  const daily = f.service.create({ sessionKey: 'private:20002', kind: 'daily', time: '00:00', content: '每日' }, panel);
  assert.equal(daily.nextRunAt, Date.UTC(2026, 10, 10, 16));
  const sunday = f.service.create({ sessionKey: 'group:10001', kind: 'weekly', time: '00:00', weekdays: [7], content: '每周' }, panel);
  assert.equal(sunday.nextRunAt, Date.UTC(2026, 10, 14, 16));
  f.now = daily.nextRunAt!; await f.service.tick();
  assert.equal(f.service.get(daily.id)!.nextRunAt, daily.nextRunAt! + DAY);
  assert.equal(f.sent[0]!.type, 'private');
  f.now = sunday.nextRunAt!; await f.service.tick();
  assert.equal(f.service.get(sunday.id)!.nextRunAt, sunday.nextRunAt! + 7 * DAY);
  assert.equal(f.service.runs(daily.id).length, 2); // one real delivery plus one collapsed missed interval
  assert.equal(f.sent.length, 2);
});
await group('offline, global disabled, session disabled and missing identity never send or later catch up', async (f) => {
  const variants: { off: () => void; on: () => void; reason: RegExp }[] = [
    { off: () => { f.connected = false; }, on: () => { f.connected = true; }, reason: /OneBot/ },
    { off: () => { f.config.bot.globalAutoReply = false; }, on: () => { f.config.bot.globalAutoReply = true; }, reason: /全局/ },
    { off: () => { f.db.prepare('UPDATE sessions SET enabled=0').run(); }, on: () => { f.db.prepare('UPDATE sessions SET enabled=1').run(); }, reason: /停用/ },
    { off: () => { f.selfId = ''; }, on: () => { f.selfId = '30003'; }, reason: /身份/ },
  ];
  for (const variant of variants) {
    const task = f.once(); variant.off(); f.now = task.nextRunAt!;
    await f.service.tick(); assert.equal(f.service.get(task.id)!.status, 'missed');
    assert.match(f.service.runs(task.id)[0]!.reason, variant.reason);
    variant.on(); await f.service.tick();
  }
  const loop = f.service.create({ sessionKey: 'group:10001', kind: 'daily', time: '09:00', content: '循环' }, panel);
  f.connected = false; f.now = loop.nextRunAt!; await f.service.tick();
  f.connected = true; await f.service.tick();
  assert.equal(f.service.get(loop.id)!.status, 'active');
  assert.equal(f.service.get(loop.id)!.nextRunAt, loop.nextRunAt! + DAY);
  assert.equal(f.sent.length, 0);
});
await group('invalid/empty/zero/unsafe receipts are uncertain, and unknown throws never retry', async (f) => {
  for (const id of ['', '0', 'NaN', '9007199254740992', ' 123', '01']) {
    f.behavior(async () => id); const task = f.once(); f.now = task.nextRunAt!;
    await f.service.tick(); await f.service.tick();
    assert.equal(f.service.get(task.id)!.status, 'uncertain');
    assert.equal(f.service.runs(task.id)[0]!.status, 'uncertain');
    assert.equal(f.service.runs(task.id)[0]!.messageId, '');
  }
  f.behavior(async () => { throw new Error('secret timeout raw payload'); });
  const loop = f.service.create({ sessionKey: 'group:10001', kind: 'daily', time: '09:00', content: '循环未知' }, panel);
  f.now = loop.nextRunAt!; await f.service.tick();
  assert.equal(f.service.get(loop.id)!.status, 'uncertain'); assert.equal(f.service.get(loop.id)!.nextRunAt, null);
  assert.doesNotMatch(f.service.runs(loop.id)[0]!.reason, /secret/);
  f.now += 3 * DAY; f.restart(); await f.service.tick();
  assert.equal(f.service.runs(loop.id).length, 1);
  assert.equal(f.sent.length, 7);
  assert.equal((f.db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n, 0);
});
await group('explicit known failure is failed, recurring known failure advances without retrying same occurrence', async (f) => {
  f.behavior(async () => { throw Object.assign(new Error('sensitive backend response'), { delivery: 'failed' }); });
  const once = f.once(); f.now = once.nextRunAt!; await f.service.tick();
  assert.equal(f.service.get(once.id)!.status, 'failed');
  const daily = f.service.create({ sessionKey: 'group:10001', kind: 'daily', time: '09:00', content: '循环失败' }, panel);
  f.now = daily.nextRunAt!; await f.service.tick(); await f.service.tick();
  assert.equal(f.service.get(daily.id)!.status, 'active');
  assert.equal(f.service.get(daily.id)!.nextRunAt, daily.nextRunAt! + DAY);
  assert.equal(f.service.runs(daily.id)[0]!.status, 'failed');
  assert.doesNotMatch(f.service.runs(daily.id)[0]!.reason, /sensitive/);
  assert.equal(f.sent.length, 2);
});
await group('pause/resume skips expired once, cancels retain records, no manual retry path', async (f) => {
  const once = f.once(), paused = f.service.act(once.id, 'pause', once.revision);
  f.now = once.nextRunAt!; await f.service.tick(); assert.equal(f.sent.length, 0);
  const resumed = f.service.act(once.id, 'resume', paused.revision);
  assert.equal(resumed.status, 'missed'); assert.equal(f.service.runs(once.id)[0]!.status, 'missed');
  invalid(() => f.service.act(once.id, 'resume', resumed.revision), 'invalid_state', 409);
  const daily = f.service.create({ sessionKey: 'group:10001', kind: 'daily', time: '09:00', content: '循环' }, panel);
  const p = f.service.act(daily.id, 'pause', daily.revision);
  f.now = daily.nextRunAt! + 5 * DAY;
  const r = f.service.act(daily.id, 'resume', p.revision);
  assert.equal(r.nextRunAt, daily.nextRunAt! + 6 * DAY);
  const c = f.service.act(daily.id, 'cancel', r.revision);
  assert.equal(c.status, 'cancelled'); assert.equal(c.nextRunAt, null);
  f.now += DAY; await f.service.tick(); assert.equal(f.sent.length, 0);
  assert.equal(f.service.list().total, 2);
  invalid(() => f.service.act(c.id, 'resume', c.revision), 'invalid_state', 409);
});
await group('atomic claim blocks overlapping ticks and multiple live service objects', async (f) => {
  const second = new ReminderService({ config: f.config, db: f.db, client: f.client, now: () => f.now });
  try {
    const task = f.once(), gate = deferred<string>(); f.behavior(() => gate.promise); f.now = task.nextRunAt!;
    const a = f.service.tick(), b = f.service.tick(), c = second.tick();
    await Promise.resolve(); assert.equal(f.sent.length, 1);
    assert.equal(f.service.runs(task.id)[0]!.status, 'sending');
    gate.resolve('-555'); await Promise.all([a, b, c]);
    assert.equal(f.service.runs(task.id).length, 1); assert.equal(f.service.runs(task.id)[0]!.status, 'sent');
  } finally { second.stop(); }
});
await group('pause/cancel/edit after claim but before send prevents delivery using revision', async (f) => {
  for (const action of ['pause', 'cancel', 'edit'] as const) {
    const task = f.once(); f.now = task.nextRunAt!;
    const pending = f.service.tick(); const claimed = f.service.get(task.id)!;
    if (action === 'edit') f.service.update(task.id, { ...f.input(), content: '新内容' }, claimed.revision);
    else f.service.act(task.id, action, claimed.revision);
    await pending;
    assert.equal(f.sent.length, 0);
    assert.equal(f.service.runs(task.id)[0]!.status, 'missed');
    assert.equal(f.service.get(task.id)!.status, action === 'edit' ? 'active' : action === 'pause' ? 'paused' : 'cancelled');
    if (action === 'pause') {
      const current = f.service.get(task.id)!;
      assert.equal(f.service.act(task.id, 'resume', current.revision).status, 'missed');
    }
    if (action === 'edit') {
      const current = f.service.get(task.id)!; f.service.act(task.id, 'cancel', current.revision);
    }
  }
});
await group('already-claimed future occurrence cannot be reused after a clock rollback', async (f) => {
  const task = f.once(); f.now = task.nextRunAt!;
  const pending = f.service.tick();
  f.service.act(task.id, 'pause', f.service.get(task.id)!.revision);
  f.now -= 5000;
  await pending;
  const paused = f.service.get(task.id)!;
  invalid(() => f.service.update(task.id, { ...f.input(), runAt: task.runAt! }, paused.revision), 'schedule_conflict', 409);
  const resumed = f.service.act(task.id, 'resume', paused.revision);
  assert.equal(resumed.status, 'missed');
  assert.equal(f.service.runs(task.id).length, 1);
  f.now = task.nextRunAt! + 1; await f.service.tick(); assert.equal(f.sent.length, 0);
  // 模拟旧版残留active+终态run，tick也必须终止而不是永远跳过。
  f.db.prepare("UPDATE reminder_tasks SET status='active',next_run_at=? WHERE id=?").run(task.nextRunAt!, task.id);
  await f.service.tick(); assert.equal(f.service.get(task.id)!.status, 'missed');
  assert.equal(f.sent.length, 0);
});
await group('cancel/edit during actual in-flight send retain truthful sent run and later panel state', async (f) => {
  for (const action of ['cancel', 'edit'] as const) {
    const task = f.once(), gate = deferred<string>(); f.behavior(() => gate.promise); f.now = task.nextRunAt!;
    const pending = f.service.tick(); await Promise.resolve();
    const claimed = f.service.get(task.id)!;
    let updated;
    if (action === 'cancel') updated = f.service.act(task.id, 'cancel', claimed.revision);
    else updated = f.service.update(task.id, { ...f.input(), sessionKey: 'private:20002', content: '未来新提醒' }, claimed.revision);
    gate.resolve('12345'); await pending;
    const result = f.service.get(task.id)!;
    assert.equal(f.service.runs(task.id)[0]!.status, 'sent');
    assert.equal(result.status, updated.status); assert.equal(result.nextRunAt, updated.nextRunAt);
    assert.match(result.lastResult, /无法撤销/);
    if (action === 'edit') {
      assert.equal(result.content, '未来新提醒');
      const message = f.db.prepare('SELECT content,origin_session_key FROM messages ORDER BY id DESC LIMIT 1').get() as Record<string, unknown>;
      assert.equal(message.content, '喝水'); assert.equal(message.origin_session_key, 'group:10001');
      f.service.act(task.id, 'cancel', result.revision);
    }
  }
});
await group('sending survives stop/restart as uncertain, and old promise cannot rewrite recovered run', async (f) => {
  const task = f.once(), gate = deferred<string>(); f.behavior(() => gate.promise); f.now = task.nextRunAt!;
  const pending = f.service.tick(); await Promise.resolve();
  assert.equal(f.sent.length, 1); assert.equal(f.service.runs(task.id)[0]!.status, 'sending');
  f.restart();
  assert.equal(f.service.get(task.id)!.status, 'uncertain');
  assert.equal(f.service.runs(task.id)[0]!.status, 'uncertain');
  gate.resolve('888'); await pending; await f.service.tick();
  assert.equal(f.sent.length, 1); assert.equal(f.service.runs(task.id)[0]!.status, 'uncertain');
  assert.equal((f.db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n, 0);
});
await group('success history storage failure does not undo delivery or re-send', async (f) => {
  f.db.exec('DROP TABLE messages');
  const task = f.once(); f.now = task.nextRunAt!;
  await f.service.tick(); await f.service.tick();
  assert.equal(f.sent.length, 1); assert.equal(f.service.get(task.id)!.status, 'completed');
  assert.equal(f.service.runs(task.id)[0]!.status, 'sent');
});
// 独立关闭DB边界：stop 后在途回执回来不得访问已关闭的 SQLite。
{
  const f = fixture(), gate = deferred<string>();
  try {
    f.behavior(() => gate.promise); const task = f.once(); f.now = task.nextRunAt!;
    const pending = f.service.tick(); await Promise.resolve();
    f.service.stop(); f.closeDb(); gate.reject(new Error('closed connection'));
    await pending; groups++; console.log(`PASS ${groups}. stop followed by closed DB safely ignores in-flight completion`);
  } finally { f.cleanup(true); }
}
console.log(`\nAll ${groups} offline reminder boundary groups passed.`);

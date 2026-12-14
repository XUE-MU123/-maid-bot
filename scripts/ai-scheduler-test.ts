// 完全离线：内存 SQLite、假时钟/模型/OneBot；绝不读取生产配置或连接真实服务。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../src/core/db.ts';
import { ReminderService, ReminderError, type ReminderInput, type ReminderClient,
  type ReminderExecutor, type ReminderExecution, type ReminderAiResult } from '../src/modules/reminders.ts';

const BASE = Date.UTC(2026, 10, 10), MINUTE = 60_000, DAY = 86_400_000;
const panel = { kind: 'panel' as const };
const bj = (at: number) => new Date(at + 8 * 3_600_000).toISOString().slice(0, 19);
function deferred<T>() {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
function fixture() {
  const db = new DatabaseSync(':memory:'); migrate(db);
  db.prepare(`INSERT INTO sessions(key,type,target_id,name,enabled,created_at,updated_at)
    VALUES ('group:10001','group','10001','测试群',1,?,?)`).run(BASE, BASE);
  let clock = BASE, authorized = true, calls = 0, closed = false;
  const sent: { mode: string; text: string; images?: string[] }[] = [];
  const executions: ReminderExecution[] = [];
  let execute: ReminderExecutor | undefined = async () => ({ text: '实际生成结果', historyText: '公开历史' });
  let send: () => Promise<string> = async () => '12345';
  const config = { bot: { globalAutoReply: true } };
  const client: ReminderClient = {
    getStatus: () => ({ connected: true, selfId: '30003' }),
    sendReminder: async (_t, _id, text) => { sent.push({ mode: 'text', text }); return send(); },
    sendTaskResult: async (_t, _id, result) => { sent.push({ mode: 'ai', ...result }); return send(); },
  };
  const deps = { db, config, client, now: () => clock, guardAi: () => authorized,
    executeAi: async (...args: Parameters<ReminderExecutor>) => {
      calls++; executions.push(args[1]);
      if (!execute) throw new Error('no key / mock unavailable');
      return execute(...args);
    } };
  let service = new ReminderService(deps);
  const input = (extra: Partial<ReminderInput> = {}): ReminderInput => ({ sessionKey: 'group:10001', kind: 'interval',
    intervalSeconds: 60, content: '执行指令，不应被写入assistant', mode: 'ai', executionOwnerQq: '20002', ...extra });
  return {
    db, client, config, sent, executions, input,
    get service() { return service; }, get now() { return clock; }, set now(v: number) { clock = v; },
    get calls() { return calls; }, set authorized(v: boolean) { authorized = v; },
    executor(v: ReminderExecutor | undefined) { execute = v; }, sender(v: () => Promise<string>) { send = v; },
    create(extra: Partial<ReminderInput> = {}) { return service.create(input(extra), panel); },
    restart() { service.stop(); service = new ReminderService(deps); },
    close() { service.stop(); db.close(); closed = true; },
    cleanup() { service.stop(); if (!closed) db.close(); },
  };
}
type Fixture = ReturnType<typeof fixture>;
let groups = 0;
async function group(name: string, test: (f: Fixture) => void | Promise<void>) {
  const f = fixture();
  try { await test(f); console.log(`PASS ${++groups}. ${name}`); } finally { f.cleanup(); }
}
const invalid = (fn: () => unknown) => assert.throws(fn, (e: unknown) => e instanceof ReminderError && e.code === 'validation');

await group('strict new schedule/limit bounds and Beijing deadline validation', (f) => {
  for (const intervalSeconds of [0, 59, 60.5, 366 * 86400 + 1, NaN, Infinity, Number.MAX_SAFE_INTEGER, '60', null]) {
    invalid(() => f.create({ intervalSeconds: intervalSeconds as number }));
  }
  for (const maxRuns of [0, -1, 1.5, 1_000_001, NaN, Infinity, '2', null]) invalid(() => f.create({ maxRuns: maxRuns as number }));
  for (const durationDays of [0, -1, 0.5, 3661, NaN, Infinity, '1', null]) invalid(() => f.create({ durationDays: durationDays as number }));
  for (const endAt of [bj(BASE), '2026-02-30T08:00', '2026-11-11T08:00Z']) invalid(() => f.create({ endAt }));
  invalid(() => f.create({ endAt: bj(BASE + DAY), durationDays: 1 }));
  invalid(() => f.create({ kind: 'daily', time: '09:00' }));
  invalid(() => f.create({ time: '09:00' })); invalid(() => f.create({ runAt: bj(BASE + DAY) }));
  invalid(() => f.create({ weekdays: [1] })); invalid(() => f.create({ mode: 'other' as 'ai' }));
  assert.equal(f.create({ intervalSeconds: 366 * 86400, maxRuns: 1_000_000, durationDays: 3660 }).endAt, BASE + 3660 * DAY);
  assert.equal(f.create({ intervalSeconds: 3600 }).nextRunAt, BASE + 3_600_000);
});
await group('legacy mode defaults text; interval stores once plus schedule_kind without CHECK change', async (f) => {
  const task = f.service.create({ sessionKey: 'group:10001', kind: 'interval', intervalSeconds: 60, content: '旧text' }, panel);
  assert.equal(task.mode, 'text'); assert.equal(task.anchorAt, BASE); assert.equal(task.nextRunAt, BASE + MINUTE);
  const raw = f.db.prepare('SELECT kind,schedule_kind FROM reminder_tasks WHERE id=?').get(task.id);
  assert.deepEqual({ ...raw }, { kind: 'once', schedule_kind: 'interval' });
  f.now += MINUTE; await f.service.tick();
  assert.equal(f.calls, 0); assert.deepEqual(f.sent, [{ mode: 'text', text: '旧text' }]);
  assert.equal(f.service.get(task.id)!.nextRunAt, BASE + 2 * MINUTE);
});
await group('owner authorization independent of immutable creator; chat cannot forge execution owner', (f) => {
  invalid(() => f.create({ executionOwnerQq: undefined }));
  invalid(() => f.service.create(f.input({ executionOwnerQq: '99999' }), { kind: 'chat', qq: '20002', messageId: '1' }));
  const task = f.service.create(f.input({ executionOwnerQq: undefined }), { kind: 'chat', qq: '20002', messageId: '2' });
  assert.equal(task.ownerQq, '20002'); assert.equal(task.creatorQq, '20002');
  const again = f.service.create(f.input({ content: '第二轮', executionOwnerQq: '99999' }), { kind: 'chat', qq: '20002', messageId: '2' });
  assert.equal(again.id, task.id);
  const panelTask = f.create(); assert.equal(panelTask.creatorQq, ''); assert.equal(panelTask.ownerQq, '20002');
  assert.equal(f.calls, 0);
});
await group('AI one mixed packet, result persistence and actual assistant history only', async (f) => {
  f.executor(async (task, execution) => {
    assert.equal(task.ownerQq, '20002'); assert.equal(execution.now, BASE + MINUTE); assert.ok(execution.guard());
    const run = f.service.runs(task.id)[0]!; assert.equal(run.phase, 'executing'); assert.equal(run.status, 'sending');
    return { text: '生成正文', images: ['/render/a.png', '/render/b.png'], historyText: '真实公开输出含图片' };
  });
  const task = f.create(); f.now = task.nextRunAt!; await f.service.tick();
  assert.equal(f.sent.length, 1); assert.equal(f.sent[0]!.text, '生成正文'); assert.equal(f.sent[0]!.images!.length, 2);
  const run = f.service.runs(task.id)[0]!; assert.equal(run.resultText, '真实公开输出含图片');
  assert.equal(run.phase, 'finished'); assert.deepEqual(run.messageIds, ['12345']);
  const messages = f.db.prepare('SELECT role,content FROM messages').all();
  assert.deepEqual(messages.map((r) => ({ ...r })), [{ role: 'assistant', content: '真实公开输出含图片' }]);
});
await group('slow generation does not block other tasks and fixed-anchor skipped rounds are recorded once', async (f) => {
  const gate = deferred<ReminderAiResult>(); f.executor(() => gate.promise);
  const slow = f.create(); f.now = slow.nextRunAt!;
  const pending = f.service.tick(); await Promise.resolve(); assert.equal(f.calls, 1);
  f.now = BASE + 2 * MINUTE;
  const other = f.service.create({ sessionKey: 'group:10001', kind: 'once', runAt: bj(f.now + 1000), content: '独立提醒' }, panel);
  f.now += 1000; await f.service.tick(); assert.equal(f.service.get(other.id)!.status, 'completed');
  f.now = BASE + 3 * MINUTE; await f.service.tick(); await f.service.tick();
  assert.equal(f.calls, 1); assert.equal(f.service.get(slow.id)!.runCount, 1);
  const missed = f.service.runs(slow.id).filter((r) => r.status === 'missed');
  assert.deepEqual(missed.map((r) => r.scheduledAt).sort(), [BASE + 2 * MINUTE, BASE + 3 * MINUTE]);
  assert.ok(missed.every((r) => /上一轮/.test(r.reason)));
  f.now += 15_000; gate.resolve({ text: '慢结果' }); await pending;
  assert.equal(f.service.get(slow.id)!.nextRunAt, BASE + 4 * MINUTE); assert.equal(f.service.runs(slow.id).length, 3);
});
await group('maxRuns increments atomic claim including failed starts; final round guard stays valid', async (f) => {
  const gate = deferred<ReminderAiResult>(); f.executor(() => gate.promise);
  const task = f.create({ maxRuns: 1 }); f.now = task.nextRunAt!;
  const pending = f.service.tick(); await Promise.resolve(); await f.service.tick();
  assert.equal(f.service.get(task.id)!.status, 'active'); assert.equal(f.service.get(task.id)!.runCount, 1);
  assert.ok(f.executions[0]!.guard()); gate.resolve({ text: '最后一轮' }); await pending;
  assert.equal(f.sent.length, 1); assert.equal(f.service.get(task.id)!.status, 'completed');
  assert.match(f.service.get(task.id)!.lastResult, /次数上限/);
  f.now += 10 * MINUTE; await f.service.tick(); assert.equal(f.calls, 1);
  f.executor(async () => { throw new Error('secret model response'); });
  const failed = f.create({ maxRuns: 1 }); f.now = failed.nextRunAt!; await f.service.tick();
  assert.equal(f.service.get(failed.id)!.runCount, 1); assert.equal(f.service.get(failed.id)!.status, 'completed');
  assert.equal(f.service.runs(failed.id)[0]!.status, 'failed'); assert.doesNotMatch(f.service.runs(failed.id)[0]!.reason, /secret/);
});
await group('missed/unauthorized/late rounds never consume run count', async (f) => {
  const task = f.create({ maxRuns: 1 }); f.authorized = false; f.now = task.nextRunAt!; await f.service.tick();
  assert.equal(f.calls, 0); assert.equal(f.service.get(task.id)!.runCount, 0);
  f.authorized = true; f.now = BASE + 4 * MINUTE + 1; await f.service.tick();
  assert.equal(f.calls, 0); assert.equal(f.service.get(task.id)!.runCount, 0);
  f.now = f.service.get(task.id)!.nextRunAt!; await f.service.tick();
  assert.equal(f.service.get(task.id)!.status, 'completed'); assert.equal(f.calls, 1);
});
await group('endAt completes active task even when its next occurrence is far away', async (f) => {
  const task = f.create({ intervalSeconds: 3600, endAt: bj(BASE + MINUTE) });
  f.now += MINUTE; await f.service.tick();
  assert.equal(f.service.get(task.id)!.status, 'completed'); assert.equal(f.calls, 0); assert.equal(f.service.get(task.id)!.runCount, 0);
});
await group('deadline during generation invalidates guard and prevents all not-yet-sent output', async (f) => {
  const gate = deferred<ReminderAiResult>(); f.executor(() => gate.promise);
  const task = f.create({ endAt: bj(BASE + 90_000) }); f.now += MINUTE;
  const pending = f.service.tick(); await Promise.resolve();
  assert.ok(f.executions[0]!.guard()); f.now = BASE + 90_000; await f.service.tick();
  assert.equal(f.executions[0]!.guard(), false); assert.equal(f.service.get(task.id)!.status, 'completed');
  gate.resolve({ text: '不可发送' }); await pending;
  assert.equal(f.sent.length, 0); assert.equal(f.service.runs(task.id).find((r) => r.scheduledAt === task.nextRunAt)!.status, 'missed');
  assert.match(f.service.get(task.id)!.lastResult, /结束时间/);
});
await group('in-flight send past deadline is truthfully sent and cannot be cancelled', async (f) => {
  const gate = deferred<string>(); f.sender(() => gate.promise);
  const task = f.create({ endAt: bj(BASE + 90_000) }); f.now += MINUTE;
  const pending = f.service.tick(); await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(f.sent.length, 1); f.now = BASE + 90_000; await f.service.tick();
  gate.resolve('777'); await pending;
  assert.equal(f.service.get(task.id)!.status, 'completed'); assert.equal(f.service.runs(task.id)[0]!.status, 'sent');
  assert.match(f.service.get(task.id)!.lastResult, /在途发送无法撤销/);
});
await group('runtime pause/cancel/edit/session/permission/global changes invalidate AI guard', async (f) => {
  for (const action of ['pause', 'cancel', 'edit', 'permission', 'session', 'global'] as const) {
    const gate = deferred<ReminderAiResult>(); f.executor(() => gate.promise);
    const task = f.create(); f.now = task.nextRunAt!; const pending = f.service.tick(); await Promise.resolve();
    const current = f.service.get(task.id)!;
    if (action === 'pause' || action === 'cancel') f.service.act(task.id, action, current.revision);
    else if (action === 'edit') f.service.update(task.id, f.input({ content: '更新指令' }), current.revision);
    else if (action === 'permission') f.authorized = false;
    else if (action === 'session') f.db.exec('UPDATE sessions SET enabled=0');
    else f.config.bot.globalAutoReply = false;
    assert.equal(f.executions.at(-1)!.guard(), false); gate.resolve({ text: '不可发送' }); await pending;
    assert.equal(f.sent.length, 0); assert.equal(f.service.runs(task.id).find((r) => r.scheduledAt === task.nextRunAt)!.status, 'missed');
    f.authorized = true; f.db.exec('UPDATE sessions SET enabled=1'); f.config.bot.globalAutoReply = true;
    const after = f.service.get(task.id)!; f.service.act(task.id, 'cancel', after.revision);
  }
});
await group('claim invalidated before execution is missed without consuming runCount', async (f) => {
  const task = f.create({ maxRuns: 1 }); f.now = task.nextRunAt!;
  const pending = f.service.tick();
  const claimed = f.service.get(task.id)!; assert.equal(claimed.runCount, 1);
  f.service.act(task.id, 'pause', claimed.revision); await pending;
  assert.equal(f.calls, 0); assert.equal(f.service.get(task.id)!.runCount, 0);
  assert.equal(f.service.runs(task.id)[0]!.status, 'missed');
});
await group('task-level sending lock survives edit; new generation never overlaps older one', async (f) => {
  const gate = deferred<ReminderAiResult>(); f.executor(() => gate.promise);
  const task = f.create(); f.now = task.nextRunAt!; const pending = f.service.tick(); await Promise.resolve();
  const current = f.service.get(task.id)!;
  const edited = f.service.update(task.id, f.input({ content: '新指令' }), current.revision);
  f.now = edited.nextRunAt!; await f.service.tick(); assert.equal(f.calls, 1);
  assert.equal(f.service.runs(task.id).filter((r) => r.status === 'sending').length, 1);
  gate.resolve({ text: '已无效旧结果' }); await pending; assert.equal(f.sent.length, 0);
  f.executor(async () => ({ text: '新结果' })); await f.service.tick();
  assert.equal(f.calls, 2); assert.equal(f.sent.length, 1); assert.equal(f.sent[0]!.text, '新结果');
});
await group('unknown in-flight send after edit also stops newly edited active schedule', async (f) => {
  const gate = deferred<string>(); f.sender(() => gate.promise);
  const task = f.create(); f.now = task.nextRunAt!; const pending = f.service.tick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const current = f.service.get(task.id)!;
  f.service.update(task.id, f.input({ content: '编辑后' }), current.revision);
  gate.reject(new Error('unknown acknowledgement')); await pending;
  assert.equal(f.service.get(task.id)!.status, 'uncertain'); assert.equal(f.service.get(task.id)!.nextRunAt, null);
  assert.equal(f.service.runs(task.id)[0]!.status, 'uncertain');
});
await group('AI unavailable or malformed fails before send, never uncertain or fake success', async (f) => {
  for (const output of [undefined, { text: '' }, { text: 123 }, { text: 'x', images: [null] }]) {
    f.executor(output === undefined ? undefined : async () => output as ReminderAiResult);
    const task = f.create({ maxRuns: 1 }); f.now = task.nextRunAt!; await f.service.tick();
    assert.equal(f.service.runs(task.id)[0]!.status, 'failed'); assert.equal(f.service.get(task.id)!.runCount, 1);
  }
  assert.equal(f.sent.length, 0); assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM messages').get()!.n, 0);
});
await group('unknown AI send receipt stops task; strict explicit failed may advance only future round', async (f) => {
  for (const failure of ['unknown', 'invalid', 'explicit'] as const) {
    f.sender(async () => {
      if (failure === 'invalid') return '0';
      throw Object.assign(new Error('secret'), failure === 'explicit' ? { delivery: 'failed' } : {});
    });
    const task = f.create(); f.now = task.nextRunAt!; await f.service.tick(); await f.service.tick();
    assert.equal(f.service.runs(task.id)[0]!.status, failure === 'explicit' ? 'failed' : 'uncertain');
    assert.equal(f.service.get(task.id)!.status, failure === 'explicit' ? 'active' : 'uncertain');
    f.service.act(task.id, 'cancel', f.service.get(task.id)!.revision);
  }
  assert.equal(f.sent.length, 3); assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM messages').get()!.n, 0);
});
await group('unknown result remains uncertain after pause or deadline, never resumes automatically', async (f) => {
  for (const action of ['pause', 'deadline'] as const) {
    const gate = deferred<string>(); f.sender(() => gate.promise);
    const task = f.create(action === 'deadline' ? { endAt: bj(f.now + 90_000) } : {});
    f.now = task.nextRunAt!; const pending = f.service.tick();
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (action === 'pause') f.service.act(task.id, 'pause', f.service.get(task.id)!.revision);
    else { f.now = task.endAt!; await f.service.tick(); assert.equal(f.service.get(task.id)!.status, 'completed'); }
    gate.reject(new Error('unknown receipt')); await pending;
    assert.equal(f.service.get(task.id)!.status, 'uncertain'); assert.equal(f.service.get(task.id)!.nextRunAt, null);
    assert.throws(() => f.service.act(task.id, 'resume', f.service.get(task.id)!.revision), /不能编辑或恢复/);
  }
});
await group('setExecutor supports late injection and creation/edit never invokes executor', async (f) => {
  let calls = 0;
  f.service.setExecutor(async () => { calls++; return { text: '注入生成器结果' }; });
  const task = f.create(); f.now += 1000;
  const edited = f.service.update(task.id, f.input({ maxRuns: 1 }), task.revision);
  assert.equal(calls, 0); f.now = edited.nextRunAt!; await f.service.tick();
  assert.equal(calls, 1); assert.equal(f.sent[0]!.text, '注入生成器结果');
});
await group('restart executing is failed without retry; restart sending is uncertain; old promises inert', async (f) => {
  const gate = deferred<ReminderAiResult>(); f.executor(() => gate.promise);
  const task = f.create(); f.now = task.nextRunAt!;
  const pending = f.service.tick(); await Promise.resolve(); f.restart();
  assert.equal(f.service.runs(task.id)[0]!.status, 'failed'); assert.equal(f.service.get(task.id)!.status, 'active');
  assert.equal(f.service.get(task.id)!.nextRunAt, BASE + 2 * MINUTE);
  gate.resolve({ text: '旧进程' }); await pending; assert.equal(f.sent.length, 0);
  const sendGate = deferred<string>(); f.executor(async () => ({ text: '新结果' })); f.sender(() => sendGate.promise);
  f.now += MINUTE; const sending = f.service.tick(); await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(f.service.runs(task.id)[0]!.phase, 'sending'); f.restart();
  assert.equal(f.service.runs(task.id)[0]!.status, 'uncertain'); assert.equal(f.service.get(task.id)!.status, 'uncertain');
  sendGate.resolve('123'); await sending; assert.equal(f.sent.length, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM messages').get()!.n, 0);
});
await group('update duration recalculates deadline; omitted caps clear, cumulative runCount remains', async (f) => {
  const task = f.create({ durationDays: 2, maxRuns: 5 }); assert.equal(task.endAt, BASE + 2 * DAY);
  f.now += MINUTE; await f.service.tick(); f.now += 1000;
  const a = f.service.get(task.id)!;
  const b = f.service.update(a.id, f.input({ durationDays: 1 }), a.revision);
  assert.equal(b.endAt, f.now + DAY); assert.equal(b.maxRuns, null); assert.equal(b.runCount, 1); assert.equal(b.anchorAt, f.now);
  f.now += 1000;
  const c = f.service.update(b.id, f.input(), b.revision);
  assert.equal(c.endAt, null); assert.equal(c.runCount, 1); assert.equal(f.calls, 1);
});
await group('pause/resume skips backlog without shifting original interval anchor', async (f) => {
  const task = f.create(); const paused = f.service.act(task.id, 'pause', task.revision);
  f.now = BASE + 10 * MINUTE + 7000;
  const resumed = f.service.act(task.id, 'resume', paused.revision);
  assert.equal(resumed.anchorAt, BASE); assert.equal(resumed.nextRunAt, BASE + 11 * MINUTE);
  await f.service.tick(); assert.equal(f.calls, 0);
});
await group('generation guard and deferred completion never touch database after stop/close', async (f) => {
  const gate = deferred<ReminderAiResult>(); f.executor(() => gate.promise);
  f.create(); f.now += MINUTE; const pending = f.service.tick(); await Promise.resolve();
  const guard = f.executions[0]!.guard; f.close(); assert.equal(guard(), false);
  gate.reject(new Error('abort after DB close')); await pending; assert.equal(f.sent.length, 0);
});

// 真正旧 CHECK/无新增列迁移：保持用户表/旧记录/旧索引，不通过重建绕过 CHECK。
{
  const db = new DatabaseSync(':memory:'); migrate(db);
  db.exec(`CREATE TABLE reminder_tasks (
    id TEXT PRIMARY KEY,session_key TEXT NOT NULL,session_name TEXT NOT NULL,type TEXT NOT NULL,target_id TEXT NOT NULL,
    content TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('once','daily','weekly')),run_at TEXT,time TEXT,weekdays TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL CHECK(status IN ('active','paused','completed','cancelled','missed','failed','uncertain')),
    next_run_at INTEGER,last_run_at INTEGER,last_result TEXT NOT NULL DEFAULT '',creator_kind TEXT NOT NULL,creator_qq TEXT NOT NULL DEFAULT '',request_key TEXT UNIQUE,
    created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,revision INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE reminder_runs (
    id TEXT PRIMARY KEY,task_id TEXT NOT NULL,scheduled_at INTEGER NOT NULL,started_at INTEGER NOT NULL,finished_at INTEGER,
    status TEXT NOT NULL CHECK(status IN ('sent','missed','failed','uncertain','sending')),message_id TEXT NOT NULL DEFAULT '',reason TEXT NOT NULL DEFAULT '',
    task_revision INTEGER NOT NULL,session_key TEXT NOT NULL,type TEXT NOT NULL,target_id TEXT NOT NULL,content TEXT NOT NULL,self_id TEXT NOT NULL DEFAULT '',UNIQUE(task_id,scheduled_at));
    INSERT INTO reminder_tasks(id,session_key,session_name,type,target_id,content,kind,status,creator_kind,created_at,updated_at)
    VALUES('old','group:10001','old','group','10001','旧正文','daily','cancelled','panel',1,1);
    INSERT INTO reminder_runs(id,task_id,scheduled_at,started_at,status,task_revision,session_key,type,target_id,content)
    VALUES('run-old','old',1,1,'sent',1,'group:10001','group','10001','旧正文');`);
  for (const [index, status] of ['missed', 'failed', 'uncertain', 'sending'].entries()) {
    db.prepare(`INSERT INTO reminder_runs(id,task_id,scheduled_at,started_at,status,task_revision,session_key,type,target_id,content)
      VALUES(?,'old',?,?,?,1,'group:10001','group','10001','旧执行内容')`).run(`run-${status}`, index + 2, index + 2, status);
  }
  const oldTask = db.prepare('SELECT id,content,kind,status,revision,created_at,updated_at FROM reminder_tasks').get();
  const tables = db.prepare("SELECT name,rootpage FROM sqlite_master WHERE type='table' ORDER BY name").all();
  const counts = new Map(tables.map((r) => [r.name, db.prepare(`SELECT COUNT(*) AS n FROM "${String(r.name)}"`).get()!.n]));
  const service = new ReminderService({ db, config: { bot: { globalAutoReply: true } }, client: {
    getStatus: () => ({ connected: true, selfId: '30003' }), sendReminder: async () => '1',
  }, now: () => BASE });
  assert.deepEqual(db.prepare("SELECT name,rootpage FROM sqlite_master WHERE type='table' ORDER BY name").all(), tables);
  for (const [name, n] of counts) assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM "${String(name)}"`).get()!.n, n);
  assert.equal(service.get('old')!.mode, 'text'); assert.equal(service.get('old')!.kind, 'daily');
  assert.equal(service.get('old')!.runCount, 4); // sent/failed/uncertain/sending 各一次，missed 不计。
  assert.deepEqual(db.prepare('SELECT id,content,kind,status,revision,created_at,updated_at FROM reminder_tasks').get(), oldTask);
  const oldSent = service.runs('old').find((r) => r.id === 'run-old')!;
  assert.equal(oldSent.status, 'sent'); assert.equal(oldSent.phase, 'finished'); assert.equal(oldSent.resultText, '旧正文');
  assert.equal(service.runs('old').find((r) => r.id === 'run-missed')!.resultText, '');
  assert.equal(service.runs('old').find((r) => r.id === 'run-sending')!.status, 'uncertain'); // 旧发送中仍按未知恢复。
  assert.throws(() => db.exec("UPDATE reminder_tasks SET kind='interval' WHERE id='old'"), /CHECK/);
  service.stop();
  // 模拟新版本之后的累计计数/公开结果：下一次构造不得重新回填这些已存在列。
  db.exec("UPDATE reminder_tasks SET run_count=19 WHERE id='old'; UPDATE reminder_runs SET result_text='新公开结果',phase='custom-test' WHERE id='run-old'");
  const second = new ReminderService({ db, config: { bot: { globalAutoReply: true } }, client: {
    getStatus: () => ({ connected: true, selfId: '30003' }), sendReminder: async () => '1',
  }, now: () => BASE });
  assert.equal(second.get('old')!.runCount, 19);
  assert.equal(second.runs('old').find((r) => r.id === 'run-old')!.resultText, '新公开结果');
  assert.equal(second.runs('old').find((r) => r.id === 'run-old')!.phase, 'custom-test');
  second.stop(); db.close(); console.log(`PASS ${++groups}. additive migration keeps old tables and backfills execution facts exactly once`);
}
console.log(`\nAll ${groups} offline AI scheduler boundary groups passed.`);

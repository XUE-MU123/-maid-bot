// Offline integration: synthetic identities, in-memory SQLite and a loopback-only ephemeral panel.
// Run: node scripts/ignore-panel-test.ts. Never loads config files, production DB or a real QQ/LLM client.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { migrate } from '../src/core/db.ts';
import type { OneBotClient } from '../src/onebot/client.ts';
import { FOREVER, IGNORE_DURATIONS, getIgnoreTimes, listIgnores, markIgnore, normalizeIgnoreReason } from '../src/modules/ignore.ts';
import { relationshipFacts } from '../src/modules/relationship-events.ts';
import { ensureSession, getSession, updateSession } from '../src/modules/session.ts';
import { startPanel } from '../src/server/panel.ts';

const db = new DatabaseSync(':memory:');
const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
const GROUP = 'g:967001', SHARED = 'g:967002', SHARED2 = 'g:967003', PRIVATE = 'p:967004';
const USER = '968001', PRIMARY = '968010', SECONDARY = '968011', SELF = '968012', LIVE_SELF = '968013';
config.bot.masterRoles = { primaryId: PRIMARY, secondaryId: SECONDARY, dualEnabled: true };
config.bot.masterIds = ['968099']; // Stale cache must not grant protection/authority.
config.bot.selfIds = [SELF];
config.panel = { host: '127.0.0.1', port: 0 };
let checks = 0, clientCalls = 0, saveCalls = 0, networkCalls = 0;
let panel: Awaited<ReturnType<typeof startPanel>> | undefined;
const savedFetch = globalThis.fetch;
globalThis.fetch = async () => { networkCalls++; throw new Error('External fetch forbidden in offline test'); };
const client = new Proxy({}, { get() { return () => { clientCalls++; throw new Error('QQ client forbidden'); }; } }) as OneBotClient;
const state = (key = GROUP, qq = USER): any => db.prepare('SELECT * FROM ignore_state WHERE session_key=? AND qq=?').get(key, qq);
const events = (): any[] => db.prepare('SELECT * FROM relationship_events ORDER BY id').all();
const snapshot = () => ({ states: db.prepare('SELECT * FROM ignore_state ORDER BY session_key,qq').all(), events: events(), config: structuredClone(config) });
async function check(label: string, fn: () => void | Promise<void>): Promise<void> {
  await fn(); checks++; console.log(`PASS ${label}`);
}
function call(body?: unknown): Promise<{ status: number; data: any }> {
  assert(panel);
  return new Promise((done, fail) => {
    const req = request({ hostname: '127.0.0.1', port: panel!.port, path: '/api/ignores', method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json' } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk)); res.on('error', fail);
      res.on('end', () => { try { done({ status: res.statusCode!, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); } catch (error) { fail(error); } });
    });
    req.setTimeout(3000, () => req.destroy(new Error('Loopback fixture timed out')));
    req.on('error', fail); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
const add = (extra: Record<string, unknown> = {}) => call({ sessionKey: GROUP, qq: USER, action: 'add', duration: '5分钟', reason: '连续刷屏影响群聊', ...extra });
const release = (extra: Record<string, unknown> = {}) => call({ sessionKey: GROUP, qq: USER, action: 'release', ...extra });
async function rejected(body: Record<string, unknown>): Promise<void> {
  const before = snapshot(); const result = await call(body);
  assert.equal(result.status, 400, JSON.stringify(body)); assert.equal(result.data.ok, false);
  assert.deepEqual(snapshot(), before, 'invalid request must not mutate states/events/config');
}
try {
  await check('legacy migration adds blank unknown reason/actor and is idempotent', () => {
    db.exec(`CREATE TABLE ignore_state (session_key TEXT NOT NULL,qq TEXT NOT NULL,times INTEGER NOT NULL DEFAULT 0,
      until INTEGER NOT NULL DEFAULT 0,last_at INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(session_key,qq));
      INSERT INTO ignore_state VALUES ('g:967001','968002',7,253402300799000,123);
      CREATE TABLE relationship_events (id INTEGER PRIMARY KEY AUTOINCREMENT,session_key TEXT NOT NULL,state_key TEXT NOT NULL,
      kind TEXT NOT NULL,actor_kind TEXT NOT NULL,actor_id TEXT NOT NULL DEFAULT '',actor_name TEXT NOT NULL DEFAULT '',
      target_id TEXT NOT NULL,target_name TEXT NOT NULL DEFAULT '',source_row_id INTEGER,source_msg_id TEXT NOT NULL DEFAULT '',
      source_sender_id TEXT NOT NULL DEFAULT '',source_text TEXT NOT NULL DEFAULT '',duration_ms INTEGER NOT NULL DEFAULT 0,
      until_ms INTEGER NOT NULL DEFAULT 0,times INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,event_key TEXT UNIQUE);
      INSERT INTO relationship_events(session_key,state_key,kind,actor_kind,target_id,created_at)
        VALUES ('g:967001','g:967001','ignore','bot','968002',123);`);
    migrate(db); migrate(db);
    assert.equal(state(GROUP, '968002').reason, ''); assert.equal(state(GROUP, '968002').actor_kind, '');
    assert.equal(events()[0].reason, ''); assert.equal(state(GROUP, '968002').times, 7);
    const old = listIgnores(db).find(row => row.qq === '968002')!;
    assert.equal(old.reason, ''); assert.equal(old.actorKind, '');
  });
  for (const [key, type, target] of [[GROUP, 'group', '967001'], [SHARED, 'group', '967002'], [SHARED2, 'group', '967003'], [PRIVATE, 'private', '967004']] as const) {
    ensureSession(db, key, type, target, `合成会话 ${target}`, config.defaults);
  }
  updateSession(db, SHARED, { memoryShared: true }); updateSession(db, SHARED2, { memoryShared: true });
  // Malformed stored group still must not become an authorized scope.
  ensureSession(db, 'group-alias', 'group', '967009', '不是标准群来源', config.defaults);
  panel = await startPanel({ config, configPath: '/offline-fixture/not-read/config.json', db, client, startedAt: 0,
    getStatus: () => ({ onebotConnected: false, selfId: LIVE_SELF, reconnects: 0, lastError: '' }), saveConfig: () => { saveCalls++; throw new Error('No config writes'); } });

  await check('reason normalization is single-line, Unicode-aware, rejects blanks/placeholders/overlength without truncation', () => {
    assert.equal(normalizeIgnoreReason('  第一行\n\t第二行  '), '第一行 第二行');
    assert.equal(normalizeIgnoreReason('😀'.repeat(120)), '😀'.repeat(120));
    assert.equal(normalizeIgnoreReason('\u200B连续\u2060刷屏\u202E\u2066'), '连续刷屏');
    assert.equal(normalizeIgnoreReason('\u0000连续\u001b刷屏\n两行\u007f'), '连续刷屏 两行');
    for (const value of [undefined, null, 3, '', ' \n\t ', '\u200B', '\u2060', '\u0000', '\u001b', ' \u0000\u001b\n\u200B\u2060\t\u202E ', '理由', '具体理由', '无', '😀'.repeat(121), '字'.repeat(121)]) assert.equal(normalizeIgnoreReason(value), null);
    assert.equal(normalizeIgnoreReason('<img src=x onerror=alert(1)>'), '<img src=x onerror=alert(1)>');
  });
  await check('manual temporary add saves reason/source, records actual session, never increments bot count', async () => {
    assert.equal(markIgnore(db, GROUP, USER, '柚子', { duration: '5分钟', reason: '此前真实机器人操作', silentLog: true })?.times, 1);
    const before = Date.now(); const result = await add({ reason: '  反复\n  刷屏 <b>纯文本</b> ' });
    assert.equal(result.status, 200); assert.equal(result.data.added, true); assert.equal(result.data.times, 1);
    const row = state(); assert.equal(row.times, 1); assert.equal(row.reason, '反复 刷屏 <b>纯文本</b>'); assert.equal(row.actor_kind, 'panel');
    assert(row.until >= before + 300_000 && row.until <= Date.now() + 300_000);
    const event = events().at(-1); assert.equal(event.session_key, GROUP); assert.equal(event.state_key, GROUP);
    assert.equal(event.actor_kind, 'panel'); assert.equal(event.actor_id, ''); assert.equal(event.source_sender_id, '');
    assert.equal(event.source_msg_id, ''); assert.equal(event.reason, row.reason); assert.equal(event.times, 1);
    assert.equal(event.duration_ms, 300_000); assert.equal(event.until_ms, row.until); assert.equal(event.source_text, '控制台添加不理');
  });
  await check('GET exposes duration whitelist and reason/actor fields, preserves XSS as plain JSON text', async () => {
    const result = await call(); assert.equal(result.status, 200); assert.deepEqual(result.data.durationOptions, IGNORE_DURATIONS);
    const row = result.data.ignores.find((r: any) => r.qq === USER && r.sessionKey === GROUP);
    assert.equal(row.reason, '反复 刷屏 <b>纯文本</b>'); assert.equal(row.actorKind, 'panel');
    assert.deepEqual(row.scopeSessionKeys, [GROUP]); assert.equal(row.scopeWarning, '');
    const facts = JSON.parse(relationshipFacts(db, getSession(db, GROUP)!).split('\n').at(-1)!);
    assert.equal(facts.currentStates.find((r: any) => r.targetQQ === USER).reason, row.reason);
    assert.equal(facts.events.find((r: any) => r.targetQQ === USER).reason, row.reason);
    assert.equal(facts.currentStates.find((r: any) => r.targetQQ === '968002').reason, '');
    assert.equal(facts.currentStates.find((r: any) => r.targetQQ === '968002').operator, '旧状态，执行来源未保留');
  });
  await check('every listed manual duration is accepted, including exactly 120 Unicode codepoints', async () => {
    const expectedMs = [300_000, 600_000, 1800_000, 3600_000, 10800_000, 21600_000, 43200_000, 86400_000, FOREVER];
    for (const [index, duration] of IGNORE_DURATIONS.entries()) {
      const qq = String(968100 + index);
      const result = await add({ qq, duration, reason: '😀'.repeat(120) });
      assert.equal(result.status, 200); assert.equal(result.data.durationMs, expectedMs[index]);
      assert.equal(state(GROUP, qq).reason, '😀'.repeat(120)); assert.equal(state(GROUP, qq).times, 0);
    }
  });
  await check('both actions protect all enabled masters and configured/runtime self IDs', async () => {
    for (const action of ['add', 'release']) for (const qq of [PRIMARY, SECONDARY, SELF, LIVE_SELF]) {
      await rejected({ sessionKey: GROUP, qq, action, duration: '永久', reason: '不能绕过保护' });
    }
    config.bot.masterRoles.dualEnabled = false;
    assert.equal((await add({ qq: SECONDARY })).status, 200, 'disabled second slot is not an active master');
    config.bot.masterRoles.dualEnabled = true;
  });
  await check('add rejects private scopes; both actions reject missing/unknown/shared/ambiguous sources', async () => {
    await rejected({ sessionKey: PRIVATE, qq: USER, action: 'add', duration: '5分钟', reason: '添加必须真实群' });
    for (const action of ['add', 'release']) for (const sessionKey of ['', 'g:999999', 'shared', 'group-alias']) {
      await rejected({ sessionKey, qq: USER, action, duration: '5分钟', reason: '必须选择真实来源' });
    }
    for (const [sessionKey, stateKey] of [[GROUP, 'shared'], [PRIVATE, 'shared'], [SHARED, GROUP], [SHARED, null]]) {
      await rejected({ sessionKey, stateKey, qq: USER, action: 'release' });
    }
  });
  await check('invalid reason, duration, QQ and action fail 400 with no side effects', async () => {
    const valid = { sessionKey: GROUP, qq: USER, action: 'add', duration: '5分钟', reason: '真实原因' };
    for (const reason of [undefined, null, '', ' \n\t ', '\u200B', '\u2060', '\u0000', '\u001b', ' \u0000\u001b\n\u200B\u2060\t\u202E ', '理\u200B由', '理由', '具体理由', '无', '字'.repeat(121), '😀'.repeat(121)]) await rejected({ ...valid, reason });
    for (const duration of [undefined, '', '2小时', '60分钟', '永远', 5]) await rejected({ ...valid, duration });
    for (const qq of ['', 'not-qq', '123', '1234567890123']) await rejected({ ...valid, qq });
    await rejected({ ...valid, action: 'other' });
  });
  await check('expected scope detects configuration drift without allowing external scope escalation', async () => {
    const valid = { sessionKey: GROUP, qq: USER, action: 'add', duration: '永久', reason: '范围明确确认' };
    for (const expectedStateKey of [null, 1, {}, [], '', PRIVATE, SHARED]) await rejected({ ...valid, expectedStateKey });
    for (const [sessionKey, expectedStateKey] of [[GROUP, 'shared'], [SHARED, SHARED]]) {
      const before = snapshot(); const result = await call({ ...valid, sessionKey, expectedStateKey });
      assert.equal(result.status, 409); assert.deepEqual(snapshot(), before);
    }
    updateSession(db, GROUP, { memoryShared: true });
    try {
      const before = snapshot(); const result = await call({ ...valid, expectedStateKey: GROUP });
      assert.equal(result.status, 409); assert.deepEqual(snapshot(), before, 'modal opened before sharing enabled cannot expand to shared');
      const accepted = await call({ ...valid, qq: '968006', expectedStateKey: 'shared', stateKey: PRIVATE, actorKind: 'bot' });
      assert.equal(accepted.status, 200); assert.equal(accepted.data.stateKey, 'shared');
      assert.equal(state('shared', '968006').actor_kind, 'panel'); assert.equal(state(PRIVATE, '968006'), undefined);
    } finally { updateSession(db, GROUP, { memoryShared: false }); }
    const accepted = await call({ ...valid, qq: '968007', expectedStateKey: GROUP, stateKey: 'shared' });
    assert.equal(accepted.status, 200); assert.equal(accepted.data.stateKey, GROUP);
    assert.equal(state('shared', '968007'), undefined, 'external stateKey cannot override add scope');
  });
  await check('visible reasons strip invisible format controls before state/event persistence', async () => {
    assert.equal((await add({ reason: '\u0000\u200B连续\u001b\u2060刷屏\u202E\u2066\u007f' })).status, 200);
    assert.equal(state().reason, '连续刷屏'); assert.equal(events().at(-1).reason, '连续刷屏');
  });
  await check('manual permanent works below ten but cannot unlock AI gate or forge actor/count', async () => {
    const beforeTimes = getIgnoreTimes(db, GROUP, USER);
    const result = await add({ duration: '永久', actorKind: 'bot', who: '柚子', times: 100, session_key: 'shared' });
    assert.equal(result.status, 200); assert.equal(state().until, FOREVER); assert.equal(state().times, beforeTimes); assert.equal(state().actor_kind, 'panel');
    assert.equal(state('shared'), undefined);
    const before = snapshot();
    assert.equal(markIgnore(db, GROUP, USER, '柚子', { duration: '永久', reason: '不能用面板绕门槛', silentLog: true }), null);
    assert.equal(markIgnore(db, GROUP, USER, '面板', { duration: '永久', reason: '伪造who也不绕门槛', silentLog: true }), null);
    assert.deepEqual(snapshot(), before);
    db.prepare('UPDATE ignore_state SET times=9 WHERE session_key=? AND qq=?').run(GROUP, USER);
    assert.equal(markIgnore(db, GROUP, USER, '柚子', { duration: '永久', reason: '仍差一次', silentLog: true }), null);
    assert.equal(markIgnore(db, GROUP, USER, '柚子', { duration: '5分钟', reason: '完成第十次', silentLog: true })?.times, 10);
    assert.equal(markIgnore(db, GROUP, USER, '柚子', { duration: '永久', reason: '达到门槛后自行选择', silentLog: true })?.until, FOREVER);
    assert.equal(state().actor_kind, 'bot'); assert.equal(state().reason, '达到门槛后自行选择');
  });
  await check('shared state resolves from real group and never masquerades as its source', async () => {
    const result = await add({ sessionKey: SHARED, qq: '968003', duration: '永久', reason: '共享作用域人工确认' });
    assert.equal(result.status, 200); assert.equal(result.data.sessionKey, SHARED); assert.equal(result.data.stateKey, 'shared');
    assert.match(result.data.scopeWarning, /所有开启记忆互通/); assert.equal(state('shared', '968003').times, 0);
    const event = events().at(-1); assert.equal(event.session_key, SHARED); assert.equal(event.state_key, 'shared');
    const row = (await call()).data.ignores.find((r: any) => r.qq === '968003');
    assert.equal(row.sessionKey, 'shared'); assert.equal(row.sessionName, '共享作用域（不是单一群）'); assert.match(row.scopeWarning, /不是群名/);
    assert.deepEqual([...row.scopeSessionKeys].sort(), [SHARED, SHARED2].sort());
    const beforeRelease = state('shared', '968003');
    const released = await release({ sessionKey: SHARED2, stateKey: 'shared', qq: '968003' }); assert.equal(released.status, 200);
    assert.equal(events().at(-1).session_key, SHARED2); assert.equal(events().at(-1).state_key, 'shared');
    assert.equal(state('shared', '968003').until, 0); assert.equal(state('shared', '968003').reason, beforeRelease.reason);
  });
  await check('legacy private and group buckets release precisely after sharing changes, leaving shared state intact', async () => {
    const qq = '968005';
    markIgnore(db, SHARED, qq, '柚子', { duration: '5分钟', reason: '旧独立群状态', silentLog: true });
    markIgnore(db, 'shared', qq, '柚子', { duration: '10分钟', reason: '另一共享状态', silentLog: true });
    markIgnore(db, PRIVATE, qq, '柚子', { duration: '5分钟', reason: '旧私聊状态', silentLog: true });
    const sharedBefore = state('shared', qq), privateBefore = state(PRIVATE, qq);
    const visible = (await call()).data.ignores.find((r: any) => r.qq === qq && r.sessionKey === SHARED);
    assert.deepEqual(visible.scopeSessionKeys, [SHARED], 'old standalone bucket still has exact selectable source');
    const groupRelease = await release({ sessionKey: SHARED, qq });
    assert.equal(groupRelease.status, 200); assert.equal(groupRelease.data.stateKey, SHARED);
    assert.equal(state(SHARED, qq).until, 0); assert.deepEqual(state('shared', qq), sharedBefore); assert.deepEqual(state(PRIVATE, qq), privateBefore);
    const privateRelease = await call({ sessionKey: PRIVATE, qq });
    assert.equal(privateRelease.status, 200); assert.equal(privateRelease.data.stateKey, PRIVATE);
    assert.equal(state(PRIVATE, qq).until, 0); assert.deepEqual(state('shared', qq), sharedBefore);
    assert.equal(events().at(-1).session_key, PRIVATE); assert.equal(events().at(-1).state_key, PRIVATE);
    assert.equal((await release({ sessionKey: SHARED, stateKey: 'shared', qq })).status, 200);
    assert.equal(state('shared', qq).until, 0); assert.equal(events().at(-1).session_key, SHARED);
  });
  await check('release remains compatible with omitted action, preserves state reason and count, records release reason', async () => {
    const previous = state();
    const result = await call({ sessionKey: GROUP, qq: USER }); assert.equal(result.status, 200); assert.equal(result.data.released, true);
    assert.equal(state().until, 0); assert.equal(state().reason, previous.reason); assert.equal(state().times, previous.times);
    assert.equal(events().at(-1).kind, 'unignore'); assert.equal(events().at(-1).reason, '控制台解除');
  });
  await check('relationship INSERT failure rolls back new/existing add and active release atomically', async () => {
    assert.equal((await add({ reason: '解除回滚前仍在生效' })).status, 200);
    assert(state().until > Date.now());
    db.exec("CREATE TRIGGER reject_event BEFORE INSERT ON relationship_events BEGIN SELECT RAISE(ABORT,'offline event failure'); END;");
    try {
      for (const run of [() => add(), () => add({ qq: '968004' }), () => release()]) {
        const before = snapshot(); const result = await run(); assert.equal(result.status, 500); assert.deepEqual(snapshot(), before);
      }
    } finally { db.exec('DROP TRIGGER reject_event'); }
  });
  await check('state write failure never commits a relationship event', async () => {
    db.exec("CREATE TRIGGER reject_state BEFORE INSERT ON ignore_state BEGIN SELECT RAISE(ABORT,'offline state failure'); END;");
    try {
      const before = snapshot(); assert.equal((await add()).status, 500); assert.deepEqual(snapshot(), before);
    } finally { db.exec('DROP TRIGGER reject_state'); }
    assert.equal((await add({ reason: '失败之后事务已释放' })).status, 200);
    db.exec("CREATE TRIGGER reject_release BEFORE UPDATE ON ignore_state BEGIN SELECT RAISE(ABORT,'offline release failure'); END;");
    try {
      const before = snapshot(); assert.equal((await release()).status, 500); assert.deepEqual(snapshot(), before);
    } finally { db.exec('DROP TRIGGER reject_release'); }
  });
  await check('all tests avoid production files/config saves, external network, and QQ calls', () => {
    assert.equal(clientCalls, 0); assert.equal(networkCalls, 0); assert.equal(saveCalls, 0);
    assert.deepEqual(db.prepare('SELECT * FROM favor_log').all(), []);
  });
  console.log(`PASS ${checks} ignore-panel groups; in-memory DB + loopback fixture only; no QQ/LLM or production configuration`);
} finally {
  await panel?.close(); globalThis.fetch = savedFetch; db.close();
}

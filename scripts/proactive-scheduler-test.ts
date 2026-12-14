// 纯离线：内存 SQLite + 假时钟 + 假模型/QQ替身，绝不读取真实配置或建立网络连接。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import type { Config } from '../src/core/types.ts';
import { migrate } from '../src/core/db.ts';
import { ensureSession, updateSession } from '../src/modules/session.ts';
import { ProactiveScheduler } from '../src/modules/proactive.ts';

function fixture(random = 0) {
  const db = new DatabaseSync(':memory:');
  migrate(db);
  const config = { bot: { globalAutoReply: true }, llm: { mock: false, apiKey: 'offline-placeholder' } } as Config;
  const status = { connected: true, selfId: '123', connectedAt: 1, reconnects: 0 };
  let now = 1_800_000_000_000;
  let busy = false;
  const calls: string[] = [];
  const guards: (() => boolean)[] = [];
  let implementation: (() => Promise<void>) | undefined;
  const deps = {
    config, db, client: { getStatus: () => status }, now: () => now, random: () => random,
    pipeline: {
      isSessionBusy: () => busy,
      proactive: async (key: string, guard?: () => boolean) => {
        assert.ok(guard); calls.push(key); guards.push(guard);
        await implementation?.();
      },
    },
  };
  const scheduler = new ProactiveScheduler(deps);
  function session(key = 'g:1', min = 1, max = 1, rounds = 2) {
    ensureSession(db, key, key.startsWith('p:') ? 'private' : 'group', key.slice(2), '', { atProb: 1, keywordProb: 1, randomProb: 0 });
    updateSession(db, key, { proactiveEnabled: true, proactiveMinMinutes: min, proactiveMaxMinutes: max, proactiveMaxRounds: rounds });
  }
  function incoming(key: string, synthetic = false) {
    db.prepare(`INSERT INTO messages(session_key,origin_session_key,role,content,sender_id,msg_id,chat_visible,created_at)
      VALUES(?,?,'user','offline',?,?,?,?)`).run('shared', key, synthetic ? null : '456', synthetic ? null : String(now), synthetic ? 0 : 1, now);
  }
  return { db, config, status, calls, guards, scheduler, deps, session, incoming,
    advance: (ms = 60_000) => { now += ms; }, busy: (value: boolean) => { busy = value; },
    implementation: (fn: () => Promise<void>) => { implementation = fn; } };
}

{
  const f = fixture(); f.session();
  await f.scheduler.tick(); assert.equal(f.calls.length, 0, '首次部署不补发');
  f.advance(59_999); await f.scheduler.tick(); assert.equal(f.calls.length, 0);
  f.advance(1); await f.scheduler.tick(); assert.equal(f.calls.length, 1, '到期尝试');
  f.advance(); await f.scheduler.tick(); assert.equal(f.calls.length, 2);
  f.advance(600_000); await f.scheduler.tick(); assert.equal(f.calls.length, 2, 'skip也计入次数上限');
  f.scheduler.stop();
  const restart = new ProactiveScheduler(f.deps); await restart.tick(); f.advance(600_000); await restart.tick();
  assert.equal(f.calls.length, 2, '重启不刷轮数');
  restart.noteIncoming('g:1'); await restart.tick(); f.advance(); await restart.tick(); assert.equal(f.calls.length, 3, '新用户消息重置轮数');
  restart.stop(); f.db.close();
}
{
  const f = fixture(0.5); f.session('g:1', 1, 3); await f.scheduler.tick();
  f.advance(119_999); await f.scheduler.tick(); assert.equal(f.calls.length, 0);
  f.advance(1); await f.scheduler.tick(); assert.equal(f.calls.length, 1, '随机min/max中间值');
  f.scheduler.stop(); f.db.close();
}
{
  const f = fixture(); f.session(); await f.scheduler.tick();
  f.busy(true); f.advance(); await f.scheduler.tick(); assert.equal(f.calls.length, 0);
  f.busy(false); f.advance(59_999); await f.scheduler.tick(); assert.equal(f.calls.length, 0, '忙碌后完整重等');
  f.advance(1); await f.scheduler.tick(); assert.equal(f.calls.length, 1);
  f.scheduler.stop(); f.db.close();
}
{
  const f = fixture(); f.session(); await f.scheduler.tick();
  f.status.connected = false; f.advance(); await f.scheduler.tick();
  f.status.connected = true; await f.scheduler.tick(); assert.equal(f.calls.length, 0);
  f.advance(); await f.scheduler.tick(); assert.equal(f.calls.length, 1, '重连后完整等待');
  f.config.bot.globalAutoReply = false; f.advance(); await f.scheduler.tick();
  f.config.bot.globalAutoReply = true; await f.scheduler.tick(); assert.equal(f.calls.length, 1);
  f.advance(); await f.scheduler.tick(); assert.equal(f.calls.length, 2, '全局恢复完整等待');
  f.scheduler.stop(); f.db.close();
}
{
  const f = fixture(); f.session(); f.config.llm.mock = true; await f.scheduler.tick(); f.advance(); await f.scheduler.tick();
  assert.equal(f.calls.length, 0, 'mock关闭主动调用');
  f.config.llm.mock = false; f.config.llm.apiKey = ''; await f.scheduler.tick(); f.advance(); await f.scheduler.tick();
  assert.equal(f.calls.length, 0, '无Key不调用');
  f.config.llm.apiKey = 'offline'; f.status.selfId = ''; await f.scheduler.tick(); f.advance(); await f.scheduler.tick();
  assert.equal(f.calls.length, 0, '身份未知不调用');
  f.status.selfId = '123'; await f.scheduler.tick(); f.advance(); await f.scheduler.tick(); assert.equal(f.calls.length, 1);
  updateSession(f.db, 'g:1', { enabled: false }); f.advance(); await f.scheduler.tick(); assert.equal(f.calls.length, 1);
  updateSession(f.db, 'g:1', { enabled: true, proactiveEnabled: false }); f.advance(); await f.scheduler.tick(); assert.equal(f.calls.length, 1);
  f.scheduler.stop(); f.db.close();
}
{
  const f = fixture(); f.session('g:1'); f.session('g:2');
  updateSession(f.db, 'g:1', { memoryShared: true }); updateSession(f.db, 'g:2', { memoryShared: true });
  await f.scheduler.tick(); f.advance(30_000); f.incoming('g:1'); await f.scheduler.tick();
  f.advance(30_000); await f.scheduler.tick(); assert.deepEqual(f.calls, ['g:2'], '共享桶活动按origin独立');
  f.advance(30_000); await f.scheduler.tick(); assert.deepEqual(f.calls, ['g:2', 'g:1']);
  f.incoming('g:1', true); await f.scheduler.tick(); f.advance(); await f.scheduler.tick();
  f.advance(600_000); await f.scheduler.tick(); assert.equal(f.calls.filter(k => k === 'g:1').length, 2, '虚拟user不重置轮数');
  f.scheduler.stop(); f.db.close();
}
{
  const f = fixture(); f.session(); await f.scheduler.tick();
  let finish!: () => void;
  f.implementation(() => new Promise<void>(resolve => { finish = resolve; }));
  f.advance(); const pending = f.scheduler.tick();
  await f.scheduler.tick(); assert.equal(f.calls.length, 1, '并发tick不重入');
  assert.equal(f.guards[0](), true);
  f.scheduler.noteIncoming('g:1'); assert.equal(f.guards[0](), false, '模型期间新用户消息立即使交付失效');
  finish(); await pending;
  f.implementation(async () => { throw new Error('offline failure'); });
  f.advance(); await f.scheduler.tick(); f.advance(); await f.scheduler.tick();
  f.advance(600_000); await f.scheduler.tick(); assert.equal(f.calls.length, 3, '失败也计额，不无限重试');
  assert.equal(f.guards.at(-1)!(), true);
  f.scheduler.stop(); assert.equal(f.guards.at(-1)!(), false, 'shutdown立即取消交付'); f.db.close();
}
{
  const f = fixture(); f.session(); await f.scheduler.tick(); f.advance(); await f.scheduler.tick();
  const guard = f.guards[0]; assert.equal(guard(), true);
  f.config.bot.globalAutoReply = false; assert.equal(guard(), false, 'guard实时全局开关'); f.config.bot.globalAutoReply = true;
  updateSession(f.db, 'g:1', { proactiveEnabled: false }); assert.equal(guard(), false, 'guard实时会话开关');
  f.scheduler.stop(); f.db.close();
}
{
  const f = fixture(); f.session(); await f.scheduler.tick(); f.advance(); await f.scheduler.tick();
  const guard = f.guards[0];
  f.status.reconnects++; f.status.connectedAt++; // 两次tick之间完成重连，当前仍connected。
  assert.equal(guard(), false, '连接代际变化使旧交付失效');
  await f.scheduler.tick(); assert.equal(f.calls.length, 1);
  f.advance(59_999); await f.scheduler.tick(); assert.equal(f.calls.length, 1);
  f.advance(1); await f.scheduler.tick(); assert.equal(f.calls.length, 2);
  f.scheduler.stop(); f.db.close();
}
console.log('proactive scheduler offline tests passed');

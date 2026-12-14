// 主动任务只记录时间/轮数，不记录聊天内容；调度与实际交付分别做失效检查。
import type { DB } from '../core/db.ts';
import type { Config, Session } from '../core/types.ts';
import { makeLogger } from '../core/logger.ts';
import { getSession, listSessions } from './session.ts';

const log = makeLogger('proactive');
const PREFIX = 'proactive_scheduler_v1:';
const MINUTE = 60_000;
interface State {
  version: 1;
  nextAt: number;
  rounds: number;
  lastIncomingId: number;
  lastActivityAt: number;
  revision: number;
  signature: string;
  eligible: boolean;
}
export interface ProactiveSchedulerDeps {
  config: Config;
  db: DB;
  client: { getStatus(): { connected: boolean; selfId: string; connectedAt?: number | null; reconnects?: number } };
  pipeline: {
    isSessionBusy(key: string): boolean;
    proactive(key: string, guard?: () => boolean): Promise<void>;
  };
  now?: () => number;
  random?: () => number;
  tickMs?: number;
}

export class ProactiveScheduler {
  private deps: ProactiveSchedulerDeps;
  private states = new Map<string, State>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking = false;
  private stopped = false;
  private ready: boolean | undefined;
  private connection: string | undefined;
  private epoch = 0;
  private pending = new Set<string>();
  private now: () => number;
  private random: () => number;

  constructor(deps: ProactiveSchedulerDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.ready = undefined;
    this.connection = undefined;
    this.epoch++;
    this.timer = setInterval(() => { void this.tick().catch(() => log.warn('主动调度检查失败（详情已隐藏）')); }, Math.max(1000, this.deps.tickMs ?? 15_000));
    this.timer.unref?.();
    void this.tick().catch(() => log.warn('主动调度初始化失败（详情已隐藏）'));
  }

  stop(): void {
    this.stopped = true;
    this.epoch++;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** normalize 后、任何异步操作之前调用；不需要读取正文，也不依赖消息是否入库。 */
  noteIncoming(key: string): void {
    const session = getSession(this.deps.db, key);
    if (!session) return; // 首次会话稍后建档，首次 tick 自完整间隔开始。
    const state = this.stateFor(session);
    state.rounds = 0;
    state.lastActivityAt = this.now();
    state.lastIncomingId = this.latestIncoming(key);
    state.revision++;
    state.nextAt = this.now() + this.delay(session);
    this.save(key, state);
  }

  async tick(): Promise<void> {
    if (this.stopped || this.ticking) return;
    this.ticking = true;
    try {
      const ready = this.isReady();
      const connection = this.connectionSignature();
      const transition = this.ready !== ready || this.connection !== connection;
      if (transition) { this.ready = ready; this.connection = connection; this.epoch++; }
      const sessions = listSessions(this.deps.db);
      const keys = new Set(sessions.map(s => s.key));
      for (const key of this.states.keys()) {
        if (!keys.has(key)) {
          this.states.delete(key);
          this.deps.db.prepare('DELETE FROM meta WHERE key=?').run(PREFIX + key);
        }
      }
      const tasks: Promise<void>[] = [];
      for (const session of sessions) {
        const state = this.stateFor(session);
        const eligible = ready && session.enabled && session.proactiveEnabled;
        const incoming = this.latestIncoming(session.key);
        const changed = incoming > state.lastIncomingId;
        const signature = this.signature(session);
        if (transition || eligible !== state.eligible || signature !== state.signature || changed) {
          state.eligible = eligible;
          state.signature = signature;
          if (changed) { state.lastIncomingId = incoming; state.rounds = 0; state.lastActivityAt = this.now(); }
          state.nextAt = this.now() + this.delay(session);
          state.revision++;
          this.save(session.key, state);
          continue; // 恢复连接/启用时绝不补发旧积压。
        }
        if (!eligible || state.rounds >= this.maxRounds(session) || this.now() < state.nextAt || this.pending.has(session.key)) continue;
        if (this.deps.pipeline.isSessionBusy(session.key)) {
          state.nextAt = this.now() + this.delay(session);
          this.save(session.key, state);
          continue;
        }
        // 先持久化占额，失败/跳过/进程退出均不能无限重试或重启刷轮。
        state.rounds++;
        state.nextAt = this.now() + this.delay(session);
        this.save(session.key, state);
        const revision = state.revision, epoch = this.epoch;
        const guard = (): boolean => {
          const current = getSession(this.deps.db, session.key);
          return !this.stopped && this.epoch === epoch && this.isReady() && this.connectionSignature() === connection
            && this.states.get(session.key) === state && state.revision === revision
            && !!current?.enabled && current.proactiveEnabled
            && this.signature(current) === signature
            && this.latestIncoming(session.key) <= state.lastIncomingId;
        };
        this.pending.add(session.key);
        tasks.push((async () => {
          try { if (guard()) await this.deps.pipeline.proactive(session.key, guard); }
          catch { log.warn('主动任务失败，已计入本轮次数（详情已隐藏）'); }
          finally {
            this.pending.delete(session.key);
            if (!this.stopped && state.revision === revision && this.states.get(session.key) === state) {
              state.nextAt = this.now() + this.delay(session);
              this.save(session.key, state);
            }
          }
        })());
      }
      await Promise.all(tasks);
    } finally { this.ticking = false; }
  }

  private isReady(): boolean {
    const { config, client } = this.deps;
    const status = client.getStatus();
    return config.bot.globalAutoReply && !config.llm.mock && !!config.llm.apiKey.trim()
      && status.connected && /^\d{1,15}$/.test(status.selfId);
  }

  private connectionSignature(): string {
    const status = this.deps.client.getStatus();
    return JSON.stringify([status.connected, status.selfId, status.connectedAt ?? null, status.reconnects ?? 0]);
  }

  private latestIncoming(key: string): number {
    // origin 保证共享记忆下 A 群消息不会重置 B 群；synthetic user 永不算用户活动。
    const row = this.deps.db.prepare(`SELECT MAX(id) AS id FROM messages WHERE origin_session_key=?
      AND role='user' AND chat_visible=1 AND COALESCE(sender_id,'')<>'' AND COALESCE(msg_id,'')<>''`).get(key) as { id: number | null };
    return Number(row.id ?? 0);
  }

  private signature(session: Session): string {
    return JSON.stringify([session.createdAt, session.enabled, session.proactiveEnabled,
      session.proactiveMinMinutes, session.proactiveMaxMinutes, session.proactiveMaxRounds]);
  }

  private maxRounds(session: Session): number {
    const n = Number(session.proactiveMaxRounds);
    return Number.isFinite(n) ? Math.max(1, Math.min(10, Math.floor(n))) : 2;
  }

  private delay(session: Session): number {
    const bound = (n: number, fallback: number) => Number.isFinite(n) ? Math.max(1, Math.min(1440, n)) : fallback;
    const a = bound(session.proactiveMinMinutes, 30), b = bound(session.proactiveMaxMinutes, 90);
    const r = this.random();
    const unit = Number.isFinite(r) ? Math.max(0, Math.min(1, r)) : 0.5;
    return (Math.min(a, b) + unit * Math.abs(a - b)) * MINUTE;
  }

  private stateFor(session: Session): State {
    const cached = this.states.get(session.key);
    if (cached) return cached;
    let saved: Partial<State> = {};
    try {
      const row = this.deps.db.prepare('SELECT value FROM meta WHERE key=?').get(PREFIX + session.key) as { value: string } | undefined;
      if (row) {
        const parsed: unknown = JSON.parse(row.value);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) saved = parsed as Partial<State>;
      }
    } catch { /* 元数据损坏只重建调度状态，不碰用户配置/聊天。 */ }
    const valid = saved.version === 1 && saved.signature === this.signature(session)
      && Number.isSafeInteger(saved.rounds) && saved.rounds! >= 0 && Number.isSafeInteger(saved.lastIncomingId)
      && saved.lastIncomingId! >= 0 && Number.isFinite(saved.nextAt) && Number.isFinite(saved.lastActivityAt);
    const state: State = {
      version: 1, nextAt: this.now() + this.delay(session), rounds: valid ? Math.min(10, saved.rounds!) : 0,
      lastIncomingId: valid ? saved.lastIncomingId! : this.latestIncoming(session.key),
      lastActivityAt: valid ? saved.lastActivityAt! : this.now(),
      revision: 0, signature: this.signature(session), eligible: false,
    };
    this.states.set(session.key, state);
    this.save(session.key, state);
    return state;
  }

  private save(key: string, state: State): void {
    this.deps.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(PREFIX + key, JSON.stringify(state));
  }
}

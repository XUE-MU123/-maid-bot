// 持久化任务调度：先 atomic claim，再生成/发送；未知交付不重试，固定锚点不积压。
import { randomUUID } from 'node:crypto';
import type { DB } from '../core/db.ts';
import { makeLogger } from '../core/logger.ts';
import { appendMessage } from './memory.ts';

const log = makeLogger('reminders');
const DAY = 86_400_000;
const UTC8 = 8 * 3_600_000;
const GRACE = 60_000;
const MAX_ACTIVE = 200;
export type ReminderStatus = 'active' | 'paused' | 'completed' | 'cancelled' | 'missed' | 'failed' | 'uncertain';
export type ReminderKind = 'once' | 'daily' | 'weekly' | 'interval';
export type ReminderMode = 'text' | 'ai';
export interface ReminderInput {
  sessionKey: string;
  content: string;
  kind: ReminderKind;
  mode?: ReminderMode;
  intervalSeconds?: number;
  maxRuns?: number;
  endAt?: string;
  durationDays?: number;
  /** 仅执行授权来源；不改变不可伪造的 creator。 */
  executionOwnerQq?: string;
  /** 无时区后缀的北京时间 YYYY-MM-DDTHH:mm[:ss]。 */
  runAt?: string;
  time?: string;
  /** ISO 星期：周一=1，周日=7。 */
  weekdays?: number[];
}
export type TaskInput = ReminderInput;
export interface ReminderTask {
  id: string;
  sessionKey: string;
  sessionName: string;
  type: 'group' | 'private';
  targetId: string;
  content: string;
  kind: ReminderKind;
  mode: ReminderMode;
  intervalSeconds: number | null;
  anchorAt: number | null;
  maxRuns: number | null;
  endAt: number | null;
  runCount: number;
  ownerQq: string;
  runAt: string | null;
  time: string | null;
  weekdays: number[];
  status: ReminderStatus;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastResult: string;
  creatorKind: 'panel' | 'chat';
  creatorQq: string;
  createdAt: number;
  updatedAt: number;
  revision: number;
}
export interface ReminderRun {
  id: string;
  taskId: string;
  scheduledAt: number;
  startedAt: number;
  finishedAt: number | null;
  status: 'sent' | 'missed' | 'failed' | 'uncertain' | 'sending';
  messageId: string;
  reason: string;
  resultText: string;
  messageIds: string[];
  phase: 'executing' | 'sending' | 'finished';
}
export class ReminderError extends Error {
  readonly code: string;
  readonly statusCode: number;
  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'ReminderError';
    this.code = code;
    this.statusCode = statusCode;
  }
}
export interface ReminderClient {
  getStatus(): { connected: boolean; selfId: string };
  /** 必须用 text segment，严格确认 status=ok、retcode=0、非零安全整数 message_id。
   * 仅明确未交付的异常标 delivery='failed'；其它异常默认 uncertain。
   */
  sendReminder(type: 'group' | 'private', targetId: string, text: string): Promise<string>;
  sendTaskResult?(type: 'group' | 'private', targetId: string, result: { text: string; images?: string[] }): Promise<string>;
}
export interface ReminderAiResult { text: string; images?: string[]; historyText?: string }
export interface ReminderExecution { runId: string; scheduledAt: number; now: number; guard: () => boolean }
export type ReminderExecutor = (task: ReminderTask, execution: ReminderExecution) => Promise<ReminderAiResult>;
export interface ReminderServiceDeps {
  config: { bot: { globalAutoReply: boolean } };
  db: DB;
  client: ReminderClient;
  now?: () => number;
  executeAi?: ReminderExecutor;
  /** 必须同步、实时检查 AI 所有者权限；guard 每次调用均重新检查。 */
  guardAi?: (task: ReminderTask) => boolean;
}
type Row = Record<string, unknown>;
type SessionRow = { key: string; name: string; type: 'group' | 'private'; target_id: string; enabled: number; memory_shared?: number };
type Schedule = Pick<ReminderTask, 'kind' | 'runAt' | 'time' | 'weekdays' | 'nextRunAt' | 'intervalSeconds' | 'anchorAt'>;
const fail = (message: string): never => { throw new ReminderError('validation', message); };

/** 只用 UTC 分量并回读逐字段验证，拒绝 JS 的 2月30日/24点自动进位。 */
function parseRunAt(value: unknown): { text: string; at: number } {
  if (typeof value !== 'string') return fail('单次提醒需要北京时间 runAt');
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!m) return fail('runAt 格式必须是北京时间 YYYY-MM-DDTHH:mm[:ss]');
  const [y, mo, d, h, mi, s] = m.slice(1).map((v) => Number(v ?? 0));
  if (y! < 1970 || y! > 9999 || mo! < 1 || mo! > 12 || d! < 1 || d! > 31 || h! > 23 || mi! > 59 || s! > 59) return fail('无效的北京时间日期');
  const local = new Date(Date.UTC(y!, mo! - 1, d!, h!, mi!, s!));
  if (local.getUTCFullYear() !== y || local.getUTCMonth() !== mo! - 1 || local.getUTCDate() !== d
    || local.getUTCHours() !== h || local.getUTCMinutes() !== mi || local.getUTCSeconds() !== s) return fail('无效的北京时间日期');
  return { text: `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] ?? '00'}`, at: local.getTime() - UTC8 };
}
function parseTime(value: unknown): string {
  if (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(value)) return fail('time 格式必须是 HH:mm[:ss]');
  return value.length === 5 ? `${value}:00` : value;
}
function nextRecurring(schedule: Pick<ReminderTask, 'kind' | 'time' | 'weekdays'> & Partial<Pick<ReminderTask, 'intervalSeconds' | 'anchorAt'>>, after: number): number {
  if (schedule.kind === 'interval') {
    const step = schedule.intervalSeconds! * 1000, anchor = schedule.anchorAt!;
    return anchor + Math.max(1, Math.floor((after - anchor) / step) + 1) * step;
  }
  const [h, m, s] = schedule.time!.split(':').map(Number);
  const local = new Date(after + UTC8);
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - UTC8;
  for (let day = 0; day <= 7; day++) {
    const at = midnight + day * DAY + h! * 3_600_000 + m! * 60_000 + s! * 1000;
    const weekday = new Date(at + UTC8).getUTCDay() || 7;
    if (at > after && (schedule.kind === 'daily' || schedule.weekdays.includes(weekday))) return at;
  }
  throw new ReminderError('validation', '无效循环日期');
}
function scheduleInput(input: ReminderInput, now: number): Schedule {
  if (input.kind === 'interval') {
    if (!Number.isSafeInteger(input.intervalSeconds) || input.intervalSeconds! < 60 || input.intervalSeconds! > 366 * 86400) return fail('intervalSeconds 必须为 60 至 31622400 的安全整数');
    if (input.runAt !== undefined || input.time !== undefined || input.weekdays !== undefined) return fail('固定间隔不能同时设置日期、时间或星期');
    return { kind: 'interval', runAt: null, time: null, weekdays: [], intervalSeconds: input.intervalSeconds!, anchorAt: now, nextRunAt: now + input.intervalSeconds! * 1000 };
  }
  if (input.intervalSeconds !== undefined) return fail('非固定间隔任务不能设置 intervalSeconds');
  if (input.kind === 'once') {
    if (input.time !== undefined || input.weekdays !== undefined) return fail('单次提醒不能同时设置循环时间');
    const parsed = parseRunAt(input.runAt);
    if (parsed.at <= now) return fail('单次提醒时间必须在未来');
    return { kind: 'once', runAt: parsed.text, time: null, weekdays: [], nextRunAt: parsed.at, intervalSeconds: null, anchorAt: null };
  }
  if (input.kind !== 'daily' && input.kind !== 'weekly') return fail('不支持的提醒类型');
  if (input.runAt !== undefined) return fail('循环提醒不能同时设置 runAt');
  const time = parseTime(input.time);
  let weekdays: number[] = [];
  if (input.kind === 'weekly') {
    if (!Array.isArray(input.weekdays) || !input.weekdays.length || input.weekdays.length > 7
      || input.weekdays.some((v) => !Number.isInteger(v) || v < 1 || v > 7)
      || new Set(input.weekdays).size !== input.weekdays.length) return fail('每周提醒需选择不重复的星期 1-7');
    weekdays = [...input.weekdays].sort((a, b) => a - b);
  } else if (input.weekdays !== undefined) return fail('每天提醒不能同时设置星期');
  const schedule = { kind: input.kind, runAt: null, time, weekdays };
  return { ...schedule, nextRunAt: nextRecurring(schedule, now), intervalSeconds: null, anchorAt: null };
}
function taskRow(row: Row): ReminderTask {
  return {
    id: String(row.id), sessionKey: String(row.session_key), sessionName: String(row.session_name),
    type: row.type as ReminderTask['type'], targetId: String(row.target_id), content: String(row.content),
    kind: (row.schedule_kind ?? row.kind) as ReminderKind, mode: (row.mode ?? 'text') as ReminderMode,
    intervalSeconds: row.interval_seconds == null ? null : Number(row.interval_seconds), anchorAt: row.anchor_at == null ? null : Number(row.anchor_at),
    maxRuns: row.max_runs == null ? null : Number(row.max_runs), endAt: row.end_at == null ? null : Number(row.end_at),
    runCount: Number(row.run_count ?? 0), ownerQq: String(row.owner_qq ?? row.creator_qq ?? ''), runAt: row.run_at == null ? null : String(row.run_at), time: row.time == null ? null : String(row.time),
    weekdays: JSON.parse(String(row.weekdays)), status: row.status as ReminderStatus,
    nextRunAt: row.next_run_at == null ? null : Number(row.next_run_at), lastRunAt: row.last_run_at == null ? null : Number(row.last_run_at),
    lastResult: String(row.last_result), creatorKind: row.creator_kind as ReminderTask['creatorKind'], creatorQq: String(row.creator_qq),
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at), revision: Number(row.revision),
  };
}
function runRow(row: Row): ReminderRun {
  return { id: String(row.id), taskId: String(row.task_id), scheduledAt: Number(row.scheduled_at), startedAt: Number(row.started_at),
    finishedAt: row.finished_at == null ? null : Number(row.finished_at), status: row.status as ReminderRun['status'],
    messageId: String(row.message_id), reason: String(row.reason), resultText: String(row.result_text ?? ''),
    messageIds: JSON.parse(String(row.message_ids ?? '[]')), phase: (row.phase ?? 'sending') as ReminderRun['phase'] };
}
function safeMessageId(value: unknown): value is string {
  return typeof value === 'string' && /^-?[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
}

export class ReminderService {
  private readonly deps: ReminderServiceDeps;
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;
  private epoch = 0;
  private ticking: number | null = null;
  private readonly inFlight = new Map<string, number>();
  private executor: ReminderExecutor | undefined;

  constructor(deps: ReminderServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.executor = deps.executeAi;
    this.ensureTables();
    this.recover();
  }

  setExecutor(executor: ReminderExecutor): void { this.executor = executor; }

  private ensureTables(): void {
    this.deps.db.exec(`
      CREATE TABLE IF NOT EXISTS reminder_tasks (
        id TEXT PRIMARY KEY, session_key TEXT NOT NULL, session_name TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('group','private')), target_id TEXT NOT NULL,
        content TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('once','daily','weekly')),
        run_at TEXT, time TEXT, weekdays TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL CHECK(status IN ('active','paused','completed','cancelled','missed','failed','uncertain')),
        next_run_at INTEGER, last_run_at INTEGER, last_result TEXT NOT NULL DEFAULT '',
        creator_kind TEXT NOT NULL, creator_qq TEXT NOT NULL DEFAULT '', request_key TEXT UNIQUE,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS reminder_tasks_due ON reminder_tasks(status,next_run_at);
      CREATE TABLE IF NOT EXISTS reminder_runs (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES reminder_tasks(id),
        scheduled_at INTEGER NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER,
        status TEXT NOT NULL CHECK(status IN ('sent','missed','failed','uncertain','sending')),
        message_id TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '', task_revision INTEGER NOT NULL,
        session_key TEXT NOT NULL, type TEXT NOT NULL, target_id TEXT NOT NULL, content TEXT NOT NULL, self_id TEXT NOT NULL DEFAULT '',
        UNIQUE(task_id,scheduled_at)
      );
      CREATE INDEX IF NOT EXISTS reminder_runs_task ON reminder_runs(task_id,scheduled_at);
    `);
    // 仅加列：保留旧 CHECK、所有旧行与其它模块的表，旧行 schedule_kind=NULL 回退 kind。
    this.atomic(() => {
      for (const [table, columns] of Object.entries({
        reminder_tasks: ["schedule_kind TEXT", "mode TEXT NOT NULL DEFAULT 'text'", 'interval_seconds INTEGER', 'anchor_at INTEGER',
          'max_runs INTEGER', 'end_at INTEGER', 'run_count INTEGER NOT NULL DEFAULT 0', 'owner_qq TEXT'],
        reminder_runs: ["phase TEXT NOT NULL DEFAULT 'sending'", "result_text TEXT NOT NULL DEFAULT ''", "message_ids TEXT NOT NULL DEFAULT '[]'"],
      })) {
        const present = new Set((this.deps.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
        for (const ddl of columns) {
          const column = ddl.split(' ')[0]!;
          if (present.has(column)) continue;
          this.deps.db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
          // 只在首次新增列时补齐可证明的旧执行事实；以后绝不重算累计次数或覆盖新结果。
          if (table === 'reminder_tasks' && column === 'run_count') {
            this.deps.db.exec(`UPDATE reminder_tasks SET run_count=(SELECT COUNT(*) FROM reminder_runs
              WHERE task_id=reminder_tasks.id AND status IN ('sent','failed','uncertain','sending'))`);
          } else if (table === 'reminder_runs' && column === 'phase') {
            this.deps.db.exec("UPDATE reminder_runs SET phase='finished' WHERE status<>'sending'");
          } else if (table === 'reminder_runs' && column === 'result_text') {
            this.deps.db.exec("UPDATE reminder_runs SET result_text=content WHERE status='sent'");
          }
        }
      }
    });
  }

  private atomic<T>(fn: () => T): T {
    const { db } = this.deps;
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  private session(key: string): SessionRow | null {
    return (this.deps.db.prepare('SELECT * FROM sessions WHERE key=?').get(key) as SessionRow | undefined) ?? null;
  }
  private validate(input: ReminderInput, now = this.now()): { session: SessionRow; content: string; schedule: Schedule } {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return fail('提醒输入必须是对象');
    const allowed = new Set(['sessionKey', 'content', 'kind', 'runAt', 'time', 'weekdays', 'mode', 'intervalSeconds', 'maxRuns', 'endAt', 'durationDays', 'executionOwnerQq']);
    if (Object.keys(input).some((key) => !allowed.has(key))) return fail('提醒输入包含未知字段');
    if (typeof input.sessionKey !== 'string' || !input.sessionKey) return fail('请选择会话');
    const session = this.session(input.sessionKey);
    if (!session || !['group', 'private'].includes(session.type) || !/^[1-9]\d{0,14}$/.test(session.target_id)
      || !Number.isSafeInteger(Number(session.target_id))) return fail('提醒会话不存在或目标无效');
    if (typeof input.content !== 'string' || !input.content.trim() || Array.from(input.content).length > 2000 || input.content.includes('\0')) return fail('提醒内容必须为 1-2000 字');
    if (input.mode !== undefined && input.mode !== 'text' && input.mode !== 'ai') return fail('mode 必须是 text 或 ai');
    if (input.maxRuns !== undefined && (!Number.isSafeInteger(input.maxRuns) || input.maxRuns < 1 || input.maxRuns > 1_000_000)) return fail('maxRuns 必须是 1 至 1000000 的安全整数');
    if (input.endAt !== undefined && input.durationDays !== undefined) return fail('endAt 与 durationDays 只能设置一个');
    if (input.durationDays !== undefined && (!Number.isSafeInteger(input.durationDays) || input.durationDays < 1 || input.durationDays > 3660
      || !Number.isSafeInteger(now + input.durationDays * DAY))) return fail('durationDays 必须为 1 至 3660 的正安全整数');
    const endAt = this.inputEndAt(input, now);
    if (endAt !== null && endAt <= now) return fail('结束时间必须在未来');
    if (input.executionOwnerQq !== undefined && (typeof input.executionOwnerQq !== 'string' || !/^[1-9]\d{0,14}$/.test(input.executionOwnerQq))) return fail('执行所有者 QQ 无效');
    return { session, content: input.content, schedule: scheduleInput(input, now) };
  }
  private inputEndAt(input: ReminderInput, now = this.now()): number | null {
    return input.endAt !== undefined ? parseRunAt(input.endAt).at : input.durationDays !== undefined ? now + input.durationDays * DAY : null;
  }
  private capacity(exclude?: string): void {
    // 暂停也占配额，防止创建无限暂停任务后批量恢复。
    const count = this.deps.db.prepare("SELECT COUNT(*) AS n FROM reminder_tasks WHERE status IN ('active','paused') AND id<>?").get(exclude ?? '') as { n: number };
    if (count.n >= MAX_ACTIVE) throw new ReminderError('limit', '最多保留 200 个活跃或暂停提醒', 409);
  }
  private required(id: string, expectedRevision?: number): ReminderTask {
    const task = this.get(id);
    if (!task) throw new ReminderError('not_found', '提醒不存在', 404);
    if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision !== task.revision)) {
      throw new ReminderError('revision_conflict', '提醒已被修改，请刷新后重试', 409);
    }
    return task;
  }
  private mutable(task: ReminderTask): void {
    if (task.status !== 'active' && task.status !== 'paused') throw new ReminderError('invalid_state', '已结束或结果未知的提醒不能编辑或恢复', 409);
  }

  create(input: ReminderInput, actor: { kind: 'panel' | 'chat'; qq?: string; messageId?: string }): ReminderTask {
    return this.atomic(() => {
      if (!actor || !['panel', 'chat'].includes(actor.kind)) return fail('无效的提醒创建来源');
      let requestKey: string | null = null;
      if (actor.kind === 'chat') {
        if (typeof actor.qq !== 'string' || !/^[1-9]\d{0,14}$/.test(actor.qq)
          || typeof actor.messageId !== 'string' || !actor.messageId || actor.messageId.length > 128 || /[\u0000-\u001f]/.test(actor.messageId)
          || typeof input?.sessionKey !== 'string') return fail('聊天创建提醒必须携带真实 QQ 和入站消息 ID');
        requestKey = JSON.stringify([input.sessionKey, actor.qq, actor.messageId]);
        const prior = this.deps.db.prepare('SELECT * FROM reminder_tasks WHERE request_key=?').get(requestKey) as Row | undefined;
        if (prior) return taskRow(prior); // 同一入站消息不能因模型多轮/重试而创建第二项。
      }
      const now = this.now();
      const { session, content, schedule } = this.validate(input, now);
      if (actor.kind === 'chat' && input.executionOwnerQq !== undefined && input.executionOwnerQq !== actor.qq) return fail('聊天任务执行所有者必须是真实创建者');
      if (input.mode === 'ai' && !(input.executionOwnerQq ?? actor.qq)) return fail('AI 任务需要执行所有者');
      this.capacity();
      const id = randomUUID();
      this.deps.db.prepare(`INSERT INTO reminder_tasks
        (id,session_key,session_name,type,target_id,content,kind,run_at,time,weekdays,status,next_run_at,creator_kind,creator_qq,request_key,created_at,updated_at,revision,
         schedule_kind,mode,interval_seconds,anchor_at,max_runs,end_at,owner_qq)
        VALUES (?,?,?,?,?,?,?,?,?,?,'active',?,?,?,?,?,?,1,?,?,?,?,?,?,?)`).run(id, session.key, session.name, session.type, session.target_id,
        content, schedule.kind === 'interval' ? 'once' : schedule.kind, schedule.runAt, schedule.time, JSON.stringify(schedule.weekdays), schedule.nextRunAt,
        actor.kind, actor.qq ?? '', requestKey, now, now, schedule.kind, input.mode ?? 'text', schedule.intervalSeconds, schedule.anchorAt,
        input.maxRuns ?? null, this.inputEndAt(input, now), input.executionOwnerQq ?? actor.qq ?? '');
      return this.required(id);
    });
  }

  list(options: { status?: ReminderStatus; sessionKey?: string; query?: string; page?: number; pageSize?: number } = {}): { tasks: ReminderTask[]; total: number; page: number; pageSize: number } {
    if (!options || typeof options !== 'object' || Array.isArray(options)) return fail('列表参数必须是对象');
    if (options.query !== undefined && typeof options.query !== 'string') return fail('搜索关键词必须是字符串');
    if (options.sessionKey !== undefined && typeof options.sessionKey !== 'string') return fail('会话筛选必须是字符串');
    if (options.status !== undefined && !['active', 'paused', 'completed', 'cancelled', 'missed', 'failed', 'uncertain'].includes(options.status)) return fail('无效的提醒状态筛选');
    const page = Number.isSafeInteger(options.page) && options.page! > 0 ? options.page! : 1;
    const pageSize = Number.isSafeInteger(options.pageSize) && options.pageSize! > 0 ? Math.min(200, options.pageSize!) : 20;
    const where: string[] = [], params: (string | number)[] = [];
    if (options.status) { where.push('status=?'); params.push(options.status); }
    if (options.sessionKey) { where.push('session_key=?'); params.push(options.sessionKey); }
    if (options.query) {
      where.push("(content LIKE ? ESCAPE '\\' OR session_name LIKE ? ESCAPE '\\' OR target_id LIKE ? ESCAPE '\\' OR creator_qq LIKE ? ESCAPE '\\' OR creator_kind LIKE ? ESCAPE '\\')");
      const q = `%${options.query.replace(/[\\%_]/g, '\\$&')}%`;
      params.push(q, q, q, q, q);
    }
    const clause = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const total = Number((this.deps.db.prepare('SELECT COUNT(*) AS n FROM reminder_tasks' + clause).get(...params) as { n: number }).n);
    const rows = this.deps.db.prepare('SELECT * FROM reminder_tasks' + clause + ' ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?')
      .all(...params, pageSize, (page - 1) * pageSize) as Row[];
    return { tasks: rows.map(taskRow), total, page, pageSize };
  }
  get(id: string): ReminderTask | null {
    const row = this.deps.db.prepare('SELECT * FROM reminder_tasks WHERE id=?').get(id) as Row | undefined;
    return row ? taskRow(row) : null;
  }
  runs(id: string): ReminderRun[] {
    this.required(id);
    return (this.deps.db.prepare('SELECT * FROM reminder_runs WHERE task_id=? ORDER BY scheduled_at DESC,id DESC').all(id) as Row[]).map(runRow);
  }

  update(id: string, input: ReminderInput, expectedRevision: number): ReminderTask {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision <= 0) return fail('必须提供正整数 expectedRevision');
    return this.atomic(() => {
      const task = this.required(id, expectedRevision);
      this.mutable(task);
      const now = this.now();
      const { session, content, schedule } = this.validate(input, now);
      if (input.mode === 'ai' && !(input.executionOwnerQq ?? task.ownerQq)) return fail('AI 任务需要执行所有者');
      if (this.deps.db.prepare('SELECT 1 FROM reminder_runs WHERE task_id=? AND scheduled_at=?').get(id, schedule.nextRunAt!)) {
        throw new ReminderError('schedule_conflict', '这个计划时间已经执行或领取过，请选择新的时间', 409);
      }
      this.deps.db.prepare(`UPDATE reminder_tasks SET session_key=?,session_name=?,type=?,target_id=?,content=?,kind=?,run_at=?,time=?,weekdays=?,
        next_run_at=?,last_result=?,updated_at=?,revision=revision+1,schedule_kind=?,mode=?,interval_seconds=?,anchor_at=?,max_runs=?,end_at=?,owner_qq=? WHERE id=? AND revision=?`).run(
        session.key, session.name, session.type, session.target_id, content, schedule.kind === 'interval' ? 'once' : schedule.kind, schedule.runAt, schedule.time, JSON.stringify(schedule.weekdays),
        schedule.nextRunAt, '提醒已编辑；已在途的发送无法撤销', now, schedule.kind, input.mode ?? 'text', schedule.intervalSeconds, schedule.anchorAt,
        input.maxRuns ?? null, this.inputEndAt(input, now), input.executionOwnerQq ?? task.ownerQq, id, task.revision);
      const updated = this.required(id);
      const inProgress = this.deps.db.prepare("SELECT 1 FROM reminder_runs WHERE task_id=? AND status='sending'").get(id);
      const limit = this.limitReason(updated, this.now(), !inProgress);
      if (limit) this.complete(updated, limit, this.now());
      return this.required(id);
    });
  }
  act(id: string, action: 'pause' | 'resume' | 'cancel', expectedRevision: number): ReminderTask {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision <= 0) return fail('必须提供正整数 expectedRevision');
    return this.atomic(() => {
      const task = this.required(id, expectedRevision), now = this.now();
      if (!['pause', 'resume', 'cancel'].includes(action)) return fail('无效提醒操作');
      if (action === 'cancel') {
        if (task.status === 'cancelled') return task;
        this.deps.db.prepare("UPDATE reminder_tasks SET status='cancelled',next_run_at=NULL,last_result=?,updated_at=?,revision=revision+1 WHERE id=?")
          .run('提醒已取消；已在途的发送无法撤销', now, id);
      } else {
        this.mutable(task);
        if (action === 'pause') {
          if (task.status === 'paused') return task;
          this.deps.db.prepare("UPDATE reminder_tasks SET status='paused',last_result=?,updated_at=?,revision=revision+1 WHERE id=?")
            .run('提醒已暂停；已在途的发送无法撤销', now, id);
        } else {
          if (task.status === 'active') return task;
          this.capacity(id);
          if (this.limitReason(task, now)) { this.complete(task, this.limitReason(task, now)!, now); return this.required(id); }
          if (task.kind === 'once' && (task.nextRunAt! <= now
            || this.deps.db.prepare('SELECT 1 FROM reminder_runs WHERE task_id=? AND scheduled_at=?').get(id, task.nextRunAt!))) {
            this.miss(task, '暂停期间已过期或该次发生已领取，未补发', now);
          } else {
            const next = task.kind === 'once' ? task.nextRunAt : nextRecurring(task, now);
            this.deps.db.prepare("UPDATE reminder_tasks SET status='active',next_run_at=?,last_result=?,updated_at=?,revision=revision+1 WHERE id=?")
              .run(next, '提醒已恢复；不补发暂停期间积压', now, id);
          }
        }
      }
      return this.required(id);
    });
  }

  start(): void {
    if (this.timer) return;
    if (this.stopped) { this.stopped = false; this.recover(); }
    this.timer = setInterval(() => { void this.tick().catch(() => log.warn('定时提醒调度失败（详情已隐藏）')); }, 1000);
    this.timer.unref?.();
    void this.tick().catch(() => log.warn('定时提醒初始化失败（详情已隐藏）'));
  }
  stop(): void {
    this.stopped = true;
    this.epoch++;
    this.ticking = null;
    this.inFlight.clear();
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private recordRun(task: ReminderTask, status: ReminderRun['status'], reason: string, now: number, selfId = ''): string {
    const id = randomUUID();
    this.deps.db.prepare(`INSERT INTO reminder_runs
      (id,task_id,scheduled_at,started_at,finished_at,status,reason,task_revision,session_key,type,target_id,content,self_id,phase)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, task.id, task.nextRunAt!, now, status === 'sending' ? null : now, status, reason,
      task.revision, task.sessionKey, task.type, task.targetId, task.content, selfId,
      status === 'sending' ? task.mode === 'ai' ? 'executing' : 'sending' : 'finished');
    return id;
  }
  private limitReason(task: ReminderTask, now: number, includeRuns = true): string | null {
    if (task.endAt !== null && now >= task.endAt) return '已到达结束时间，任务已完成；不再启动新轮次';
    if (includeRuns && task.maxRuns !== null && task.runCount >= task.maxRuns) return `已达到执行次数上限 ${task.maxRuns}，任务已完成`;
    return null;
  }
  private complete(task: ReminderTask, reason: string, now: number): void {
    this.deps.db.prepare("UPDATE reminder_tasks SET status='completed',next_run_at=NULL,last_result=?,updated_at=?,revision=revision+1 WHERE id=? AND revision=?")
      .run(reason, now, task.id, task.revision);
  }
  private miss(task: ReminderTask, reason: string, now: number): void {
    // 停机积压折叠为一个记录，运行中的固定间隔轮次由 busyMisses 单独记录。
    if (!this.deps.db.prepare('SELECT 1 FROM reminder_runs WHERE task_id=? AND scheduled_at=?').get(task.id, task.nextRunAt!)) {
      this.recordRun(task, 'missed', reason, now);
    }
    const limit = this.limitReason(task, now);
    this.deps.db.prepare(`UPDATE reminder_tasks SET status=?,next_run_at=?,last_run_at=?,last_result=?,updated_at=?,revision=revision+1 WHERE id=? AND revision=?`)
      .run(limit ? 'completed' : task.kind === 'once' ? 'missed' : 'active', limit || task.kind === 'once' ? null : nextRecurring(task, now), now,
        limit ? `${reason}；${limit}` : reason, now, task.id, task.revision);
    this.notice('定时提醒已错过', task, reason);
  }
  private busyMisses(task: ReminderTask, scheduledAt: number, now: number): void {
    if (task.kind !== 'interval') return;
    const last = this.deps.db.prepare('SELECT MAX(scheduled_at) AS at FROM reminder_runs WHERE task_id=? AND scheduled_at>=?').get(task.id, scheduledAt) as { at: number | null };
    for (let at = nextRecurring(task, Math.max(scheduledAt, Number(last.at ?? scheduledAt))); at <= now && (task.endAt === null || at < task.endAt); at += task.intervalSeconds! * 1000) {
      if (!this.deps.db.prepare('SELECT 1 FROM reminder_runs WHERE task_id=? AND scheduled_at=?').get(task.id, at)) {
        this.recordRun({ ...task, nextRunAt: at }, 'missed', '上一轮仍在执行，不重叠、不积压；跳过本轮', now);
      }
    }
  }
  private recover(): void {
    this.atomic(() => {
      const now = this.now();
      const sending = this.deps.db.prepare("SELECT * FROM reminder_runs WHERE status='sending'").all() as Row[];
      for (const row of sending) {
        const generating = row.phase === 'executing';
        const reason = generating ? '进程在 AI 生成期间停止，本轮失败且不自动重试' : '进程在发送期间停止，发送结果未知；不会自动重试';
        this.deps.db.prepare("UPDATE reminder_runs SET status=?,phase='finished',finished_at=?,reason=? WHERE id=? AND status='sending'")
          .run(generating ? 'failed' : 'uncertain', now, reason, String(row.id));
        const task = this.get(String(row.task_id));
        if (!task || task.status === 'cancelled' || (generating && (task.status !== 'active' || task.revision !== Number(row.task_revision)))) continue;
        const limit = this.limitReason(task, now);
        const status = !generating ? 'uncertain' : limit ? 'completed' : task.kind === 'once' ? 'failed' : 'active';
        this.deps.db.prepare(`UPDATE reminder_tasks SET status=?,next_run_at=?,last_run_at=?,last_result=?,updated_at=?,revision=revision+1 WHERE id=? AND revision=?`)
          .run(status, status === 'active' ? nextRecurring(task, now) : null, now, limit && generating ? `${reason}；${limit}` : reason, now, task.id, task.revision);
      }
      const active = this.deps.db.prepare("SELECT * FROM reminder_tasks WHERE status='active'").all() as Row[];
      for (const row of active) {
        const task = taskRow(row), limit = this.limitReason(task, now);
        if (limit) this.complete(task, limit, now);
        else if (task.nextRunAt !== null && task.nextRunAt < now) this.miss(task, '停机期间已过期，未补发', now);
      }
    });
  }
  private blocked(task: ReminderTask): string | null {
    if (task.mode === 'ai' && this.deps.guardAi) {
      try { if (!this.deps.guardAi(task)) return 'AI 执行所有者权限已失效，未发送'; }
      catch { return 'AI 执行所有者权限检查失败，未发送'; }
    }
    if (!this.deps.config.bot.globalAutoReply) return '全局自动回复已关闭，未发送';
    const session = this.session(task.sessionKey);
    if (!session) return '目标会话已不存在，未发送';
    if (!session.enabled) return '目标会话已停用，未发送';
    if (session.type !== task.type || session.target_id !== task.targetId) return '目标会话已变更，未发送';
    const status = this.deps.client.getStatus();
    if (!status.connected || !/^[1-9]\d{0,14}$/.test(status.selfId)) return 'OneBot 未连接或登录身份未就绪，未发送';
    return null;
  }

  async tick(): Promise<void> {
    if (this.stopped || this.ticking !== null) return;
    const epoch = this.epoch, work: Promise<void>[] = [];
    this.ticking = epoch;
    try {
      const now = this.now();
      // deadline 无须等 next_run_at；次数上限不能提前终止仍在执行的最后一轮。
      const active = this.deps.db.prepare("SELECT * FROM reminder_tasks WHERE status='active'").all() as Row[];
      for (const row of active) {
        const task = taskRow(row);
        const sending = this.deps.db.prepare("SELECT scheduled_at,task_revision FROM reminder_runs WHERE task_id=? AND status='sending' LIMIT 1").get(task.id) as { scheduled_at: number; task_revision: number } | undefined;
        if (sending && sending.task_revision === task.revision) this.busyMisses(task, Number(sending.scheduled_at), now);
        const limit = this.limitReason(task, now, !sending && !this.inFlight.has(task.id));
        if (limit) this.complete(task, limit, now);
      }
      const due = this.deps.db.prepare("SELECT id FROM reminder_tasks WHERE status='active' AND next_run_at<=? ORDER BY next_run_at,id").all(now) as { id: string }[];
      for (const row of due) {
        if (this.stopped || epoch !== this.epoch) break;
        const claimed = this.atomic(() => {
          const task = this.get(row.id);
          if (!task || task.status !== 'active' || task.nextRunAt === null || task.nextRunAt > this.now() || this.inFlight.has(task.id)) return null;
          // 任务级持久化互斥：编辑过 nextRunAt 也不能与旧 run 重叠。
          if (this.deps.db.prepare("SELECT 1 FROM reminder_runs WHERE task_id=? AND status='sending'").get(task.id)) return null;
          const limit = this.limitReason(task, this.now());
          if (limit) { this.complete(task, limit, this.now()); return null; }
          const existing = this.deps.db.prepare('SELECT * FROM reminder_runs WHERE task_id=? AND scheduled_at=?').get(task.id, task.nextRunAt) as Row | undefined;
          if (existing) {
            const status: ReminderStatus = existing.status === 'uncertain' ? 'uncertain' : task.kind !== 'once' ? 'active'
              : existing.status === 'sent' ? 'completed' : existing.status === 'failed' ? 'failed' : 'missed';
            this.deps.db.prepare('UPDATE reminder_tasks SET status=?,next_run_at=?,last_run_at=?,last_result=?,updated_at=?,revision=revision+1 WHERE id=? AND revision=?')
              .run(status, status === 'active' ? nextRecurring(task, this.now()) : null, Number(existing.finished_at ?? this.now()),
                '该次发生已执行或领取，不会重复发送', this.now(), task.id, task.revision);
            return null;
          }
          const reason = this.blocked(task) ?? (this.now() - task.nextRunAt > GRACE ? '提醒已超过 60 秒发送窗口，未补发' : null);
          if (reason) { this.miss(task, reason, this.now()); return null; }
          const changed = this.deps.db.prepare("UPDATE reminder_tasks SET revision=revision+1,run_count=run_count+1,updated_at=? WHERE id=? AND revision=? AND status='active'")
            .run(this.now(), task.id, task.revision);
          if (!changed.changes) return null;
          task.revision++; task.runCount++;
          const selfId = this.deps.client.getStatus().selfId;
          const runId = this.recordRun(task, 'sending', task.mode === 'ai' ? '已领取，AI 正在生成' : '已领取，发送回执待确认', this.now(), selfId);
          return { task, runId, selfId };
        });
        if (claimed) {
          this.inFlight.set(claimed.task.id, epoch);
          work.push(this.deliver(claimed.task, claimed.runId, claimed.selfId, epoch).finally(() => {
            if (this.inFlight.get(claimed.task.id) === epoch) this.inFlight.delete(claimed.task.id);
          }));
        }
      }
    } finally { if (this.ticking === epoch) this.ticking = null; }
    // 不持有全局 tick 锁等待模型：其它任务、新轮次跳过记录仍可调度。
    await Promise.all(work);
  }

  private async deliver(task: ReminderTask, runId: string, selfId: string, epoch: number): Promise<void> {
    await Promise.resolve();
    const alive = () => !this.stopped && this.epoch === epoch;
    const guard = (): boolean => {
      // short circuit 很重要：stop 后 DB 可能关闭。
      if (!alive()) return false;
      const current = this.get(task.id);
      if (!current || current.revision !== task.revision || current.status !== 'active'
        || this.limitReason(current, this.now(), false) || this.blocked(task) || this.deps.client.getStatus().selfId !== selfId) return false;
      return !!this.deps.db.prepare("SELECT 1 FROM reminder_runs WHERE id=? AND status='sending'").get(runId);
    };
    const invalidReason = () => this.limitReason(task, this.now(), false) ?? this.blocked(task) ?? '提醒发送前已被编辑、暂停、取消或登录身份变更，未发送';
    if (!alive()) return;
    if (!guard()) {
      // claim 预留次数，但异步边界后尚未真正启动；未启动的 missed 不计次。
      this.deps.db.prepare('UPDATE reminder_tasks SET run_count=MAX(0,run_count-1) WHERE id=?').run(task.id);
      task.runCount--;
      this.finish(task, runId, 'missed', '', invalidReason());
      return;
    }
    let result: ReminderAiResult = { text: task.content };
    if (task.mode === 'ai') {
      try {
        if (!this.executor) throw new Error('AI executor unavailable');
        result = await this.executor(task, { runId, scheduledAt: task.nextRunAt!, now: this.now(), guard });
        if (!alive()) return;
        if (!guard()) { this.finish(task, runId, 'missed', '', invalidReason()); return; }
        if (!result || typeof result.text !== 'string' || (result.historyText !== undefined && typeof result.historyText !== 'string')
          || (result.images !== undefined && (!Array.isArray(result.images) || result.images.some((p) => typeof p !== 'string' || !p)))
          || (!result.text.trim() && !result.images?.length)) throw new Error('AI result invalid');
        if (!this.deps.client.sendTaskResult) throw new Error('AI sender unavailable');
        // 生成结果先持久化；只有进入发送阶段的重启才是 uncertain。
        this.deps.db.prepare("UPDATE reminder_runs SET phase='sending',result_text=?,reason=? WHERE id=? AND status='sending'")
          .run(result.historyText ?? result.text, 'AI 已生成，发送回执待确认', runId);
      } catch {
        if (!alive()) return;
        this.finish(task, runId, guard() ? 'failed' : 'missed', '', guard() ? 'AI 生成失败或执行器不可用；本轮不会自动重试' : invalidReason());
        return;
      }
    }
    if (!alive()) return;
    if (!guard()) { this.finish(task, runId, 'missed', '', invalidReason()); return; }
    let status: ReminderRun['status'] = 'sent', messageId = '', reason = task.mode === 'ai' ? 'AI 定时任务已发送' : '定时提醒已发送';
    try {
      messageId = await (task.mode === 'ai'
        ? this.deps.client.sendTaskResult!(task.type, task.targetId, { text: result.text, ...(result.images ? { images: result.images } : {}) })
        : this.deps.client.sendReminder(task.type, task.targetId, task.content));
      if (!safeMessageId(messageId)) {
        status = 'uncertain'; messageId = ''; reason = '未取得有效成功消息回执，发送结果未知；不会自动重试';
      }
    } catch (error) {
      const explicitFailure = error && typeof error === 'object' && (error as { delivery?: unknown }).delivery === 'failed';
      status = explicitFailure ? 'failed' : 'uncertain';
      reason = explicitFailure ? 'OneBot 明确报告未发送成功；不会重试本次发生' : '发送回执未确认，发送结果未知；不会自动重试';
    }
    if (!alive()) return;
    if (task.endAt !== null && this.now() >= task.endAt) reason += '；已到结束时间，在途发送无法撤销';
    this.finish(task, runId, status, messageId, reason, result.historyText ?? result.text);
    if (status === 'sent') {
      try {
        const session = this.session(task.sessionKey);
        appendMessage(this.deps.db, { sessionKey: session?.memory_shared ? 'shared' : task.sessionKey,
          originSessionKey: task.sessionKey, role: 'assistant', content: result.historyText ?? result.text,
          senderId: selfId, senderName: task.mode === 'ai' ? 'AI 定时任务' : '定时提醒', msgId: messageId, chatVisible: true });
      } catch { log.warn('定时任务已发送，但聊天历史记录失败（不会重发）'); }
    }
  }
  private finish(task: ReminderTask, runId: string, status: ReminderRun['status'], messageId: string, reason: string, resultText?: string): void {
    this.atomic(() => {
      const now = this.now(), current = this.get(task.id);
      const changed = this.deps.db.prepare("UPDATE reminder_runs SET status=?,phase='finished',message_id=?,message_ids=?,reason=?,finished_at=?,result_text=COALESCE(?,result_text) WHERE id=? AND status='sending'")
        .run(status, messageId, JSON.stringify(messageId ? [messageId] : []), reason, now, resultText ?? null, runId);
      if (!changed.changes || !current) return;
      if (current.revision === task.revision && current.status === 'active') {
        this.busyMisses(task, task.nextRunAt!, now);
        const limit = this.limitReason(current, now);
        const nextStatus: ReminderStatus = status === 'uncertain' ? 'uncertain' : limit ? 'completed' : task.kind !== 'once' ? 'active'
          : status === 'sent' ? 'completed' : status === 'missed' ? 'missed' : 'failed';
        this.deps.db.prepare('UPDATE reminder_tasks SET status=?,next_run_at=?,last_run_at=?,last_result=?,updated_at=?,revision=revision+1 WHERE id=? AND revision=?')
          .run(nextStatus, nextStatus === 'active' ? nextRecurring(task, now) : null, now, limit ? `${reason}；${limit}` : reason, now, task.id, task.revision);
      } else if (status === 'uncertain' && current.status !== 'cancelled') {
        // 编辑、暂停、deadline 均不能将未知交付变成可恢复的自动续跑；取消状态保留。
        this.deps.db.prepare("UPDATE reminder_tasks SET status='uncertain',next_run_at=NULL,last_run_at=?,last_result=?,updated_at=?,revision=revision+1 WHERE id=?")
          .run(now, `${reason}（任务已变更；未知交付已停止后续调度）`, now, task.id);
      } else {
        // 在途事实必须保留，绝不覆盖面板后来设置的 schedule/status。
        this.deps.db.prepare('UPDATE reminder_tasks SET last_run_at=?,last_result=?,updated_at=?,revision=revision+1 WHERE id=?')
          .run(now, `${reason}（任务已变更；已在途发送无法撤销）`, now, task.id);
        // 编辑时保留了累计次数；旧轮结束后也必须执行新设置的停止限制。
        const updated = this.required(task.id), limit = this.limitReason(updated, now);
        if ((updated.status === 'active' || updated.status === 'paused') && limit) this.complete(updated, `${updated.lastResult}；${limit}`, now);
      }
    });
    this.notice(status === 'sent' ? '定时提醒已发送' : status === 'uncertain' ? '定时提醒发送结果待确认' : status === 'missed' ? '定时提醒已错过' : '定时提醒发送失败', task, reason);
  }
  private notice(message: string, task: ReminderTask, reason: string): void {
    try {
      log.event('info', { v: 1, kind: 'notice', message, details: reason, context: {
        sessionKey: task.sessionKey, sessionName: task.sessionName, type: task.type, targetId: task.targetId,
        senderId: '', senderName: '定时提醒', messageId: '',
      } });
    } catch { /* 日志失败不改变交付事实。 */ }
  }
}

// 「不想理某人」名单：AI 必须明确选择时长；柚子的累计次数只增不减。
import type { DB } from '../core/db.ts';
import { setMeta } from '../core/db.ts';
import { makeLogger } from '../core/logger.ts';

const log = makeLogger('ignore');

/** 永久拉黑的到期时间：9999 年 */
export const FOREVER = 253402300799000;

/** 显式时长契约：提示词、标签和工具 schema 共用，不按历史次数升级。 */
export const IGNORE_TEMP_DURATIONS = ['5分钟', '10分钟', '30分钟', '1小时', '3小时', '6小时', '12小时', '24小时'] as const;
export const IGNORE_DURATIONS = [...IGNORE_TEMP_DURATIONS, '永久'] as const;
export type IgnoreDuration = typeof IGNORE_DURATIONS[number];
export const IGNORE_PERMANENT_MIN_TIMES = 10;

const DURATION_MS: Record<IgnoreDuration, number> = {
  '5分钟': 5 * 60_000,
  '10分钟': 10 * 60_000,
  '30分钟': 30 * 60_000,
  '1小时': 3600_000,
  '3小时': 3 * 3600_000,
  '6小时': 6 * 3600_000,
  '12小时': 12 * 3600_000,
  '24小时': 24 * 3600_000,
  '永久': FOREVER,
};

/** 只接受列出的明确档位；兼容全角数字及数字/单位间空白，不猜默认值。 */
export function parseIgnoreDuration(value: unknown): IgnoreDuration | null {
  if (typeof value !== 'string') return null;
  const normalized = value
    .replace(/[\uFF10-\uFF19]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/\s+/g, '');
  return (IGNORE_DURATIONS as readonly string[]).includes(normalized) ? normalized as IgnoreDuration : null;
}

/** 理由是纯文本：压成单行，按 Unicode code point 计数；拒绝空值/占位，不悄悄截断。 */
export function normalizeIgnoreReason(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // 先保留换行/制表为单个空格，再移除控制/格式字符，避免 ESC 或 bidi 干扰日志。
  const reason = value.replace(/\s+/gu, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
  if (!reason || ['理由', '具体理由', '无'].includes(reason) || Array.from(reason).length > 120) return null;
  return reason;
}

export interface IgnoreOptions {
  duration: string;
  /** 底层兼容旧内部调用；AI 与面板入口必须明确校验。 */
  reason?: string;
  silentLog?: boolean;
}
export interface IgnoreResult {
  times: number;
  until: number;
  durationMs: number;
}

export interface IgnoreEntry {
  sessionKey: string;
  qq: string;
  /** 累计被标记过几次 */
  times: number;
  /** 到期时间戳；0 表示当前没生效 */
  until: number;
  /** 还剩多少秒，负数表示已过期 */
  remainSec: number;
  /** 是不是永久 */
  forever: boolean;
  /** 本次判了多久（人话） */
  durationText: string;
  lastAt: number;
  reason: string;
  actorKind: 'bot' | 'panel' | '';
}

interface Row {
  session_key?: string;
  qq?: string;
  times?: number;
  until?: number;
  last_at?: number;
  reason?: string;
  actor_kind?: string;
}

type Raw = Record<string, unknown>;

function num(v: unknown, d = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}
function str(v: unknown, d = ''): string {
  return v === null || v === undefined ? d : String(v);
}

/** 把剩余秒数说成人话 */
export function humanRemain(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  if (h < 24) {
    const rm = m % 60;
    return rm ? `${h} 小时 ${rm} 分钟` : `${h} 小时`;
  }
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return rh ? `${d} 天 ${rh} 小时` : `${d} 天`;
}

/** 柚子此前已完成的累计不理次数；读取不改变已有记录。 */
export function getIgnoreTimes(db: DB, sessionKey: string, qq: string): number {
  if (!sessionKey || !qq) return 0;
  try {
    const row = db.prepare('SELECT times FROM ignore_state WHERE session_key = ? AND qq = ?')
      .get(sessionKey, qq) as Raw | undefined;
    return num(row?.times);
  } catch {
    return 0;
  }
}

/** 当前是不是在「不理」状态（过期的只标记失效，不删记录） */
export function isIgnored(db: DB, sessionKey: string, qq: string, now = Date.now()): boolean {
  if (!sessionKey || !qq) return false;
  try {
    const r = db.prepare('SELECT until FROM ignore_state WHERE session_key = ? AND qq = ?')
      .get(sessionKey, qq) as Raw | undefined;
    if (!r) return false;
    const until = num(r.until);
    return until > now;
  } catch {
    return false;
  }
}

/**
 * 明确选时长才记「不理」；非法选择不得写记录或增加次数。
 * 永久资格只看本次写入前 DB 次数，第十次完成后的下一次才可选择。
 * 旧 times 保留为柚子历史；今后只有 who 为柚子的成功操作才增加。
 */
export function markIgnore(db: DB, sessionKey: string, qq: string, who = '柚子', options?: IgnoreOptions): IgnoreResult | null {
  return writeIgnore(db, sessionKey, qq, who, options, false);
}

/** 仅供已通过目标/会话权限校验的控制台路由调用；不接受外部 actor/权限标记。 */
export function markPanelIgnore(db: DB, sessionKey: string, qq: string, options: IgnoreOptions): IgnoreResult | null {
  if (!normalizeIgnoreReason(options.reason)) return null;
  return writeIgnore(db, sessionKey, qq, '面板', options, true);
}

function writeIgnore(db: DB, sessionKey: string, qq: string, who: string, options: IgnoreOptions | undefined, panel: boolean): IgnoreResult | null {
  const duration = parseIgnoreDuration(options?.duration);
  const reason = options?.reason === undefined ? '' : normalizeIgnoreReason(options.reason);
  if (!sessionKey || !/^\d{1,15}$/.test(qq) || !duration || reason === null) return null;
  const actorKind = panel || who === '面板' ? 'panel' : who === '柚子' ? 'bot' : '';
  try {
    const row = db.prepare('SELECT times FROM ignore_state WHERE session_key = ? AND qq = ?')
      .get(sessionKey, qq) as Raw | undefined;
    const previousTimes = num(row?.times);
    if (!panel && duration === '永久' && previousTimes < IGNORE_PERMANENT_MIN_TIMES) return null;
    const times = previousTimes + (who === '柚子' ? 1 : 0);
    const durationMs = DURATION_MS[duration];
    const now = Date.now();
    const until = duration === '永久' ? FOREVER : now + durationMs;
    db.prepare(`
      INSERT INTO ignore_state (session_key, qq, times, until, last_at, reason, actor_kind) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(session_key, qq) DO UPDATE SET times = excluded.times, until = excluded.until, last_at = excluded.last_at,
        reason = excluded.reason, actor_kind = excluded.actor_kind
    `).run(sessionKey, qq, times, until, now, reason, actorKind);
    if (!options?.silentLog) log.info(`${panel ? '控制台（面板）' : who} 标记不理 ${qq}（${sessionKey}）：${duration}，柚子累计 ${times} 次，理由：${reason || '未保留'}`);
    return { times, until, durationMs };
  } catch (err) {
    log.warn(`标记不理失败：${String((err as Error)?.message ?? err)}`);
    return null;
  }
}

/** 手动解除：只把 until 归零，次数和历史都留着 */
export function releaseIgnore(db: DB, sessionKey: string, qq: string, who = '面板', options?: { silentLog?: boolean }): void {
  try {
    db.prepare('UPDATE ignore_state SET until = 0 WHERE session_key = ? AND qq = ?').run(sessionKey, qq);
    if (!options?.silentLog) log.info(`${who} 解除不理 ${qq}（${sessionKey}），历史次数保留`);
  } catch {
    /* 忽略 */
  }
}

/** 当前生效的名单（过期的也会带出来，标记 expired） */
export function listIgnores(db: DB, now = Date.now()): IgnoreEntry[] {
  let rows: Row[] = [];
  try {
    rows = db.prepare('SELECT session_key, qq, times, until, last_at, reason, actor_kind FROM ignore_state ORDER BY until DESC').all() as Row[];
  } catch {
    return [];
  }
  const out: IgnoreEntry[] = [];
  for (const r of rows) {
    const qq = str(r.qq);
    if (!/^\d{4,12}$/.test(qq)) continue;
    const until = num(r.until);
    const forever = until >= FOREVER;
    const remainSec = Math.round((until - now) / 1000);
    if (!forever && remainSec <= 0) continue;   // 已过期的先不显示，记录仍在表里
    out.push({
      sessionKey: str(r.session_key),
      qq,
      times: num(r.times),
      until,
      remainSec,
      forever,
      durationText: forever ? '永久' : humanRemain(remainSec),
      lastAt: num(r.last_at),
      reason: str(r.reason),
      actorKind: r.actor_kind === 'bot' || r.actor_kind === 'panel' ? r.actor_kind : '',
    });
  }
  return out.sort((a, b) => (b.forever ? 1 : 0) - (a.forever ? 1 : 0) || a.remainSec - b.remainSec);
}

/** 老数据搬家：以前存在 meta 里的 ignore:<会话>:<QQ> 迁到新表 */
export function migrateLegacyIgnores(db: DB): void {
  try {
    const rows = db.prepare("SELECT key, value FROM meta WHERE key LIKE 'ignore:%'").all() as Array<{ key?: string; value?: string }>;
    if (!rows.length) return;
    for (const r of rows) {
      const key = String(r.key ?? '');
      const idx = key.lastIndexOf(':');
      if (idx <= 'ignore:'.length) continue;
      const sessionKey = key.slice('ignore:'.length, idx);
      const qq = key.slice(idx + 1);
      const until = Number(r.value);
      if (!/^\d{4,12}$/.test(qq) || !Number.isFinite(until)) continue;
      db.prepare(`
        INSERT INTO ignore_state (session_key, qq, times, until, last_at) VALUES (?,?,?,?,?)
        ON CONFLICT(session_key, qq) DO UPDATE SET until = MAX(ignore_state.until, excluded.until)
      `).run(sessionKey, qq, 1, until, Date.now());
      setMeta(db, key, null);
    }
    log.info(`已把 ${rows.length} 条老的不理记录迁到新表`);
  } catch {
    /* 迁移失败不影响使用 */
  }
}

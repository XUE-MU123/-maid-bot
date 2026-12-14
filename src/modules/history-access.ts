// 历史搜索/总结共用授权、范围与请求前快照；权限只认配置中的真实第一老大 QQ。
import type { DB } from '../core/db.ts';
import type { Config, NormalizedMessage, Session } from '../core/types.ts';
import { masterRole } from '../core/config.ts';
import { chatVisibleSql, effectiveKey } from './memory.ts';
import { scheduledAccess, validateScheduledAccess } from './scheduled-access.ts';

export const HISTORY_OTHER_COUNT = 100;
export const HISTORY_OTHER_HOURS = 1;
export const HISTORY_SEARCH_DEFAULT = 500;
export const HISTORY_SUMMARY_DEFAULT = 200;
const HOUR = 3600000, DAY = 24 * HOUR, BEIJING = 8 * HOUR;
/** 仅可公开的权限与用户可纠正参数错误；锚点/数据库状态不属于这一类型。 */
export class HistoryAccessError extends Error {}

export interface HistoryContext {
  config: Config; db: DB; session: Session;
  msg: Pick<NormalizedMessage, 'senderId' | 'time' | 'messageId'>;
  summaryAnchorId?: number;
}
export interface HistoryArgs { count?: unknown; last_hours?: unknown; period?: unknown }
export interface HistoryScope {
  mode: 'count' | 'hours' | 'today' | 'yesterday'; primary: boolean;
  count?: number; last_hours?: number; period?: 'today' | 'yesterday';
}
export interface HistoryRow {
  id: number; role: string; content: string; sender_id: string | null; sender_name: string | null;
  created_at: number; msg_id: string | null; session_key: string; origin_session_key: string | null;
}
export interface HistoryRange {
  mode: HistoryScope['mode']; label: string;
  anchorTime: number; beforeId: number; startTime: number | null; endTime: number;
  requestedCount: number | null; selectedCount: number; userCount: number; assistantCount: number;
  earliestStoredAt: number | null; firstSelectedAt: number | null; lastSelectedAt: number | null;
  coverageIncomplete: boolean; coverageNote: string; anchorFound: boolean;
}
export interface HistorySnapshot { anchorTime: number; beforeId: number; anchorFound: boolean; anchor?: HistoryRow }

export function historyBeijingTime(ms: number): string {
  return new Date(ms + BEIJING).toISOString().slice(0, 19).replace('T', ' ');
}

/** 必须在任何 messages 查询之前调用；超范围明确拒绝，不静默夹紧，不信 isMaster/senderRole。 */
export function resolveHistoryScope(ctx: Pick<HistoryContext, 'config' | 'msg'>, args: HistoryArgs, defaultCount: number): HistoryScope {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new HistoryAccessError('历史范围参数必须是对象');
  const { count, last_hours: hours, period } = args;
  if ([count, hours, period].filter(v => v !== undefined).length > 1) throw new HistoryAccessError('count、last_hours、period 三种历史范围只能选一种');
  if (count !== undefined && (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0)) throw new HistoryAccessError('最近消息数 count 必须是正整数');
  if (hours !== undefined && (typeof hours !== 'number' || !Number.isFinite(hours) || hours <= 0)) throw new HistoryAccessError('最近小时数 last_hours 必须是正数');
  if (period !== undefined && period !== 'today' && period !== 'yesterday') throw new HistoryAccessError('日期范围仅支持 today 或 yesterday（北京时间）');
  const primary = masterRole(ctx.msg.senderId, ctx.config.bot) === 'primary';
  if (!primary && (period !== undefined || count !== undefined && (count as number) > HISTORY_OTHER_COUNT
    || hours !== undefined && (hours as number) > HISTORY_OTHER_HOURS)) {
    throw new HistoryAccessError('只有老大能查更大的范围，你可以让我看最近100条，或最近1小时。');
  }
  if (period !== undefined) return { mode: period, period, primary };
  if (hours !== undefined) return { mode: 'hours', last_hours: hours as number, primary };
  if (!Number.isSafeInteger(defaultCount) || defaultCount <= 0) throw new Error('历史默认消息数无效');
  return { mode: 'count', count: count as number | undefined ?? (primary ? defaultCount : HISTORY_OTHER_COUNT), primary };
}

function requireOrigin(ctx: HistoryContext): void {
  if (!ctx.session.key || ctx.session.key === 'shared') throw new Error('历史读取只能使用当前真实会话，不支持跨群读取');
  const columns = ctx.db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>;
  if (!columns.some(c => c.name === 'origin_session_key')) throw new Error('消息库尚缺会话来源字段，暂不能安全读取历史；请先完成消息库迁移');
}

/** 供异步总结交付前重新校验；同时绑定来源、存储桶、发送者与真实 OneBot 消息 ID。 */
export function validateHistoryAnchor(ctx: HistoryContext, id: number): HistoryRow | undefined {
  if (!Number.isSafeInteger(id) || id <= 0) return undefined;
  return ctx.db.prepare(`SELECT * FROM messages WHERE id=? AND origin_session_key=? AND session_key=? AND role='user'
    AND sender_id=? AND COALESCE(msg_id,'')=? AND ${chatVisibleSql(ctx.db)}`)
    .get(id, ctx.session.key, effectiveKey(ctx.session), ctx.msg.senderId, String(ctx.msg.messageId ?? '')) as unknown as HistoryRow | undefined;
}

export function resolveHistorySnapshot(ctx: HistoryContext): HistorySnapshot {
  requireOrigin(ctx);
  if (scheduledAccess(ctx)) {
    const access = validateScheduledAccess(ctx, ctx.config, ctx.db, ctx.session);
    if (!access) throw new Error('定时任务授权已失效，停止历史读取');
    return { anchorTime: access.at, beforeId: access.beforeId, anchorFound: false };
  }
  let anchor: HistoryRow | undefined;
  if (ctx.summaryAnchorId !== undefined) {
    anchor = validateHistoryAnchor(ctx, ctx.summaryAnchorId);
    if (!anchor) throw new Error('历史请求目标已不存在或不属于当前会话/发送者/消息，已取消');
  } else if (ctx.msg.messageId) {
    anchor = ctx.db.prepare(`SELECT * FROM messages WHERE origin_session_key=? AND session_key=? AND role='user'
      AND sender_id=? AND msg_id=? AND ${chatVisibleSql(ctx.db)} ORDER BY id DESC LIMIT 1`)
      .get(ctx.session.key, effectiveKey(ctx.session), ctx.msg.senderId, ctx.msg.messageId) as unknown as HistoryRow | undefined;
  }
  const anchorTime = anchor ? Number(anchor.created_at) : ctx.msg.time * 1000;
  if (!Number.isFinite(anchorTime) || anchorTime <= 0 || !Number.isFinite(new Date(anchorTime).getTime())) throw new Error('请求时间无效，无法确定历史范围');
  const max = anchor ? 0 : Number((ctx.db.prepare('SELECT MAX(id) AS n FROM messages WHERE origin_session_key=? AND created_at<=?')
    .get(ctx.session.key, anchorTime) as { n: number | null }).n ?? 0);
  return { anchorTime, beforeId: anchor ? Number(anchor.id) : max + 1, anchorFound: Boolean(anchor), ...(anchor ? { anchor } : {}) };
}

/** 先 SQL 圈定完整范围（count 不叠加1小时；hours 不叠加100条），之后才按字面关键词匹配。rows 按旧到新。 */
export function selectHistoryRows(ctx: HistoryContext, args: HistoryArgs, opts: { defaultCount: number; keyword?: string }): {
  rows: HistoryRow[]; range: HistoryRange; scope: HistoryScope;
} {
  const scope = resolveHistoryScope(ctx, args, opts.defaultCount);
  const { anchorTime, beforeId, anchorFound } = resolveHistorySnapshot(ctx);
  const { mode } = scope;
  let startTime: number | null = null, endTime = anchorTime;
  const midnight = Math.floor((anchorTime + BEIJING) / DAY) * DAY - BEIJING;
  if (mode === 'hours') startTime = anchorTime - scope.last_hours! * HOUR;
  if (mode === 'today') startTime = midnight;
  if (mode === 'yesterday') { startTime = midnight - DAY; endTime = midnight; }
  if (startTime !== null && !Number.isFinite(new Date(startTime).getTime())) throw new HistoryAccessError('请求的时间范围过大，请选择有效的小时数');
  const base = `origin_session_key=? AND id<? AND created_at<=? AND ${chatVisibleSql(ctx.db)}`;
  const earliest = ctx.db.prepare(`SELECT MIN(created_at) AS n FROM messages WHERE ${base}`)
    .get(ctx.session.key, beforeId, anchorTime) as { n: number | null };
  const bounds = startTime === null ? '' : ` AND created_at>=? AND created_at${mode === 'yesterday' ? '<' : '<='}?`;
  const params = [ctx.session.key, beforeId, anchorTime, ...(startTime === null ? [] : [startTime, endTime])];
  const scopedRows = (ctx.db.prepare(`SELECT * FROM messages WHERE ${base}${bounds} ORDER BY id DESC${mode === 'count' ? ' LIMIT ?' : ''}`)
    .all(...params, ...(mode === 'count' ? [scope.count!] : [])) as unknown as HistoryRow[]).reverse();
  // literal includes avoids LIKE wildcard expansion; ASCII case-insensitivity matches the old SQLite LIKE behavior.
  const keyword = opts.keyword?.toLowerCase();
  const rows = keyword === undefined ? scopedRows : scopedRows.filter(r => r.content.toLowerCase().includes(keyword));
  const label = mode === 'count' ? `最近 ${scope.count} 条（截至 ${historyBeijingTime(anchorTime)}，北京时间，请求前）`
    : `${mode === 'hours' ? `最近 ${scope.last_hours} 小时` : mode === 'today' ? '今天' : '昨天'}：${historyBeijingTime(startTime!)} 至 ${historyBeijingTime(endTime)}（北京时间）`;
  const incomplete = mode === 'count' ? scopedRows.length < scope.count! : earliest.n === null || earliest.n > startTime!;
  const coverageNote = incomplete
    ? (mode === 'count' ? `仅找到 ${scopedRows.length} 条，不足请求的 ${scope.count} 条。` : '现有记录未覆盖所选范围的起点。') : '';
  const range: HistoryRange = { mode, label, anchorTime, beforeId, startTime, endTime, requestedCount: scope.count ?? null,
    selectedCount: rows.length, userCount: rows.filter(r => r.role === 'user').length, assistantCount: rows.filter(r => r.role === 'assistant').length,
    earliestStoredAt: earliest.n, firstSelectedAt: rows.length ? rows.reduce((n, r) => Math.min(n, r.created_at), Infinity) : null,
    lastSelectedAt: rows.length ? rows.reduce((n, r) => Math.max(n, r.created_at), -Infinity) : null, coverageIncomplete: incomplete, coverageNote, anchorFound };
  return { rows, range, scope };
}

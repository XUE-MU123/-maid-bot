// 可信运行能力只存在WeakMap，不能由模型参数/JSON/伪造ToolContext字段获得。
import type { DB } from '../core/db.ts';
import type { Config, Session } from '../core/types.ts';
import { isMasterQq } from '../core/config.ts';
export interface ScheduledAccess { taskId: string; runId: string; sessionKey: string; ownerQq: string; at: number; beforeId: number; guard: () => boolean }
const capabilities = new WeakMap<object, ScheduledAccess>();
export function attachScheduledAccess(context: object, access: ScheduledAccess): void { capabilities.set(context, access); }
export function scheduledAccess(context: object): ScheduledAccess | undefined { return capabilities.get(context); }
export function validateScheduledAccess(context: object, config: Config, db: DB, session: Session): ScheduledAccess | undefined {
  const access = capabilities.get(context);
  if (!access || access.sessionKey !== session.key || !isMasterQq(access.ownerQq, config.bot) || !access.guard()) return undefined;
  const task = db.prepare(`SELECT session_key,owner_qq,mode,status,revision FROM reminder_tasks WHERE id=?`).get(access.taskId) as Record<string, unknown> | undefined;
  const run = db.prepare(`SELECT task_id,status,task_revision FROM reminder_runs WHERE id=?`).get(access.runId) as Record<string, unknown> | undefined;
  if (!task || !run || task.session_key !== session.key || task.owner_qq !== access.ownerQq || task.mode !== 'ai' || task.status !== 'active'
    || run.task_id !== access.taskId || run.status !== 'sending' || task.revision !== run.task_revision) return undefined;
  return access;
}

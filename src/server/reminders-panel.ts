// 定时任务沿用既有面板登录与CSRF边界；这里不发送任何消息，只管理持久化任务。
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Config } from '../core/types.ts';
import { getMasterIds } from '../core/config.ts';
import { ReminderError, type ReminderStatus, type ReminderInput, type ReminderService } from '../modules/reminders.ts';
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}
async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0; const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const data = Buffer.from(chunk); size += data.length;
    if (size > 16384) throw new ReminderError('validation', '请求内容过长', 400);
    chunks.push(data);
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new ReminderError('validation', '请求不是有效JSON', 400); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ReminderError('validation', '任务参数必须是对象', 400);
  return value as Record<string, unknown>;
}
export interface ReminderNameResolver {
  sessionName(key: string, type: string, targetId: string, fallback: string): string;
  userName(qq: string): string;
}

export async function handleReminders(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  service: ReminderService,
  config: Config,
  names?: ReminderNameResolver,
): Promise<void> {
  const decorate = <T extends { sessionKey: string; type: string; targetId: string; sessionName: string; creatorQq: string | null }>(task: T) => {
    if (!names) return task;
    const sessionName = names.sessionName(task.sessionKey, task.type, task.targetId, task.sessionName);
    const creatorName = task.creatorQq ? names.userName(task.creatorQq) : '';
    return { ...task, sessionName, ...(creatorName ? { creatorName } : {}) };
  };
  const authorize = (input: Record<string, unknown>): ReminderInput => {
    if ('executionOwnerQq' in input || 'ownerQq' in input || 'runCount' in input) throw new ReminderError('validation', '不能指定执行授权或计数', 400);
    if (input.mode === 'ai') {
      const owner = getMasterIds(config.bot)[0];
      if (!owner) throw new ReminderError('validation', '请先在身份设置中配置老大，才能授权AI任务', 400);
      return { ...input, executionOwnerQq: owner } as unknown as ReminderInput;
    }
    return input as unknown as ReminderInput;
  };
  try {
    const method = req.method ?? 'GET';
    const tail = url.pathname.slice('/api/reminders'.length);
    if (!tail || tail === '/') {
      if (method === 'GET') {
        const page = url.searchParams.get('page'), size = url.searchParams.get('pageSize');
        const status = url.searchParams.get('status') || undefined;
        if (status && !['active', 'paused', 'completed', 'cancelled', 'missed', 'failed', 'uncertain'].includes(status))
          throw new ReminderError('validation', '任务状态无效', 400);
        const result = service.list({ status: status as ReminderStatus | undefined,
          query: url.searchParams.get('query') || undefined,
          page: page === null ? undefined : Number(page), pageSize: size === null ? undefined : Number(size) });
        json(res, 200, { ...result, tasks: result.tasks.map(decorate) });
      } else if (method === 'POST') {
        const input = await body(req);
        json(res, 201, { task: service.create(authorize(input), { kind: 'panel' }) });
      } else json(res, 405, { ok: false, error: '任务列表只支持GET或POST' });
      return;
    }
    const match = /^\/([A-Za-z0-9_-]+)(?:\/(runs|pause|resume|cancel))?$/.exec(tail);
    if (!match) { json(res, 404, { ok: false, error: '定时任务接口不存在' }); return; }
    const [, id, action] = match;
    if (method === 'GET' && action === 'runs') {
      if (!service.get(id)) { json(res, 404, { ok: false, error: '任务不存在' }); return; }
      json(res, 200, { runs: service.runs(id) }); return;
    }
    if (method === 'GET' && !action) {
      const task = service.get(id);
      json(res, task ? 200 : 404, task ? { task: decorate(task) } : { ok: false, error: '任务不存在' }); return;
    }
    if (method === 'PUT' && !action) {
      const input = await body(req), { expectedRevision, ...schedule } = input;
      json(res, 200, { task: service.update(id, authorize(schedule), expectedRevision as number) }); return;
    }
    if (method === 'POST' && (action === 'pause' || action === 'resume' || action === 'cancel')) {
      const input = await body(req);
      if (Object.keys(input).some(key => key !== 'expectedRevision')) throw new ReminderError('validation', '操作包含未知参数', 400);
      json(res, 200, { task: service.act(id, action, input.expectedRevision as number) }); return;
    }
    json(res, 405, { ok: false, error: '不支持此任务操作' });
  } catch (error) {
    if (error instanceof ReminderError) json(res, error.statusCode, { ok: false, error: error.message });
    else json(res, 500, { ok: false, error: '定时任务操作失败，请稍后重试' });
  }
}

import type { OneBotClient } from '../onebot/client.ts';
import { enrichLearningSources, learningGroupName } from './learning-group-name.ts';
// 群黑话词典后台接口：沿用面板登录与 CSRF 边界，按群管理常驻黑话词条。
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DB } from '../core/db.ts';
import {
  GroupSlangError,
  deleteGroupSlang,
  getGroupSlang,
  listGroupSlang,
  saveGroupSlang,
  updateGroupSlang,
  type SlangStatus,
} from '../modules/group-slang.ts';

function json(res: ServerResponse, status: number, value: unknown): void {
  const bytes = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': bytes.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(bytes);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const data = Buffer.from(chunk);
    size += data.length;
    if (size > 16384) throw new GroupSlangError('请求内容过长', 400);
    chunks.push(data);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new GroupSlangError('请求不是有效 JSON', 400);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new GroupSlangError('请求参数必须是对象', 400);
  }
  return value as Record<string, unknown>;
}

export async function handleGroupSlang(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  db: DB,
  client?: Pick<OneBotClient, 'getGroupInfo'>,
): Promise<void> {
  try {
    const method = (req.method ?? 'GET').toUpperCase();
    const tail = url.pathname.slice('/api/slang'.length);

    if (!tail || tail === '/') {
      if (method === 'GET') {
        const statusParam = url.searchParams.get('status') || 'all';
        const status: SlangStatus | 'all' = statusParam === 'active' || statusParam === 'disabled' ? statusParam : 'all';
        const result = listGroupSlang(db, {
          sessionKey: url.searchParams.get('sessionKey') || undefined,
          status,
          grouped: url.searchParams.get('grouped') === '1',
          page: Number(url.searchParams.get('page')),
          query: url.searchParams.get('query') || undefined,
        });
        if (result.groups) {
          const groups = await Promise.all(result.groups.map(async ({ key, count, item }) => ({ key, count, name: await learningGroupName(key, item.sessionName ?? '', client) })));
          json(res, 200, { ok: true, ...result, items: [], groups });
        } else {
          for (const item of result.items) {
            if (item.sources?.length) item.sources = await enrichLearningSources(db, item.sources, client);
          }
          json(res, 200, { ok: true, ...result });
        }
        return;
      }

      if (method === 'POST') {
        const input = await readBody(req);
        const { item, action } = saveGroupSlang(db, {
          sessionKey: typeof input.sessionKey === 'string' ? input.sessionKey : '',
          term: typeof input.term === 'string' ? input.term : '',
          meaning: typeof input.meaning === 'string' ? input.meaning : '',
          usage: typeof input.usage === 'string' ? input.usage : '',
          status: input.status === 'disabled' ? 'disabled' : 'active',
          source: 'panel',
        });
        json(res, action === 'created' ? 201 : 200, { ok: true, item, action });
        return;
      }

      json(res, 405, { ok: false, error: '群黑话接口只支持 GET 或 POST' });
      return;
    }

    const match = /^\/(\d+)(?:\/(toggle))?$/.exec(tail);
    if (!match) {
      json(res, 404, { ok: false, error: '群黑话接口不存在' });
      return;
    }
    const id = Number(match[1]);
    const action = match[2];

    if (method === 'PUT' && !action) {
      const input = await readBody(req);
      const updated = updateGroupSlang(db, id, {
        term: typeof input.term === 'string' ? input.term : undefined,
        meaning: typeof input.meaning === 'string' ? input.meaning : undefined,
        usage: typeof input.usage === 'string' ? input.usage : undefined,
        status: input.status === 'disabled' || input.status === 'active' ? input.status : undefined,
      });
      json(res, 200, { ok: true, item: updated });
      return;
    }

    if (method === 'POST' && action === 'toggle') {
      const current = getGroupSlang(db, id);
      if (!current) {
        json(res, 404, { ok: false, error: '找不到这条群黑话' });
        return;
      }
      const nextStatus: SlangStatus = current.status === 'active' ? 'disabled' : 'active';
      const updated = updateGroupSlang(db, id, { status: nextStatus });
      json(res, 200, { ok: true, item: updated });
      return;
    }

    if (method === 'DELETE' && !action) {
      const removed = deleteGroupSlang(db, id);
      json(res, 200, { ok: true, item: removed });
      return;
    }

    json(res, 405, { ok: false, error: '不支持此操作方法' });
  } catch (err) {
    if (err instanceof GroupSlangError) {
      json(res, err.statusCode, { ok: false, error: err.message });
    } else {
      json(res, 500, { ok: false, error: '群黑话操作失败，请稍后重试' });
    }
  }
}

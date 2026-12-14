import { enrichLearningSources, learningGroupName } from './learning-group-name.ts';
import { findLearningSource } from '../modules/learning-source.ts';
// 长期记忆管理面板接口：沿用面板登录与 CSRF 边界，支持增删改查、分类筛选、一键置顶。
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DB } from '../core/db.ts';
import type { OneBotClient } from '../onebot/client.ts';
import type { Config } from '../core/types.ts';
import {
  LongMemoryError,
  MEMORY_CATEGORIES,
  MEMORY_SCOPES,
  deleteMemoryPoint,
  getMemoryPoint,
  listMemoryPoints,
  resolveRealQqNickname,
  type MemoryPoint,
  saveMemoryPoint,
  updateMemoryPoint,
  type MemoryCategory,
  type MemoryScope,
} from '../modules/long-memory.ts';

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
    if (size > 32768) throw new LongMemoryError('请求内容过长', 400);
    chunks.push(data);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new LongMemoryError('请求不是有效 JSON', 400);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new LongMemoryError('请求参数必须是 JSON 对象', 400);
  }
  return value as Record<string, unknown>;
}

type NicknameLookup = Pick<OneBotClient, 'getGroupMemberInfo' | 'getStrangerInfo'>;
const nicknameCaches = new WeakMap<NicknameLookup, Map<string, { until: number; name: Promise<string> }>>();

async function displayNickname(item: MemoryPoint, client?: NicknameLookup): Promise<MemoryPoint> {
  if (!item.targetQq) return item;
  if (!client) return { ...item, targetName: '' };
  let cache = nicknameCaches.get(client);
  if (!cache) nicknameCaches.set(client, cache = new Map());
  const group = /^g:(\d+)$/.exec(item.originSessionKey || item.sessionKey)?.[1] ?? '';
  const key = `${group}:${item.targetQq}`;
  let hit = cache.get(key);
  if (!hit || hit.until <= Date.now()) {
    if (cache.size >= 512) cache.delete(cache.keys().next().value!);
    const name = resolveRealQqNickname(item.targetQq, { groupId: group, client, timeoutMs: 1500 });
    hit = { until: Date.now() + 60_000, name };
    cache.set(key, hit);
    const entry = hit;
    void name.then(value => { if (value) entry.until = Date.now() + 10 * 60_000; });
  }
  return { ...item, targetName: await hit.name };
}

export async function handleLongMemories(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  db: DB,
  config: Config,
  client?: NicknameLookup & Pick<OneBotClient, 'getGroupInfo'>,
): Promise<void> {
  try {
    const method = (req.method ?? 'GET').toUpperCase();
    const tail = url.pathname.slice('/api/memories'.length);

    if (!tail || tail === '/') {
      if (method === 'GET') {
        const scopeParam = url.searchParams.get('scope') || 'all';
        const categoryParam = url.searchParams.get('category') || 'all';
        const scope = scopeParam === 'all' || (MEMORY_SCOPES as readonly string[]).includes(scopeParam)
          ? (scopeParam as MemoryScope | 'all')
          : 'all';
        const category = categoryParam === 'all' || (MEMORY_CATEGORIES as readonly string[]).includes(categoryParam)
          ? (categoryParam as MemoryCategory | 'all')
          : 'all';
        const grouped = url.searchParams.get('grouped') === '1';
        const result = listMemoryPoints(db, {
          grouped,
          objectKey: url.searchParams.get('objectKey') || undefined,
          scope,
          category,
          sessionKey: url.searchParams.get('sessionKey') || undefined,
          targetQq: url.searchParams.get('targetQq') || undefined,
          pinnedOnly: url.searchParams.get('pinned') === '1' || url.searchParams.get('pinned') === 'true',
          query: url.searchParams.get('query') || undefined,
          page: url.searchParams.get('page') ? Number(url.searchParams.get('page')) : 1,
          pageSize: url.searchParams.get('pageSize') ? Number(url.searchParams.get('pageSize')) : 24,
        });
        for (let i = 0; i < result.items.length; i += 8) {
          const resolved = await Promise.all(result.items.slice(i, i + 8).map(item => displayNickname(item, client)));
          result.items.splice(i, resolved.length, ...resolved);
        }
        if (result.groups) {
          const groups = await Promise.all(result.groups.map(async ({ key, count }, i) => {
            const item = result.items[i];
            const session = db.prepare('SELECT name FROM sessions WHERE key = ?').get(key);
            return { key, count, name: item.targetQq ? item.targetName : await learningGroupName(key, String(session?.name ?? ''), client) };
          }));
          json(res, 200, { ok: true, ...result, items: [], groups });
        } else {
          for (const item of result.items) {
            if (!item.sources.length) item.sources = findLearningSource(db, item.originSessionKey, item.sourceMsgId, item.sourceSenderId);
            item.sources = await enrichLearningSources(db, item.sources, client);
          }
          json(res, 200, { ok: true, ...result, objectKey: url.searchParams.get('objectKey') });
        }
        return;
      }

      if (method === 'POST') {
        const input = await readBody(req);
        const { point, action } = saveMemoryPoint(db, {
          scope: typeof input.scope === 'string' ? (input.scope as MemoryScope) : undefined,
          sessionKey: typeof input.sessionKey === 'string' ? input.sessionKey : undefined,
          targetQq: typeof input.targetQq === 'string' ? input.targetQq : undefined,
          targetName: typeof input.targetName === 'string' ? input.targetName : undefined,
          category: typeof input.category === 'string' ? (input.category as MemoryCategory) : undefined,
          content: typeof input.content === 'string' ? input.content : '',
          keywords: typeof input.keywords === 'string' ? input.keywords : undefined,
          importance: input.importance !== undefined ? Number(input.importance) : undefined,
          pinned: typeof input.pinned === 'boolean' ? input.pinned : undefined,
          creatorKind: 'panel',
        }, { config, isPanel: true });
        json(res, action === 'created' ? 201 : 200, { ok: true, item: point, action });
        return;
      }

      json(res, 405, { ok: false, error: '记忆列表接口只支持 GET 或 POST' });
      return;
    }

    const match = /^\/(\d+)(?:\/(pin))?$/.exec(tail);
    if (!match) {
      json(res, 404, { ok: false, error: '记忆接口不存在' });
      return;
    }
    const id = Number(match[1]);
    const action = match[2];

    if (method === 'GET' && !action) {
      const point = getMemoryPoint(db, id);
      if (!point) {
        json(res, 404, { ok: false, error: '找不到这条记忆记录' });
        return;
      }
      if (!point.sources.length) point.sources = findLearningSource(db, point.originSessionKey, point.sourceMsgId, point.sourceSenderId);
      point.sources = await enrichLearningSources(db, point.sources, client);
      json(res, 200, { ok: true, item: await displayNickname(point, client) });
      return;
    }

    if (method === 'PUT' && !action) {
      const input = await readBody(req);
      const updated = updateMemoryPoint(db, id, {
        scope: typeof input.scope === 'string' ? (input.scope as MemoryScope) : undefined,
        sessionKey: typeof input.sessionKey === 'string' ? input.sessionKey : undefined,
        targetQq: typeof input.targetQq === 'string' ? input.targetQq : undefined,
        targetName: typeof input.targetName === 'string' ? input.targetName : undefined,
        category: typeof input.category === 'string' ? (input.category as MemoryCategory) : undefined,
        content: typeof input.content === 'string' ? input.content : undefined,
        keywords: typeof input.keywords === 'string' ? input.keywords : undefined,
        importance: input.importance !== undefined ? Number(input.importance) : undefined,
        pinned: typeof input.pinned === 'boolean' ? input.pinned : undefined,
      }, { config, isPanel: true });
      json(res, 200, { ok: true, item: updated });
      return;
    }

    if (method === 'POST' && action === 'pin') {
      const input = await readBody(req);
      const current = getMemoryPoint(db, id);
      if (!current) {
        json(res, 404, { ok: false, error: '找不到这条记忆记录' });
        return;
      }
      const nextPinned = typeof input.pinned === 'boolean' ? input.pinned : !current.pinned;
      const updated = updateMemoryPoint(db, id, { pinned: nextPinned }, { config, isPanel: true });
      json(res, 200, { ok: true, item: updated });
      return;
    }

    if (method === 'DELETE' && !action) {
      const removed = deleteMemoryPoint(db, id, { config, isPanel: true });
      json(res, 200, { ok: true, item: removed });
      return;
    }

    json(res, 405, { ok: false, error: '不支持此操作方法' });
  } catch (err) {
    if (err instanceof LongMemoryError) {
      json(res, err.statusCode, { ok: false, error: err.message });
    } else {
      json(res, 500, { ok: false, error: '长期记忆操作失败，请稍后重试' });
    }
  }
}

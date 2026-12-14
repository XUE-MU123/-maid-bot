import type { DB } from '../core/db.ts';
import type { OneBotClient } from '../onebot/client.ts';

type GroupLookup = Pick<OneBotClient, 'getGroupInfo'>;
const caches = new WeakMap<GroupLookup, Map<string, { until: number; name: Promise<string> }>>();

export async function learningGroupName(key: string, saved: string, client?: GroupLookup): Promise<string> {
  const id = /^g:(\d+)$/.exec(key)?.[1];
  if (!id) return saved;
  if (saved.trim() && saved !== `群 ${id}` && saved !== key && saved !== id) return saved;
  if (!client?.getGroupInfo) return '';
  let cache = caches.get(client);
  if (!cache) caches.set(client, cache = new Map());
  let entry = cache.get(id);
  if (!entry || entry.until <= Date.now()) {
    if (cache.size >= 256) cache.delete(cache.keys().next().value!);
    const name = Promise.resolve().then(() => client.getGroupInfo(id, 1500)).then(info => {
      return typeof info?.group_name === 'string' ? info.group_name.trim() : '';
    }).catch(() => '');
    entry = { until: Date.now() + 60_000, name };
    cache.set(id, entry);
    const pending = entry;
    void name.then(value => { if (value) pending.until = Date.now() + 10 * 60_000; });
  }
  return entry.name;
}

export async function enrichLearningSources<T extends { sessionKey: string; senderId: string }>(
  db: DB,
  sources: T[],
  client?: GroupLookup,
): Promise<Array<T & { sessionName?: string; senderName?: string }>> {
  if (!sources.length) return sources;
  const sessionNames = new Map<string, string>();
  const senderNames = new Map<string, string>();
  const sessionStmt = db.prepare('SELECT name FROM sessions WHERE key = ?');
  const senderStmt = db.prepare(
    "SELECT sender_name FROM messages WHERE sender_id = ? AND sender_name IS NOT NULL AND sender_name <> '' ORDER BY id DESC LIMIT 1",
  );
  return Promise.all(sources.map(async (source) => {
    let sessionName = sessionNames.get(source.sessionKey);
    if (sessionName === undefined) {
      const row = sessionStmt.get(source.sessionKey) as { name?: unknown } | undefined;
      const saved = String(row?.name ?? '').trim();
      if (source.sessionKey.startsWith('g:')) {
        sessionName = await learningGroupName(source.sessionKey, saved, client);
      } else {
        const pid = /^p:(\d+)$/.exec(source.sessionKey)?.[1] ?? '';
        sessionName = saved && saved !== `好友 ${pid}` && saved !== source.sessionKey && saved !== pid ? saved : '';
      }
      sessionNames.set(source.sessionKey, sessionName);
    }
    let senderName = senderNames.get(source.senderId);
    if (senderName === undefined) {
      const pRow = sessionStmt.get(`p:${source.senderId}`) as { name?: unknown } | undefined;
      const pSaved = String(pRow?.name ?? '').trim();
      if (pSaved && pSaved !== `好友 ${source.senderId}` && pSaved !== `p:${source.senderId}` && pSaved !== source.senderId) {
        senderName = pSaved;
      } else {
        const mRow = senderStmt.get(source.senderId) as { sender_name?: unknown } | undefined;
        senderName = String(mRow?.sender_name ?? '').trim();
      }
      senderNames.set(source.senderId, senderName);
    }
    return {
      ...source,
      ...(sessionName ? { sessionName } : {}),
      ...(senderName ? { senderName } : {}),
    };
  }));
}

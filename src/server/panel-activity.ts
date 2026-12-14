import { FAILED_TASK_NOTE, type DB } from '../core/db.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OFFSET = 8 * HOUR;
const startOfDay = (now: number) => Math.floor((now + OFFSET) / DAY) * DAY - OFFSET;

export interface ActivityBucket { start: number; incoming: number; replies: number }
export interface PanelActivity {
  asOf: number;
  today: { incoming: number; replies: number; failed: number; prompt: number; completion: number };
  lastReplyAt: number | null;
  hours: ActivityBucket[];
  days: ActivityBucket[];
  groups: Array<{ key: string; name: string; incoming: number }>;
}

function series(start: number, step: number, length: number): ActivityBucket[] {
  return Array.from({length}, (_, i) => ({ start: start + step * i, incoming: 0, replies: 0 }));
}

/** 北京时间的自然日与整点。按消息入库时间统计，不向浏览器传递正文或个人资料。 */
export function readPanelActivity(db: DB, now = Date.now()): PanelActivity {
  const midnight = startOfDay(now);
  const days = series(midnight - 6 * DAY, DAY, 7);
  const hours = series(Math.floor(now / HOUR) * HOUR - 23 * HOUR, HOUR, 24);
  const counts = db.prepare(`
    SELECT CAST(created_at / 3600000 AS INTEGER) * 3600000 AS start,
           SUM(role='user') AS incoming, SUM(role='assistant') AS replies
      FROM messages
     WHERE created_at BETWEEN ? AND ? AND chat_visible=1 AND role IN ('user','assistant')
     GROUP BY 1`).all(days[0].start, now) as unknown as ActivityBucket[];
  for (const row of counts) {
    const day = days[Math.floor((row.start - days[0].start) / DAY)];
    day.incoming += row.incoming;
    day.replies += row.replies;
    const slot = (row.start - hours[0].start) / HOUR;
    if (slot >= 0) hours[slot] = row;
  }
  // 仅计框架写入的失败记录。主动跳过、未触发、用户发送相同文字都不算失败。
  const failed = db.prepare(`SELECT COUNT(*) AS n FROM messages
    WHERE created_at BETWEEN ? AND ? AND chat_visible=0 AND role='assistant'
    AND reply_to_id IS NOT NULL AND content=?`).get(midnight, now, FAILED_TASK_NOTE) as { n: number };
  const tokens = db.prepare(`SELECT COALESCE(SUM(prompt_tok),0) AS prompt,
    COALESCE(SUM(complet_tok),0) AS completion FROM token_usage WHERE created_at BETWEEN ? AND ?`)
    .get(midnight, now) as { prompt: number; completion: number };
  const last = db.prepare(`SELECT created_at FROM messages WHERE created_at <= ?
    AND role='assistant' AND chat_visible=1 ORDER BY created_at DESC LIMIT 1`).get(now);
  // 共享记忆也按来源群归属，无法确定来源的旧记录不猜测归属。
  const groups = db.prepare(`SELECT s.key, COALESCE(NULLIF(s.name,''), s.target_id) AS name, COUNT(*) AS incoming
    FROM messages m JOIN sessions s ON s.key=COALESCE(m.origin_session_key,m.session_key)
    WHERE m.created_at BETWEEN ? AND ? AND m.role='user' AND m.chat_visible=1 AND s.type='group'
    GROUP BY s.key ORDER BY incoming DESC, s.key LIMIT 5`).all(midnight, now) as PanelActivity['groups'];
  const {incoming, replies} = days[6];
  return { asOf: now, today: { incoming, replies, failed: failed.n, ...tokens },
    lastReplyAt: last ? Number(last.created_at) : null, hours, days, groups };
}

// Share a snapshot across panel tabs. Midnight, time changes and explicit clears invalidate it.
export function activityCache(db: DB) {
  let snapshot: PanelActivity | undefined;
  return {
    read(now = Date.now()) {
      if (!snapshot || now < snapshot.asOf || now - snapshot.asOf >= 30_000 ||
          startOfDay(snapshot.asOf) !== startOfDay(now) || Math.floor(now/HOUR) !== Math.floor(snapshot.asOf/HOUR)) {
        snapshot = readPanelActivity(db, now);
      }
      return snapshot;
    },
    reset() { snapshot = undefined; },
  };
}

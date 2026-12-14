// 仅 API 展示派生：不改日志/数据库，不从“最新一位发言者”猜旧记录的来源。
import type { DB } from '../core/db.ts';
import type { LogContext, LogEvent } from '../core/logger.ts';

type Row = Record<string, unknown>;
interface Legacy {
  header: string;
  body: string;
  key: string;
  taskId?: number;
  messageId?: string;
  targetQq?: string;
  existingEvent?: LogEvent;
}
const HEADER = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{3})? \[(?:DEBUG|INFO|WARN|ERROR) *\] \[(pipeline|ignore|favor|tools|tags)\] )([\s\S]*)$/;
// 只匹配已知动作的 QQ 位置，不碰 task、msgId、分数或任意用户正文中的数字。
const TARGET = /(?:手动设置好感|好感设定|好感|解除禁言|禁言|踢出|解除不理|标记不理)\s+(\d{5,12})(?=[：:\s（(→]|$)/;
const SESSION = /^\[([gp]:\d+)\](?:\s|$)/;
const clean = (value: unknown): string => String(value ?? '').replace(/[\u200b-\u200f\u2060\ufeff]/g, '').replace(/\s+/g, ' ').trim();
function parse(line: string): Legacy | null {
  const match = HEADER.exec(line);
  if (!match || /^@text\s/.test(match[3]!)) return null;
  if (match[3]!.startsWith('@event ')) {
    try {
      const event = JSON.parse(match[3]!.slice(7)) as LogEvent;
      if (event.v !== 1 || event.kind !== 'notice' || !event.context || typeof event.message !== 'string') return null;
      // 新事件只装饰 notice 的已知动作字段，绝不改 reply/source/用户正文。
      const targetQq = TARGET.exec(event.message)?.[1];
      if (!targetQq || !/^[gp]:\d+$/.test(event.context.sessionKey)) return null;
      return { header: match[1]!, body: event.message, key: event.context.sessionKey, targetQq, existingEvent: event };
    } catch { return null; }
  }
  const body = match[3]!;
  const session = SESSION.exec(body);
  const embedded = match[2] !== 'pipeline' ? /[（(]([gp]:\d+)[）)]/.exec(body) : null;
  let targetQq = TARGET.exec(body)?.[1];
  // 只认时间头后的技术前缀；不得从回复正文内捡 task/msgId 伪造关联。
  let rest = session ? body.slice(session[0].length) : body;
  let taskId: number | undefined;
  let messageId: string | undefined;
  for (;;) {
    const token = /^(msgId|task)=(\S+)(?:\s+|$)/.exec(rest);
    if (!token) break;
    if (token[1] === 'task' && /^\d+$/.test(token[2]!)) {
      const id = Number(token[2]);
      if (Number.isSafeInteger(id) && id > 0) taskId = id;
    } else if (token[1] === 'msgId' && /^-?\d+$/.test(token[2]!) && token[2] !== '0') messageId = token[2];
    rest = rest.slice(token[0].length);
  }
  // 保持旧技术记录原样，交给已有精准展示策略；不得把“成功（跳过）”误判成业务 skip。
  if (/^(?:排队|处理中|成功(?:（跳过）)?)(?:\s|[：:]|$)|^(?:是否判断|图片回复)/.test(rest)) return null;
  if (/^(?:柚子回复|机器人回复|回复)[：:]/.test(rest)) targetQq = undefined;
  if (!session && !embedded && taskId === undefined && !targetQq) return null; // 单独 msgId 没有 origin，不能定位会话。
  return { header: match[1]!, body, key: session?.[1] ?? embedded?.[1] ?? '', taskId, messageId, targetQq };
}
function origin(row: Row): string {
  if (row.origin_session_key !== null && row.origin_session_key !== undefined) return String(row.origin_session_key);
  return row.session_key !== 'shared' ? String(row.session_key ?? '') : '';
}
function chunks<T>(values: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < values.length; i += 200) out.push(values.slice(i, i + 200));
  return out;
}

/** 一个 API 批次只做批量 SELECT，缓存会话/精确来源；任何查库失败都保留安全未知值。 */
export function enrichLogLines(db: DB, lines: string[]): string[] {
  const parsed = lines.map(parse);
  const legacy = parsed.filter((row): row is Legacy => row !== null);
  if (legacy.length === 0) return lines;
  const sessions = new Map<string, Row>();
  const byTask = new Map<number, Row>();
  const byMessage = new Map<string, Row[]>();
  const taskIds = [...new Set(legacy.flatMap(row => row.taskId === undefined ? [] : [row.taskId]))];
  const messageIds = [...new Set(legacy.flatMap(row => row.messageId === undefined ? [] : [row.messageId]))];
  try {
    const columns = new Set((db.prepare('PRAGMA table_info(messages)').all() as Row[]).map(row => String(row.name)));
    const selected = `id,session_key,role,content,sender_id,sender_name,msg_id${columns.has('origin_session_key') ? ',origin_session_key' : ''}`;
    for (const batch of chunks(taskIds)) {
      const rows = db.prepare(`SELECT ${selected} FROM messages WHERE role='user' AND id IN (${batch.map(() => '?').join(',')})`).all(...batch) as Row[];
      for (const row of rows) byTask.set(Number(row.id), row);
    }
    for (const batch of chunks(messageIds)) {
      const rows = db.prepare(`SELECT ${selected} FROM messages WHERE role='user' AND msg_id IN (${batch.map(() => '?').join(',')})`).all(...batch) as Row[];
      for (const row of rows) {
        const key = `${origin(row)}\u0000${String(row.msg_id)}`;
        const list = byMessage.get(key) ?? [];
        list.push(row);
        byMessage.set(key, list);
      }
    }
  } catch { /* 不降级成跨群/最新用户匹配 */ }

  // 没有 [g:]/[p:] 时仅允许唯一内部 task 的已知 origin 定位会话。
  for (const row of legacy) {
    if (!row.key && row.taskId !== undefined) {
      const candidate = byTask.get(row.taskId);
      const key = candidate ? origin(candidate) : '';
      if (/^[gp]:\d+$/.test(key) && (row.messageId === undefined || String(candidate!.msg_id ?? '') === row.messageId)) row.key = key;
    }
  }
  const keys = [...new Set(legacy.map(row => row.key).filter(Boolean))];
  try {
    for (const batch of chunks(keys)) {
      const rows = db.prepare(`SELECT key,type,target_id,name FROM sessions WHERE key IN (${batch.map(() => '?').join(',')})`).all(...batch) as Row[];
      for (const row of rows) sessions.set(String(row.key), row);
    }
  } catch { /* 旧库/删除的会话安全显示未知名 */ }

  const nicknames = new Map<string, string>();
  const targets = [...new Set(legacy.flatMap(row => row.targetQq ? [row.targetQq] : []))];
  if (targets.length) {
    try {
      const columns = new Set((db.prepare('PRAGMA table_info(messages)').all() as Row[]).map(row => String(row.name)));
      const originSql = columns.has('origin_session_key')
        ? "COALESCE(origin_session_key,CASE WHEN session_key<>'shared' THEN session_key END)"
        : "CASE WHEN session_key<>'shared' THEN session_key END";
      for (const batch of chunks(targets)) {
        // 昵称仅装饰动作的已知 QQ；按会话缓存，不作为消息来源，更不查网络。
        const rows = db.prepare(`SELECT sender_id,sender_name,${originSql} AS origin FROM messages
          WHERE id IN (SELECT MAX(id) FROM messages WHERE role='user' AND sender_name IS NOT NULL AND sender_name<>''
            AND sender_id IN (${batch.map(() => '?').join(',')}) GROUP BY sender_id,${originSql})`).all(...batch) as Row[];
        const global = new Map<string, Set<string>>();
        for (const row of rows) {
          const qq = String(row.sender_id ?? '');
          const name = clean(row.sender_name);
          if (!name) continue;
          if (row.origin) nicknames.set(`${String(row.origin)}\u0000${qq}`, name);
          const names = global.get(qq) ?? new Set<string>();
          names.add(name); global.set(qq, names);
        }
        // 无会话的旧 favor 只在各会话昵称一致时补名，不伪造会话/消息上下文。
        for (const [qq, names] of global) if (names.size === 1) nicknames.set(`\u0000${qq}`, [...names][0]!);
      }
    } catch { /* 未知名称保持原技术串 */ }
  }
  const decorate = (text: string, old: Legacy): string => {
    if (!old.targetQq) return text;
    const name = nicknames.get(`${old.key}\u0000${old.targetQq}`) || '昵称暂未获取';
    return text.replace(TARGET, (whole: string) => whole.replace(old.targetQq!, `${name}（QQ ${old.targetQq}）`));
  };

  return lines.map((line, i) => {
    const old = parsed[i];
    if (!old) return line;
    if (old.existingEvent) {
      const message = decorate(old.existingEvent.message, old);
      return message === old.existingEvent.message ? line : old.header + '@event ' + JSON.stringify({ ...old.existingEvent, message });
    }
    if (!old.key) {
      const message = decorate(old.body, old);
      if (message === old.body) return line;
      return old.header + '@event ' + JSON.stringify({ v: 1, kind: 'notice', message, details: old.body } satisfies LogEvent);
    }
    const session = sessions.get(old.key);
    const type = old.key.startsWith('g:') ? 'group' : 'private';
    let source: Row | undefined;
    if (old.taskId !== undefined) {
      const row = byTask.get(old.taskId);
      if (row && origin(row) === old.key && (old.messageId === undefined || String(row.msg_id ?? '') === old.messageId)) source = row;
      // task 明确但无匹配/与 msgId 冲突时，不用较弱 ID 猜另一条消息。
    } else if (old.messageId !== undefined) {
      const rows = byMessage.get(`${old.key}\u0000${old.messageId}`);
      if (rows?.length === 1) source = rows[0];
    }
    const context: LogContext = {
      sessionKey: old.key,
      sessionName: clean(session?.name) || (type === 'group' ? '群名暂未获取' : '私聊名暂未获取'),
      type,
      targetId: old.key.slice(2),
      senderId: source ? String(source.sender_id ?? '') : '',
      senderName: source ? clean(source.sender_name) || '昵称暂未获取' : '昵称暂未获取',
      messageId: source ? String(source.msg_id ?? old.messageId ?? '') : old.messageId ?? '',
      ...(old.taskId !== undefined ? { taskId: old.taskId } : {}),
    };
    const technical = old.body.replace(/^\[[gp]:\d+\]\s*/, '').replace(/^(?:(?:msgId|task)=\S+\s*)+/, '');
    const reply = /^(?:柚子回复|机器人回复|回复)[：:][ \t]?([\s\S]*)$/.exec(technical);
    const skipped = !reply && /(?:不回复[：:]|跳过|忽略|不响应|取消[：:]|不插嘴)/.test(technical);
    const warning = /\[(?:WARN|ERROR) *\]/.test(old.header);
    const event: LogEvent = {
      v: 1,
      kind: warning ? 'error' : reply ? 'reply' : skipped ? 'skip' : 'notice',
      message: reply ? '旧日志：已回复' : decorate(technical || '旧日志记录', old),
      context,
      ...(source ? { source: {
        messageId: String(source.msg_id ?? ''), senderId: String(source.sender_id ?? ''),
        senderName: clean(source.sender_name) || '昵称暂未获取', text: String(source.content ?? ''),
      } } : {}),
      ...(reply ? { reply: reply[1]! } : {}),
      details: old.body,
    };
    return old.header + '@event ' + JSON.stringify(event);
  });
}

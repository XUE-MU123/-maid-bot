// 记忆库：原文全量落库，historyLimit 仅计真实聊天；协议/安全状态不占聊天条数，不估算裁 token。
import { FAILED_TASK_NOTE, SKIPPED_TASK_NOTE, legacyChatVisibleSql, type DB } from '../core/db.ts';
import type { LLMMessage, Session, StoredMessage } from '../core/types.ts';
import { makeLogger } from '../core/logger.ts';
import { getFavor } from './favor.ts';
import { masterRole, MUTE_TOOLS } from '../core/config.ts';
import { assistantHistoryText } from './render/content.ts';
import { parseQuoteContext, quoteContextBlock } from './quote-context.ts';
import { cleanStickerDeliveryOrphans, stickerDeliveryContext } from './sticker-delivery.ts';
import { recentFigureDeliveryContext } from './figure-delivery.ts';

const log = makeLogger('memory');

/** 开启「记忆共享」的会话共用一个桶，群与私聊的记忆可以互通 */
const SHARED_KEY = 'shared';

type Row = Record<string, unknown>;

function str(v: unknown, d = ''): string { return v === null || v === undefined ? d : String(v); }
function num(v: unknown, d = 0): number { const n = Number(v); return Number.isFinite(n) ? n : d; }

/** 库里 role 有 CHECK 约束，这里再做一层兜底，脏数据一律当 user */
function toRole(v: unknown): 'user' | 'assistant' | 'system' {
  const s = str(v);
  return s === 'assistant' || s === 'system' ? s : 'user';
}

type ChatStoredMessage = StoredMessage & { chatVisible: boolean; originSessionKey: string | null };

/** 公共行过滤器：支持原始 SQL row 与 StoredMessage，真实 user 正文中的 marker 不参与判断。 */
export function isChatMessage(row: Row | StoredMessage): boolean {
  const r = row as Row;
  if (r.role !== 'user' && r.role !== 'assistant') return false;
  const visible = r.chat_visible ?? r.chatVisible;
  if (visible !== undefined && visible !== null) return visible === true || Number(visible) === 1;
  const sender = r.sender_id ?? r.senderId;
  const msg = r.msg_id ?? r.msgId;
  if (r.role === 'user') return !( !sender && !msg
    && (r.sender_name ?? r.senderName) === '系统调度任务'
    && (r.dialog_tag ?? r.dialogTag) === '[系统调度任务:主动发言]');
  return !(!sender && !msg && [SKIPPED_TASK_NOTE, FAILED_TASK_NOTE].includes(String(r.content)));
}

function messageColumns(db: DB): Set<string> {
  return new Set((db.prepare('PRAGMA table_info(messages)').all() as Row[]).map(c => str(c.name)));
}

/** 供 summary 自己附加 origin_session_key=?；必须在 SQL LIMIT 之前应用。 */
export function chatVisibleSql(db: DB, alias = ''): string {
  if (alias && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) throw new Error('无效SQL别名');
  const p = alias ? `${alias}.` : '';
  return messageColumns(db).has('chat_visible')
    ? `(${p}chat_visible=1 AND ${p}role IN ('user','assistant'))` : legacyChatVisibleSql(alias);
}

function rowToMessage(r: Row): ChatStoredMessage {
  return {
    id: num(r.id),
    chatVisible: isChatMessage(r),
    originSessionKey: r.origin_session_key == null ? (r.session_key === SHARED_KEY ? null : str(r.session_key)) : str(r.origin_session_key),
    sessionKey: str(r.session_key),
    role: toRole(r.role),
    content: str(r.content),
    senderId: r.sender_id === null || r.sender_id === undefined ? null : String(r.sender_id),
    senderName: r.sender_name === null || r.sender_name === undefined ? null : String(r.sender_name),
    msgId: r.msg_id === null || r.msg_id === undefined ? null : String(r.msg_id),
    createdAt: num(r.created_at),
    senderRole: r.sender_role === null || r.sender_role === undefined ? null : String(r.sender_role),
    senderTitle: r.sender_title === null || r.sender_title === undefined ? null : String(r.sender_title),
    dialogTag: r.dialog_tag === null || r.dialog_tag === undefined ? null : String(r.dialog_tag),
    ...(r.reply_to_id !== null && r.reply_to_id !== undefined ? { replyToId: num(r.reply_to_id) } : {}),
    quoteContext: r.quote_context == null ? null : str(r.quote_context),
  };
}

/** 群身份给模型看的中文名，老版就是这么写的 */
const ROLE_TEXT: Record<string, string> = { owner: '群主', admin: '管理员', member: '成员' };

function stamp(ts: number): string {
  const d = new Date(Number.isFinite(ts) ? ts : Date.now());
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/**
 * 身份牌：[名称:昵称| QQ:号|身份:群主|好感度:20分(初识客套)|群头衔:xxx]
 * 正文信封和「@某人」共用这一个格式，保证模型看到的身份写法永远一致。
 */
export function identityBlock(
  who: { qq: string; name?: string | null; role?: string | null; title?: string | null },
  db: DB,
  masterIds: readonly string[],
): string {
  const uin = String(who.qq ?? '').trim();
  const role = masterRole(uin, masterIds);
  // 昵称里塞 5 位以上数字想冒充 QQ 号的，直接糊掉
  const nick = String(who.name ?? '').replace(/\d{5,}/g, '［违规］').trim() || '未知';

  let s = `[名称:${nick}| QQ:${uin || '未知'}`;
  // 群内身份（群主/管理员/成员）单独一项，老大的身份不覆盖它，另起一个「老大」字段
  const identity = ROLE_TEXT[String(who.role ?? '')] ?? '';
  if (identity) s += `|身份:${identity}`;
  if (role === 'primary') s += '|老大:是';
  else if (role === 'secondary') s += '|二老大:是';
  if (uin) {
    if (role !== 'none') {
      s += `|好感度:${getFavor(db, uin, role).levelName}(锁定)`;
    } else {
      const st = getFavor(db, uin, false);
      s += `|好感度:${st.score}分(${st.levelName})`;
    }
  }
  if (who.title) s += `|群头衔:${who.title}`;
  return s + ']';
}

/**
 * 老版 V9.8.5 的消息包装，一字不差照搬：
 * `[当前对话:群聊|群名:xxx|群号:xxx][名称:昵称| QQ:号|身份:群主|好感度:20分(初识客套)|群头衔:xxx|msgId:1|时间:...]消息内容:[正文]`
 * 目的是让模型每句话都能看见「这人是谁、什么身份、什么头衔」，而不是靠猜。
 */
export function envelope(m: StoredMessage, db: DB, masterIds: readonly string[]): string {
  let s = m.dialogTag ?? '';
  s += identityBlock(
    { qq: m.senderId ?? '', name: m.senderName, role: m.senderRole, title: m.senderTitle },
    db,
    masterIds,
  );
  if (m.msgId && m.msgId !== '0') s = s.slice(0, -1) + `|msgId:${m.msgId}|时间:${stamp(m.createdAt)}]`;
  else s = s.slice(0, -1) + `|时间:${stamp(m.createdAt)}]`;
  s += `消息内容:[${m.content}]`;
  const quote = parseQuoteContext(m.quoteContext);
  // 共享桶保留原来源；不能把其它群同编号引用资料附到本消息。
  if (quote && quote.sessionKey === (m.originSessionKey ?? m.sessionKey)) s += quoteContextBlock(quote);
  return s;
}

/**
 * 只投影运行时指令文本，不改存储。身份绑定只能来自本次配置，不能由旧系统记录或人设扩张。
 * 用户与助手历史正文是聊天数据，调用方不得把它们送进这个过滤器。
 */
export function projectRuntimeIdentityText(text: string): string {
  const binding = /老大|主人|老板|主子|主权|最高权限|至高|开发者|\b(?:master(?:roles?|ids?)?|owner|primary(?:id)?|secondary(?:id)?)\b/i;
  return String(text ?? '').split(/\r?\n/).flatMap((line) => {
    const boundLine = binding.test(line);
    return line.split(/(?<=[。！？!?；;])\s*/).filter((clause) => !binding.test(clause)
      // 同行代词承接的专属/服从关系也一并移除，不能留下「永远听他的」残句。
      && !(boundLine && /他|她|\bTA\b|专属|服从|听命|听从|唯命是从/i.test(clause)));
  }).join('\n').trim();
}

export function contextHistoryText(row: Pick<StoredMessage, 'role' | 'senderName' | 'msgId' | 'content'>): string {
  // 定时消息持有成功回执，已存的是发送正文（图片附文字摘要）。固定文本里的围栏和方括号也可能是原话。
  if (row.role === 'assistant' && row.msgId && (row.senderName === '定时提醒' || row.senderName === 'AI 定时任务')) {
    return row.content;
  }
  return assistantHistoryText(row.content, Infinity);
}

function toLLMMessage(m: StoredMessage, db: DB, masterIds: readonly string[]): LLMMessage {
  // 旧系统提示仍带指令权重：先移除过期身份绑定，绝不能像普通聊天正文一样原样复用。
  if (m.role === 'system') return { role: 'system', content: projectRuntimeIdentityText(m.content) };
  if (m.role === 'assistant') return { role: 'assistant', content: contextHistoryText(m) };
  const out: LLMMessage = { role: 'user', content: envelope(m, db, masterIds) };
  // 身份同时放一份进 name 字段（老版做法：name = "QQ:号码"）
  if (m.senderId) out.name = `QQ:${m.senderId}`;
  return out;
}

/** LIKE 的通配符要转义，否则用户搜 "%" 会命中全部 */
function likeEsc(s: string): string {
  return s.replace(/[\\%_]/g, (c) => '\\' + c);
}

/**
 * 追加一条消息，返回自增 id。
 * 调用方负责先决定写哪个会话键（memoryShared 时通常直接传 'shared'）。
 */
export function appendMessage(db: DB, input: {
  sessionKey: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  senderId?: string | null;
  senderName?: string | null;
  msgId?: string | null;
  senderRole?: string | null;
  senderTitle?: string | null;
  dialogTag?: string | null;
  replyToId?: number;
  quoteContext?: string | null;
  /** 只有真实消息/实际已交付正文为 true；跳过/失败/调度必须为 false。 */
  chatVisible?: boolean;
  /** 共享桶仍保留来源，群总结只允许按本字段读取。 */
  originSessionKey?: string;
}): number {
  const columns = messageColumns(db);
  let origin = input.originSessionKey ?? (input.sessionKey === SHARED_KEY ? null : input.sessionKey);
  const linked = input.replyToId !== undefined;
  if (linked) {
    if (!Number.isSafeInteger(input.replyToId) || input.replyToId! <= 0 || input.role !== 'assistant') {
      throw new Error('回复目标必须是有效 user 消息');
    }
    const target = db.prepare('SELECT * FROM messages WHERE id = ?').get(input.replyToId!) as Row | undefined;
    if (!target || target.role !== 'user' || target.session_key !== input.sessionKey) {
      throw new Error('回复目标不属于本会话 user 消息');
    }
    if (origin === null && target.origin_session_key != null) origin = str(target.origin_session_key);
    if (input.originSessionKey !== undefined && target.origin_session_key != null && input.originSessionKey !== target.origin_session_key) {
      throw new Error('回复来源不属于目标会话');
    }
  }
  const visible = input.role !== 'system' && (input.chatVisible ?? isChatMessage(input as unknown as Row));
  const quote = parseQuoteContext(input.quoteContext);
  if (input.quoteContext && (!quote || input.role !== 'user' || quote.sessionKey !== origin)) throw new Error('引用资料不属于原消息会话');
  const extraColumns = [...(linked ? ['reply_to_id'] : []), ...(columns.has('quote_context') ? ['quote_context'] : []), ...(columns.has('chat_visible') ? ['chat_visible'] : []), ...(columns.has('origin_session_key') ? ['origin_session_key'] : [])];
  const extraValues = [...(linked ? [input.replyToId!] : []), ...(columns.has('quote_context') ? [quote ? JSON.stringify(quote) : null] : []), ...(columns.has('chat_visible') ? [visible ? 1 : 0] : []), ...(columns.has('origin_session_key') ? [origin] : [])];
  // 手工旧测试表没有新增列时继续兼容；生产库由 migrate 显式持久化。
  const res = db.prepare(`
    INSERT INTO messages (session_key, role, content, sender_id, sender_name, msg_id, sender_role, sender_title, dialog_tag, created_at${extraColumns.map(c => `, ${c}`).join('')})
    VALUES (?,?,?,?,?,?,?,?,?,?${extraColumns.map(() => ',?').join('')})
  `).run(
    input.sessionKey,
    input.role,
    input.content ?? '',
    input.senderId ?? null,
    input.senderName ?? null,
    input.msgId ?? null,
    input.senderRole ?? null,
    input.senderTitle ?? null,
    input.dialogTag ?? null,
    Date.now(),
    ...extraValues,
  );
  const id = Number(res.lastInsertRowid);
  // 表不能无限长：每写 50 条顺手清一次最老的超额记录（保留最近 maxRows 条）
  if (id % 50 === 0) pruneMessages(db, MAX_ROWS);
  return id;
}

/** 私有协议只接受显式来源和完整 assistant/tool 链；错误不带任何协议正文。 */
function validScope(scope: unknown): scope is string {
  return typeof scope === 'string' && scope.length > 0 && scope.length <= 512
    && scope.trim() === scope && !/[\s\u0000-\u001f\u007f]/u.test(scope);
}

function validateProtocol(value: unknown, scope: string, assistantId: number): LLMMessage[] {
  if (!validScope(scope) || !Array.isArray(value) || value.length === 0) throw new Error('无效助手协议');
  const pending = new Set<string>();
  const seen = new Set<string>();
  const result: LLMMessage[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('无效助手协议');
    // 无工具的 assistant 已经结束本次协议，后面不能再拼接另一个独立回复。
    if (result.at(-1)?.role === 'assistant' && !result.at(-1)?.tool_calls) throw new Error('助手协议包含多次结束');
    const m = raw as Record<string, unknown>;
    const allowed = ['role', 'content', 'name', 'reasoning_content', 'tool_calls', 'tool_call_id', 'providerScope', 'sourceId'];
    if (Object.keys(m).some(k => !allowed.includes(k))
      || typeof m.content !== 'string'
      || m.name !== undefined && typeof m.name !== 'string'
      || m.providerScope !== undefined && m.providerScope !== scope
      || m.sourceId !== undefined && m.sourceId !== assistantId) throw new Error('助手协议来源或类型无效');
    const copy: LLMMessage = { role: 'assistant', content: m.content, providerScope: scope };
    if (m.name !== undefined) copy.name = m.name as string;
    if (m.role === 'assistant') {
      if (pending.size || m.tool_call_id !== undefined
        || m.reasoning_content !== undefined && typeof m.reasoning_content !== 'string') throw new Error('助手协议链无效');
      if (m.reasoning_content !== undefined) copy.reasoning_content = m.reasoning_content as string;
      if (m.tool_calls !== undefined) {
        if (!Array.isArray(m.tool_calls) || m.tool_calls.length === 0) throw new Error('助手工具协议无效');
        copy.tool_calls = m.tool_calls.map((rawCall: unknown) => {
          if (!rawCall || typeof rawCall !== 'object') throw new Error('助手工具协议无效');
          const c = rawCall as Record<string, unknown>;
          const f = c.function as Record<string, unknown> | undefined;
          if (typeof c.id !== 'string' || !c.id.trim() || seen.has(c.id) || c.type !== 'function'
            || !f || typeof f !== 'object' || typeof f.name !== 'string' || !f.name.trim()
            || typeof f.arguments !== 'string'
            || Object.keys(c).some(k => !['id', 'type', 'function'].includes(k))
            || Object.keys(f).some(k => !['name', 'arguments'].includes(k))) throw new Error('助手工具协议无效');
          seen.add(c.id); pending.add(c.id);
          return { id: c.id, type: 'function', function: { name: f.name, arguments: f.arguments } };
        });
      }
    } else if (m.role === 'tool') {
      if (m.reasoning_content !== undefined || m.tool_calls !== undefined
        || typeof m.tool_call_id !== 'string' || !pending.has(m.tool_call_id)) throw new Error('工具结果未配对');
      copy.role = 'tool'; copy.tool_call_id = m.tool_call_id;
      pending.delete(m.tool_call_id);
    } else throw new Error('助手协议不得包含 user/system');
    result.push(copy);
  }
  if (pending.size || result.at(-1)?.role !== 'assistant' || result.at(-1)?.tool_calls) throw new Error('助手协议未完成');
  return result;
}

export function saveAssistantProtocol(db: DB, assistantId: number, providerScope: string, messages: readonly LLMMessage[]): void {
  if (!Number.isSafeInteger(assistantId) || assistantId <= 0 || !validScope(providerScope)) throw new Error('助手协议归属无效');
  const owner = db.prepare('SELECT role FROM messages WHERE id = ?').get(assistantId) as Row | undefined;
  if (owner?.role !== 'assistant') throw new Error('助手协议必须归属已保存的 assistant');
  const protocol = validateProtocol(messages, providerScope, assistantId);
  db.prepare(`INSERT INTO assistant_protocols (assistant_id, provider_scope, messages_json) VALUES (?,?,?)
    ON CONFLICT(assistant_id) DO UPDATE SET provider_scope=excluded.provider_scope, messages_json=excluded.messages_json`)
    .run(assistantId, providerScope, JSON.stringify(protocol));
}

function hasTable(db: DB, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

/** foreign_keys 关闭的手工测试库也显式清理；旧库没有独立表时不碰它。 */
function cleanProtocolOrphans(db: DB): void {
  if (hasTable(db, 'assistant_protocols')) {
    db.exec('DELETE FROM assistant_protocols WHERE assistant_id NOT IN (SELECT id FROM messages WHERE role=\'assistant\')');
  }
  cleanStickerDeliveryOrphans(db);
}

/** 消息表总行数上限，超出后从最老的开始删，保证库不会撑爆硬盘 */
export const MAX_ROWS = 200000; // 现在每条群消息都存，3 万条只够两三天，放到 20 万（约 150MB）

/** 手动裁剪：保留最近 maxRows 条，返回删掉的条数 */
export function pruneMessages(db: DB, maxRows = MAX_ROWS): number {
  const cap = Math.floor(Number(maxRows));
  if (!Number.isFinite(cap) || cap <= 0) return 0;
  const total = (db.prepare('SELECT COUNT(*) AS c FROM messages').get() as Row).c;
  const n = Number(total);
  if (!Number.isFinite(n) || n <= cap) { cleanProtocolOrphans(db); return 0; }
  const extra = n - cap;
  const res = db.prepare('DELETE FROM messages WHERE id IN (SELECT id FROM messages ORDER BY id ASC LIMIT ?)').run(extra);
  const removed = Number(res.changes ?? 0);
  cleanProtocolOrphans(db);
  if (removed > 0) log.info(`消息表已到上限，清理最旧的 ${removed} 条`);
  return removed;
}

/** 会话实际读写记忆用的键：共享记忆的会话统一落到 'shared' */
export function effectiveKey(session: Session): string {
  return session.memoryShared ? SHARED_KEY : session.key;
}

/** 最近 limit 条，按时间正序（旧 → 新）返回 */
export function recentMessages(db: DB, session: Session, limit: number): StoredMessage[] {
  const n = Math.floor(Number(limit));
  if (!Number.isFinite(n) || n <= 0) return [];
  const rows = db.prepare(`
    SELECT * FROM messages WHERE session_key = ? ORDER BY id DESC LIMIT ?
  `).all(effectiveKey(session), n) as Row[];
  // id 自增即插入顺序，比 created_at 更稳（同毫秒也不乱）
  return rows.map(rowToMessage).reverse();
}

/** 总结专用：按原始会话隔离，即便 memoryShared 也绝不读取其它群或归属未知的旧 shared。 */
export function recentChatMessages(db: DB, session: Session, limit: number): ChatStoredMessage[] {
  const n = Math.floor(Number(limit));
  if (!Number.isFinite(n) || n <= 0) return [];
  const origin = messageColumns(db).has('origin_session_key') ? 'origin_session_key' : 'session_key';
  const rows = db.prepare(`SELECT * FROM messages WHERE ${origin}=? AND ${chatVisibleSql(db)} ORDER BY id DESC LIMIT ?`)
    .all(session.key, n) as Row[];
  return rows.reverse().map(rowToMessage);
}

/** 数量足量取；maxTokens 仅保留旧调用兼容，永不粗估/裁剪。目标和完整协议链仍强校验。 */
export function buildContext(db: DB, session: Session, opts: {
  limit: number; maxTokens?: number; masterIds?: readonly string[]; targetId?: number; providerScope?: string;
  /** Default true for search mode; direct mode reads image facts only on an explicit follow-up. */
  stickerFacts?: boolean;
}): LLMMessage[] {
  let target: Row | undefined;
  if (opts.targetId !== undefined) {
    target = Number.isSafeInteger(opts.targetId) && opts.targetId > 0
      ? db.prepare('SELECT * FROM messages WHERE id=?').get(opts.targetId) as Row | undefined : undefined;
    if (!target || target.role !== 'user' || target.session_key !== effectiveKey(session)) {
      throw new Error('上下文目标不是本会话有效 user 消息');
    }
  }
  const requested = Math.floor(Number(opts.limit));
  const limit = target && isChatMessage(target) ? Math.max(1, Number.isFinite(requested) ? requested : 1)
    : Math.max(0, Number.isFinite(requested) ? requested : 0);
  const rows = contextChatRows(db, session, limit, opts.targetId);
  // synthetic user 是当前调度目标，不是历史聊天；强制末尾附上且不消耗 limit。
  if (target && !isChatMessage(target)) rows.push(rowToMessage(target));
  return [...runtimeSafetyContext(db, session, rows, opts.targetId), ...replayContext(db, rows, opts)];
}

/** 失败/群管安全状态以 system 单独携带，不伪装 assistant，不占聊天条数/回放失败协议。 */
function runtimeSafetyContext(db: DB, session: Session, rows: readonly ChatStoredMessage[], targetId?: number): LLMMessage[] {
  const bound = targetId ?? Number.MAX_SAFE_INTEGER;
  const safety: LLMMessage[] = [];
  const figures = recentFigureDeliveryContext(db, session.key, bound);
  if (figures) safety.push({ role: 'system', content: figures });
  // 只给本次实际选中的历史 user 加结束锁；窗外请求没有进入上下文，不必无限积累失败ID。
  // JSON 数组避免历史数量较大时触发 SQLite 绑定变量数量上限。
  const userIds = rows.filter(r => r.role === 'user' && r.id < bound).map(r => r.id);
  if (userIds.length && messageColumns(db).has('reply_to_id')) {
    const failed = db.prepare(`SELECT DISTINCT u.id FROM messages m JOIN messages u
      ON u.id=m.reply_to_id AND u.role='user' AND u.session_key=m.session_key
      WHERE m.session_key=? AND m.role='assistant' AND m.content=? AND NOT ${chatVisibleSql(db, 'm')}
        AND u.id IN (SELECT value FROM json_each(?)) ORDER BY u.id`)
      .all(effectiveKey(session), FAILED_TASK_NOTE, JSON.stringify(userIds)) as Row[];
    if (failed.length) safety.push({ role: 'system', content: `【任务结束安全状态，不是聊天】sourceId=${failed.map(r => num(r.id)).join(',')} 的请求已处理失败且结束；不要补答、重试或重发这些历史请求。当前仅处理末尾指定目标。` });
  }
  // 历史群管失败留档但不回放：一次动作的结果不代表当前权限。
  return safety;
}

function contextChatRows(db: DB, session: Session, limit: number, targetId?: number): ChatStoredMessage[] {
  if (limit <= 0) return [];
  const linked = messageColumns(db).has('reply_to_id');
  if (targetId === undefined) {
    const rows = db.prepare(`SELECT m.* FROM messages m WHERE m.session_key=? AND ${chatVisibleSql(db, 'm')}
      ORDER BY m.id DESC LIMIT ?`).all(effectiveKey(session), limit) as Row[];
    return rows.reverse().map(rowToMessage);
  }
  // SQL 先过滤可见聊天再 limit。linked assistant 只跟随有效旧 user，不可泄露未来或已删除目标。
  const rows = linked ? db.prepare(`
    SELECT m.* FROM messages m
    LEFT JOIN messages u ON u.id=m.reply_to_id AND u.role='user' AND u.session_key=m.session_key
    WHERE m.session_key=? AND ${chatVisibleSql(db, 'm')} AND (
      (m.role='user' AND m.id<=?) OR
      (m.role='assistant' AND m.reply_to_id IS NULL AND m.id<?) OR
      (m.role='assistant' AND u.id<?)
    )
    ORDER BY CASE WHEN m.role='assistant' AND m.reply_to_id IS NOT NULL THEN m.reply_to_id ELSE m.id END DESC,
      CASE WHEN m.role='assistant' AND m.reply_to_id IS NOT NULL THEN 1 ELSE 0 END DESC, m.id DESC LIMIT ?
  `).all(effectiveKey(session), targetId, targetId, targetId, limit) as Row[]
    : db.prepare(`SELECT m.* FROM messages m WHERE m.session_key=? AND m.id<=? AND ${chatVisibleSql(db, 'm')}
      ORDER BY m.id DESC LIMIT ?`).all(effectiveKey(session), targetId, limit) as Row[];
  return rows.reverse().map(rowToMessage);
}

function replayContext(db: DB, rows: ChatStoredMessage[], opts: {
  masterIds?: readonly string[]; targetId?: number; providerScope?: string; stickerFacts?: boolean;
}): LLMMessage[] {
  const protocolTable = validScope(opts.providerScope) && hasTable(db, 'assistant_protocols');
  const groups: LLMMessage[][] = [];
  for (const row of rows) {
    let group = [toLLMMessage(row, db, opts.masterIds ?? [])];
    if (row.role === 'assistant' && protocolTable) {
      try {
        const stored = db.prepare('SELECT provider_scope, messages_json FROM assistant_protocols WHERE assistant_id=?').get(row.id) as Row | undefined;
        if (stored && stored.provider_scope === opts.providerScope && typeof stored.messages_json === 'string') {
          const protocol = validateProtocol(JSON.parse(stored.messages_json), opts.providerScope!, row.id);
          // 群禁言工具链只在本轮反馈；历史用公开回复取代整组调用及结果。
          if (!protocol.some(m => m.tool_calls?.some(c => MUTE_TOOLS.has(c.function.name)))) {
            group = protocol;
          }
        }
      } catch { /* 私有元数据损坏/非法时仅退回可见正文，不记录原始内容。 */ }
    }
    // Append after the entire assistant/tool protocol atom, never between a tool call and its result.
    // A shared row without a trustworthy original session must not borrow another group's facts.
    if (opts.stickerFacts !== false && row.role === 'assistant' && row.originSessionKey) {
      const delivered = stickerDeliveryContext(db, row.originSessionKey, row.id);
      if (delivered) group.push({ role: 'system', content: delivered });
    }
    if (opts.targetId !== undefined) group = group.map(m => ({ ...m, sourceId: row.id }));
    if (group[0]?.role === 'system' && !group[0].content.trim()) continue;
    groups.push(group);
  }
  // 每个可见 assistant 对应完整协议原子组；reasoning/tool 不增加聊天计数，绝不裁剪。
  return groups.flat();
}

/** 清空记忆：key 省略 = 清全部；返回删除条数 */
export function clearMemory(db: DB, key?: string): number {
  const res = key === undefined || key === null
    ? db.prepare('DELETE FROM messages').run()
    : db.prepare('DELETE FROM messages WHERE session_key = ?').run(key);
  const n = Number(res.changes);
  cleanStickerDeliveryOrphans(db, key ?? undefined, key === undefined || key === null);
  cleanProtocolOrphans(db);
  log.info(`清空记忆：${key ? key : '全部会话'}，删除 ${n} 条`);
  return n;
}

/** 记忆条数：key 省略 = 全库 */
export function messageCount(db: DB, key?: string): number {
  const row = (key === undefined || key === null
    ? db.prepare('SELECT COUNT(*) AS n FROM messages').get()
    : db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_key = ?').get(key)) as Row | undefined;
  return num(row?.n);
}

/** 关键词搜索，返回最新的在前，方便「翻历史」直接看最近的 */
export function searchHistory(db: DB, keyword: string, limit: number): StoredMessage[] {
  const kw = String(keyword ?? '').trim();
  const n = Math.floor(Number(limit));
  if (!kw || !Number.isFinite(n) || n <= 0) return [];
  const rows = db.prepare(`
    SELECT * FROM messages WHERE content LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT ?
  `).all(`%${likeEsc(kw)}%`, n) as Row[];
  return rows.map(rowToMessage);
}

/** AI 历史检索固定条数；面板搜索仍沿用独立的分页数量。 */
export const HISTORY_TOOL_LIMIT = 500;

/** 当前会话关键词检索，最新在前；正文原样返回，不截断。 */
export function searchSessionHistory(db: DB, sessionKey: string, keyword: string): StoredMessage[] {
  const kw = String(keyword ?? '').trim();
  if (!kw) return [];
  const rows = db.prepare(`
    SELECT * FROM messages WHERE session_key = ? AND content LIKE ?
    ORDER BY id DESC LIMIT ?
  `).all(sessionKey, `%${kw}%`, HISTORY_TOOL_LIMIT) as Row[];
  return rows.map(rowToMessage);
}

/** 全库概览：总条数 + 有记忆的会话数 */
export function historyStats(db: DB): { total: number; sessions: number } {
  const row = db.prepare(`
    SELECT COUNT(*) AS total, COUNT(DISTINCT session_key) AS sessions FROM messages
  `).get() as Row | undefined;
  return { total: num(row?.total), sessions: num(row?.sessions) };
}

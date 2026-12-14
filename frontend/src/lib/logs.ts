import type { LogsData } from './types';

export const LOG_MEMORY_LIMIT = 1200;
export const LOG_DISPLAY_LIMIT = 800;
export const LOG_LEVELS = ['TRACE', 'DEBUG', 'INFO', 'SUCCESS', 'WARN', 'ERROR'] as const;
export type LogLevel = typeof LOG_LEVELS[number];
export const LOG_LEVEL_LABELS: Record<LogLevel, string> = {
  TRACE: '追踪', DEBUG: '调试', INFO: '信息', SUCCESS: '成功', WARN: '警告', ERROR: '错误',
};
/** 允许少量像素误差；只有停在底部时才自动跟随新增内容。 */
export function isLogAtEnd(scrollTop: number, clientHeight: number, scrollHeight: number): boolean {
  return scrollHeight - clientHeight - scrollTop <= 24;
}
export const LOG_MODULE_LABELS: Record<string, string> = {
  pipeline: '消息处理', main: '主程序', onebot: 'QQ 连接', llm: '语言模型', render: '消息渲染',
  imagebook: '图片库', memory: '会话记忆', tools: '工具调用', favor: '好感度', ignore: '不理名单',
  tags: '回复指令', panel: '管理面板', 'chat-summary': '聊天总结',
};
export const LOG_TOOL_LABELS: Record<string, string> = {
  ban_member: '禁言成员', unban_member: '解除禁言', set_whole_ban: '全员禁言', recall_message: '撤回消息',
  get_muted_list: '查看禁言名单', set_favor: '设置好感度', add_favor: '调整好感度', clear_memory: '清空记忆',
  search_history: '搜索聊天记录', summarize_group_chat: '总结群聊', get_member_info: '查看成员信息',
  list_ignore: '查看不理名单', favor_rank: '好感度排行',
};
export function translateLogTools(text: string): string {
  return text.replace(/[（(][^）)\n]*[）)]|\b(?:ban_member|unban_member|set_whole_ban|recall_message|get_muted_list|set_favor|add_favor|clear_memory|search_history|summarize_group_chat|get_member_info|list_ignore|favor_rank)\b/g, name => LOG_TOOL_LABELS[name] ?? name);
}
export interface LogContext {
  sessionKey: string; sessionName: string; type: 'group' | 'private'; targetId: string;
  senderId: string; senderName: string; messageId: string; taskId?: string | number;
}
export interface LogImage { id: string }
export interface LogSource {
  messageId: string; senderId: string; senderName: string; text: string;
  images?: LogImage[]; quoted?: LogSource;
}
export interface LogVisionItem {
  key: string; index: number; status: 'processing' | 'retrying' | 'success' | 'failed';
  cacheHit?: boolean; description?: string; reason?: string; source: LogSource;
}
export interface LogEvent {
  v: 1; kind: 'received' | 'trigger' | 'processing' | 'vision' | 'reply' | 'skip' | 'tool' | 'error' | 'action' | 'notice'; message: string;
  context?: LogContext;
  source?: LogSource; incoming?: LogSource; replyImages?: LogImage[];
  reply?: string; details?: string; vision?: { items: LogVisionItem[] };
}
export interface LogRow {
  id: string; time: string; level: LogLevel; module: string; message: string; raw: string;
  label: string; hidden: boolean; event?: LogEvent;
  groupRoleCheck?: string; modelDiagnostic?: true;
  /** Original immutable records; filters inspect every node after aggregation. */
  nodes?: LogRow[];
}
export interface LogBuffer {
  rows: LogRow[];
  offset: number;
  fileSize: number;
  file: string | null;
  initialized: boolean;
  nextId: number;
}

export function createLogBuffer(nextId = 0): LogBuffer {
  return { rows: [], offset: 0, fileSize: 0, file: null, initialized: false, nextId };
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function strings(value: Record<string, unknown>, keys: string[]): boolean {
  return keys.every(key => typeof value[key] === 'string');
}
/** Only opaque backend IDs can become image URLs. Never inspect content for URLs. */
export function logImageUrl(id: string): string | undefined {
  return /^[a-fA-F0-9]{64}$/.test(id) ? `/api/log-images/${id}` : undefined;
}
function validImages(value: unknown): boolean {
  return Array.isArray(value) && value.every(image => object(image) && typeof image.id === 'string');
}
function validSource(value: unknown, depth = 0): boolean {
  return object(value) && strings(value, ['messageId', 'senderId', 'senderName', 'text']) &&
    (value.images === undefined || validImages(value.images)) &&
    (value.quoted === undefined || (depth < 2 && validSource(value.quoted, depth + 1)));
}
/** Invalid/unsupported envelopes stay readable as ordinary raw text, never throw away evidence. */
function parseEvent(text: string): LogEvent | undefined {
  if (!text.startsWith('@event ')) return;
  try {
    const value: unknown = JSON.parse(text.slice(7));
    if (!object(value) || value.v !== 1 || !['received', 'trigger', 'processing', 'vision', 'reply', 'skip', 'tool', 'error', 'action', 'notice'].includes(String(value.kind)) || typeof value.message !== 'string') return;
    if (value.context !== undefined && (!object(value.context) || !strings(value.context, ['sessionKey', 'sessionName', 'targetId', 'senderId', 'senderName', 'messageId']) || !['group', 'private'].includes(String(value.context.type)) || (value.context.taskId !== undefined && typeof value.context.taskId !== 'string' && !(typeof value.context.taskId === 'number' && Number.isSafeInteger(value.context.taskId))))) return;
    if (['source', 'incoming'].some(key => value[key] !== undefined && !validSource(value[key]))) return;
    if (value.vision !== undefined && (!object(value.vision) || !Array.isArray(value.vision.items) || !value.vision.items.every(item =>
      object(item) && typeof item.key === 'string' && Number.isSafeInteger(item.index) && Number(item.index) >= 1 &&
      ['processing', 'retrying', 'success', 'failed'].includes(String(item.status)) &&
      (item.cacheHit === undefined || typeof item.cacheHit === 'boolean') &&
       (item.description === undefined || typeof item.description === 'string') &&
       (item.reason === undefined || typeof item.reason === 'string') && validSource(item.source)))) return;
    if (value.kind === 'vision' && value.vision === undefined) return;
    if (value.replyImages !== undefined && !validImages(value.replyImages)) return;
    if (['reply', 'details'].some(key => value[key] !== undefined && typeof value[key] !== 'string')) return;
    return value as unknown as LogEvent;
  } catch { return; }
}

/** Only backend operational notices in their original trusted module are legacy actions.
 * Never inspect source/reply/user @text, and never infer identity from the action's target. */
function legacyOperation(event: LogEvent, scope: string): LogEvent {
  if (event.kind !== 'notice') return event;
  const message = event.message.replace(/^\[(?:g|p):[^\]\n]+\]\s*/, '').replace(/^msgId=\S+\s+task=\S+\s+/, '');
  const module = scope.toLowerCase();
  if (module === 'pipeline' && /^[^\n：:]+ 已被标记为?不理[，,]跳过[。！!]?$/.test(message)) return { ...event, kind: 'skip' };
  const favor = /^(?:好感[：:]|好感\s+-?\d+(?:[：:]|\s+→)|好感评估[：:]\+0（无变动，已完成打分）$|好感设定\s|手动设置好感\s|老大下令\s+-?\d+\s+→)/.test(message);
  const ignore = /^(?:(?:不理|解除不理)[：:]|[^\n]+ 第 \d+ 次标记不理\s|[^\n]+ 解除不理\s|标记不理失败[：:])/.test(message);
  if ((['favor', 'pipeline'].includes(module) && favor) || (module === 'ignore' && ignore)) return { ...event, kind: 'action' };
  return event;
}

/** Parsing is independent of React and never interprets messages as HTML. One server item = one row. */
export function parseLogLine(raw: string, id: string): LogRow {
  const match = raw.match(/^\d{4}-\d{2}-\d{2}[ T](\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?) \[(\w+)\s*\] \[([^\]]+)\] ?([\s\S]*)$/);
  const fallback = raw.match(/^\[(TRACE|DEBUG|INFO|SUCCESS|WARN|ERROR)\b\s*\]\s*/i);
  const reported = (match?.[2] ?? fallback?.[1] ?? 'INFO').toUpperCase();
  let level: LogLevel = LOG_LEVELS.includes(reported as LogLevel) ? reported as LogLevel : 'INFO';
  const scope = match?.[3] ?? '';
  let message = match?.[4] ?? (fallback ? raw.slice(fallback[0].length) : raw);
  let encodedText = false;
  if (message.startsWith('@text ')) {
    try { const decoded: unknown = JSON.parse(message.slice(6)); if (typeof decoded === 'string') { message = decoded; encodedText = true; } } catch { /* Keep malformed payload verbatim. */ }
  }
  // @text is always literal, even when the original text happens to start with @event.
  const parsedEvent = encodedText ? undefined : parseEvent(message);
  const event = parsedEvent ? legacyOperation(parsedEvent, scope) : undefined;
  if (event) message = event.message.replace(/^\[(?:g|p):[^\]\n]+\]\s*/, '').replace(/^msgId=\S+\s+task=\S+\s+/, '');
  const legacyReply = !event && /^(?:\[[^\]\n]+\]\s*)?(?:柚子回复|机器人回复)(?!失败)/.test(message);
  if (event?.kind === 'error') level = 'ERROR';
  else if (event?.kind === 'reply' && level !== 'ERROR') level = 'SUCCESS';
  else if (event?.kind === 'skip' && level !== 'ERROR' && level !== 'WARN') level = 'INFO';
  else if (level === 'INFO' && legacyReply) level = 'SUCCESS';
  const label = level === 'ERROR' ? '错误' : event ? { received: '收到', trigger: '触发', processing: '处理中', vision: '识图', reply: '回复', skip: '跳过', tool: '工具', error: '错误', action: '操作', notice: LOG_LEVEL_LABELS[level] }[event.kind]
    : legacyReply && level === 'SUCCESS' ? '回复' : LOG_LEVEL_LABELS[level];
  // Hide only known old pipeline bookkeeping, never arbitrary success/error text or actual skips.
  const legacyBody = (event?.message ?? message).replace(/^\[[^\]\n]+\]\s*/, '');
  const normalizedBody = legacyBody.replace(/^msgId=\S+\s+task=\S+\s+/, '').trim();
  const hidden = scope.toLowerCase() === 'pipeline' && level !== 'ERROR' && level !== 'WARN' && (
    ((!event || event.kind === 'notice') && (
      /^(?:msgId=\S+\s+task=\S+\s+)(?:排队|处理中|成功(?:（跳过）)?)\s*$/.test(legacyBody) ||
      /^是否判断[：:]/.test(legacyBody) || /^图片回复[：:]\s*触发msgId=/.test(legacyBody) ||
      (!encodedText && level === 'INFO' && (/^选取(?:引用消息里的|本会话最近的)\s*\d+\s*张图$/.test(normalizedBody) ||
        /^图片\s*\d+\s*张[：:]\s*成功\s*\d+[，,]\s*内容缓存\s*\d+[，,]\s*失败\s*\d+$/.test(normalizedBody)))
    )) || ((!event || ['notice', 'skip'].includes(event.kind)) && /^(?:不回复[：:]\s*)?未命中任何触发[。！!]?$/.test(normalizedBody))
  );
  // Old session/task prefixes are internal identifiers too; raw remains available in collapsed details.
  if (!event && scope.toLowerCase() === 'pipeline') message = message.replace(/^\[(?:g|p):[^\]\n]+\]\s*/, '').replace(/^msgId=\S+\s+task=\S+\s+/, '');
  // Narrow compatibility for old operational pipeline messages, including enriched notices.
  // Keep the English identifier in parentheses, but never rewrite reply/source text or literal @text.
  const legacyToolOperation = !encodedText && !legacyReply && (!event || event.kind === 'notice') &&
    ['pipeline', 'tools'].includes(scope.toLowerCase()) && /^(?:模型请求工具|调用工具)[：:]/.test(message);
  if (legacyToolOperation) {
    message = message.replace(/[（(][^）)\n]*[）)]|\b[a-z]+(?:_[a-z]+)+\b/g, name => LOG_TOOL_LABELS[name] ? `${LOG_TOOL_LABELS[name]}（${name}）` : name);
  } else if (event?.kind === 'tool' || event?.kind === 'action' || (!encodedText && !event && scope.toLowerCase() === 'tools')) message = translateLogTools(message);
  const role = !encodedText && (!event || (event.kind === 'notice' && event.context?.type === 'group')) && scope.toLowerCase() === 'pipeline'
    ? /^群身份检测[：:]\s*(owner|admin|member)(（查询失败，按普通成员）)?$/.exec(message) : undefined;
  const groupRoleCheck = role ? `群身份检测：${role[1] === 'owner' ? '群主' : role[1] === 'admin' ? '管理员' : '普通成员'}${role[2] ? '（查询失败，按普通成员处理）' : ''}` : undefined;
  const modelDiagnostic = !encodedText && scope.toLowerCase() === 'llm' && event?.kind === 'notice' && /^(?:模型|识图)调用诊断\s/.test(message);
  return { id, time: match?.[1].slice(0, 8) ?? '', level, module: LOG_MODULE_LABELS[scope.toLowerCase()] ?? scope,
    message: groupRoleCheck ?? message, raw, label, hidden, ...(event ? { event } : {}),
    ...(groupRoleCheck ? { groupRoleCheck } : {}), ...(modelDiagnostic ? { modelDiagnostic: true } : {}) };
}

/** Old diagnostics already contain a sanitized archive excerpt. Format its safe error fields only. */
export function logDetailText(row: LogRow): string | undefined {
  const details = row.event?.details;
  if (!details) return;
  if (!row.modelDiagnostic) return translateLogTools(details);
  try {
    const archive: unknown = JSON.parse(details.split('\n', 1)[0]!);
    if (!object(archive) || !object(archive.record) || archive.record.outcome !== 'rejected') return details;
    const record = archive.record;
    const candidate = Object.hasOwn(record, 'panelError') ? record.panelError : record.response;
    const response = object(candidate) ? candidate : {};
    const nested = object(response.error) ? response.error : {};
    const scalar = (value: unknown) => {
      const text = typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
      return /^[\w.:-]{1,128}$/.test(text) && !/^sk-/i.test(text) ? text : undefined;
    };
    const errorCode = scalar(nested.code) ?? scalar(response.code) ?? scalar(response.error) ?? scalar(nested.status) ?? scalar(response.status);
    const code = [...new Set([errorCode, scalar(nested.type ?? response.type)].filter(Boolean))].join(' / ');
    const value = nested.message ?? response.message ?? (!errorCode ? response.error : undefined);
    const message = typeof value === 'string' && !/^\s*(?:\{|\[)|<\/?[a-z][^>]*>|data\s*:\s*image|["']?(?:prompt|messages|reasoning_content|request[_ -]?body|input|headers)["']?\s*[:=]/i.test(value)
      ? value.replace(/https?:\/\/\S+/gi, '[链接已隐藏]').slice(0, 4096) : undefined;
    const role = record.route === 'primary' ? '主模型' : record.route === 'fallback' ? '备用模型' : record.kind === 'vision' ? '识图模型' : '模型';
    const lines = [typeof record.model === 'string' && `${role}：${record.model}`,
      typeof record.httpStatus === 'number' && `HTTP ${record.httpStatus}`,
      code && `上游错误码：${code}`, message && `上游原文：${message}`,
      scalar(nested.param ?? response.param) && `参数：${scalar(nested.param ?? response.param)}`,
      scalar(nested.request_id ?? response.request_id ?? response.requestId) && `上游请求编号：${scalar(nested.request_id ?? response.request_id ?? response.requestId)}`,
      !message && !code && typeof record.failure === 'string' && `失败原因：${record.failure.replace(/（(?:响应)?详情已隐藏）$/, '')}`,
      scalar(archive.id) && `诊断编号：${scalar(archive.id)}`].filter(Boolean);
    return lines.length ? lines.join('\n') : details;
  } catch { return details; }
}

function isOffset(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** nextOffset is a byte cursor at a complete newline, NOT fileSize or a JS string length. */
export function reconcileLogBatch(previous: LogBuffer, batch: LogsData): { buffer: LogBuffer; reread: boolean } {
  if (!Array.isArray(batch.lines) || batch.lines.some(line => typeof line !== 'string') ||
      !isOffset(batch.fileSize) || (batch.file !== null && typeof batch.file !== 'string')) {
    throw new Error('日志响应格式异常');
  }
  // The server omits nextOffset only when there is no log file.
  const offset = batch.file === null ? 0 : batch.nextOffset;
  if (!isOffset(offset) || offset > batch.fileSize) throw new Error('日志游标无效');
  const rotated = previous.initialized && (batch.file !== previous.file ||
    batch.fileSize < previous.fileSize || offset < previous.offset);
  if (rotated) {
    // The response may have read from an old byte cursor in a replacement file.
    // Discard it and explicitly request tailOff=0, instead of appending mixed files.
    return { buffer: createLogBuffer(previous.nextId), reread: true };
  }
  const incoming = batch.lines.slice(-LOG_MEMORY_LIMIT);
  const nextId = previous.nextId + incoming.length;
  // Equal cursors are allowed for an empty/partial file; repeated batches must not duplicate rows.
  const append = !previous.initialized || offset > previous.offset;
  const rows = append && incoming.length
    ? [...previous.rows, ...incoming.map((line, index) => parseLogLine(line, String(previous.nextId + index)))].slice(-LOG_MEMORY_LIMIT)
    : previous.rows;
  return {
    buffer: { rows, offset, fileSize: batch.fileSize, file: batch.file, initialized: true, nextId: append ? nextId : previous.nextId },
    reread: false,
  };
}

/** Compatibility is intentionally narrow: ordinary notices are not lifecycle events. */
export function logEventKind(event: LogEvent): LogEvent['kind'] {
  if (event.kind !== 'notice') return event.kind;
  const message = event.message.replace(/^\[(?:g|p):[^\]\n]+\]\s*/, '').replace(/^msgId=\S+\s+task=\S+\s+/, '');
  return /^收到消息(?:[：:]|$)/.test(message) ? 'received' : /^触发[：:]/.test(message) ? 'trigger' : 'notice';
}
/** Identity comes only from the event context, never source, timestamps, or nearby people. */
export function logIdentity(event: LogEvent): string | undefined {
  const c = event.context;
  if (!c?.sessionKey.trim()) return;
  if (c.messageId.trim() && c.senderId.trim()) return JSON.stringify(['message', c.sessionKey, c.messageId, c.senderId]);
  if (!c.messageId && !c.senderId && c.senderName === '系统调度任务' && c.taskId !== undefined && String(c.taskId).trim()) return JSON.stringify(['task', c.sessionKey, c.taskId]);
}
/** Local view state only; retried is derived from retained records, not a backend contract field. */
export type LogVisionViewItem = LogVisionItem & { retried?: boolean };
/** Keys are opaque backend identity, scoped to this already context-grouped card. */
export function latestVisionItems(nodes: readonly LogRow[]): LogVisionViewItem[] {
  const items = new Map<string, LogVisionViewItem>();
  for (const node of nodes) for (const item of node.event?.vision?.items ?? []) {
    items.set(item.key, { ...item, retried: item.status === 'retrying' || items.get(item.key)?.retried === true });
  }
  return [...items.values()].sort((a, b) => a.index - b.index);
}
export function visionItemLabel(item: LogVisionViewItem): string {
  const status = item.status === 'success' && item.retried ? '识图重试成功' : { processing: '正在识图', retrying: '首次未完成，正在重试', success: '识图成功', failed: '最终失败' }[item.status];
  return `图片${item.index} · ${status}${item.status === 'success' && item.cacheHit ? ' · 使用缓存' : ''}`;
}
function visionSeverity(row: LogRow): LogRow {
  const items = latestVisionItems(row.nodes ?? [row]);
  if (!items.length || row.level === 'ERROR') return row;
  // Retry is transient; only the latest per-image outcome determines vision warning state.
  if (items.some(item => item.status === 'failed' || item.status === 'retrying')) return { ...row, level: 'WARN', label: items.some(item => item.status === 'failed') ? '警告' : '重试中' };
  return row;
}
// Match group role notices only to a delivered reply from the same message AND task.
function groupRoleTaskKey(row: LogRow): string | undefined {
  const context = row.event?.context;
  if (context?.type !== 'group' || context.taskId === undefined || !String(context.taskId).trim()) return;
  const key = logIdentity(row.event!);
  if (key) return JSON.stringify([key, String(context.taskId)]);
}
export function isDeliveredLogReply(row: LogRow): boolean {
  return row.event?.kind === 'reply' || (row.event?.kind === 'error' && (row.event.reply !== undefined || !!row.event.replyImages?.length));
}
export function groupRoleForReply(reply: LogRow, nodes: readonly LogRow[]): string | undefined {
  const key = groupRoleTaskKey(reply);
  return key ? nodes.findLast(node => node.groupRoleCheck && groupRoleTaskKey(node) === key)?.groupRoleCheck : undefined;
}
export function aggregateLogRows(rows: readonly LogRow[], showModelDiagnostics = false): LogRow[] {
  const output: LogRow[] = [];
  const groups = new Map<string, number>();
  const deliveredTasks = new Set(rows.flatMap(row => {
    const key = !row.hidden && isDeliveredLogReply(row) ? groupRoleTaskKey(row) : undefined;
    return key ? [key] : [];
  }));
  for (const row of rows) {
    if (row.hidden || (row.modelDiagnostic && !showModelDiagnostics)) continue;
    if (row.groupRoleCheck) {
      const task = groupRoleTaskKey(row);
      // With no proved reply there is nowhere to display this yet. Keep raw rows in the buffer.
      if (!task || !deliveredTasks.has(task)) continue;
    }
    const key = row.event && (row.groupRoleCheck || logEventKind(row.event) !== 'notice') ? logIdentity(row.event) : undefined;
    if (!key) { output.push(row); continue; }
    const index = groups.get(key);
    if (index === undefined) {
      groups.set(key, output.length);
      output.push({ ...row, id: `event:${key}`, nodes: [row] });
      continue;
    }
    const previous = output[index];
    const nodes = [...(previous.nodes ?? [previous]), row];
    // Faults cannot be painted green by a later successful reply; replies outrank DEBUG/processing.
    const priority = (node: LogRow) => node.level === 'ERROR' ? 6 : node.event?.kind === 'reply' ? 5 : node.level === 'WARN' && node.event?.kind !== 'vision' ? 4 : node.event?.kind === 'skip' ? 3 : ['processing', 'vision'].includes(logEventKind(node.event!)) ? 2 : 1;
    const representative = nodes.reduce((best, node) => priority(node) >= priority(best) ? node : best);
    output[index] = { ...representative, id: previous.id, time: previous.time, nodes };
  }
  // Preserve singleton compatibility for consumers without sacrificing stable lifecycle keys.
  return output.map(row => visionSeverity(row.nodes?.length === 1 ? { ...row.nodes[0], id: row.id } : row));
}
function sourceSearchText(source?: LogSource): string {
  return source ? [source.messageId, source.senderId, source.senderName, source.text, sourceSearchText(source.quoted)].join('\n') : '';
}
/** Aggregate before filtering/capping; any original node (including nested quotes) can match. */
export function filterLogRows(rows: readonly LogRow[], selected: ReadonlySet<string>, search: string, showModelDiagnostics = false): LogRow[] {
  const query = search.trim().toLowerCase();
  return aggregateLogRows(rows, showModelDiagnostics).filter(row => selected.has(row.level) && (!query || latestVisionItems(row.nodes ?? [row]).some(item => visionItemLabel(item).toLowerCase().includes(query)) || (row.nodes ?? [row]).some(node => [
    node.raw, node.module, node.message, node.label, node.event?.reply,
    sourceSearchText(node.event?.source), sourceSearchText(node.event?.incoming),
    ...(node.event?.vision?.items ?? []).flatMap(item => [item.key, visionItemLabel(item), item.description, item.reason, sourceSearchText(item.source)]),
    node.event ? JSON.stringify(node.event) : undefined,
    node.event?.details ? translateLogTools(node.event.details) : undefined, LOG_LEVEL_LABELS[node.level],
  ].some(value => value?.toLowerCase().includes(query))))).slice(-LOG_DISPLAY_LIMIT);
}

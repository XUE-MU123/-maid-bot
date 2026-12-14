// 统一日志：写控制台 + logs/bot.log，面板靠它展示运行状态。
import { appendFileSync, mkdirSync, existsSync, statfsSync, statSync, renameSync, readdirSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { configureDiagnostics } from './llm-diagnostics.ts';
export { recordLLMDiagnostic } from './llm-diagnostics.ts';
export function currentLogContext(): LogContext | undefined { return logContext.getStore(); }

export type Level = 'debug' | 'info' | 'warn' | 'error';

export interface LogContext {
  sessionKey: string;
  sessionName: string;
  type: 'group' | 'private';
  targetId: string;
  senderId: string;
  senderName: string;
  messageId: string;
  taskId?: number;
}

export interface LogImage { id: string }

export interface LogSource {
  messageId: string;
  senderId: string;
  senderName: string;
  text: string;
  images?: LogImage[];
  quoted?: LogSource;
}

export interface LogVisionItem {
  key: string;
  index: number;
  status: 'processing' | 'retrying' | 'success' | 'failed';
  cacheHit?: boolean;
  description?: string;
  reason?: string;
  source: LogSource;
}

export interface LogEvent {
  v: 1;
  kind: 'reply' | 'skip' | 'tool' | 'error' | 'action' | 'notice' | 'received' | 'trigger' | 'processing' | 'vision';
  message: string;
  context?: LogContext;
  source?: LogSource;
  incoming?: LogSource;
  replyImages?: LogImage[];
  reply?: string;
  details?: string;
  vision?: { items: LogVisionItem[] };
}

const logContext = new AsyncLocalStorage<LogContext>();

/** 保留引用：入站阶段补全的群名也会被后续异步任务看到；并发会话互不串线。 */
export function withLogContext<T>(context: LogContext, fn: () => T): T {
  return logContext.run(context, fn);
}

const LEVELS: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
let minLevel: number = LEVELS.info;
let logFile: string | null = null;
let writeOk = true;
let logDir: string | null = null;
let keepDays = 14;
const MAX_LOG_BYTES = 20 * 1024 * 1024;

export function initLogger(dir: string, level: Level = 'info', keep = 14): void {
  logDir = dir;
  keepDays = keep > 0 ? keep : 14;
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    logFile = join(dir, 'bot.log');
    // 磁盘快满时降级为只打控制台，避免写满盘
    const st = statfsSync(dirname(logFile));
    const freeGb = (Number(st.bavail) * Number(st.bsize)) / 1024 ** 3;
    if (freeGb < 0.2) { logFile = null; }
  } catch { logFile = null; }
  minLevel = LEVELS[level] ?? LEVELS.info;
  configureDiagnostics(join(dir, 'llm-diagnostics'), keepDays);
  startLogHousekeeping();
}

/** 定时收拾日志：超过 20MB 换新文件，超过保留天数的旧文件删掉 */
function startLogHousekeeping(): void {
  const tick = (): void => {
    try {
      if (!logFile || !logDir) return;
      if (existsSync(logFile) && statSync(logFile).size > MAX_LOG_BYTES) {
        renameSync(logFile, join(logDir, `bot-${Date.now()}.log`));
      }
      const cutoff = Date.now() - keepDays * 86400_000;
      for (const name of readdirSync(logDir)) {
        if (!name.startsWith('bot-') || !name.endsWith('.log')) continue;
        const full = join(logDir, name);
        try { if (statSync(full).mtimeMs < cutoff) unlinkSync(full); } catch { /* 忽略 */ }
      }
    } catch { /* 收拾失败不影响主流程 */ }
  };
  const timer = setInterval(tick, 3600_000);
  timer.unref?.();
  setTimeout(tick, 5000).unref?.();
}

export function setLevel(level: Level): void { minLevel = LEVELS[level] ?? minLevel; }

const PAD = 5;
function fmt(ts: Date): string {
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  return `${ts.getFullYear()}-${p(ts.getMonth() + 1)}-${p(ts.getDate())} ${p(ts.getHours())}:${p(ts.getMinutes())}:${p(ts.getSeconds())}.${p(ts.getMilliseconds(), 3)}`;
}

/** 只处理明确的敏感标记；不打印模型思考段，也不给错误消息中的常见凭据开后门。 */
function safeText(text: string): string {
  return text
    .replace(/<(think|thinking|analysis|reasoning)(?:\s[^>]*)?>[\s\S]*?(?:<\/\1\s*>|$)/gi, '[思考已省略]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/((?:["']?(?:api[_-]?key|access[_-]?token|authorization)["']?)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)/gi, '$1[REDACTED]');
}

function safeImages(images?: LogImage[]): LogImage[] | undefined {
  if (!Array.isArray(images)) return undefined;
  return images.filter(image => image && /^[a-f0-9]{64}$/.test(image.id)).map(image => ({ id: image.id }));
}
function safeSource(source: LogSource, depth = 0): LogSource {
  return { messageId: safeText(source.messageId), senderId: safeText(source.senderId),
    senderName: safeText(source.senderName), text: safeText(source.text),
    ...(source.images ? { images: safeImages(source.images) } : {}),
    ...(source.quoted && depth < 2 ? { quoted: safeSource(source.quoted, depth + 1) } : {}) };
}

/** 显式挑选契约字段：即使调用端传入整个响应对象，也不会序列化 reasoning/apiKey 等额外字段。 */
function eventBody(event: LogEvent, context?: LogContext): string {
  const ctx = event.context ?? context;
  const source = event.source;
  return '@event ' + JSON.stringify({
    v: 1,
    kind: event.kind,
    message: safeText(event.message),
    ...(ctx ? { context: {
      sessionKey: safeText(ctx.sessionKey), sessionName: safeText(ctx.sessionName), type: ctx.type,
      targetId: safeText(ctx.targetId), senderId: safeText(ctx.senderId),
      senderName: safeText(ctx.senderName), messageId: safeText(ctx.messageId),
      ...(ctx.taskId !== undefined ? { taskId: ctx.taskId } : {}),
    } } : {}),
    ...(source ? { source: safeSource(source) } : {}),
    ...(event.incoming ? { incoming: safeSource(event.incoming) } : {}),
    ...(event.replyImages ? { replyImages: safeImages(event.replyImages) } : {}),
    ...(event.reply !== undefined ? { reply: safeText(event.reply) } : {}),
    ...(event.details !== undefined ? { details: safeText(event.details) } : {}),
    ...(event.vision ? { vision: { items: event.vision.items.filter(item =>
      typeof item.key === 'string' && /^[a-f0-9]{64}$/.test(item.key) && Number.isSafeInteger(item.index) && item.index > 0
      && ['processing','retrying','success','failed'].includes(item.status))
      .map(item => ({ key:item.key,index:item.index,status:item.status,
        ...(item.cacheHit !== undefined ? {cacheHit:!!item.cacheHit} : {}),
        ...(item.status === 'success' && typeof item.description === 'string' ? {description:safeText(item.description)} : {}),
        ...(item.status !== 'success' && typeof item.reason === 'string' ? {reason:safeText(item.reason)} : {}),
        source:safeSource(item.source) })) } } : {}),
  });
}

function emit(level: Level, scope: string, msg: string | LogEvent, style?: 'reply'): void {
  if (LEVELS[level] < minLevel) return;
  const context = logContext.getStore();
  const text = typeof msg === 'string' ? safeText(msg) : '';
  const body = typeof msg !== 'string' ? eventBody(msg, context)
    : context ? eventBody({ v: 1, kind: 'notice', message: text }, context)
    // 也转义协议前缀，避免普通正文被前端误当成结构化事件。
    : /[\r\n]/.test(text) || /^@(?:event|text)\s/.test(text) ? '@text ' + JSON.stringify(text) : text;
  const safeScope = scope.replace(/[\r\n\[\]]/g, '_');
  const line = `${fmt(new Date())} [${level.toUpperCase().padEnd(PAD)}] [${safeScope}] ${body}`;
  const colored = style === 'reply' ? `\x1b[36m${line}\x1b[0m`
    : level === 'error' ? `\x1b[31m${line}\x1b[0m`
    : level === 'warn' ? `\x1b[33m${line}\x1b[0m`
    : level === 'debug' ? `\x1b[2m${line}\x1b[0m` : line;
  console.log(colored);
  if (logFile && writeOk) {
    try { appendFileSync(logFile, line + '\n'); } catch { writeOk = false; }
  }
}

export function makeLogger(scope: string) {
  return {
    debug: (m: string): void => emit('debug', scope, m),
    info: (m: string): void => emit('info', scope, m),
    warn: (m: string): void => emit('warn', scope, m),
    error: (m: string): void => emit('error', scope, m),
    event: (level: Level, event: LogEvent): void => emit(level, scope, event, event.kind === 'reply' ? 'reply' : undefined),
    /** 兼容旧调用；有上下文时与其他普通日志一样封装为 notice。 */
    reply: (m: string): void => emit('info', scope, m, 'reply'),
  };
}

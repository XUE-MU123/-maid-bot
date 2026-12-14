// 网页面板后端：只用 node:http 起的本地小服务，给老大点着用的控制台。
// 零依赖、零框架：REST 返回 JSON，静态页面从 web/ 目录读。
// 约定：所有接口失败都返回 { ok:false, error:'中文原因' }，前端直接弹红色提示。
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { makeLogger } from '../core/logger.ts';
import { activityCache } from './panel-activity.ts';
import { readLogTail } from './log-tail.ts';
import { enrichLogLines } from './log-enrich.ts';
import { serveLogImage } from './log-images.ts';
import { handleVisionGallery } from './vision-gallery.ts';
import { handleStickers } from './stickers-panel.ts';
import { getMasterIds, isBareMentionWaitSeconds, isMasterQq, masterRole, normalizeMasterRoles, resolveVisionApi } from '../core/config.ts';
import { IGNORE_DURATIONS, listIgnores, getIgnoreTimes, markPanelIgnore, normalizeIgnoreReason, parseIgnoreDuration } from '../modules/ignore.ts';
import { recordRelationshipEvent } from '../modules/relationship-events.ts';
import { maskKey } from '../core/util.ts';
import type { DB } from '../core/db.ts';
import type { Config, LLMProfile, LLMProtocol, Session } from '../core/types.ts';
import type { OneBotClient } from '../onebot/client.ts';
import { deleteSession, getSession, listSessions, updateSession } from '../modules/session.ts';
import { clearMemory, effectiveKey, historyStats, messageCount, recentMessages, searchHistory } from '../modules/memory.ts';
import { getFavor, listFavors, setScore } from '../modules/favor.ts';
import { pingLLM } from '../modules/llm.ts';
import { geminiHeaders, geminiRoot, parseGeminiModelList } from '../modules/llm-gemini.ts';
import type { MemeWikiService } from '../modules/memewiki.ts';
import { handleMemeWiki } from './memewiki-panel.ts';
import type { ReminderService } from '../modules/reminders.ts';
import { handleReminders } from './reminders-panel.ts';
import { handleLongMemories } from './long-memory-panel.ts';
import { handleGroupSlang } from './group-slang-panel.ts';

const log = makeLogger('panel');

/** web/ 目录：panel.ts 在 src/server/ 下，往上两级就是项目根 */
const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../web');
/** package.json：面板底部显示版本号用 */
const PKG_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../../package.json');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

export interface PanelDeps {
  config: Config;
  configPath: string;
  db: DB;
  client: OneBotClient;
  memewiki?: MemeWikiService;
  reminders?: ReminderService;
  startedAt: number;
  getStatus: () => { onebotConnected: boolean; selfId: string; reconnects: number; lastError: string };
  saveConfig: () => void;
  onConfigChange?: () => void;
  onMainModelChange?: () => void;
}

export interface PanelHandle {
  port: number;
  close: () => Promise<void>;
}

// ---------- 小工具 ----------

function readVersion(): string {
  try {
    const raw = JSON.parse(readFileSync(PKG_PATH, 'utf8')) as { version?: string };
    return typeof raw.version === 'string' ? raw.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function asObj(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function asStr(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function asNum(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function asBool(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return null;
}

function clampNum(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

/** 包一层 try/catch：某个模块坏了也不能把整个面板拖死 */
function safe<T>(fn: () => T, fallback: T, label: string): T {
  try {
    return fn();
  } catch (err) {
    log.warn(`${label} 失败：${String((err as Error)?.message ?? err)}`);
    return fallback;
  }
}

/**
 * QQ 头像外链：群用 gh 接口，人用 nk 接口。
 * 这两个是腾讯公开的 CDN，浏览器直接加载，不经过我们服务器。
 */
function avatarOf(kind: 'group' | 'private', id: string): string {
  const safeId = String(id).replace(/[^0-9]/g, '');
  if (!safeId) return '';
  return kind === 'group'
    ? `https://p.qlogo.cn/gh/${safeId}/${safeId}/100/`
    : `https://q1.qlogo.cn/g?b=qq&nk=${safeId}&s=100`;
}

/** 去掉零宽字符和首尾空白；只剩空白的名字等于没有名字 */
function cleanNick(raw: string): string {
  return raw.replace(/[\u200b-\u200f\u2060\ufeff]/g, '').replace(/\s+/g, ' ').trim();
}

const liveGroupNames = new Map<string, string>();
const liveFriendNames = new Map<string, string>();
let lastDirectorySyncAt = 0;

/** 从 OneBot 同步最新群名与好友昵称，写回 sessions.name（不改 updated_at） */
async function syncDirectoryNames(db: DB, client: OneBotClient, force = false): Promise<void> {
  if (!safe(() => client.isConnected(), false, '读取连接状态')) return;
  const now = Date.now();
  if (!force && now - lastDirectorySyncAt < 60_000 && (liveGroupNames.size > 0 || liveFriendNames.size > 0)) return;
  lastDirectorySyncAt = now;
  const [groupRes, friendRes] = await Promise.allSettled([
    client.getGroupList(3000),
    client.getFriendList(3000),
  ]);
  if (groupRes.status === 'fulfilled' && Array.isArray(groupRes.value)) {
    for (const g of groupRes.value) {
      const gid = String(g.group_id ?? '').trim();
      const gname = String(g.group_name ?? '').trim();
      if (gid && gname) liveGroupNames.set(gid, gname);
    }
  }
  if (friendRes.status === 'fulfilled' && Array.isArray(friendRes.value)) {
    for (const f of friendRes.value) {
      const uid = String(f.user_id ?? '').trim();
      const fname = cleanNick(String(f.remark || f.nickname || ''));
      if (uid && fname) liveFriendNames.set(uid, fname);
    }
  }
  if (liveGroupNames.size === 0 && liveFriendNames.size === 0) return;
  try {
    const sessions = listSessions(db);
    const stmt = db.prepare('UPDATE sessions SET name = ? WHERE key = ?');
    for (const s of sessions) {
      const liveName = s.type === 'group' ? liveGroupNames.get(s.targetId) : liveFriendNames.get(s.targetId);
      if (liveName && liveName !== s.name) {
        safe(() => stmt.run(liveName, s.key), undefined, `同步名称 ${s.key}`);
      }
    }
  } catch { /* 同步失败不阻塞接口 */ }
}

/** 从历史消息 + 实时好友列表捡昵称，没有就返回空串 */
function nickMap(db: DB): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const rows = db.prepare(`
      SELECT sender_id, sender_name FROM messages
      WHERE sender_name IS NOT NULL AND sender_name <> ''
        AND id IN (SELECT MAX(id) FROM messages WHERE sender_name IS NOT NULL AND sender_name <> '' GROUP BY sender_id)
    `).all() as Array<Record<string, unknown>>;
    for (const r of rows) {
      const id = String(r.sender_id ?? '');
      const name = cleanNick(String(r.sender_name ?? ''));
      if (id && name) out.set(id, name);
    }
  } catch {
    /* 读不到就当没昵称，面板不该因此报错 */
  }
  for (const [uid, name] of liveFriendNames) {
    if (name) out.set(uid, name);
  }
  return out;
}

function sendJson(res: ServerResponse, code: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

function fail(res: ServerResponse, code: number, message: string): void {
  sendJson(res, code, { ok: false, error: message });
}

/** 读请求体（限制 1MB，防止有人怼大包） */
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise<string>((ok, no) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        no(new Error('请求内容太大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => ok(Buffer.concat(chunks).toString('utf8')));
    req.on('error', (err) => no(err));
  });
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const text = await readBody(req);
  if (!text.trim()) return {};
  try {
    const data = JSON.parse(text) as unknown;
    return asObj(data);
  } catch {
    throw new Error('请求内容不是合法 JSON');
  }
}

/** 日志文件：先看项目根 logs/，再看配置目录旁边的 logs/ */
function findLogFile(deps: PanelDeps): string | null {
  const candidates = [
    join(process.cwd(), 'logs', 'bot.log'),
    resolve(dirname(deps.configPath), '..', 'logs', 'bot.log'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

function usageTotals(db: DB): { totalPrompt: number; totalCompletion: number } {
  try {
    const row = db
      .prepare('SELECT COALESCE(SUM(prompt_tok), 0) AS p, COALESCE(SUM(complet_tok), 0) AS c FROM token_usage')
      .get() as Record<string, unknown> | undefined;
    return { totalPrompt: Number(row?.p ?? 0), totalCompletion: Number(row?.c ?? 0) };
  } catch {
    return { totalPrompt: 0, totalCompletion: 0 };
  }
}

/** 配置副本：Key 一律打码再给前端，绝不把真 Key 送到浏览器 */
function maskedConfig(config: Config): Config {
  const copy = structuredClone(config);
  copy.bot.masterIds = getMasterIds(config.bot);
  copy.llm.apiKey = maskKey(copy.llm.apiKey);
  copy.vision.apiKey = maskKey(copy.vision.apiKey);
  copy.llm.fallback.apiKey = maskKey(copy.llm.fallback.apiKey);
  copy.onebot.accessToken = maskKey(copy.onebot.accessToken);
  // 每份接口档案的 Key 同样打码，浏览器永远拿不到真 Key
  copy.llm.profiles = (copy.llm.profiles ?? []).map((p) => ({ ...p, apiKey: maskKey(p.apiKey) }));
  return copy;
}

/** 接口档案的 ID：时间戳 + 随机尾巴，够用且不会撞 */
function newProfileId(): string {
  return `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** 档案名去重：重名自动加「(2)」「(3)」，免得下拉框里两行一模一样分不清 */
function uniqueProfileName(config: Config, name: string, exceptId = ''): string {
  const taken = new Set(
    (config.llm.profiles ?? []).filter((p) => p.id !== exceptId).map((p) => p.name),
  );
  if (!taken.has(name)) return name;
  for (let i = 2; i < 100; i++) {
    const candidate = `${name} (${i})`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${name} (${Date.now()})`;
}

// ---------- 配置白名单更新 ----------

/** 把一个字符串 Key 写进配置；空串 / 打码值表示「不改」 */
function isKeepKey(v: string): boolean {
  return v.trim() === '' || v.includes('****');
}

function applyConfigPatch(config: Config, body: Record<string, unknown>): { changed: string[]; notes: string[] } {
  const changed: string[] = [];
  const notes: string[] = [];
  // Validate constrained bot settings before mutating any field in this request.
  const bot = asObj(body.bot);
  const muteMode = bot.muteMode;
  if (Object.hasOwn(bot, 'muteMode') && muteMode !== 'tool' && muteMode !== 'tag') {
    throw new Error('禁言执行方式只支持工具或标签');
  }
  const bareMentionWaitSeconds = bot.bareMentionWaitSeconds;
  if (Object.hasOwn(bot, 'bareMentionWaitSeconds') && !isBareMentionWaitSeconds(bareMentionWaitSeconds)) {
    throw new Error('纯 @ 等待时间必须是 1–3600 秒之间的整数');
  }
  const historyLimit = asNum(bot.historyLimit);
  if (Object.prototype.hasOwnProperty.call(bot, 'historyLimit')
    && (historyLimit === null || !Number.isSafeInteger(historyLimit) || historyLimit < 1)) {
    throw new Error('历史聊天消息条数必须是正 safe integer（不超过 Number.MAX_SAFE_INTEGER）');
  }
  const roles = Object.prototype.hasOwnProperty.call(bot, 'masterRoles')
    ? normalizeMasterRoles(bot.masterRoles) : null;

  const vision = asObj(body.vision);
  const separateVisionApi = asBool(vision.useSeparateApi);
  if (Object.hasOwn(vision, 'useSeparateApi') && separateVisionApi === null) {
    throw new Error('独立识图 API 开关必须是布尔值');
  }
  const visionBaseUrl = asStr(vision.baseUrl)?.trim();
  const visionKey = asStr(vision.apiKey);
  const visionProtocol = asStr(vision.protocol)?.trim();
  if (visionProtocol !== undefined && visionProtocol !== '' && visionProtocol !== 'openai' && visionProtocol !== 'gemini') {
    throw new Error('独立识图协议只支持 OpenAI 兼容或谷歌原生');
  }
  const nextVisionApi: Pick<Config['vision'], 'useSeparateApi' | 'baseUrl' | 'apiKey' | 'protocol'> = {
    useSeparateApi: separateVisionApi ?? config.vision.useSeparateApi,
    baseUrl: visionBaseUrl ?? config.vision.baseUrl,
    apiKey: visionKey && !isKeepKey(visionKey) ? visionKey.trim() : config.vision.apiKey,
    protocol: visionProtocol === '' ? undefined : visionProtocol ?? config.vision.protocol,
  };
  if (nextVisionApi.useSeparateApi && (separateVisionApi !== null || visionBaseUrl !== undefined || visionKey !== null || visionProtocol !== undefined)
    && !resolveVisionApi({ ...config.vision, ...nextVisionApi }, config.llm)) {
    throw new Error('请为独立识图 API 填写有效的 HTTP(S) 接口地址和专用 API Key');
  }
  if (roles && JSON.stringify(roles) !== JSON.stringify(config.bot.masterRoles)) {
    config.bot.masterRoles = roles;
    changed.push('bot.masterRoles');
    notes.push('老大身份已更新，后续消息立即生效，无需重启');
  }
  config.bot.masterIds = getMasterIds(config.bot);

  // ---- 模型接口 ----
  const llm = asObj(body.llm);
  const baseUrl = asStr(llm.baseUrl);
  if (baseUrl !== null && baseUrl.trim() !== '' && baseUrl.trim() !== config.llm.baseUrl) {
    config.llm.baseUrl = baseUrl.trim();
    changed.push('llm.baseUrl');
  }
  const apiKey = asStr(llm.apiKey);
  if (apiKey !== null && !isKeepKey(apiKey) && apiKey.trim() !== config.llm.apiKey) {
    config.llm.apiKey = apiKey.trim();
    changed.push('llm.apiKey');
  }
  const model = asStr(llm.model);
  if (model !== null && model.trim() !== '' && model.trim() !== config.llm.model) {
    config.llm.model = model.trim();
    changed.push('llm.model');
  }
  const protocol = asStr(llm.protocol);
  if (protocol !== null) {
    const p = protocol.trim();
    if ((p === 'openai' || p === 'gemini') && p !== config.llm.protocol) {
      config.llm.protocol = p;
      changed.push('llm.protocol');
      notes.push(`模型协议已切到 ${p === 'gemini' ? '谷歌原生' : 'OpenAI 兼容'}，下一条消息就按新协议发`);
    } else if (p !== '' && p !== 'openai' && p !== 'gemini') {
      throw new Error('模型协议只支持 openai（OpenAI 兼容）或 gemini（谷歌原生）');
    }
  }
  const fb = asObj(llm.fallback);
  const fbBase = asStr(fb.baseUrl);
  if (fbBase !== null && fbBase.trim() !== config.llm.fallback.baseUrl) {
    config.llm.fallback.baseUrl = fbBase.trim();
    changed.push('llm.fallback.baseUrl');
  }
  const fbKey = asStr(fb.apiKey);
  if (fbKey !== null && !isKeepKey(fbKey) && fbKey.trim() !== config.llm.fallback.apiKey) {
    config.llm.fallback.apiKey = fbKey.trim();
    changed.push('llm.fallback.apiKey');
  }
  const fbModel = asStr(fb.model);
  if (fbModel !== null && fbModel.trim() !== config.llm.fallback.model) {
    config.llm.fallback.model = fbModel.trim();
    changed.push('llm.fallback.model');
  }
  const fbProtocol = asStr(fb.protocol);
  if (fbProtocol !== null) {
    const p = fbProtocol.trim();
    if ((p === 'openai' || p === 'gemini') && p !== config.llm.fallback.protocol) {
      config.llm.fallback.protocol = p;
      changed.push('llm.fallback.protocol');
    } else if (p !== '' && p !== 'openai' && p !== 'gemini') {
      throw new Error('备用接口协议只支持 openai 或 gemini');
    }
  }
  const temperature = asNum(llm.temperature);
  if (temperature !== null && clampNum(temperature, 0, 2) !== config.llm.temperature) {
    config.llm.temperature = clampNum(temperature, 0, 2);
    changed.push('llm.temperature');
  }
  const maxTokens = asNum(llm.maxTokens);
  if (maxTokens !== null) {
    const v = Math.round(clampNum(maxTokens, 1, 100000));
    if (v !== config.llm.maxTokens) {
      config.llm.maxTokens = v;
      changed.push('llm.maxTokens');
    }
  }
  const timeoutMs = asNum(llm.timeoutMs);
  if (timeoutMs !== null) {
    const v = Math.round(clampNum(timeoutMs, 1000, 600000));
    if (v !== config.llm.timeoutMs) {
      config.llm.timeoutMs = v;
      changed.push('llm.timeoutMs');
    }
  }
  const mock = asBool(llm.mock);
  if (mock !== null && mock !== config.llm.mock) {
    config.llm.mock = mock;
    changed.push('llm.mock');
  }

  // ---- 人格提示词 ----
  const persona = asObj(body.persona);
  const sysPrompt = asStr(persona.systemPrompt);
  if (sysPrompt !== null && sysPrompt !== config.persona.systemPrompt) {
    config.persona.systemPrompt = sysPrompt;
    changed.push('persona.systemPrompt');
  }
  const groupPro = asStr(persona.groupProactive);
  if (groupPro !== null && groupPro !== config.persona.groupProactive) {
    config.persona.groupProactive = groupPro;
    changed.push('persona.groupProactive');
  }
  const privatePro = asStr(persona.privateProactive);
  if (privatePro !== null && privatePro !== config.persona.privateProactive) {
    config.persona.privateProactive = privatePro;
    changed.push('persona.privateProactive');
  }
  const favorHint = asBool(persona.favorHint);
  if (favorHint !== null && favorHint !== config.persona.favorHint) {
    config.persona.favorHint = favorHint;
    changed.push('persona.favorHint');
  }

  // ---- 机器人开关 ----
  const autoReply = asBool(bot.globalAutoReply);
  if (autoReply !== null && autoReply !== config.bot.globalAutoReply) {
    config.bot.globalAutoReply = autoReply;
    changed.push('bot.globalAutoReply');
  }
  const splitReply = asBool(bot.splitReply);
  if (splitReply !== null && splitReply !== config.bot.splitReply) {
    config.bot.splitReply = splitReply;
    changed.push('bot.splitReply');
  }
  if ((muteMode === 'tag' || muteMode === 'tool') && muteMode !== config.bot.muteMode) {
    config.bot.muteMode = muteMode;
    changed.push('bot.muteMode');
  }
  if (isBareMentionWaitSeconds(bareMentionWaitSeconds) && bareMentionWaitSeconds !== config.bot.bareMentionWaitSeconds) {
    config.bot.bareMentionWaitSeconds = bareMentionWaitSeconds;
    changed.push('bot.bareMentionWaitSeconds');
  }
  if (historyLimit !== null && historyLimit !== config.bot.historyLimit) {
    config.bot.historyLimit = historyLimit;
    changed.push('bot.historyLimit');
  }

  // ---- 出图 ----
  const render = asObj(body.render);
  const rEnabled = asBool(render.enabled);
  if (rEnabled !== null && rEnabled !== config.render.enabled) {
    config.render.enabled = rEnabled;
    changed.push('render.enabled');
  }
  for (const key of ['tables', 'svg', 'mermaid'] as const) {
    const v = asBool(render[key]);
    if (v !== null && v !== config.render[key]) {
      config.render[key] = v;
      changed.push(`render.${key}`);
    }
  }
  const rMax = asNum(render.maxImages);
  if (rMax !== null) {
    const v = Math.round(clampNum(rMax, 0, 3));
    if (v !== config.render.maxImages) {
      config.render.maxImages = v;
      changed.push('render.maxImages');
    }
  }
  const rPreset = asStr(render.tablePreset);
  const PRESETS = ['yuzu-deep', 'yuzu-lace', 'yuzu-bubble', 'magazine', 'cyber', 'candy'];
  if (rPreset !== null && PRESETS.includes(rPreset) && rPreset !== config.render.tablePreset) {
    config.render.tablePreset = rPreset;
    changed.push('render.tablePreset');
  }
  const rTimeout = asNum(render.timeoutMs);
  if (rTimeout !== null) {
    const v = Math.round(clampNum(rTimeout, 3000, 60000));
    if (v !== config.render.timeoutMs) {
      config.render.timeoutMs = v;
      changed.push('render.timeoutMs');
    }
  }

  // ---- 日志级别 ----
  const logging = asObj(body.logging);
  const logLevel = asStr(logging.level);
  if (logLevel !== null) {
    const lv = logLevel.trim().toLowerCase();
    if (['debug', 'info', 'warn', 'error'].includes(lv) && lv !== config.logging.level) {
      config.logging.level = lv as Config['logging']['level'];
      changed.push('logging.level');
    }
  }
  const keepDays = asNum(logging.keepDays);
  if (keepDays !== null) {
    const v = Math.round(clampNum(keepDays, 1, 90));
    if (v !== config.logging.keepDays) {
      config.logging.keepDays = v;
      changed.push('logging.keepDays');
      notes.push(`日志保留天数已改为 ${v} 天，重启机器人后生效`);
    }
  }

  // ---- 识图 ----
  const imageMode = vision.historyImageMode;
  if ((imageMode === 'on_demand' || imageMode === 'history') && imageMode !== config.vision.historyImageMode) {
    config.vision.historyImageMode = imageMode;
    changed.push('vision.historyImageMode');
  }
  const vEnabled = asBool(vision.enabled);
  if (vEnabled !== null && vEnabled !== config.vision.enabled) {
    config.vision.enabled = vEnabled;
    changed.push('vision.enabled');
  }
  const vGroupAutoDescribe = asBool(vision.groupAutoDescribe);
  if (vGroupAutoDescribe !== null && vGroupAutoDescribe !== config.vision.groupAutoDescribe) {
    config.vision.groupAutoDescribe = vGroupAutoDescribe;
    changed.push('vision.groupAutoDescribe');
  }
  const vModel = asStr(vision.model);
  if (vModel !== null && vModel.trim() && vModel.trim() !== config.vision.model) {
    config.vision.model = vModel.trim();
    changed.push('vision.model');
  }
  if (nextVisionApi.useSeparateApi !== config.vision.useSeparateApi) {
    notes.push(nextVisionApi.useSeparateApi ? '识图已切换到独立 API' : '识图已切换为跟随主 API');
  }
  for (const key of ['useSeparateApi', 'baseUrl', 'apiKey', 'protocol'] as const) {
    if (nextVisionApi[key] === config.vision[key]) continue;
    Object.assign(config.vision, { [key]: nextVisionApi[key] });
    changed.push(`vision.${key}`);
  }
  const vTimeout = asNum(vision.timeoutMs);
  if (vTimeout !== null) {
    const v = Math.round(clampNum(vTimeout, 5000, 300000));
    if (v !== config.vision.timeoutMs) {
      config.vision.timeoutMs = v;
      changed.push('vision.timeoutMs');
    }
  }
  // vision.maxChars 是废弃兼容字段：旧面板提交时忽略，不再限制详细识图。

  // ---- 全局触发关键词（逗号分隔）----
  if (typeof bot.triggerKeywords === 'string') {
    const list = String(bot.triggerKeywords)
      .split(/[,，\s]+/)
      .map((k) => k.trim())
      .filter(Boolean)
      .slice(0, 50);
    if (JSON.stringify(list) !== JSON.stringify(config.bot.triggerKeywords)) {
      config.bot.triggerKeywords = list;
      changed.push('bot.triggerKeywords');
    }
  }

  // ---- 新会话默认触发概率 ----
  const defaults = asObj(body.defaults);
  const atProb = asNum(defaults.atProb);
  if (atProb !== null && clampNum(atProb, 0, 1) !== config.defaults.atProb) {
    config.defaults.atProb = clampNum(atProb, 0, 1);
    changed.push('defaults.atProb');
  }
  const keywordProb = asNum(defaults.keywordProb);
  if (keywordProb !== null && clampNum(keywordProb, 0, 1) !== config.defaults.keywordProb) {
    config.defaults.keywordProb = clampNum(keywordProb, 0, 1);
    changed.push('defaults.keywordProb');
  }
  const randomProb = asNum(defaults.randomProb);
  if (randomProb !== null && clampNum(randomProb, 0, 1) !== config.defaults.randomProb) {
    config.defaults.randomProb = clampNum(randomProb, 0, 1);
    changed.push('defaults.randomProb');
  }

  // ---- 面板端口（改完要重启才生效）----
  const panel = asObj(body.panel);
  const port = asNum(panel.port);
  if (port !== null) {
    const v = Math.round(clampNum(port, 1, 65535));
    if (v !== config.panel.port) {
      config.panel.port = v;
      changed.push('panel.port');
      notes.push(`面板端口已改为 ${v}，重启机器人后才会生效`);
    }
  }

  return { changed, notes };
}

// ---------- 会话补丁校验 ----------

function sanitizeSessionPatch(body: Record<string, unknown>): Partial<Session> {
  const patch: Partial<Session> = {};
  if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
  if (typeof body.memoryShared === 'boolean') patch.memoryShared = body.memoryShared;
  if (typeof body.proactiveEnabled === 'boolean') patch.proactiveEnabled = body.proactiveEnabled;
  if (typeof body.prompt === 'string') patch.prompt = body.prompt.slice(0, 8000);
  if (typeof body.name === 'string') patch.name = body.name.trim().slice(0, 100);
  if (typeof body.keywords === 'string') patch.keywords = body.keywords.trim().slice(0, 500);
  const atProb = asNum(body.atProb);
  if (atProb !== null) patch.atProb = clampNum(atProb, 0, 1);
  const keywordProb = asNum(body.keywordProb);
  if (keywordProb !== null) patch.keywordProb = clampNum(keywordProb, 0, 1);
  const randomProb = asNum(body.randomProb);
  if (randomProb !== null) patch.randomProb = clampNum(randomProb, 0, 1);
  const pMin = asNum(body.proactiveMinMinutes);
  if (pMin !== null) patch.proactiveMinMinutes = Math.round(clampNum(pMin, 1, 1440));
  const pMax = asNum(body.proactiveMaxMinutes);
  if (pMax !== null) patch.proactiveMaxMinutes = Math.round(clampNum(pMax, 1, 1440));
  const pRounds = asNum(body.proactiveMaxRounds);
  if (pRounds !== null) patch.proactiveMaxRounds = Math.round(clampNum(pRounds, 1, 10));
  return patch;
}

// ---------- 静态文件 ----------

function serveStatic(res: ServerResponse, pathname: string): void {
  let rel = pathname;
  if (rel === '' || rel === '/') rel = '/index.html';

  let decoded: string;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    fail(res, 400, '网址里有乱码');
    return;
  }
  if (decoded.includes('\0')) {
    fail(res, 400, '网址不合法');
    return;
  }

  // 防目录穿越：拼完必须还在 web/ 里面
  const full = resolve(WEB_ROOT, '.' + decoded);
  if (full !== WEB_ROOT && !full.startsWith(WEB_ROOT + sep)) {
    fail(res, 403, '不许访问面板目录以外的文件');
    return;
  }

  let target = full;
  try {
    if (existsSync(target) && statSync(target).isDirectory()) target = join(target, 'index.html');
  } catch {
    /* 忽略 */
  }

  const ext = extname(target).toLowerCase();
  const mime = MIME[ext];
  if (!mime) {
    fail(res, 404, '没有这个文件');
    return;
  }
  if (!existsSync(target)) {
    fail(res, 404, '没有这个文件');
    return;
  }
  try {
    const buf = readFileSync(target);
    res.writeHead(200, {
      'content-type': mime,
      'content-length': buf.length,
      // 面板文件常改，别让浏览器缓存旧的
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(buf);
  } catch (err) {
    log.error(`读静态文件失败 ${target}：${String((err as Error)?.message ?? err)}`);
    fail(res, 500, '读取页面文件失败');
  }
}

// ---------- 启动面板 ----------

export async function startPanel(deps: PanelDeps): Promise<PanelHandle> {
  const version = readVersion();
  const activity = activityCache(deps.db);

  function notifyMainModelChange(previous: string): void {
    if (previous === deps.config.llm.model) return;
    try { deps.onMainModelChange?.(); }
    catch (err) { log.warn(`主模型变更回调出错：${String(err)}`); }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const host = req.headers.host ?? '127.0.0.1';
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${host}`);
    } catch {
      fail(res, 400, '网址不合法');
      return;
    }
    const pathname = url.pathname;

    // 非 /api/ 一律当静态文件
    if (!pathname.startsWith('/api/')) {
      if (method !== 'GET' && method !== 'HEAD') {
        fail(res, 405, '页面只支持 GET');
        return;
      }
      serveStatic(res, pathname);
      return;
    }

    // Authenticated externally by panel-auth-gateway, like all panel API routes.
    if (pathname === '/api/log-images' || pathname.startsWith('/api/log-images/')) {
      await serveLogImage(req, res, url);
      return;
    }

    if (pathname === '/api/stickers' || pathname.startsWith('/api/stickers/')) {
      await handleStickers(req, res, url, deps.db, deps.config);
      return;
    }

    if (pathname === '/api/vision-gallery' || pathname.startsWith('/api/vision-gallery/')) {
      await handleVisionGallery(req, res, url, deps.db);
      return;
    }

    // 独立梗库沿用面板登录/CSRF边界，不暴露任何外站上传或反馈入口。
    if (pathname === '/api/memewiki' || pathname.startsWith('/api/memewiki/')) {
      if (!deps.memewiki) { fail(res, 503, '本地梗百科尚未装配'); return; }
      await handleMemeWiki(req, res, url, deps.memewiki);
      return;
    }

    if (pathname === '/api/reminders' || pathname.startsWith('/api/reminders/')) {
      if (!deps.reminders) { fail(res, 503, '定时任务模块尚未装配'); return; }
      if (method === 'GET') await syncDirectoryNames(deps.db, deps.client);
      const nicks = nickMap(deps.db);
      const sessionNameOf = new Map<string, string>();
      for (const s of safe(() => listSessions(deps.db), [] as Session[], '读取会话列表')) {
        if (s.name) sessionNameOf.set(s.key, s.name);
      }
      await handleReminders(req, res, url, deps.reminders, deps.config, {
        sessionName(key, type, targetId, fallback) {
          const live = type === 'group' ? liveGroupNames.get(targetId) : (liveFriendNames.get(targetId) || nicks.get(targetId));
          if (live) return live;
          const saved = sessionNameOf.get(key);
          if (saved && saved !== `群 ${targetId}` && saved !== `好友 ${targetId}`) return saved;
          return fallback || saved || key;
        },
        userName(qq) {
          return nicks.get(qq) || '';
        },
      });
      return;
    }

    if (pathname === '/api/memories' || pathname.startsWith('/api/memories/')) {
      if (method === 'GET') await syncDirectoryNames(deps.db, deps.client);
      await handleLongMemories(req, res, url, deps.db, deps.config, deps.client);
      return;
    }

    if (pathname === '/api/slang' || pathname.startsWith('/api/slang/')) {
      if (method === 'GET') await syncDirectoryNames(deps.db, deps.client);
      await handleGroupSlang(req, res, url, deps.db, deps.client);
      return;
    }

    // ===== 总览 =====
    if (pathname === '/api/overview' && method === 'GET') {
      await syncDirectoryNames(deps.db, deps.client);
      const sessions = safe(() => listSessions(deps.db), [] as Session[], '读取会话列表');
      const favorList = safe(() => listFavors(deps.db, 500, getMasterIds(deps.config.bot)), [], '读取好感度');
      let favorCount = favorList.length;
      try {
        const row = deps.db.prepare('SELECT COUNT(*) AS n FROM favor').get() as Record<string, unknown> | undefined;
        favorCount = Number(row?.n ?? favorCount);
      } catch {
        /* 表还没建也不该炸 */
      }
      const ids = getMasterIds(deps.config.bot);
      const nicks = nickMap(deps.db);
      const identity = (qq: string | undefined) => qq
        ? { qq, nickname: nicks.get(qq) || '', avatar: avatarOf('private', qq) } : null;
      sendJson(res, 200, {
        ...(url.searchParams.get('activity') === '1' ? { activity: safe(() => activity.read(), null, '读取面板活动统计') } : {}),
        masterStatus: {
          mode: ids.length === 0 ? 'none' : ids.length === 2 ? 'dual' : 'single',
          primary: identity(ids[0]), secondary: identity(ids[1]),
        },
        status: safe(() => deps.getStatus(), {
          onebotConnected: false, selfId: '', reconnects: 0, lastError: '',
        }, '读取连接状态'),
        stats: {
          messages: safe(() => messageCount(deps.db), 0, '统计消息总数'),
          sessions: sessions.length,
        },
        usage: usageTotals(deps.db),
        favorCount,
        uptimeSec: Math.max(0, Math.floor((Date.now() - deps.startedAt) / 1000)),
        version,
      });
      return;
    }

    // ===== 历史统计（面板「Token 用量」细节） =====
    if (pathname === '/api/stats' && method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        stats: safe(() => historyStats(deps.db), { total: 0, sessions: 0 }, '读取历史统计'),
        usage: usageTotals(deps.db),
      });
      return;
    }

    // ===== 配置读写 =====
    if (pathname === '/api/config' && method === 'GET') {
      sendJson(res, 200, maskedConfig(deps.config));
      return;
    }

    if (pathname === '/api/config' && method === 'POST') {
      const body = await readJson(req);
      const previousModel = deps.config.llm.model;
      let result: ReturnType<typeof applyConfigPatch>;
      try { result = applyConfigPatch(deps.config, body); }
      catch (err) { fail(res, 400, String((err as Error).message)); return; }
      const { changed, notes } = result;
      if (changed.length > 0) {
        try {
          deps.saveConfig();
        } catch (err) {
          fail(res, 500, `配置写回失败：${String((err as Error)?.message ?? err)}`);
          return;
        }
        try {
          deps.onConfigChange?.();
        } catch (err) {
          log.warn(`配置变更回调出错：${String((err as Error)?.message ?? err)}`);
        }
        notifyMainModelChange(previousModel);
        log.info(`配置已更新：${changed.join('、')}`);
        sendJson(res, 200, { ok: true, changed, notes, config: maskedConfig(deps.config) });
      } else {
        sendJson(res, 200, { ok: true, changed, notes: ['没有需要保存的改动'], config: maskedConfig(deps.config) });
      }
      return;
    }

    // ===== 会话 =====
    if (pathname === '/api/sessions' && method === 'GET') {
      await syncDirectoryNames(deps.db, deps.client, true);
      const sessions = safe(() => listSessions(deps.db), [] as Session[], '读取会话列表');
      const counts: Record<string, number> = {};
      for (const s of sessions) {
        // 用了「记忆互通」的会话，消息实际记在共享桶里，统计也要按实际键算
        counts[s.key] = safe(() => messageCount(deps.db, effectiveKey(s)), 0, `统计 ${s.key} 消息数`);
      }
      const nicks = nickMap(deps.db);
      const decorated = sessions.map((s) => ({
        ...s,
        avatar: avatarOf(s.type === 'group' ? 'group' : 'private', s.targetId),
        nickname: s.type === 'group' ? s.name : (nicks.get(s.targetId) || s.name || ''),
      }));
      sendJson(res, 200, { sessions: decorated, counts });
      return;
    }

    if (pathname.startsWith('/api/sessions/')) {
      const rawKey = pathname.slice('/api/sessions/'.length);
      let key = '';
      try {
        key = decodeURIComponent(rawKey);
      } catch {
        fail(res, 400, '会话编号不合法');
        return;
      }
      if (!key) {
        fail(res, 400, '缺少会话编号');
        return;
      }
      const session = getSession(deps.db, key);
      if (!session) {
        fail(res, 404, '找不到这个会话');
        return;
      }
      if (method === 'POST') {
        const body = await readJson(req);
        const patch = sanitizeSessionPatch(body);
        if (Object.keys(patch).length === 0) {
          sendJson(res, 200, { ok: true, session, changed: false });
          return;
        }
        const updated = updateSession(deps.db, key, patch);
        if (!updated) {
          fail(res, 500, '会话保存失败');
          return;
        }
        log.info(`会话 ${key} 已更新：${Object.keys(patch).join('、')}`);
        sendJson(res, 200, { ok: true, session: updated, changed: true });
        return;
      }
      if (method === 'DELETE') {
        deleteSession(deps.db, key);
        log.info(`会话 ${key} 已删除`);
        sendJson(res, 200, { ok: true, deleted: key });
        return;
      }
      fail(res, 405, '这个接口只支持 POST / DELETE');
      return;
    }

    // ===== 记忆消息 =====
    if (pathname === '/api/messages' && method === 'GET') {
      const key = (url.searchParams.get('key') ?? '').trim();
      const keyword = (url.searchParams.get('kw') ?? '').trim();
      const limit = Math.round(clampNum(asNum(url.searchParams.get('limit')) ?? 30, 1, 500));
      if (!key) {
        fail(res, 400, '缺少 key 参数（要查哪个会话）');
        return;
      }
      const session = getSession(deps.db, key);
      if (!session) {
        fail(res, 404, '找不到这个会话');
        return;
      }
      const messages = keyword
        ? safe(() => searchHistory(deps.db, keyword, limit), [], `搜索历史「${keyword}」`)
        : safe(() => recentMessages(deps.db, session, limit), [], '读取最近记忆');
      sendJson(res, 200, { ok: true, key, keyword, limit, messages });
      return;
    }

    if (pathname === '/api/memory/clear' && method === 'POST') {
      const body = await readJson(req);
      const key = asStr(body.key)?.trim() ?? '';
      // 记忆互通的会话，实际存在 'shared' 桶里，得按实际键删
      let target = key;
      if (key) {
        const session = getSession(deps.db, key);
        if (session) target = effectiveKey(session);
      }
      let removed = 0;
      try {
        removed = target ? clearMemory(deps.db, target) : clearMemory(deps.db);
      } catch (err) {
        fail(res, 500, `清空记忆失败：${String((err as Error)?.message ?? err)}`);
        return;
      }
      activity.reset();
      log.info(key ? `已清空会话 ${key} 的记忆（${removed} 条）` : `已清空全部记忆（${removed} 条）`);
      sendJson(res, 200, { ok: true, key: key || null, removed });
      return;
    }

    // ===== 好感度 =====
    // ===== 不理名单 =====
    if (pathname === '/api/ignores' && method === 'GET') {
      await syncDirectoryNames(deps.db, deps.client);
      const rows = listIgnores(deps.db);
      const nicks = nickMap(deps.db);
      const sessions = safe(() => listSessions(deps.db), [], '读取会话');
      const nameOf = new Map<string, string>();
      for (const s of sessions) nameOf.set(s.key, s.name || s.key);
      const list = rows.map((r) => ({
        ...r,
        nickname: nicks.get(r.qq) || '',
        avatar: avatarOf('private', r.qq),
        sessionName: r.sessionKey === 'shared' ? '共享作用域（不是单一群）' : nameOf.get(r.sessionKey) || r.sessionKey,
        scopeSessionKeys: sessions.filter(s => /^\d{4,15}$/.test(s.targetId) && s.key === `${s.type === 'group' ? 'g' : 'p'}:${s.targetId}`
          && (r.sessionKey === 'shared' ? s.type === 'group' && effectiveKey(s) === 'shared' : s.key === r.sessionKey)).map(s => s.key),
        scopeWarning: r.sessionKey === 'shared' ? '此状态作用于所有开启记忆互通的会话，不仅限于当前选择的群；shared 不是群名。' : '',
        remainText: r.forever ? '永久' : r.durationText,
        untilText: r.forever ? '不自动解除' : new Date(r.until).toLocaleString('zh-CN', { hour12: false }),
        times: r.times,
      }));
      sendJson(res, 200, { ok: true, ignores: list, durationOptions: IGNORE_DURATIONS });
      return;
    }

    if (pathname === '/api/ignores' && method === 'POST') {
      const body = await readJson(req);
      const sessionKey = String(body.sessionKey ?? '').trim();
      const qq = String(body.qq ?? '').trim();
      const action = String(body.action ?? 'release').trim();
      if (!sessionKey || !/^\d{4,12}$/.test(qq)) {
        fail(res, 400, '会话或 QQ 号不对');
        return;
      }
      if (action !== 'add' && action !== 'release') {
        fail(res, 400, '只支持添加或解除'); return;
      }
      // 添加仅限真实群；解除旧私聊/独立桶须精准命中，绝不随 sharing 配置静默换桶。
      const session = getSession(deps.db, sessionKey);
      const realSession = session && /^\d{4,15}$/.test(session.targetId)
        && session.key === `${session.type === 'group' ? 'g' : 'p'}:${session.targetId}`;
      if (!realSession || (action === 'add' && session!.type !== 'group')) {
        fail(res, 400, action === 'add' ? '请选择已有的真实群会话，不能使用私聊、未知会话或 shared 作用域' : '请选择已有的真实来源会话，不能直接使用 shared 作用域'); return;
      }
      const sourceSession = session!;
      let stateKey = action === 'add' ? effectiveKey(sourceSession) : sourceSession.key;
      if (action === 'add' && body.expectedStateKey !== undefined) {
        if (typeof body.expectedStateKey !== 'string' || ![sourceSession.key, 'shared'].includes(body.expectedStateKey)) {
          fail(res, 400, '预期作用域必须是所选群编号或 shared'); return;
        }
        if (body.expectedStateKey !== stateKey) {
          fail(res, 409, '会话共享范围已变化，请刷新后重新确认作用域'); return;
        }
      }
      if (action === 'release' && body.stateKey !== undefined) {
        if (typeof body.stateKey !== 'string' || ![sourceSession.key, 'shared'].includes(body.stateKey)
          || (body.stateKey === 'shared' && (sourceSession.type !== 'group' || effectiveKey(sourceSession) !== 'shared'))) {
          fail(res, 400, '解除作用域与所选真实群不匹配'); return;
        }
        stateKey = body.stateKey;
      }
      const selfId = deps.getStatus().selfId;
      if (isMasterQq(qq, deps.config.bot) || deps.config.bot.selfIds.includes(qq) || (selfId && qq === selfId)) {
        fail(res, 400, '不能对老大或机器人自身添加/解除不理'); return;
      }
      const duration = action === 'add' ? parseIgnoreDuration(body.duration) : null;
      const reason = action === 'add' ? normalizeIgnoreReason(body.reason) : '控制台解除';
      if (action === 'add' && (!duration || reason === null)) {
        fail(res, 400, !duration ? '请选择列表中的明确时长' : '理由必填，不能使用占位文字，且不得超过 120 个字符'); return;
      }
      const scopeWarning = stateKey === 'shared' ? '此状态作用于所有开启记忆互通的会话，不仅限于当前选择的群；shared 不是群名。' : '';
      const state = deps.db.prepare('SELECT times,until FROM ignore_state WHERE session_key=? AND qq=?').get(stateKey,qq) as {times:number;until:number}|undefined;
      let result: ReturnType<typeof markPanelIgnore> = null;
      deps.db.exec('SAVEPOINT panel_relationship');
      try {
        if (action === 'add') {
          // 固定可信控制台入口，不从 JSON 接收角色/门槛绕过字段；日志在提交后才输出。
          result = markPanelIgnore(deps.db, stateKey, qq, { duration: duration!, reason: reason!, silentLog: true });
          if (!result) throw new Error('控制台添加不理未完成');
        } else {
          deps.db.prepare('UPDATE ignore_state SET until=0 WHERE session_key=? AND qq=?').run(stateKey,qq);
        }
        if (action === 'add' || state) recordRelationshipEvent(deps.db, { sessionKey: sourceSession.key, stateKey,
          kind: action === 'add' ? 'ignore' : 'unignore', actorKind: 'panel', actorId: '', actorName: '面板操作',
          targetId: qq, targetName: nickMap(deps.db).get(qq) || '', sourceMsgId: '', sourceSenderId: '',
          sourceText: action === 'add' ? '控制台添加不理' : '控制台解除不理', reason: reason!,
          durationMs: result?.durationMs ?? 0, untilMs: result?.until ?? 0, times: result?.times ?? state?.times ?? 0 });
        deps.db.exec('RELEASE panel_relationship');
      } catch {
        deps.db.exec('ROLLBACK TO panel_relationship; RELEASE panel_relationship');
        fail(res, 500, '操作未完成，状态和事件均未变更'); return;
      }
      log.info(`控制台（面板）${action === 'add' ? '添加' : '解除'}不理：${sourceSession.name || sourceSession.key}（${sourceSession.key}） / ${qq}，作用域 ${stateKey}${duration ? `，时长 ${duration}` : ''}，理由：${reason}`);
      sendJson(res, 200, { ok: true, ...(action === 'add' ? { added: true, ...result } : { released: true }),
        sessionKey: sourceSession.key, stateKey, scopeWarning });
      return;
    }

    if (pathname === '/api/favors' && method === 'GET') {
      await syncDirectoryNames(deps.db, deps.client);
      const favors = safe(() => listFavors(deps.db, 200, getMasterIds(deps.config.bot)), [], '读取好感度');
      const nicks = nickMap(deps.db);
      const decorated = favors.map((f) => ({
        ...f,
        nickname: nicks.get(String(f.qq)) || (f.masterRole === 'primary' ? '第一老大' : f.masterRole === 'secondary' ? '二老大' : ''),
        avatar: avatarOf('private', String(f.qq)),
      }));
      sendJson(res, 200, { ok: true, favors: decorated });
      return;
    }

    if (pathname === '/api/favors' && method === 'POST') {
      const body = await readJson(req);
      // 记一笔"收到改分请求"，方便排查"点了没反应"到底卡在浏览器还是服务端
      log.info(`收到改分请求：qq=${String(body.qq ?? '')} score=${String(body.score ?? '')}`);
      const qq = String(body.qq ?? '').trim();
      const score = asNum(body.score);
      if (!/^\d{4,12}$/.test(qq)) {
        fail(res, 400, 'QQ 号不对，应该是 4-12 位数字');
        return;
      }
      if (score === null) {
        fail(res, 400, '分数必须是数字');
        return;
      }
      if (isMasterQq(qq, deps.config.bot)) {
        fail(res, 400, '老大的好感度已锁定，不能修改');
        return;
      }
      const value = Math.round(clampNum(score, -9999, 9999));
      try {
        setScore(deps.db, qq, value);
      } catch (err) {
        fail(res, 500, `改分失败：${String((err as Error)?.message ?? err)}`);
        return;
      }
      const role = masterRole(qq, deps.config.bot);
      const favor = safe(() => getFavor(deps.db, qq, role), null, '读取好感度');
      log.info(`好感度手动调整：${qq} → ${value}`);
      sendJson(res, 200, { ok: true, qq, score: value, favor });
      return;
    }

    // ===== OneBot 群 / 好友 =====
    if (pathname === '/api/groups' && method === 'GET') {
      if (!safe(() => deps.client.isConnected(), false, '读取连接状态')) {
        // 没连上不算错，返回空数组 + 提示，前端好处理
        sendJson(res, 200, { ok: true, groups: [], note: 'OneBot 还没连上，先启动 SnowLuma 吧' });
        return;
      }
      let groups: unknown[] = [];
      try {
        groups = (await deps.client.getGroupList()) ?? [];
      } catch (err) {
        log.warn(`取群列表失败：${String((err as Error)?.message ?? err)}`);
        sendJson(res, 200, { ok: true, groups: [], note: '取群列表失败，稍后再试' });
        return;
      }
      sendJson(res, 200, { ok: true, groups });
      return;
    }

    if (pathname === '/api/friends' && method === 'GET') {
      if (!safe(() => deps.client.isConnected(), false, '读取连接状态')) {
        sendJson(res, 200, { ok: true, friends: [], note: 'OneBot 还没连上' });
        return;
      }
      let friends: unknown[] = [];
      try {
        friends = (await deps.client.getFriendList()) ?? [];
      } catch (err) {
        log.warn(`取好友列表失败：${String((err as Error)?.message ?? err)}`);
        sendJson(res, 200, { ok: true, friends: [], note: '取好友列表失败，稍后再试' });
        return;
      }
      sendJson(res, 200, { ok: true, friends });
      return;
    }

    // ===== 模型连通性 =====
    if (pathname === '/api/llm/test' && method === 'POST') {
      try {
        const result = await pingLLM(deps.config);
        if (result.ok) log.info(`模型测试：通 ${result.ms}ms`);
        else log.event('error', { v: 1, kind: 'error', message: `模型测试失败 · ${result.ms}ms`,
          details: [result.error, result.details].filter(Boolean).join('\n') });
        sendJson(res, 200, result);
      } catch {
        const error = '面板模型测试未能完成（本地处理异常）';
        log.event('error', { v: 1, kind: 'error', message: '模型测试失败', details: error });
        sendJson(res, 200, { ok: false, ms: 0, model: deps.config.llm.model, error });
      }
      return;
    }

    // ===== 拉取模型列表（OpenAI 的 /models 或谷歌的 /v1beta/models） =====
    if (pathname === '/api/llm/models' && method === 'GET') {
      const cfg = deps.config.llm;
      const base = (url.searchParams.get('baseUrl') || cfg.baseUrl || '').replace(/\/+$/, '');
      const key = url.searchParams.get('apiKey') || cfg.apiKey || '';
      const requested = url.searchParams.get('protocol');
      // 面板传草稿协议；没传就用已保存的
      const protocol: LLMProtocol = requested === 'gemini' || requested === 'openai' ? requested : (cfg.protocol ?? 'openai');
      if (!base) { fail(res, 400, '还没有填接口地址'); return; }
      if (!key) { fail(res, 400, '还没有填 API Key，拉不到模型列表'); return; }
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 25000);
      try {
        const gemini = protocol === 'gemini';
        const r = await fetch(gemini ? `${geminiRoot(base)}/models` : `${base}/models`, {
          // 谷歌认 x-goog-api-key，OpenAI 认 Bearer；两边的头不能互换
          headers: gemini ? geminiHeaders(key) : { authorization: `Bearer ${key}` },
          signal: ctrl.signal,
        });
        const text = await r.text();
        let data: unknown = null;
        try { data = JSON.parse(text); } catch { data = null; }
        if (!r.ok) {
          fail(res, 502, `接口返回 HTTP ${r.status}：${text.slice(0, 120)}`);
          return;
        }
        let models: string[];
        if (gemini) {
          models = parseGeminiModelList(data);
        } else {
          const list = (data as { data?: Array<{ id?: string }> } | null)?.data ?? [];
          models = list.map((m) => String(m?.id ?? '')).filter(Boolean).sort();
        }
        const note = models.length ? undefined
          : gemini ? '接口通了，但这套端点没返回可用模型名（可能只支持单模型调用）'
            : '接口通了，但没解析到模型列表（该中转站可能不实现 /models）';
        log.info(`拉取模型列表（${protocol}）：${models.length} 个`);
        sendJson(res, 200, { ok: true, models, protocol, ...(note ? { note } : {}) });
      } catch (err) {
        const msg = String((err as Error)?.message ?? err);
        fail(res, 502, msg.includes('abort') ? '拉取超时（25 秒），中转站可能有点慢，再试一次' : `拉取失败：${msg}`);
      } finally {
        clearTimeout(timer);
      }
      return;
    }

    // ===== 接口档案：把多份 API 存起来，用下拉框一键切换，不用每次重填 =====
    // 存一份新档案。Key 留空或传打码值 = 沿用当前主接口的 Key
    if (pathname === '/api/llm/profiles' && method === 'POST') {
      const body = await readJson(req);
      const baseUrl = (asStr(body.baseUrl) ?? '').trim();
      const model = (asStr(body.model) ?? '').trim();
      const nameIn = (asStr(body.name) ?? '').trim();
      const keyIn = (asStr(body.apiKey) ?? '').trim();
      if (!baseUrl) { fail(res, 400, '先填接口地址再存档案'); return; }
      if (!model) { fail(res, 400, '先填模型名再存档案'); return; }
      const apiKey = isKeepKey(keyIn) ? deps.config.llm.apiKey : keyIn;
      if (!apiKey) { fail(res, 400, '还没有 API Key，填一个再存'); return; }
      const protocolIn = (asStr(body.protocol) ?? '').trim();
      if (protocolIn && protocolIn !== 'openai' && protocolIn !== 'gemini') {
        fail(res, 400, '接口档案协议只支持 openai 或 gemini');
        return;
      }

      const profile: LLMProfile = {
        id: newProfileId(),
        name: uniqueProfileName(deps.config, nameIn || model),
        baseUrl,
        model,
        apiKey,
        protocol: protocolIn as LLMProfile['protocol'] || undefined,
      };
      deps.config.llm.profiles = [...(deps.config.llm.profiles ?? []), profile];
      try {
        deps.saveConfig();
      } catch (err) {
        fail(res, 500, `配置写回失败：${String((err as Error)?.message ?? err)}`);
        return;
      }
      log.info(`接口档案已保存：${profile.name}（${profile.model}）`);
      sendJson(res, 200, {
        ok: true,
        note: `已存为「${profile.name}」`,
        config: maskedConfig(deps.config),
      });
      return;
    }

    // 切换到某份档案：填回主接口三项，改完立刻生效（不用重启）
    if (pathname === '/api/llm/profiles/apply' && method === 'POST') {
      const body = await readJson(req);
      const id = (asStr(body.id) ?? '').trim();
      const p = (deps.config.llm.profiles ?? []).find((x) => x.id === id);
      if (!p) { fail(res, 404, '找不到这份档案，可能已经被删掉了'); return; }

      const previousModel = deps.config.llm.model;
      deps.config.llm.baseUrl = p.baseUrl;
      deps.config.llm.model = p.model;
      deps.config.llm.apiKey = p.apiKey;
      // 档案里记了协议就一起切回来；老档案没记就保持当前协议不变
      if (p.protocol) deps.config.llm.protocol = p.protocol;
      try {
        deps.saveConfig();
      } catch (err) {
        fail(res, 500, `配置写回失败：${String((err as Error)?.message ?? err)}`);
        return;
      }
      notifyMainModelChange(previousModel);
      log.info(`已切换到接口档案：${p.name}（${p.model}）`);
      sendJson(res, 200, {
        ok: true,
        note: `已切换到「${p.name}」，马上生效`,
        config: maskedConfig(deps.config),
      });
      return;
    }

    // 删除某份档案（只删存档，不动当前正在用的配置）
    if (pathname === '/api/llm/profiles/delete' && method === 'POST') {
      const body = await readJson(req);
      const id = (asStr(body.id) ?? '').trim();
      const list = deps.config.llm.profiles ?? [];
      const p = list.find((x) => x.id === id);
      if (!p) { fail(res, 404, '找不到这份档案，可能已经删过了'); return; }

      deps.config.llm.profiles = list.filter((x) => x.id !== id);
      try {
        deps.saveConfig();
      } catch (err) {
        fail(res, 500, `配置写回失败：${String((err as Error)?.message ?? err)}`);
        return;
      }
      log.info(`接口档案已删除：${p.name}`);
      sendJson(res, 200, { ok: true, note: `已删除「${p.name}」`, config: maskedConfig(deps.config) });
      return;
    }

    // ===== 日志 =====
    if (pathname === '/api/logs' && method === 'GET') {
      const limit = Math.round(clampNum(asNum(url.searchParams.get('limit')) ?? 200, 10, 1000));
      // 前端带 tailOff（上次读到的位置附近），实现「只看新增」，日志再大也不卡
      const tailOffset = Math.max(0, Math.round(asNum(url.searchParams.get('tailOff')) ?? 0));
      const file = findLogFile(deps);
      if (!file) {
        sendJson(res, 200, { ok: true, lines: [], fileSize: 0, nextOffset: 0, file: null, note: '还没有日志文件，机器人跑起来后就有了' });
        return;
      }
      const tail = readLogTail(file, limit, tailOffset);
      sendJson(res, 200, {
        ok: true,
        lines: enrichLogLines(deps.db, tail.lines),
        fileSize: tail.fileSize,
        nextOffset: tail.nextOffset,
        file: file.replace(process.cwd(), '.'),
      });
      return;
    }

    // ===== 全局回复开关 =====
    if (pathname === '/api/reply/toggle' && method === 'POST') {
      deps.config.bot.globalAutoReply = !deps.config.bot.globalAutoReply;
      try {
        deps.saveConfig();
      } catch (err) {
        fail(res, 500, `保存失败：${String((err as Error)?.message ?? err)}`);
        return;
      }
      try {
        deps.onConfigChange?.();
      } catch (err) {
        log.warn(`配置变更回调出错：${String((err as Error)?.message ?? err)}`);
      }
      log.info(`全局回复已${deps.config.bot.globalAutoReply ? '开启' : '关闭'}`);
      sendJson(res, 200, { ok: true, globalAutoReply: deps.config.bot.globalAutoReply });
      return;
    }

    fail(res, 404, '没有这个接口');
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch((err) => {
      const msg = String((err as Error)?.message ?? err);
      log.error(`处理 ${req.method} ${req.url} 失败：${msg}`);
      if (!res.headersSent) {
        const code = msg.includes('JSON') || msg.includes('太大') ? 400 : 500;
        fail(res, code, msg.includes('JSON') || msg.includes('太大') ? msg : '面板内部错误');
      } else {
        try { res.end(); } catch { /* 忽略 */ }
      }
    });
  });

  const host = deps.config.panel.host || '127.0.0.1';
  const wantedPort = deps.config.panel.port;

  await new Promise<void>((ok, no) => {
    const onError = (err: Error): void => {
      server.removeListener('listening', onListening);
      no(err);
    };
    const onListening = (): void => {
      server.removeListener('error', onError);
      ok();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(wantedPort, host);
  }).catch((err) => {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'EADDRINUSE') {
      throw new Error(`面板端口 ${wantedPort} 被占用了，关掉占用的程序或改 config.json 里的 panel.port`);
    }
    if (e.code === 'EACCES') {
      throw new Error(`没有权限监听 ${host}:${wantedPort}`);
    }
    throw err;
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : wantedPort;

  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    log.warn(`面板监听在 ${host}，同网络的人都能访问，注意别把 Key 泄露出去`);
  }
  log.info(`网页面板已启动：http://${host}:${port}/ （页面目录 ${WEB_ROOT}）`);

  const close = (): Promise<void> => new Promise<void>((ok) => {
    server.closeAllConnections?.();
    server.close(() => ok());
  });

  return { port, close };
}

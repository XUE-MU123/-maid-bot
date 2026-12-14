// 配置加载 + 自愈：文件缺失/0 字节/JSON 损坏时，自动用默认值重建并保留坏文件。
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import type { BotConfig, Config, LLMProtocol, MasterRole, MasterRoles } from './types.ts';

export const MUTE_TOOLS: ReadonlySet<string> = new Set(['ban_member', 'unban_member', 'set_whole_ban']);

/** Normalize and validate a complete identity configuration before assigning any permissions. */
export function normalizeMasterRoles(raw: unknown): MasterRoles {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('老大身份配置必须是对象');
  const value = raw as Record<string, unknown>;
  if (typeof value.primaryId !== 'string' || typeof value.secondaryId !== 'string'
    || typeof value.dualEnabled !== 'boolean') throw new Error('老大身份配置需要 primaryId、secondaryId 和 dualEnabled');
  const roles: MasterRoles = {
    primaryId: value.primaryId.trim(), secondaryId: value.secondaryId.trim(), dualEnabled: value.dualEnabled,
  };
  for (const [name, id] of [['第一老大', roles.primaryId], ['二老大', roles.secondaryId]]) {
    if (id && !/^\d{5,15}$/.test(id)) throw new Error(`${name} QQ 号必须是 5-15 位数字`);
  }
  if (roles.secondaryId && !roles.primaryId) throw new Error('请先填写第一老大，再填写二老大');
  if (roles.primaryId && roles.primaryId === roles.secondaryId) throw new Error('第一老大和二老大不能使用相同 QQ 号');
  return roles;
}

/** Same validating/throwing contract for callers that explicitly request validation. */
export const validateMasterRoles = normalizeMasterRoles;

type MasterBot = Partial<BotConfig>;
export type MasterSource = MasterBot | readonly string[];

/** The legacy masterIds cache never grants authority, including when the new field is absent. */
export function getMasterIds(bot: MasterBot | null | undefined): string[] {
  if (!bot?.masterRoles) return [];
  try {
    const roles = normalizeMasterRoles(bot.masterRoles);
    if (!roles.primaryId) return [];
    return roles.dualEnabled && roles.secondaryId ? [roles.primaryId, roles.secondaryId] : [roles.primaryId];
  } catch {
    return []; // A corrupted runtime identity configuration must fail closed.
  }
}

/** Array compatibility is for memory/favor helpers and isolated tests only. */
export function masterRole(qq: string | null | undefined, source: MasterSource = []): MasterRole {
  const id = String(qq ?? '').trim();
  if (!id) return 'none';
  const ids = Array.isArray(source) ? source : getMasterIds(source as MasterBot);
  const index = ids.indexOf(id);
  return index === 0 ? 'primary' : index === 1 ? 'secondary' : 'none';
}

export function isMasterQq(qq: string | null | undefined, source: MasterSource = []): boolean {
  return masterRole(qq, source) !== 'none';
}

export const DEFAULT_CONFIG: Config = {
  onebot: {
    wsUrl: 'ws://127.0.0.1:3001/',
    httpUrl: 'http://127.0.0.1:3000',
    accessToken: '',
    reconnectMs: 3000,
  },
  llm: {
    baseUrl: '',
    apiKey: '',
    model: '',
    protocol: 'openai',
    profiles: [],
    fallback: { baseUrl: '', apiKey: '', model: '', protocol: 'openai' },
    temperature: 0.8,
    maxTokens: 2000,
    timeoutMs: 120000,
    mock: true,
  },
  vision: {
    enabled: true,
    historyImageMode: 'on_demand',
    groupAutoDescribe: false,
    useSeparateApi: false,
    model: '',
    baseUrl: '',
    apiKey: '',
    timeoutMs: 90000,
    maxChars: 240,
  },
  render: {
    enabled: true,
    tables: true,
    svg: true,
    mermaid: false,
    maxImages: 3,
    timeoutMs: 12000,
    tablePreset: 'yuzu-deep',
  },
  bot: {
    selfIds: [],
    masterRoles: { primaryId: '', secondaryId: '', dualEnabled: false },
    masterIds: [],
    globalAutoReply: false,
    muteMode: 'tool',
    splitReply: true,
    maxSegmentChars: 500,
    sendIntervalMs: 600,
    historyLimit: 200, // 最近实际聊天消息条数（群友消息与已发送机器人回复）；不按 token 粗估裁剪
    cooldownMs: 1200,
    triggerCooldownMs: 15000,
    bareMentionWaitSeconds: 20,
    dedupeWindowMs: 60000,
    autoFavor: true,
    dailyGainCap: 30, // 每人每天最多涨 30 分，扣分不受限
    triggerKeywords: ['女仆', '大总管', '管家'],
  },
  persona: {
    systemPrompt: '你是一个 QQ 聊天助手。用自然、简洁的语言回答。尊重每个会话的边界，无法确认的事要如实说明。',
    groupProactive: '群里安静了一会儿，适合时自然地接一句。',
    privateProactive: '有一阵子没聊天了，可以轻松打个招呼。',
    favorHint: true,
  },
  defaults: { atProb: 1.0, keywordProb: 0.6, randomProb: 0.05 },
  panel: { host: '127.0.0.1', port: 3210 },
  logging: { level: 'info', keepDays: 14 },
  storage: { dataDir: './data' },
};

function deepMerge<T>(base: T, patch: unknown): T {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    return (patch === undefined ? base : (patch as T));
  }
  if (base === null || typeof base !== 'object' || Array.isArray(base)) {
    return patch as T;
  }
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    if (v === undefined) continue;
    out[k] = k in out ? deepMerge(out[k], v) : v;
  }
  return out as T;
}

export interface LoadResult {
  config: Config;
  healed: string[];
  configPath: string;
}

/** 协议只认两个值；老配置文件没有这一项时按 OpenAI 兼容处理，非法值不静默放行。 */
function normalizeProtocol(value: unknown, fallback: LLMProtocol, healed: string[], label: string): LLMProtocol {
  if (value === undefined || value === null || value === '') return fallback;
  if (value === 'openai' || value === 'gemini') return value;
  healed.push(`${label} 无效（只支持 openai / gemini），已按 ${fallback} 处理`);
  return fallback;
}

/** Select the address, protocol and key together so a main API key is never used for a separate vision endpoint. */
export function resolveVisionApi(vision: Config['vision'], main: Config['llm']) {
  const connection = vision.useSeparateApi === true ? vision : main;
  const baseUrl = typeof connection.baseUrl === 'string' ? connection.baseUrl.trim().replace(/\/+$/, '') : '';
  const apiKey = typeof connection.apiKey === 'string' ? connection.apiKey.trim() : '';
  const protocol = connection.protocol ?? 'openai';
  if (!apiKey || (protocol !== 'openai' && protocol !== 'gemini')) return undefined;
  const url = URL.parse(baseUrl);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
  return { baseUrl, apiKey, protocol };
}

export function isBareMentionWaitSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 3600;
}

export function loadConfig(dataDir: string): LoadResult {
  const healed: string[] = [];
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
  const configPath = join(dataDir, 'config.json');

  // 首次启动时生成默认配置
  if (!existsSync(configPath)) {
    writeFileSync(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2), 'utf8');
    return { config: structuredClone(DEFAULT_CONFIG), healed: ['created config.json'], configPath };
  }

  // 0 字节 / 极小文件 → 自愈
  let size = 0;
  try { size = statSync(configPath).size; } catch { size = 0; }
  if (size < 3) {
    const bad = `${configPath}.bad-${Date.now()}`;
    try { copyFileSync(configPath, bad); } catch { /* 忽略 */ }
    writeFileSync(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2), 'utf8');
    healed.push('config.json 空文件已重建');
    return { config: structuredClone(DEFAULT_CONFIG), healed, configPath };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch {
    const bad = `${configPath}.bad-${Date.now()}`;
    try { copyFileSync(configPath, bad); } catch { /* 忽略 */ }
    writeFileSync(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2), 'utf8');
    healed.push(`config.json 解析失败，已备份为 ${bad}`);
    return { config: structuredClone(DEFAULT_CONFIG), healed, configPath };
  }

  const config = deepMerge(DEFAULT_CONFIG, raw);
  // 协议字段：老配置没有就补 openai，非法值回退并记账，绝不把未知协议硬塞给上游
  config.llm.protocol = normalizeProtocol(config.llm.protocol, 'openai', healed, 'llm.protocol');
  if (config.llm.fallback) {
    config.llm.fallback.protocol = normalizeProtocol(config.llm.fallback.protocol, config.llm.protocol, healed, 'llm.fallback.protocol');
  }
  if (Array.isArray(config.llm.profiles)) {
    for (const profile of config.llm.profiles) {
      if (profile && profile.protocol !== undefined) {
        profile.protocol = normalizeProtocol(profile.protocol, config.llm.protocol, healed, '接口档案协议');
      }
    }
  }
  // Legacy configurations default to on-demand group vision; malformed values must not enable paid calls.
  if (!config.vision || typeof config.vision !== 'object' || Array.isArray(config.vision)) {
    config.vision = structuredClone(DEFAULT_CONFIG.vision);
    healed.push('识图配置无效，已恢复默认值');
  } else {
    if (config.vision.historyImageMode !== 'on_demand' && config.vision.historyImageMode !== 'history') {
      config.vision.historyImageMode = 'on_demand';
      healed.push('vision.historyImageMode 无效，已恢复为按需附图');
    }
    if (typeof config.vision.groupAutoDescribe !== 'boolean') {
      config.vision.groupAutoDescribe = false;
      healed.push('vision.groupAutoDescribe 无效，已恢复为按需识图');
    }
    if (typeof config.vision.useSeparateApi !== 'boolean') {
      config.vision.useSeparateApi = false;
      healed.push('vision.useSeparateApi 无效，已恢复为跟随主接口');
    }
    if (config.vision.protocol !== undefined) {
      config.vision.protocol = normalizeProtocol(config.vision.protocol, 'openai', healed, 'vision.protocol');
    }
  }
  if (!isBareMentionWaitSeconds(config.bot.bareMentionWaitSeconds)) {
    config.bot.bareMentionWaitSeconds = DEFAULT_CONFIG.bot.bareMentionWaitSeconds;
    healed.push('纯 @ 等待时间无效，已恢复默认值');
  }
  if (!Number.isSafeInteger(config.bot.historyLimit) || config.bot.historyLimit < 1) {
    config.bot.historyLimit = DEFAULT_CONFIG.bot.historyLimit;
    healed.push('历史聊天消息条数无效，已恢复默认正整数');
  }
  if (config.bot.muteMode !== 'tool' && config.bot.muteMode !== 'tag') {
    config.bot.muteMode = 'tool';
    healed.push('禁言执行方式无效，已恢复工具模式');
  }
  const rawBot = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>).bot : undefined;
  const hasRoles = !!rawBot && typeof rawBot === 'object' && !Array.isArray(rawBot)
    && Object.prototype.hasOwnProperty.call(rawBot, 'masterRoles');
  if (!hasRoles) {
    // Deliberately do not copy historical IDs: migration starts with empty identity slots.
    config.bot.masterRoles = { primaryId: '', secondaryId: '', dualEnabled: false };
    healed.push('旧版老大身份已迁移为空槽位，请在设置中重新配置');
  } else {
    try { config.bot.masterRoles = normalizeMasterRoles((rawBot as Record<string, unknown>).masterRoles); }
    catch (err) {
      config.bot.masterRoles = { primaryId: '', secondaryId: '', dualEnabled: false };
      healed.push(`老大身份配置无效，已安全清空：${String((err as Error).message)}`);
    }
  }
  config.bot.masterIds = getMasterIds(config.bot);
  // 缺字段就补写回去，让老大在文件里能看见全部可调项
  const merged = JSON.stringify(config, null, 2);
  try {
    if (merged !== JSON.stringify(raw, null, 2)) {
      const bad = `${configPath}.bak-${Date.now()}`;
      copyFileSync(configPath, bad);
      writeFileSync(configPath, merged, 'utf8');
      healed.push('config.json 缺省字段已补全');
    }
  } catch { /* 忽略 */ }

  // 环境变量覆盖，方便临时改而不动文件
  const env = process.env;
  if (env.MAID_ONEBOT_TOKEN) config.onebot.accessToken = env.MAID_ONEBOT_TOKEN;
  if (env.MAID_LLM_KEY) config.llm.apiKey = env.MAID_LLM_KEY;
  if (env.MAID_LLM_BASE) config.llm.baseUrl = env.MAID_LLM_BASE;
  if (env.MAID_LLM_MODEL) config.llm.model = env.MAID_LLM_MODEL;
  if (env.MAID_LLM_PROTOCOL) config.llm.protocol = normalizeProtocol(env.MAID_LLM_PROTOCOL, config.llm.protocol, healed, 'MAID_LLM_PROTOCOL');
  if (env.MAID_PANEL_PORT) config.panel.port = Number(env.MAID_PANEL_PORT) || config.panel.port;

  ensureDir(dirname(configPath));
  return { config, healed, configPath };
}

export function saveConfig(config: Config, configPath: string): void {
  config.bot.masterRoles = normalizeMasterRoles(config.bot.masterRoles);
  config.bot.masterIds = getMasterIds(config.bot);
  try { writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8'); }
  catch { /* 忽略：配置写失败不该拖垮机器人 */ }
}

function ensureDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

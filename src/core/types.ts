// 全局类型契约：所有模块共享的数据结构都定义在这里。
// 改动这里等于改契约，三个模块（记忆、好感、面板）都依赖它，请先看这里再动手。

export type SessionType = 'group' | 'private';
export type MsgRole = 'user' | 'assistant' | 'system';

/** 模型接口传输协议：OpenAI 兼容（/chat/completions）或谷歌原生（/v1beta:generateContent） */
export type LLMProtocol = 'openai' | 'gemini';

/** 一份存起来的接口档案：只存「地址 + 模型名 + Key」三样，温度和超时全站共用 */
export interface LLMProfile {
  /** 内部 ID，前端靠它定位，不用来显示 */
  id: string;
  /** 老大自己起的名字，比如「A6 主站」「官方直连」 */
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 留空按 OpenAI 兼容处理 */
  protocol?: LLMProtocol;
}

/** 模型接口（OpenAI 兼容中转站 / 官方 / 谷歌原生均可） */
export interface LLMConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 走哪套传输协议；老配置没有这个字段时按 openai 兼容处理 */
  protocol: LLMProtocol;
  /** 存好的多份接口，切换时一键填回上面三项 */
  profiles: LLMProfile[];
  /** 主接口失败时的备用接口 */
  fallback: { baseUrl: string; apiKey: string; model: string; protocol?: LLMProtocol };
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
  /** 没有 Key 时用的本地假回复，方便先跑通链路 */
  mock: boolean;
}

export type MasterRole = 'primary' | 'secondary' | 'none';

/** 身份配置只认这两个槽位；关闭双老大时保留第二槽草稿，但不赋权。 */
export interface MasterRoles {
  primaryId: string;
  secondaryId: string;
  dualEnabled: boolean;
}

export type MuteMode = 'tool' | 'tag';

export interface BotConfig {
  /** 禁言、解禁、全员禁言的执行方式；缺省用工具。 */
  muteMode?: MuteMode;
  /** 机器人自己的 QQ 号，用于防自回复 */
  selfIds: string[];
  /** 唯一权威身份配置：默认两个槽位均空，不自动指定主人。 */
  masterRoles: MasterRoles;
  /** 兼容旧接口的派生缓存，不可作为生产权限判断依据。 */
  masterIds: string[];
  globalAutoReply: boolean;
  /** 长回复自动切段 */
  splitReply: boolean;
  maxSegmentChars: number;
  sendIntervalMs: number;
  /** 送进模型的最近实际聊天消息条数（正 safe integer）；仅计用户消息与已发送机器人回复，不按 token 裁剪。 */
  historyLimit: number;
  /** @deprecated 仅兼容旧配置/测试；运行时忽略，不再限制上下文或作为设置项。 */
  maxContextTokens?: number;
  /** 同一会话两次回复的最小间隔 */
  cooldownMs: number;
  /** 随机/关键词触发至少要隔多少毫秒（防止刚回完一句马上又插一句，上下文串味） */
  triggerCooldownMs: number;
  /** 群聊纯 @ 后等同一成员补发正文的秒数。 */
  bareMentionWaitSeconds: number;
  /** 防刷屏：相同内容在窗口内只回一次 */
  dedupeWindowMs: number;
  /** 是否让模型自动打好感分 */
  autoFavor: boolean;
  /** 每人每天最多涨多少分 */
  dailyGainCap: number;
  /** 没被 @ 时，出现这些词也当作在叫机器人 */
  triggerKeywords: string[];
}

export interface PersonaConfig {
  systemPrompt: string;
  groupProactive: string;
  privateProactive: string;
  /** 把好感度写进系统提示词 */
  favorHint: boolean;
}

export interface VisionConfig {
  enabled: boolean;
  /** 按需附图，或同时读取已入选的同一会话历史原图。 */
  historyImageMode?: 'on_demand' | 'history';
  /** 群聊每张图都识别；关闭时仅在明确要求看图时识别，不影响回复触发。 */
  groupAutoDescribe: boolean;
  model: string;
  /** 关闭时使用主接口的地址、密钥和协议，视觉模型仍由 model 指定。 */
  useSeparateApi: boolean;
  baseUrl: string;
  apiKey: string;
  /** 独立接口的协议，缺省为 OpenAI 兼容。 */
  protocol?: LLMProtocol;
  timeoutMs: number;
  /** @deprecated 旧配置兼容字段；详细识图不再读取或按字数截短。 */
  maxChars: number;
}

export interface RenderConfig {
  enabled: boolean;
  /** Markdown 表格转图片 */
  tables: boolean;
  /** ```svg 代码块 */
  svg: boolean;
  /** ```mermaid 代码块（走 mermaid.ink，内容会发给第三方） */
  mermaid: boolean;
  /** 单条消息最多出几张图 */
  maxImages: number;
  /** 单张渲染超时（毫秒） */
  timeoutMs: number;
  /** 表格配色预设 */
  tablePreset: string;
}

export interface Config {
  onebot: {
    wsUrl: string;
    httpUrl: string;
    accessToken: string;
    reconnectMs: number;
  };
  llm: LLMConfig;
  /** 识图：单独走一个视觉模型，只产出文字描述，再交给主模型回话 */
  vision: VisionConfig;
  /** 出图：把回复里的代码块/表格画成图片 */
  render: RenderConfig;
  bot: BotConfig;
  persona: PersonaConfig;
  defaults: { atProb: number; keywordProb: number; randomProb: number };
  panel: { host: string; port: number };
  logging: { level: 'debug' | 'info' | 'warn' | 'error'; keepDays: number };
  storage: { dataDir: string };
}

/** 会话（群或私聊） */
export interface Session {
  key: string;
  type: SessionType;
  targetId: string;
  name: string;
  enabled: boolean;
  /** 专属提示词，空字符串表示跟随全局 */
  prompt: string;
  memoryShared: boolean;
  atProb: number;
  keywordProb: number;
  /** 本会话专用触发关键词，逗号分隔；空字符串表示用全局配置 */
  keywords: string;
  randomProb: number;
  proactiveEnabled: boolean;
  proactiveMinMinutes: number;
  proactiveMaxMinutes: number;
  proactiveMaxRounds: number;
  createdAt: number;
  updatedAt: number;
}

export interface StoredMessage {
  id: number;
  sessionKey: string;
  role: MsgRole;
  content: string;
  senderId: string | null;
  senderName: string | null;
  msgId: string | null;
  createdAt: number;
  /** 群身份：owner / admin / member；攒给「[名称…|身份:群主]」这一段用 */
  senderRole: string | null;
  /** 群头衔（专属头衔），没有就是空串 */
  senderTitle: string | null;
  /** 这条消息来自哪个会话：[当前对话:群聊|对话ID:xxx]，记忆互通时不串台靠它 */
  dialogTag: string | null;
  /** 本次助手回复对应的真实目标 user 消息。旧库记录可能没有。 */
  replyToId?: number | null;
  /** 原QQ文字引用的独立JSON快照；不是助手任务replyToId，不改原消息正文。 */
  quoteContext?: string | null;
  /** 是否为实际聊天可见消息；内部记录不计入历史聊天条数。旧记录可能没有。 */
  chatVisible?: boolean;
  /** 实际来源会话；共享记忆中的旧记录可能无法确定。 */
  originSessionKey?: string | null;
}

export interface FavorState {
  qq: string;
  score: number;
  levelIndex: number;
  levelName: string;
  isMaster: boolean;
  masterRole?: MasterRole;
  dailyGain: number;
  updatedAt: number;
}

export interface FavorLevel {
  index: number;
  name: string;
  min: number;
  max: number;
}

export interface FavorChange {
  qq: string;
  before: number;
  after: number;
  delta: number;
  levelName: string;
  capped: boolean;
}

/** OneBot v11 消息段 */
export interface Segment {
  type: string;
  data: Record<string, unknown>;
}

export interface SenderInfo {
  user_id?: number | string;
  nickname?: string;
  card?: string;
  role?: string;
  /** 群头衔/专属头衔，有的协议端会带 */
  title?: string;
}

export interface OneBotEvent {
  time?: number;
  self_id?: number | string;
  post_type?: string;
  message_type?: 'group' | 'private' | 'guild';
  sub_type?: string;
  message_id?: number | string;
  group_id?: number | string;
  user_id?: number | string;
  message?: string | Segment[];
  raw_message?: string;
  font?: number;
  sender?: SenderInfo;
  message_sender?: SenderInfo;
  notice_type?: string;
  request_type?: string;
  meta_event_type?: string;
  [k: string]: unknown;
}

export interface NormalizedMessage {
  sessionKey: string;
  type: SessionType;
  targetId: string;
  sessionName: string;
  senderId: string;
  senderName: string;
  senderRole: string;
  /** 群头衔（专属头衔），私聊为空串 */
  senderTitle: string;
  messageId: string;
  text: string;
  images: string[];
  /** 与 images 一一对应的原始文件名，用来认出"同一张图" */
  imageFiles: string[];
  atSelf: boolean;
  /** 同群同一成员刚刚单独 @ 过机器人，本条是补发的正文。 */
  continuesSelfMention?: boolean;
  atOthers: string[];
  replyTo: string | null;
  quotedText: string | null;
  raw: OneBotEvent;
  time: number;
}

/** 模型侧工具定义 */
export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  ok: boolean;
  content: string;
}

/** OpenAI 原始工具调用；arguments 保持原串，执行层另用 ToolCall.args。 */
export interface LLMToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface LLMMessage {
  /** tool 仅存在于模型协议，绝不能扩大持久化 MsgRole。 */
  role: MsgRole | 'tool';
  content: string;
  /** 当轮用户图片，仅请求时使用，不写聊天历史。 */
  imageInputs?: ReadonlyArray<{ label: string; dataUrl: string }>;
  name?: string;
  reasoning_content?: string;
  tool_calls?: LLMToolCall[];
  tool_call_id?: string;
  /** Gemini 原生协议的思考签名；仅内部重放用，绝不发给 OpenAI 兼容接口 */
  geminiSignatures?: Record<string, string>;
  /** endpoint + 请求模型的来源标记，仅内部使用，不发送到 HTTP。 */
  providerScope?: string;
  /** 持久化消息来源，仅内部使用，不能发送到 HTTP。 */
  sourceId?: number;
}

export interface LLMReply {
  text: string;
  toolCalls: ToolCall[];
  usage: { promptTokens: number; completionTokens: number };
  model: string;
  usedFallback: boolean;
  /** 供应商的完成原因；总结任务据此拒绝被输出上限截断的半截结果。 */
  finishReason?: string;
  /** 原始 assistant 协议字段，思考不得作为用户正文或写入普通消息日志。 */
  assistantMessage?: LLMMessage;
  providerScope?: string;
}

export interface LogEntry {
  ts: number;
  level: 'debug' | 'info' | 'warn' | 'error';
  scope: string;
  msg: string;
}

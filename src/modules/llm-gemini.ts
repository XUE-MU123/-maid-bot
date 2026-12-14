// Gemini 原生协议适配层（Google Generative Language / v1beta）。
// 职责只有一件事：把内部统一的 OpenAI 形状（messages / tools / tool_calls）翻译成谷歌形状，
// 再把谷歌的 candidates / parts / functionCall 翻回 OpenAI 形状。
// 上层流水线只认 OpenAI 形状，不感知协议差异；本文件不读配置、不碰数据库、不打日志正文。
import type { LLMMessage, LLMToolCall, ToolCall, ToolDef } from '../core/types.ts';

/** 协议标记；OpenAI 兼容走 llm-protocol.ts，原生谷歌走这里。 */
export type GeminiPart = {
  text?: string;
  /** 模型「内心里话」：thinking 模型的草稿，绝不能拼进正文 */
  thought?: boolean;
  /** 多轮函数调用时必须原样回传，否则 2.5 系列会拒收历史 */
  thoughtSignature?: string;
  functionCall?: { name?: string; args?: unknown };
  functionResponse?: { name?: string; response?: unknown };
  inlineData?: { mimeType?: string; data?: string };
};

export interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

export interface GeminiCandidate {
  content?: { role?: string; parts?: GeminiPart[] };
  finishReason?: string;
  index?: number;
}

export interface GeminiUsage {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  totalTokenCount?: number;
}

export interface GeminiResponse {
  candidates?: GeminiCandidate[];
  promptFeedback?: { blockReason?: string; blockReasonMessage?: string };
  usageMetadata?: GeminiUsage;
  modelVersion?: string;
  error?: { code?: number; message?: string; status?: string };
}

/** 归一化后的回复：两种协议都产出这一个结构，callOnce 只做公共校验。 */
export interface ParsedChat {
  text: string;
  reasoning?: string;
  toolCalls: ToolCall[];
  wireToolCalls: LLMToolCall[];
  /** 合成调用 ID → thoughtSignature，仅 Gemini 用 */
  signatureMap?: Record<string, string>;
  finishReason?: string;
  usage: { promptTokens: number; completionTokens: number };
  model: string;
  name?: string;
  /** 上游显式给出拒答标记（OpenAI 的 refusal），谷歌用 finishReason 表达 */
  refusal?: boolean;
}

const GEMINI_PROTOCOL = 'gemini';

/** 老大的地址可能填成 .../v1beta、.../v1beta/models、或带着 OpenAI 尾巴，统一归一到 /v1beta 根。 */
export function geminiRoot(baseUrl: string): string {
  let b = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  b = b.replace(/\/(?:chat\/completions|completions|generateContent)$/i, '');
  b = b.replace(/\/models$/i, '');
  if (!/\/v\d+(?:beta|alpha)?$/i.test(b)) b += '/v1beta';
  return b;
}

/** 模型名允许填 gemini-2.5-flash 或 models/gemini-2.5-flash。 */
export function normalizeGeminiModel(model: string): string {
  return String(model ?? '').trim().replace(/^models\//i, '');
}

export function geminiEndpoint(baseUrl: string, model: string): string {
  return `${geminiRoot(baseUrl)}/models/${encodeURIComponent(normalizeGeminiModel(model))}:generateContent`;
}

/** 谷歌认 x-goog-api-key；同时带上 Bearer，兼容把 key 当 token 校验的代理。 */
export function geminiHeaders(apiKey: string): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (apiKey) {
    headers['x-goog-api-key'] = apiKey;
    headers.authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

export function isGeminiProtocol(protocol: string | undefined): boolean {
  return protocol === GEMINI_PROTOCOL;
}

const GEMINI_TYPES = new Set(['STRING', 'NUMBER', 'INTEGER', 'BOOLEAN', 'ARRAY', 'OBJECT']);
/** Gemini 的 Schema 比 JSON Schema 窄：这些字段一出现就 400，必须剥掉。 */
const SCHEMA_DROP = new Set([
  'additionalProperties', '$schema', '$id', '$ref', '$defs', 'definitions', 'examples', 'default',
  'const', 'pattern', 'format', 'title', 'externalDocs', 'deprecated', 'readOnly', 'writeOnly',
  'if', 'then', 'else', 'not', 'patternProperties', 'unevaluatedProperties', 'dependentSchemas',
]);

function geminiType(type: unknown, src: Record<string, unknown>): string | undefined {
  const raw = Array.isArray(type)
    ? type.find((v) => typeof v === 'string' && v.toLowerCase() !== 'null')
    : type;
  if (typeof raw === 'string') {
    const upper = raw.toUpperCase();
    if (GEMINI_TYPES.has(upper)) return upper;
  }
  if ('properties' in src) return 'OBJECT';
  if ('items' in src) return 'ARRAY';
  return undefined;
}

/** 递归裁剪成谷歌能吃的 Schema；返回 undefined 表示该节点不可用。 */
export function cleanGeminiSchema(node: unknown, depth = 0): Record<string, unknown> | undefined {
  if (depth > 24 || !node || typeof node !== 'object' || Array.isArray(node)) return undefined;
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const type = geminiType(src.type, src);
  if (type) out.type = type;
  if (typeof src.description === 'string' && src.description) out.description = src.description;
  if (Array.isArray(src.enum)) {
    const values = src.enum.filter((v) => typeof v === 'string' || typeof v === 'number');
    if (values.length) out.enum = values.map((v) => String(v));
  }
  if (src.properties && typeof src.properties === 'object' && !Array.isArray(src.properties)) {
    const props: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(src.properties as Record<string, unknown>)) {
      const cleaned = cleanGeminiSchema(value, depth + 1);
      if (cleaned) props[key] = cleaned;
    }
    out.properties = props;
    // required 里引用了不存在的属性会让谷歌直接 400
    if (Array.isArray(src.required)) {
      const required = src.required.filter((r): r is string => typeof r === 'string' && r in props);
      if (required.length) out.required = required;
    }
  }
  if (src.items !== undefined) {
    const items = cleanGeminiSchema(src.items, depth + 1);
    if (items) out.items = items;
  }
  for (const key of ['anyOf', 'oneOf'] as const) {
    const branch = src[key];
    if (Array.isArray(branch) && branch.length) {
      const anyOf = branch.map((v) => cleanGeminiSchema(v, depth + 1)).filter((v): v is Record<string, unknown> => !!v);
      if (anyOf.length) out.anyOf = anyOf;
      break;
    }
  }
  if (out.type === 'OBJECT' && !out.properties) out.properties = {};
  for (const key of Object.keys(out)) if (SCHEMA_DROP.has(key)) delete out[key];
  return Object.keys(out).length ? out : undefined;
}

export function geminiFunctionDeclaration(tool: ToolDef): Record<string, unknown> {
  const parameters = cleanGeminiSchema(tool.parameters) ?? { type: 'OBJECT', properties: {} };
  return { name: tool.name, description: tool.description, parameters };
}

/** 合成调用 ID：谷歌不给 id，我们自己发一个并记住名字，工具结果回填时靠它反查。 */
export function synthesizeToolCallId(seq: number, name: string): string {
  return `gcf_${seq}_${name}`;
}

function decodeToolName(id: string | undefined): string {
  const m = /^gcf_\d+_([A-Za-z0-9_.:-]+)$/.exec(String(id ?? ''));
  return m ? m[1]! : '';
}

function parseArgs(raw: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

export interface GeminiTranslateResult {
  contents: GeminiContent[];
  system: string;
}

/**
 * OpenAI 形状 → 谷歌形状。
 * 三个硬约束：① 谷歌只认 user/model 两种 role；② 相邻同 role 必须合并（否则 400 要求交替）；
 * ③ 工具结果用 functionResponse，且只在 functionCall 之后。
 */
export function translateGeminiMessages(prepared: LLMMessage[]): GeminiTranslateResult {
  const systemParts: string[] = [];
  const callNames = new Map<string, string>();
  for (const m of prepared) {
    if (m.role === 'system' && m.content) systemParts.push(m.content);
    for (const tc of m.tool_calls ?? []) callNames.set(tc.id, tc.function.name);
  }

  const contents: GeminiContent[] = [];
  const push = (role: 'user' | 'model', parts: GeminiPart[]): void => {
    if (!parts.length) return;
    const last = contents.at(-1);
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };

  for (const m of prepared) {
    if (m.role === 'system') continue;
    if (m.role === 'assistant') {
      const parts: GeminiPart[] = [];
      if (m.content && m.content.trim()) parts.push({ text: m.content });
      for (const tc of m.tool_calls ?? []) {
        const part: GeminiPart = { functionCall: { name: tc.function.name, args: parseArgs(tc.function.arguments) } };
        const signature = m.geminiSignatures?.[tc.id];
        if (signature) part.thoughtSignature = signature;
        parts.push(part);
      }
      push('model', parts);
      continue;
    }
    if (m.role === 'tool') {
      const name = callNames.get(m.tool_call_id ?? '') || decodeToolName(m.tool_call_id) || 'unknown_tool';
      push('user', [{ functionResponse: { name, response: { output: m.content ?? '' } } }]);
      continue;
    }
    const parts: GeminiPart[] = m.content?.trim() ? [{ text: m.content }] : [];
    for (const image of m.imageInputs ?? []) {
      const inlineData = imageInlineData(image.dataUrl);
      if (inlineData) parts.push({ text: image.label }, { inlineData });
    }
    push('user', parts);
  }
  return { contents, system: systemParts.join('\n\n') };
}

export function buildGeminiBody(
  model: string, prepared: LLMMessage[], opts: { temperature?: number; maxTokens: number; tools?: ToolDef[] },
): Record<string, unknown> {
  const { contents, system } = translateGeminiMessages(prepared);
  const generationConfig: Record<string, unknown> = { maxOutputTokens: Math.max(1, Math.floor(opts.maxTokens)), candidateCount: 1 };
  if (typeof opts.temperature === 'number' && Number.isFinite(opts.temperature)) generationConfig.temperature = opts.temperature;
  const body: Record<string, unknown> = { contents, generationConfig };
  // 谷歌要求 system 单独放 systemInstruction，塞进 contents 会被当成用户发言
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (opts.tools && opts.tools.length) body.tools = [{ functionDeclarations: opts.tools.map(geminiFunctionDeclaration) }];
  return body;
}

function imageInlineData(dataUrl: string): NonNullable<GeminiPart['inlineData']> | undefined {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/]+={0,2})$/i.exec(dataUrl);
  return match ? { mimeType: match[1].toLowerCase(), data: match[2] } : undefined;
}

/** 识图：同样的 data URL 改成 inlineData；文字提示放同一条 user 里。 */
export function buildGeminiVisionBody(prompt: string, dataUrl: string, maxTokens: number): Record<string, unknown> {
  const inlineData = imageInlineData(dataUrl);
  const parts: GeminiPart[] = inlineData ? [{ inlineData }] : [];
  parts.push({ text: prompt });
  return {
    contents: [{ role: 'user', parts }],
    generationConfig: { maxOutputTokens: Math.max(1, Math.floor(maxTokens)), candidateCount: 1 },
  };
}

/**
 * 解析谷歌的模型列表：`{models:[{name:"models/gemini-...", supportedGenerationMethods:[...]}]}`。
 * OpenAI 那边是 `{data:[{id}]}`，字段完全不同，硬套就是「已获取 0 个模型」。
 */
export function parseGeminiModelList(data: unknown): string[] {
  const models = (data as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) return [];
  const out = new Set<string>();
  for (const item of models) {
    if (!item || typeof item !== 'object') continue;
    const record = item as { name?: unknown; supportedGenerationMethods?: unknown };
    if (typeof record.name !== 'string') continue;
    // 只留能生成内容的模型；embedding / aqa 之类列出来也是白搭
    if (Array.isArray(record.supportedGenerationMethods)
        && !record.supportedGenerationMethods.some((m) => typeof m === 'string' && /generateContent|streamGenerateContent/i.test(m))) {
      continue;
    }
    const name = normalizeGeminiModel(record.name);
    if (name) out.add(name);
  }
  return [...out].sort();
}

/** 谷歌的 finishReason 归一到 OpenAI 的叫法，让原有的拦截/截断判断继续有效。 */
const FINISH_REASON: Record<string, string> = {
  STOP: 'stop',
  MAX_TOKENS: 'length',
  SAFETY: 'content_filter',
  RECITATION: 'content_filter',
  BLOCKLIST: 'content_filter',
  PROHIBITED_CONTENT: 'content_filter',
  SPII: 'content_filter',
  IMAGE_SAFETY: 'content_filter',
  MALFORMED_FUNCTION_CALL: 'tool_error',
  UNEXPECTED_TOOL_CALL: 'tool_error',
  LANGUAGE: 'stop',
  OTHER: 'stop',
  FINISH_REASON_UNSPECIFIED: 'stop',
};

function count(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/**
 * 谷歌响应 → 统一结构。
 * 只认第一候选；thought 草稿单独收进 reasoning，正文绝不掺心智活动。
 */
export function parseGeminiResponse(data: GeminiResponse, fallbackModel: string): ParsedChat {
  const usage = {
    promptTokens: count(data.usageMetadata?.promptTokenCount),
    // 思考 token 也是真花出去的钱，计入输出
    completionTokens: count(data.usageMetadata?.candidatesTokenCount) + count(data.usageMetadata?.thoughtsTokenCount),
  };
  const blocked = data.promptFeedback?.blockReason;
  const candidate = data.candidates?.[0];
  const rawFinish = candidate?.finishReason ?? blocked;
  const finishReason = rawFinish ? (FINISH_REASON[String(rawFinish).toUpperCase()] ?? String(rawFinish).toLowerCase()) : undefined;

  let text = '';
  let reasoning = '';
  const toolCalls: ToolCall[] = [];
  const wireToolCalls: LLMToolCall[] = [];
  const signatureMap: Record<string, string> = {};
  let seq = 0;

  for (const part of candidate?.content?.parts ?? []) {
    if (!part || typeof part !== 'object') continue;
    if (part.thought === true) {
      if (typeof part.text === 'string') reasoning += part.text;
      continue;
    }
    if (typeof part.functionCall === 'object' && part.functionCall) {
      const name = typeof part.functionCall.name === 'string' ? part.functionCall.name.trim() : '';
      if (!name) continue;
      const args = part.functionCall.args && typeof part.functionCall.args === 'object' && !Array.isArray(part.functionCall.args)
        ? part.functionCall.args as Record<string, unknown> : {};
      const id = synthesizeToolCallId(++seq, name);
      wireToolCalls.push({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
      toolCalls.push({ id, name, args });
      if (typeof part.thoughtSignature === 'string' && part.thoughtSignature) signatureMap[id] = part.thoughtSignature;
      continue;
    }
    if (typeof part.text === 'string') text += part.text;
  }

  return {
    text,
    ...(reasoning ? { reasoning } : {}),
    toolCalls,
    wireToolCalls,
    ...(Object.keys(signatureMap).length ? { signatureMap } : {}),
    ...(finishReason ? { finishReason } : {}),
    usage,
    // 谷歌常回 models/gemini-xxx，展示时只留模型名
    model: (data.modelVersion || '').replace(/^models\//i, '') || fallbackModel,
  };
}

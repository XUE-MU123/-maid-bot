// Gemini 原生协议离线联调：起一个假谷歌端，验证 文本 / 思考过滤 / 工具调用 / 识图 四条路。
// 不连外网、不花一分钱；跑法：node scripts/gemini-protocol-test.ts
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import type { Config, LLMMessage } from '../src/core/types.ts';
import {
  chatEndpoint, providerScopeFor, prepareMessages,
} from '../src/modules/llm-protocol.ts';
import {
  cleanGeminiSchema, geminiEndpoint, geminiRoot, parseGeminiModelList, parseGeminiResponse, translateGeminiMessages,
} from '../src/modules/llm-gemini.ts';
import { chat, describeImages, BLOCKED_REPLY } from '../src/modules/llm.ts';

let pass = 0, fail = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name}${detail ? `：${detail}` : ''}`); }
}
function eq(name: string, actual: unknown, expected: unknown): void {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`);
}

// ── 假谷歌端 ─────────────────────────────────────────────
interface Captured { path: string; headers: Record<string, string | string[] | undefined>; body: any }
const captured: Captured[] = [];
let responder: (path: string, body: any) => unknown = () => ({});

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString('utf8');
}

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const path = req.url ?? '';
  const raw = await readBody(req);
  let body: any = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { body = { parseError: raw.slice(0, 80) }; }
  captured.push({ path, headers: req.headers, body });
  const payload = responder(path, body);
  const text = JSON.stringify(payload ?? {});
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(text);
});

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const addr = server.address();
const port = typeof addr === 'object' && addr ? addr.port : 0;
const base = `http://127.0.0.1:${port}`;

function makeConfig(patch: (c: Config) => void = () => {}): Config {
  const c = structuredClone(DEFAULT_CONFIG);
c.bot.globalAutoReply = true;
  c.llm.baseUrl = base;
  c.llm.apiKey = 'test-key';
  c.llm.model = 'gemini-fixture-flash-lite';
  c.llm.protocol = 'gemini';
  c.llm.mock = false;
  c.llm.timeoutMs = 8000;
  c.llm.fallback = { baseUrl: '', apiKey: '', model: '', protocol: 'gemini' };
  c.vision.enabled = true;
  c.vision.model = 'gemini-fixture-flash-lite';
  c.vision.baseUrl = '';
  c.vision.apiKey = '';
  c.vision.timeoutMs = 8000;
  patch(c);
  return c;
}

/** 1x1 PNG：能通过 magic + IHDR 宽高校验 */
const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

try {
  // ── 一、地址归一化 ───────────────────────────────────
  console.log('\n[一] 地址与模型名归一化');
  eq('裸地址补 /v1beta', geminiRoot('http://panel.example.test:8090'), 'http://panel.example.test:8090/v1beta');
  eq('已带 /v1beta 不重复', geminiRoot('http://host:8090/v1beta'), 'http://host:8090/v1beta');
  eq('尾斜杠与 /models 被吃掉', geminiRoot('http://host:8090/v1beta/models/'), 'http://host:8090/v1beta');
  eq('误填 OpenAI 尾巴被剥掉', geminiRoot('http://host:8090/v1/chat/completions'), 'http://host:8090/v1');
  eq('端点带模型名', geminiEndpoint('http://host:8090', 'gemini-fixture-flash-lite'),
    'http://host:8090/v1beta/models/gemini-fixture-flash-lite:generateContent');
  eq('models/ 前缀被剥掉', geminiEndpoint('http://host:8090', 'models/gemini-2.5-flash'),
    'http://host:8090/v1beta/models/gemini-2.5-flash:generateContent');
  check('两种协议的来源标记不同', providerScopeFor('http://h', 'm', 'gemini') !== providerScopeFor('http://h', 'm', 'openai'));
  check('OpenAI 来源标记保持旧值', providerScopeFor('http://h/v1', 'm') === providerScopeFor('http://h/v1', 'm', 'openai'));

  // ── 二、Schema 裁剪 ──────────────────────────────────
  console.log('\n[二] 工具 Schema 裁剪');
  const cleaned = cleanGeminiSchema({
    type: 'object', additionalProperties: false, properties: {
      user_id: { type: 'string', description: 'QQ 号' },
      mode: { type: 'string', enum: ['a', 'b'] },
      list: { type: 'array', items: { type: 'number', additionalProperties: false } },
    }, required: ['user_id', 'ghost'],
  });
  eq('additionalProperties 被剥掉', cleaned && 'additionalProperties' in cleaned, false);
  eq('type 转大写', cleaned?.type, 'OBJECT');
  eq('required 里的幽灵字段被剔除', cleaned?.required, ['user_id']);
  eq('嵌套 items 也被裁剪', JSON.stringify(cleaned?.properties), JSON.stringify({
    user_id: { type: 'STRING', description: 'QQ 号' },
    mode: { type: 'STRING', enum: ['a', 'b'] },
    list: { type: 'ARRAY', items: { type: 'NUMBER' } },
  }));
  eq('空对象参数补 properties', cleanGeminiSchema({ type: 'object' }), { type: 'OBJECT', properties: {} });

  // ── 三、消息翻译 ────────────────────────────────────
  console.log('\n[三] 消息翻译（system 抽离 / 同角色合并 / 工具配对）');
  const prepared = prepareMessages([
    { role: 'system', content: '人设甲' },
    { role: 'system', content: '人设乙' },
    { role: 'user', content: '在吗' },
    { role: 'user', content: '再说一句' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'gcf_1_get_member', type: 'function', function: { name: 'get_member', arguments: '{"user_id":"123"}' } }], providerScope: providerScopeFor(base, 'gemini-fixture-flash-lite', 'gemini'), geminiSignatures: { gcf_1_get_member: 'sig-1' } },
    { role: 'tool', content: '成员：小明', tool_call_id: 'gcf_1_get_member' },
  ], base, 'gemini-fixture-flash-lite', {}, 'gemini');
  const translated = translateGeminiMessages(prepared);
  eq('两条 system 合并', translated.system, '人设甲\n\n人设乙');
  eq('system 不混进 contents', translated.contents.some((c) => c.parts.some((p) => p.text === '人设甲')), false);
  eq('相邻 user 合并成一条', translated.contents.filter((c) => c.role === 'user').length, 2);
  eq('合并后保留两段文本', translated.contents[0]?.parts.map((p) => p.text), ['在吗', '再说一句']);
  eq('assistant 变 model', translated.contents[1]?.role, 'model');
  eq('functionCall 参数是对象', translated.contents[1]?.parts[0]?.functionCall, { name: 'get_member', args: { user_id: '123' } });
  eq('thoughtSignature 被回传', translated.contents[1]?.parts[0]?.thoughtSignature, 'sig-1');
  eq('工具结果变 functionResponse', translated.contents[2]?.parts[0]?.functionResponse,
    { name: 'get_member', response: { output: '成员：小明' } });
  eq('工具结果角色是 user', translated.contents[2]?.role, 'user');

  // ── 四、响应解析 ────────────────────────────────────
  console.log('\n[四] 响应解析（思考隔离 / 工具合成 ID / 用量）');
  const parsed = parseGeminiResponse({
    candidates: [{
      content: { role: 'model', parts: [
        { text: '内心戏：先想想', thought: true },
        { text: '老大好' },
        { functionCall: { name: 'send_msg', args: { text: 'hi' } }, thoughtSignature: 'sig-9' },
      ] },
      finishReason: 'STOP',
    }],
    usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 5, thoughtsTokenCount: 3 },
    modelVersion: 'gemini-fixture-flash-lite',
  }, 'fallback-model');
  eq('思考不混进正文', parsed.text, '老大好');
  eq('思考单独收集', parsed.reasoning, '内心戏：先想想');
  eq('合成调用 ID 带函数名', parsed.toolCalls[0]?.id, 'gcf_1_send_msg');
  eq('调用参数已解析', parsed.toolCalls[0]?.args, { text: 'hi' });
  eq('wire 参数保持字符串', parsed.wireToolCalls[0]?.function.arguments, '{"text":"hi"}');
  eq('签名表已记录', parsed.signatureMap, { gcf_1_send_msg: 'sig-9' });
  eq('思考 token 计入输出用量', parsed.usage, { promptTokens: 12, completionTokens: 8 });
  eq('finishReason 归一为 stop', parsed.finishReason, 'stop');
  eq('模型名取 modelVersion', parsed.model, 'gemini-fixture-flash-lite');

  const blocked = parseGeminiResponse({
    candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }],
  }, 'm');
  eq('SAFETY 归一为 content_filter', blocked.finishReason, 'content_filter');
  const promptBlocked = parseGeminiResponse({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }, 'm');
  eq('整请求被拦也能识别', promptBlocked.finishReason, 'content_filter');

  // ── 五、端到端：纯文本 ───────────────────────────────
  console.log('\n[五] 端到端 · 纯文本');
  captured.length = 0;
  responder = () => ({
    candidates: [{ content: { role: 'model', parts: [{ text: '老大，我在呢。' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 6 },
    modelVersion: 'gemini-fixture-flash-lite',
  });
  const cfg = makeConfig();
  const r1 = await chat(cfg, [
    { role: 'system', content: '你是柚子' },
    { role: 'user', content: '在吗' },
  ]);
  eq('正文正确', r1.text, '老大，我在呢。');
  eq('用量正确', r1.usage, { promptTokens: 20, completionTokens: 6 });
  eq('走的是谷歌原生路径', captured[0]?.path, '/v1beta/models/gemini-fixture-flash-lite:generateContent');
  eq('用 x-goog-api-key 认证', captured[0]?.headers['x-goog-api-key'], 'test-key');
  eq('body 里没有 OpenAI 的 messages 字段', 'messages' in (captured[0]?.body ?? {}), false);
  eq('system 进 systemInstruction', captured[0]?.body?.systemInstruction?.parts?.[0]?.text, '你是柚子');
  eq('最大输出走 generationConfig', captured[0]?.body?.generationConfig?.maxOutputTokens, cfg.llm.maxTokens);

  // ── 六、端到端：工具调用一轮 ─────────────────────────
  console.log('\n[六] 端到端 · 工具调用');
  captured.length = 0;
  let round = 0;
  responder = () => {
    round++;
    if (round === 1) {
      return {
        candidates: [{ content: { role: 'model', parts: [
          { text: '我看看。' },
          { functionCall: { name: 'get_member_info', args: { user_id: '1000021' } }, thoughtSignature: 'sig-abc' },
        ] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 9 },
      };
    }
    return {
      candidates: [{ content: { role: 'model', parts: [{ text: '查到了，老大。' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 5 },
    };
  };
  const tools = [{ name: 'get_member_info', description: '查成员', parameters: { type: 'object', additionalProperties: false, properties: { user_id: { type: 'string' } }, required: ['user_id'] } }];
  const r2 = await chat(cfg, [{ role: 'user', content: '查一下老大' }], { tools });
  eq('拿到工具调用', r2.toolCalls[0]?.name, 'get_member_info');
  eq('工具参数解析正确', r2.toolCalls[0]?.args, { user_id: '1000021' });
  eq('正文也保留', r2.text, '我看看。');
  eq('签名进了原始消息', r2.assistantMessage?.geminiSignatures, { 'gcf_1_get_member_info': 'sig-abc' });
  eq('工具声明已翻译', captured[0]?.body?.tools?.[0]?.functionDeclarations?.[0]?.name, 'get_member_info');
  eq('工具声明里没有 additionalProperties', 'additionalProperties' in (captured[0]?.body?.tools?.[0]?.functionDeclarations?.[0]?.parameters ?? {}), false);

  // 第二轮：带上工具结果，检查历史重放形状
  captured.length = 0;
  const r3 = await chat(cfg, [
    { role: 'user', content: '查一下老大' },
    r2.assistantMessage!,
    { role: 'tool', content: '昵称：管理员甲', tool_call_id: r2.toolCalls[0]!.id, providerScope: r2.providerScope },
  ], { tools });
  eq('第二轮拿到最终回复', r3.text, '查到了，老大。');
  const replay = captured[0]?.body?.contents ?? [];
  eq('重放历史含 model 角色', replay.some((c: any) => c.role === 'model'), true);
  eq('重放历史含 functionResponse', replay.flatMap((c: any) => c.parts).some((p: any) => p.functionResponse?.name === 'get_member_info'), true);
  eq('functionResponse 携带工具结果', replay.flatMap((c: any) => c.parts).find((p: any) => p.functionResponse)?.functionResponse?.response?.output, '昵称：管理员甲');
  eq('重放时签名被带上', replay.flatMap((c: any) => c.parts).find((p: any) => p.functionCall)?.thoughtSignature, 'sig-abc');

  // ── 七、端到端：内容拦截 ─────────────────────────────
  console.log('\n[七] 端到端 · 内容审核拦截');
  captured.length = 0;
  round = 0;
  responder = () => {
    round++;
    return { candidates: [{ content: { role: 'model', parts: [{ text: '我不能...' }] }, finishReason: 'SAFETY' }] };
  };
  const r4 = await chat(cfg, [{ role: 'user', content: '说点不能说的' }]);
  eq('拦截后给固定话术', r4.text, BLOCKED_REPLY);
  eq('拦截后重试了一次', captured.length, 2);

  // ── 八、端到端：识图 ────────────────────────────────
  console.log('\n[八] 端到端 · 识图');
  captured.length = 0;
  responder = () => ({
    candidates: [{ content: { role: 'model', parts: [{ text: '简述：一只小猫\n分类：用户图片\n情绪标签：其他' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 20 },
  });
  const vcfg = makeConfig((c) => {
    c.vision.baseUrl = `${base}/saved-vision/v1`;
    c.vision.apiKey = 'saved-vision-key';
    c.vision.protocol = 'openai';
  });
  const desc = await describeImages(vcfg, [PNG_DATA_URL]);
  eq('识图成功', desc[0]?.ok, true);
  eq('识图正文保留换行', desc[0]?.text?.includes('\n分类：用户图片'), true);
  const visionBody = captured[0]?.body ?? {};
  eq('识图走谷歌原生路径', captured[0]?.path, '/v1beta/models/gemini-fixture-flash-lite:generateContent');
  eq('跟随主接口时发送主接口密钥', captured[0]?.headers['x-goog-api-key'], 'test-key');
  eq('图片是 inlineData', visionBody?.contents?.[0]?.parts?.[0]?.inlineData?.mimeType, 'image/png');
  check('inlineData 带 base64', typeof visionBody?.contents?.[0]?.parts?.[0]?.inlineData?.data === 'string');
  eq('识图不含 image_url', JSON.stringify(visionBody).includes('image_url'), false);

  // ── 九、识图协议默认规则 ────────────────────────────
  console.log('\n[九] 识图协议默认规则（独立识图站不能被主协议带偏）');
  captured.length = 0;
  responder = (path) => path.endsWith('/chat/completions')
    ? { choices: [{ message: { role: 'assistant', content: '简述：来自独立识图站' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }
    : { candidates: [{ content: { role: 'model', parts: [{ text: '不该走谷歌' }] }, finishReason: 'STOP' }] };
  const vcfg2 = makeConfig((c) => {
    c.vision.useSeparateApi = true;
    c.vision.baseUrl = `${base}/separate/v1`;
    c.vision.apiKey = 'vision-key';
  });
  const d2 = await describeImages(vcfg2, [PNG_DATA_URL]);
  eq('独立识图站仍走 OpenAI 协议', captured[0]?.path, '/separate/v1/chat/completions');
  eq('独立识图站收到自己的密钥', captured[0]?.headers.authorization, 'Bearer vision-key');
  eq('独立识图站结果正确', d2[0]?.text, '简述：来自独立识图站');

  captured.length = 0;
  vcfg2.vision.apiKey = '';
  const missingKey = await describeImages(vcfg2, [PNG_DATA_URL]);
  eq('缺少独立密钥时识图失败', missingKey[0]?.ok, false);
  eq('缺少独立密钥时不会借用主接口发请求', captured.length, 0);

  vcfg2.vision.apiKey = 'vision-key';
  vcfg2.vision.baseUrl = `${base}/separate/v1beta`;
  vcfg2.vision.protocol = 'gemini';
  vcfg2.llm.protocol = 'openai';
  responder = () => ({ candidates: [{ content: { parts: [{ text: '简述：来自独立谷歌识图站' }] }, finishReason: 'STOP' }] });
  const d3 = await describeImages(vcfg2, [PNG_DATA_URL]);
  eq('独立谷歌识图站使用独立协议', captured[0]?.path, '/separate/v1beta/models/gemini-fixture-flash-lite:generateContent');
  eq('独立谷歌识图站使用独立密钥', captured[0]?.headers['x-goog-api-key'], 'vision-key');
  eq('独立谷歌识图站结果正确', d3[0]?.text, '简述：来自独立谷歌识图站');

  // ── 十、模型列表解析 ────────────────────────────────
  console.log('\n[十] 模型列表解析（谷歌的 models[] 不是 OpenAI 的 data[]）');
  eq('谷歌格式能解析并剥掉 models/ 前缀', parseGeminiModelList({
    models: [
      { name: 'models/gemini-fixture-flash-lite', supportedGenerationMethods: ['generateContent', 'countTokens'] },
      { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
    ],
  }), ['gemini-fixture-flash-lite']);
  eq('没有能力字段也保留', parseGeminiModelList({ models: [{ name: 'gemini-2.5-pro' }] }), ['gemini-2.5-pro']);
  eq('OpenAI 的 data[] 不会被误解析', parseGeminiModelList({ data: [{ id: 'gpt-x' }] }), []);
  eq('乱七八糟的响应返回空数组', parseGeminiModelList({ error: { message: 'x' } }), []);

  // ── 十一、协议互不干扰 ──────────────────────────────
  console.log('\n[十一] 协议隔离');
  const openaiScope = providerScopeFor(base, 'gemini-fixture-flash-lite', 'openai');
  check('同一地址换协议后 scope 变化', openaiScope !== providerScopeFor(base, 'gemini-fixture-flash-lite', 'gemini'));
  eq('OpenAI 端点仍是 chat/completions', chatEndpoint(base), `${base}/chat/completions`);
  check('谷歌端点不是 chat/completions', !geminiEndpoint(base, 'm').endsWith('/chat/completions'));
} catch (err) {
  fail++;
  console.log(`  ❌ 未捕获异常：${String(err)}`);
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

console.log(`\n结果：通过 ${pass}，失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);

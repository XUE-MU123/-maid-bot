// Offline only: in-memory config + stub fetch. Never loads user config or opens a socket/DB.
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import type { LLMMessage, ToolDef } from '../src/core/types.ts';
import { chat, cleanArtifacts, pingLLM, prepareMessages, providerScopeFor } from '../src/modules/llm.ts';
import { isGatewayProtocolError } from '../src/modules/llm-protocol.ts';

const base = 'https://api.deepseek.com/v1';
const model = 'deepseek-v4-pro';
const scope = providerScopeFor(base, model);
const tools: ToolDef[] = [{ name: 'weather', description: 'Weather', parameters: { type: 'object', properties: {} } }];
const user: LLMMessage = { role: 'user', name: 'QQ:12345', content: '上海明天的天气', sourceId: 42 };
const cfg = () => {
  const c = structuredClone(DEFAULT_CONFIG);
c.bot.globalAutoReply = true;
  Object.assign(c.llm, { baseUrl: base, model, apiKey: 'SECRET_KEY_NEVER_LOG', mock: false, timeoutMs: 1000,
    fallback: { baseUrl: '', model: '', apiKey: '' } });
  return c;
};
type Request = { url: string; body: any; signal: AbortSignal | undefined };
let requests: Request[] = [];
let handler: (r: Request) => Promise<Response> | Response = () => { throw new Error('No stub'); };
const originalFetch = globalThis.fetch;
const originalLog = console.log;
const logs: string[] = [];
let tests = 0;
const response = (message: object, extra: object = {}) => new Response(JSON.stringify({
  choices: [{ message: { role: 'assistant', ...message }, finish_reason: 'stop' }], ...extra,
}), { headers: { 'content-type': 'application/json' } });
const toolCall = { id: 'call_original-123', type: 'function' as const,
  function: { name: 'weather', arguments: '{ "city" : "上海", "n": 1 }' } };
globalThis.fetch = async (input, init) => {
  const r: Request = { url: String(input), body: JSON.parse(String(init?.body)), signal: init?.signal ?? undefined };
  assert([`${base}/chat/completions`, 'https://fallback.invalid/v1/chat/completions'].includes(r.url), 'Unexpected endpoint');
  requests.push(r);
  return handler(r);
};
console.log = (...items) => logs.push(items.join(' '));
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  requests = []; await fn(); tests++; originalLog(`PASS ${name}`);
}
function cleanWire(messages: any[]) {
  for (const m of messages) {
    assert(!('providerScope' in m)); assert(!('sourceId' in m));
    assert(Object.keys(m).every((key) => ['role', 'content', 'name', 'reasoning_content', 'tool_calls', 'tool_call_id'].includes(key)));
  }
}
try {
  const longMessages: LLMMessage[] = [{ role: 'system', content: 'PRIVATE_LONG_CONTEXT_'.repeat(1000) }, user];
  const marker = 'default_api:emit_complete_response_94ebe96ffe327bfcd2d264ae';
  const artifactGap = '\u0c41\u0c2d\u00e7\u0105c';
  const cleanLine = '这句保留原样(*/ω＼*)';
  await test('brace emit wrapper uses verified duplicate boundary, not a language blacklist', () => {
    assert.equal(cleanArtifacts(`${cleanLine}${artifactGap}${marker}{content:${cleanLine}}`), cleanLine);
    assert.equal(cleanArtifacts(`${cleanLine}   ${marker}{content:${cleanLine}}`), cleanLine);
    assert.equal(cleanArtifacts(`${marker}{content:${cleanLine}}`), cleanLine);
    assert.equal(cleanArtifacts(`${cleanLine}不同的补充${marker}{content:${cleanLine}}`), `${cleanLine}不同的补充`);
    assert.equal(cleanArtifacts(`本来就带附加符号的 a\u0301${marker}{content:其他内容}`), '本来就带附加符号的 a\u0301');
    for (const text of [`保留这些字 ${artifactGap}`, `讨论 ${marker} 的拼法`, '这是 {content:普通文字}']) assert.equal(cleanArtifacts(text), text);
    const tagged = `${cleanLine}[meme=${'a'.repeat(64)}]`;
    assert.equal(cleanArtifacts(`${tagged}${artifactGap}${marker}{content:${tagged}}`), tagged);
  });
  await test('visible assistant text and follow-up history both omit the confirmed brace artifact', async () => {
    const dirty = `${cleanLine}${artifactGap}${marker}{content:${cleanLine}}`;
    handler = () => response({ content: dirty, reasoning_content: 'PRIVATE_REASONING_UNCHANGED' });
    const r = await chat(cfg(), [user]);
    assert.equal(r.text, cleanLine);
    assert.equal(r.assistantMessage?.content, cleanLine);
    assert.equal(r.assistantMessage?.reasoning_content, 'PRIVATE_REASONING_UNCHANGED');
    assert.deepEqual(r.toolCalls, []); assert.equal(requests.length, 1);
    const replay = prepareMessages([user, r.assistantMessage!, user], base, model);
    assert(replay.includes(r.assistantMessage!) || replay.some(message => message.role === 'assistant' && message.content === cleanLine));
    assert(!JSON.stringify(replay).includes(marker));
    const diagnostic = logs.findLast(line => line.includes('模型调用诊断'));
    assert(diagnostic?.includes(marker), 'retain original in sanitized diagnostic for investigation');
  });
  await test('small reported input usage warns but preserves valid reply without fallback or retry', async () => {
    const c = cfg();
    c.llm.fallback = { baseUrl: 'https://fallback.invalid/v1', model: 'backup', apiKey: 'FALLBACK_SECRET' };
    const logStart = logs.length;
    handler = () => response({ content: 'PRIVATE_VALID_REPLY' }, { usage: { prompt_tokens: 1, completion_tokens: 12 } });
    const r = await chat(c, longMessages, { tools });
    assert.equal(r.text, 'PRIVATE_VALID_REPLY');
    assert.equal(r.usedFallback, false); assert.equal(requests.length, 1);
    assert.deepEqual(r.usage, { promptTokens: 1, completionTokens: 12 });
    const diagnostic = logs.slice(logStart).filter(line => line.includes('仅告警，不拦截回复')).join('\n');
    assert.match(diagnostic, /仅告警，不拦截回复/);
    for (const secret of ['PRIVATE_LONG_CONTEXT_', 'PRIVATE_VALID_REPLY', 'SECRET_KEY_NEVER_LOG', 'FALLBACK_SECRET']) assert(!diagnostic.includes(secret));
  });
  await test('small reported input usage also preserves valid tool-only responses', async () => {
    handler = () => response({ content: null, tool_calls: [toolCall] }, { usage: { prompt_tokens: 1, completion_tokens: 12 } });
    const r = await chat(cfg(), longMessages, { tools });
    assert.equal(requests.length, 1); assert.equal(r.toolCalls[0]?.name, 'weather');
    assert.equal(r.text, ''); assert.equal(r.usedFallback, false);
  });
  await test('missing or zero input usage remains compatible without fabricating usage', async () => {
    for (const usage of [undefined, { prompt_tokens: 0, completion_tokens: 12 }]) {
      handler = () => response({ content: '正常回答' }, usage ? { usage } : {});
      const r = await chat(cfg(), longMessages);
      assert.equal(r.text, '正常回答'); assert.equal(r.usage.promptTokens, 0);
    }
    assert.equal(requests.length, 2);
  });
  await test('historical fake ok with negative output usage is still rejected', async () => {
    handler = () => response({ content: 'ok' }, { usage: { prompt_tokens: 1, completion_tokens: -1000000 } });
    await assert.rejects(chat(cfg(), longMessages), /输出 token 为负数/);
    assert.equal(requests.length, 1);
  });
  await test('negative output usage still triggers configured fallback', async () => {
    const c = cfg();
    c.llm.fallback = { baseUrl: 'https://fallback.invalid/v1', model: 'backup', apiKey: 'FALLBACK_SECRET' };
    handler = (r) => r.url.includes('fallback.invalid')
      ? response({ content: '备用正常回复' }, { usage: { prompt_tokens: 2000, completion_tokens: 12 } })
      : response({ content: 'ok' }, { usage: { prompt_tokens: 1, completion_tokens: -1000000 } });
    const r = await chat(c, longMessages);
    assert.equal(r.text, '备用正常回复'); assert.equal(r.usedFallback, true); assert.equal(requests.length, 2);
  });
  await test('low usage does not bypass empty reply or malformed tool validation', async () => {
    for (const message of [{ content: '', reasoning_content: 'only thinking' }, { content: '正文', tool_calls: [{ id: 'bad' }] }]) {
      handler = () => response(message, { usage: { prompt_tokens: 1, completion_tokens: 12 } });
      await assert.rejects(chat(cfg(), longMessages), /接口未返回正文或工具调用|工具协议错误/);
    }
    assert.equal(requests.length, 2);
  });
  await test('diagnostics retain rejected original usage, error code and redacted raw body', async () => {
    const start = logs.length;
    handler = () => response({ content: 'ok', reasoning_content: 'HIDDEN_DIAGNOSTIC_REASONING' },
      { usage: { prompt_tokens: 1, completion_tokens: -1000000 } });
    await assert.rejects(chat(cfg(), longMessages), /输出 token 为负数/);
    handler = () => response({}, { error: { code: 'pin_paused_price_changed', type: 'billing', message: '路线暂停 SECRET_KEY_NEVER_LOG' } });
    await assert.rejects(chat(cfg(), [user]));
    handler = () => new Response('<html>upstream unavailable https://signed.invalid/x?rkey=SIGNED_SECRET</html>', { status: 502 });
    await assert.rejects(chat(cfg(), [user]));
    const diagnostics = logs.slice(start).filter(line => line.includes('模型调用诊断')).join('\n');
    for (const expected of ['-1000000', 'pin_paused_price_changed', 'upstream unavailable', 'rejected', '502']) assert(diagnostics.includes(expected));
    for (const hidden of ['HIDDEN_DIAGNOSTIC_REASONING', 'SECRET_KEY_NEVER_LOG', 'SIGNED_SECRET', 'signed.invalid', 'PRIVATE_LONG_CONTEXT_']) assert(!diagnostics.includes(hidden));
    assert.equal(logs.slice(start).filter(line => line.includes('模型调用诊断')).length, 3);
  });
  await test('panel displays the 402 code and original reason, but not secrets, raw requests or HTML pages', async () => {
    const json = (body: object, status = 402) => new Response(JSON.stringify(body), { status });
    handler = () => json({ error: 'insufficient_tokens', message: '可调用模型的 tokens 不够（需要先冻结 300）。赠金只能下注。' });
    const result = await pingLLM(cfg());
    assert.equal(result.ok, false); assert.match(result.error!, /HTTP 402/);
    assert.match(result.details!, /HTTP 402\n上游错误码：insufficient_tokens\n上游原文：可调用模型的 tokens 不够（需要先冻结 300）。赠金只能下注。/);
    assert.match(result.details!, /诊断编号：[a-f0-9-]{36}/);
    handler = () => json({ error: { code: 'bad_key', message: '上游拒绝 SECRET_KEY_NEVER_LOG https://signed.invalid/x?q=SIGNED_SECRET Authorization: Bearer PRIVATE_BEARER password: "MY PRIVATE PASSWORD"', reasoning_content: 'PRIVATE_REASONING' }, request_id: 'req-123' });
    const sensitive = await pingLLM(cfg());
    assert.match(sensitive.details!, /上游原文：上游拒绝/); assert.match(sensitive.details!, /上游请求编号：req-123/);
    assert.doesNotMatch(JSON.stringify(sensitive), /SECRET_KEY_NEVER_LOG|signed\.invalid|SIGNED_SECRET|PRIVATE_BEARER|MY PRIVATE PASSWORD|PRIVATE_REASONING/);
    for (const body of ['上游回显 messages: PRIVATE_REQUEST', '<html>PRIVATE_HTML</html>']) {
      handler = () => json({ error: { code: 'bad_request', message: body } });
      const value = await pingLLM(cfg()); assert.match(value.details!, /bad_request/);
      assert.doesNotMatch(value.details!, /上游原文|PRIVATE_REQUEST|PRIVATE_HTML/);
    }
    handler = () => new Response('<html>PRIVATE_HTML</html>', { status: 502 });
    const html = await pingLLM(cfg()); assert.match(html.error!, /非 JSON/); assert.doesNotMatch(html.details!, /PRIVATE_HTML/);
    const c = cfg(); c.llm.fallback = { baseUrl: 'https://fallback.invalid/v1', model: 'backup', apiKey: 'FALLBACK_SECRET' };
    handler = r => r.url.includes('fallback.invalid') ? json({ error: { code: 'busy', message: '备用站繁忙' } }, 503) : json({ error: 'insufficient_tokens' });
    const fallback = await pingLLM(c); assert.equal(fallback.model, 'backup'); assert.match(fallback.details!, /备用模型：backup\nHTTP 503[\s\S]*备用站繁忙/);
  });
  await test('scope is endpoint+model stable, key-independent and model-isolated', () => {
    assert.equal(scope, providerScopeFor(`${base}/`, model));
    assert.equal(scope, providerScopeFor(`${base}/chat/completions`, model));
    assert.notEqual(scope, providerScopeFor(base, 'deepseek-fixture'));
    assert.notEqual(scope, providerScopeFor('https://other.invalid/v1', model));
  });
  await test('normal multi-turn thinking+tools preserves all original assistant metadata', async () => {
    const messages: LLMMessage[] = [{ role: 'system', content: '你是助手' }, user];
    handler = () => response({ content: '  晴天  ', reasoning_content: 'PRIVATE_REASONING_1' });
    const first = await chat(cfg(), messages, { tools });
    assert.equal(first.text, '晴天'); assert.equal(first.assistantMessage?.content, '  晴天  ');
    assert.equal(first.providerScope, scope); assert.equal(first.assistantMessage?.reasoning_content, 'PRIVATE_REASONING_1');
    messages.push(first.assistantMessage!, { role: 'user', content: '明天呢' });
    handler = (r) => {
      cleanWire(r.body.messages);
      assert.equal(r.body.messages[2].reasoning_content, 'PRIVATE_REASONING_1');
      assert.equal(r.body.messages[2].content, '  晴天  ');
      assert.equal(r.body.messages.at(-1).content, '明天呢');
      return response({ content: '多云', reasoning_content: '' });
    };
    const second = await chat(cfg(), messages, { tools });
    assert.equal(second.assistantMessage?.reasoning_content, '');
    assert(!second.text.includes('PRIVATE_REASONING'));
    assert(!JSON.stringify(logs).includes('PRIVATE_REASONING'));
  });
  await test('empty tool_calls array becomes absent metadata and stays absent on replay', async () => {
    handler = () => response({ content: '正常回答', reasoning_content: '', tool_calls: [] });
    const first = await chat(cfg(), [user], { tools });
    assert.equal(first.text, '正常回答');
    assert.deepEqual(first.toolCalls, []);
    assert(first.assistantMessage);
    assert(!Object.hasOwn(first.assistantMessage, 'tool_calls'));
    assert.equal(first.assistantMessage.reasoning_content, '');
    handler = (r) => {
      assert(!Object.hasOwn(r.body.messages[1], 'tool_calls'));
      assert.equal(r.body.messages[1].reasoning_content, '');
      return response({ content: '下一轮回答', reasoning_content: '', tool_calls: [] });
    };
    const second = await chat(cfg(), [user, first.assistantMessage, { role: 'user', content: '继续原问题' }], { tools });
    assert(!Object.hasOwn(second.assistantMessage!, 'tool_calls'));
  });
  await test('null tool content, empty reasoning, original ID/arguments, paired tool role replay', async () => {
    handler = () => response({ content: null, reasoning_content: '', tool_calls: [toolCall] });
    const first = await chat(cfg(), [user], { tools });
    assert.equal(first.text, ''); assert.equal(first.assistantMessage?.content, '');
    assert.equal(first.assistantMessage?.reasoning_content, '');
    assert.deepEqual(first.assistantMessage?.tool_calls, [toolCall]);
    assert.deepEqual(first.toolCalls, [{ id: toolCall.id, name: 'weather', args: { city: '上海', n: 1 } }]);
    const messages: LLMMessage[] = [user, first.assistantMessage!, {
      role: 'tool', tool_call_id: toolCall.id, content: '明天晴', providerScope: first.providerScope, sourceId: 77,
    }];
    const before = structuredClone(messages);
    handler = (r) => {
      cleanWire(r.body.messages);
      assert.equal(r.body.messages[1].reasoning_content, '');
      assert.deepEqual(r.body.messages[1].tool_calls, [toolCall]);
      assert.deepEqual(r.body.messages[2], { role: 'tool', content: '明天晴', tool_call_id: toolCall.id });
      return response({ content: '明天是晴天', reasoning_content: 'PRIVATE_REASONING_2' });
    };
    await chat(cfg(), messages, { tools }); assert.deepEqual(messages, before);
  });
  await test('legacy assistant projected as explicitly quoted history without synthetic reasoning', async () => {
    const old: LLMMessage = { role: 'assistant', content: '旧回答', sourceId: 9 };
    const prepared = prepareMessages([{ role: 'user', content: '旧问题' }, old, user], base, model, { tools });
    assert.equal(prepared.at(-1)?.content, user.content); assert.equal(prepared.at(-1)?.name, user.name);
    assert.equal(prepared.at(-1)?.sourceId, 42);
    assert(prepared.some((m) => m.content.includes('只读历史记录') && m.content.includes('"role":"assistant"')));
    assert(!prepared.some((m) => m.role === 'assistant'));
    assert(!JSON.stringify(prepared).includes('reasoning_content'));
    handler = (r) => { cleanWire(r.body.messages); return response({ content: '已保留原目标', reasoning_content: '' }); };
    await chat(cfg(), [{ role: 'user', content: '旧问题' }, old, user], { tools });
  });
  await test('history projection stays chronological and never moves tools or rewrites current identity', () => {
    const messages: LLMMessage[] = [
      { role: 'user', content: '问题一', name: 'QQ:11111' }, { role: 'assistant', content: '答案一' },
      { role: 'user', content: '问题二', name: 'QQ:22222' }, { role: 'assistant', content: '答案二' }, user,
    ];
    const prepared = prepareMessages(messages, base, model, { tools });
    assert.equal(prepared[0].content, '问题一'); assert(prepared[1].content.includes('答案一'));
    assert.equal(prepared[2].content, '问题二'); assert(prepared[3].content.includes('答案二'));
    assert.deepEqual(prepared[4], user);
    assert.throws(() => prepareMessages([user, { role: 'assistant', content: '尾助手无metadata' }], base, model, { tools }), /真实用户目标之后/);
  });
  await test('same-scope missing reasoning is quoted, explicit empty reasoning is faithfully replayed', () => {
    const missing: LLMMessage = { role: 'assistant', content: '旧', providerScope: scope };
    assert(!prepareMessages([missing, user], base, model, { tools }).some((m) => m.role === 'assistant'));
    const empty: LLMMessage = { ...missing, reasoning_content: '' };
    assert.equal(prepareMessages([empty, user], base, model, { tools })[0].reasoning_content, '');
  });
  await test('foreign reasoning never goes to Gemini or ordinary non-thinking model', () => {
    const old: LLMMessage = { role: 'assistant', content: '旧答案', reasoning_content: 'PRIVATE_FOREIGN', providerScope: scope };
    const gemini = prepareMessages([old, user], 'https://fallback.invalid/v1', 'gemini-test', { tools });
    assert(!JSON.stringify(gemini).includes('PRIVATE_FOREIGN'));
    assert.equal(gemini.at(-1)?.content, user.content);
    const ordinary = prepareMessages([{ ...old, providerScope: providerScopeFor('https://fallback.invalid/v1', 'gpt-test') }, user],
      'https://fallback.invalid/v1', 'gpt-test');
    assert(!JSON.stringify(ordinary).includes('PRIVATE_FOREIGN'));
  });
  await test('same-provider DeepSeek relay metadata replays; no-tools legacy chat remains compatible', () => {
    const relay = 'https://fallback.invalid/v1';
    const a: LLMMessage = { role: 'assistant', content: '答案', reasoning_content: 'PRIVATE_RELAY',
      providerScope: providerScopeFor(relay, model) };
    assert.equal(prepareMessages([a, user], relay, model, { tools })[0].reasoning_content, 'PRIVATE_RELAY');
    const old: LLMMessage = { role: 'assistant', content: '无metadata旧记录' };
    assert.equal(prepareMessages([old, user], base, model)[0].role, 'assistant');
    assert.equal(prepareMessages([old, user], base, model)[0].content, old.content);
  });
  await test('completed foreign or unscoped tool history is redacted; in-flight foreign chain is refused', () => {
    const privateCall = { ...toolCall, id: 'PRIVATE_TOOL_ID', function: { name: 'PRIVATE_TOOL_NAME', arguments: '{"secret":"PRIVATE_TOOL_ARGS"}' } };
    for (const providerScope of [scope, undefined]) {
      const a: LLMMessage = { role: 'assistant', content: '普通可见正文', reasoning_content: 'PRIVATE_FOREIGN', tool_calls: [privateCall], providerScope };
      const t: LLMMessage = { role: 'tool', content: 'PRIVATE_TOOL_RESULT', tool_call_id: privateCall.id, providerScope };
      assert.throws(() => prepareMessages([user, a, t], 'https://fallback.invalid/v1', 'gemini-test', { tools }), /工具协议来源不匹配/);
      const done = prepareMessages([{ role: 'user', content: '旧问' }, a, t, user], 'https://fallback.invalid/v1', 'gemini-test', { tools });
      const serialized = JSON.stringify(done);
      assert.equal(done.at(-1)?.content, user.content); assert(!done.some((m) => m.role === 'tool'));
      assert(!serialized.includes('PRIVATE_'));
      assert(serialized.includes('普通可见正文'));
      assert(serialized.includes('[历史工具调用已略]'));
      assert(serialized.includes('[历史工具结果已略]'));
    }
  });
  await test('tool pairing rejects orphan, duplicate, missing results and foreign result scopes', () => {
    const a: LLMMessage = { role: 'assistant', content: '', reasoning_content: '', tool_calls: [toolCall], providerScope: scope };
    const t: LLMMessage = { role: 'tool', content: '晴', tool_call_id: toolCall.id };
    for (const messages of [[user, t], [user, a], [user, a, t, t], [user, a, user], [user, a, { ...t, providerScope: 'foreign' }]]) {
      assert.throws(() => prepareMessages(messages, base, model, { tools }), /工具协议/);
    }
  });
  await test('Gemini trailing assistant rejected before HTTP, not rewritten to fake user', async () => {
    const c = cfg(); c.llm.model = 'gemini-test';
    await assert.rejects(chat(c, [user, { role: 'assistant', content: '不该在末尾' }], { tools }), /最后是 assistant/);
    assert.equal(requests.length, 0);
  });
  await test('HTTP200 gateway protocol error text never succeeds', async () => {
    for (const text of ['gemini: 最后一条消息必须是用户消息', 'Gemini: last message must be user',
      'The last message should be a user message', 'Missing reasoning_content field in assistant message']) {
      assert(isGatewayProtocolError(text), text);
      handler = () => response({ content: text });
      await assert.rejects(chat(cfg(), [user], { tools }), /网关消息协议错误/);
    }
  });
  await test('response error details, signed URLs and keys are hidden in all errors/logs', async () => {
    const secret = 'SECRET_KEY_NEVER_LOG https://signed.invalid/x?rkey=SIGNED_SECRET PRIVATE_REASONING_ERROR';
    const cases = [() => new Response(secret, { status: 400 }), () => new Response(secret),
      () => response({ content: secret }, { error: { message: secret } }), () => { throw new Error(secret); }];
    for (const f of cases) {
      handler = f;
      await assert.rejects(chat(cfg(), [user]), (err: Error) => !/SECRET|signed\.invalid|PRIVATE_REASONING/.test(err.message));
    }
    // 脱敏诊断现在保留原始错误文本；仅明确的思考字段/标签应被省略。
    assert(!/SECRET_KEY_NEVER_LOG|signed\.invalid|SIGNED_SECRET/.test(logs.join('\n')));
  });
  await test('timeout spans stalled response.text after successful headers, even ignoring abort', async () => {
    const c = cfg(); c.llm.timeoutMs = 25;
    let signal: AbortSignal | undefined;
    handler = (r) => {
      signal = r.signal;
      return { ok: true, status: 200, text: () => new Promise<string>(() => {}) } as Response;
    };
    // Keep process alive independently: production request uses unref timeout by convention.
    const keepAlive = setInterval(() => {}, 1000);
    const start = Date.now();
    try { await assert.rejects(chat(c, [user]), /请求超时.*正文/); }
    finally { clearInterval(keepAlive); }
    assert(signal?.aborted); assert(Date.now() - start < 500);
  });
  await test('timeout spans stalled fetch and aborts transport', async () => {
    const c = cfg(); c.llm.timeoutMs = 25;
    let signal: AbortSignal | undefined;
    handler = (r) => { signal = r.signal; return new Promise<Response>(() => {}); };
    const keepAlive = setInterval(() => {}, 1000);
    try { await assert.rejects(chat(c, [user]), /请求超时/); }
    finally { clearInterval(keepAlive); }
    assert(signal?.aborted);
  });
  await test('main/fallback prepared separately and never cross-send reasoning', async () => {
    const c = cfg(); c.llm.fallback = { baseUrl: 'https://fallback.invalid/v1', model: 'gemini-test', apiKey: 'FALLBACK_SECRET' };
    const old: LLMMessage = { role: 'assistant', content: '旧答', reasoning_content: 'PRIVATE_PRIMARY', providerScope: scope };
    handler = (r) => {
      cleanWire(r.body.messages);
      if (r.url.startsWith(base)) {
        assert.equal(r.body.messages[0].reasoning_content, 'PRIVATE_PRIMARY');
        return new Response('SECRET', { status: 500 });
      }
      assert(!JSON.stringify(r.body).includes('PRIVATE_PRIMARY'));
      assert.equal(r.body.messages.at(-1).content, user.content);
      assert.equal(r.body.messages.at(-1).name, user.name);
      return response({ content: '备用成功' });
    };
    const r = await chat(c, [old, user], { tools });
    assert(r.usedFallback); assert.equal(r.text, '备用成功');
    assert.equal(r.providerScope, providerScopeFor(c.llm.fallback.baseUrl, c.llm.fallback.model));
    assert.equal(requests.length, 2);
  });
  await test('completed tool protocol stays intact on primary but secrets never enter fallback HTTP', async () => {
    const c = cfg(); c.llm.fallback = { baseUrl: 'https://fallback.invalid/v1', model: 'gemini-test', apiKey: 'FALLBACK_SECRET' };
    const privateCall = { id: 'PRIVATE_CHAIN_ID', type: 'function' as const,
      function: { name: 'PRIVATE_CHAIN_NAME', arguments: '{ "token" : "PRIVATE_CHAIN_ARGS" }' } };
    const messages: LLMMessage[] = [
      { role: 'user', content: '过往目标' },
      { role: 'assistant', content: '工具前的普通可见文字', reasoning_content: 'PRIVATE_CHAIN_REASONING', tool_calls: [privateCall], providerScope: scope },
      { role: 'tool', content: 'PRIVATE_CHAIN_RESULT', tool_call_id: privateCall.id, providerScope: scope },
      { role: 'assistant', content: '最终普通可见答案', reasoning_content: 'PRIVATE_CHAIN_FINAL_REASONING', providerScope: scope }, user,
    ];
    const before = structuredClone(messages);
    handler = (r) => {
      cleanWire(r.body.messages);
      if (r.url.startsWith(base)) {
        assert.deepEqual(r.body.messages[1].tool_calls, [privateCall]);
        assert.equal(r.body.messages[1].reasoning_content, 'PRIVATE_CHAIN_REASONING');
        assert.equal(r.body.messages[2].content, 'PRIVATE_CHAIN_RESULT');
        assert.equal(r.body.messages[2].tool_call_id, privateCall.id);
        return new Response('hidden failure', { status: 503 });
      }
      const wire = JSON.stringify(r.body);
      assert(!wire.includes('PRIVATE_CHAIN_'));
      assert(!wire.includes('tool_call_id')); assert(!wire.includes('tool_calls'));
      assert(wire.includes('[历史工具调用已略]')); assert(wire.includes('[历史工具结果已略]'));
      assert(wire.includes('工具前的普通可见文字')); assert(wire.includes('最终普通可见答案'));
      assert.equal(r.body.messages.at(-1).content, user.content);
      return response({ content: '备用只读可见历史成功' });
    };
    const r = await chat(c, messages, { tools });
    assert(r.usedFallback); assert.equal(requests.length, 2); assert.deepEqual(messages, before);
  });
  await test('in-flight tool fallback fails safely without sending tool state to another provider', async () => {
    const c = cfg(); c.llm.fallback = { baseUrl: 'https://fallback.invalid/v1', model: 'gemini-test', apiKey: 'FALLBACK_SECRET' };
    const a: LLMMessage = { role: 'assistant', content: '', reasoning_content: '', tool_calls: [toolCall], providerScope: scope };
    handler = () => new Response('SECRET', { status: 503 });
    await assert.rejects(chat(c, [user, a, { role: 'tool', content: '晴', tool_call_id: toolCall.id }], { tools }), /工具协议来源不匹配/);
    assert.equal(requests.length, 1);
  });
  await test('reasoning-only and malformed tools do not become fake assistant text', async () => {
    handler = () => response({ content: null, reasoning_content: 'PRIVATE_ONLY' });
    await assert.rejects(chat(cfg(), [user], { tools }), /仅思考/);
    handler = () => response({ content: '', tool_calls: [{ ...toolCall, id: undefined }] });
    await assert.rejects(chat(cfg(), [user], { tools }), /工具协议/);
    handler = () => response({ content: '', tool_calls: [{ ...toolCall, function: { name: 'weather', arguments: 'bad' } }] });
    await assert.rejects(chat(cfg(), [user], { tools }), /工具协议/);
  });
  originalLog(`llm-protocol-test: ${tests} passed (offline, no DB/config/network)`);
} finally {
  globalThis.fetch = originalFetch;
  console.log = originalLog;
}

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LogEntry } from '../src/components/LogEntry';
import { Logs } from '../src/pages/Logs';
import { aggregateLogRows, createLogBuffer, filterLogRows, LOG_LEVELS, LOG_MODULE_LABELS, LOG_TOOL_LABELS, parseLogLine, reconcileLogBatch, translateLogTools } from '../src/lib/logs';

const context = { sessionKey: 'g:mock', sessionName: '虚构测试群', type: 'group', targetId: 'mock-group', senderId: 'trigger-person', senderName: '触发者', messageId: 'trigger-id', taskId: 'task-id' };
const source = { messageId: 'source-id', senderId: 'source-person', senderName: '原消息作者', text: '原消息第一段\n第二段 <script>unsafe</script>' };
const envelope = (event: object, level = 'INFO', scope = 'pipeline') => `2026-11-08 13:00:00 [${level}] [${scope}] @event ${JSON.stringify({ v: 1, context, ...event })}`;

describe('structured log contract', () => {
  it('marks proactive system events explicitly, leaving ordinary legacy placeholders unchanged', () => {
    const row = parseLogLine(envelope({ kind: 'reply', message: '系统主动发言', reply: '主动一句',
      context: { ...context, senderId: '', senderName: '系统调度任务', messageId: '' } }), 'system');
    const html = renderToStaticMarkup(createElement(LogEntry, { row }));
    expect(html).toContain('系统主动发言'); expect(html).not.toContain('触发人：系统调度任务');
    const legacy = renderToStaticMarkup(createElement(LogEntry, { row: parseLogLine(envelope({ kind: 'notice', message: '旧记录',
      context: { ...context, senderId: '', senderName: '昵称暂未获取', messageId: '' } }), 'legacy') }));
    expect(legacy).toContain('触发人：昵称暂未获取');
  });
  it('enables debug by default on the full log page', () => {
    const html = renderToStaticMarkup(createElement(Logs));
    expect(html).toMatch(/class="log-filter level-DEBUG selected"[^>]*aria-pressed="true"/);
  });
  it('shows the received multiline content and sender in a single debug row', () => {
    const row = parseLogLine(envelope({ kind: 'notice', message: '收到消息', source: { ...source, text: '第一行\n第二行\n[图片 1 张]' } }, 'DEBUG'), 'received');
    const html = renderToStaticMarkup(createElement(LogEntry, { row }));
    expect(row.level).toBe('DEBUG'); expect(html).toContain('第一行\n第二行\n[图片 1 张]');
    expect(html).toContain('原消息作者（source-person）');
    expect(html.match(/class="log-row /g)).toHaveLength(1);
  });
  it('keeps complete multiline reply and actual quote in one green reply row with raw untouched', () => {
    const raw = envelope({ kind: 'reply', message: '柚子回复', source, reply: '第一段\n\n第二段🙂\nsearch_history 不应改写实际回复', details: 'mock details' });
    const row = parseLogLine(raw, 'reply');
    expect(row).toMatchObject({ level: 'SUCCESS', label: '回复', module: '消息处理', raw, message: '柚子回复', hidden: false });
    expect(row.event?.source).toEqual(source);
    expect(row.event?.reply).toBe('第一段\n\n第二段🙂\nsearch_history 不应改写实际回复');
    const html = renderToStaticMarkup(createElement(LogEntry, { row }));
    expect(html.match(/class="log-row /g)).toHaveLength(1);
    expect(html).toContain('回复原消息 · 原消息作者');
    expect(html).toContain('当前触发人：触发者');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).toContain('实际回复');
    expect(html).not.toContain(' open=');
    expect(html.indexOf('source-id')).toBeGreaterThan(html.indexOf('<div class="log-details"'));
    expect(html.indexOf('trigger-id')).toBeGreaterThan(html.indexOf('<div class="log-details"'));
    expect(html.indexOf('task-id')).toBeGreaterThan(html.indexOf('<div class="log-details"'));
  });
  it('shows skip as informational blue, errors as red, keeps legacy SUCCESS filter compatibility', () => {
    const rows = [envelope({ kind: 'skip', message: '判断为不插嘴，跳过', context: { ...context, messageId: 'skip' } }), envelope({ kind: 'error', message: '工具失败', context: { ...context, messageId: 'error' } }), envelope({ kind: 'reply', message: '柚子回复', reply: '你好', context: { ...context, messageId: 'reply' } }), '2026-11-08 13:00:00 [SUCCESS] [main] 启动成功'].map((s, i) => parseLogLine(s, String(i)));
    expect(rows.map(row => [row.level, row.label])).toEqual([['INFO', '跳过'], ['ERROR', '错误'], ['SUCCESS', '回复'], ['SUCCESS', '成功']]);
    expect(filterLogRows(rows, new Set(['SUCCESS']), '')).toEqual([aggregateLogRows([rows[2]])[0], rows[3]]);
    expect(filterLogRows(rows, new Set(['INFO']), '跳过')).toEqual(aggregateLogRows([rows[0]]));
  });
  it('decodes @text as literal multiline text without parsing a nested envelope', () => {
    const original = '@event {"v":1,"kind":"reply","message":"not an event"}\n\n原始正文🙂';
    const row = parseLogLine(`2026-11-08 13:00:00 [INFO] [llm] @text ${JSON.stringify(original)}`, 'text');
    expect(row.message).toBe(original);
    expect(row.event).toBeUndefined();
    expect(row.level).toBe('INFO');
  });
  it.each(['@event {', '@event null', '@event {"v":2,"kind":"reply","message":"future"}', '@event {"v":1,"kind":"bad","message":"unknown"}', '@event {"v":1,"kind":"reply","message":"x","context":{}}', '@event {"v":1,"kind":"reply","message":"x","source":{"text":"x"}}', '@event {"v":1,"kind":"reply","message":"x","reply":3}', '@text {"bad":true}', '@text broken'])('keeps invalid or future envelope readable: %s', body => {
    expect(parseLogLine(body, 'bad')).toMatchObject({ message: body, raw: body, hidden: false });
  });
  it('accepts context-free notices and translates every known module and tool, not actual reply/source content', () => {
    expect(parseLogLine('2026-11-08 13:00:00 [INFO] [main] @event {"v":1,"kind":"notice","message":"启动"}', 'n').event?.context).toBeUndefined();
    for (const [scope, label] of Object.entries(LOG_MODULE_LABELS)) expect(parseLogLine(`2026-11-08 13:00:00 [INFO] [${scope}] 正文`, scope).module).toBe(label);
    for (const [tool, label] of Object.entries(LOG_TOOL_LABELS)) expect(translateLogTools(`调用 ${tool} 完成`)).toBe(`调用 ${label} 完成`);
    expect(translateLogTools('调用工具：查询群成员资料（get_member_info）')).toBe('调用工具：查询群成员资料（get_member_info）');
    const numbered = parseLogLine(envelope({ kind: 'reply', message: '柚子回复', context: { ...context, taskId: 12345 }, reply: '实际契约' }), 'number');
    expect(numbered.event?.context?.taskId).toBe(12345);
    const numberedHtml = renderToStaticMarkup(createElement(LogEntry, { row: numbered }));
    expect(numberedHtml).toContain('实际契约');
    expect(numberedHtml).toContain('<dd>12345</dd>');
    const skipWithSource = renderToStaticMarkup(createElement(LogEntry, { row: parseLogLine(envelope({ kind: 'skip', message: '跳过', source }), 'skip-source') }));
    expect(skipWithSource).toContain('对应消息');
    expect(skipWithSource).not.toContain('回复原消息');
    const row = parseLogLine(envelope({ kind: 'tool', message: 'search_history 已完成', details: 'get_member_info' }, 'INFO', 'tools'), 'tool');
    expect(row.message).toBe('搜索聊天记录 已完成');
    const rows = [row];
    for (const query of ['工具调用', '搜索聊天记录', 'search_history', 'trigger-id', '虚构测试群']) expect(filterLogRows(rows, new Set(LOG_LEVELS), query)).toEqual(aggregateLogRows(rows));
    const quoted = parseLogLine(envelope({ kind: 'reply', message: '柚子回复', source, reply: '你好\n世界' }), 'q');
    expect(filterLogRows([quoted], new Set(['SUCCESS']), '原消息第一段')).toEqual(aggregateLogRows([quoted]));
    expect(filterLogRows([quoted], new Set(['SUCCESS']), '你好\n世界')).toEqual(aggregateLogRows([quoted]));
  });
  it('hides only old pipeline bookkeeping and leaves one skip and other success/error evidence', () => {
    const old = ['[g:123] msgId=old-msg task=old-task 排队', '[p:123] msgId=old-msg task=old-task 处理中', '[g:123] msgId=old-msg task=old-task 成功', '[g:123] msgId=old-msg task=old-task 成功（跳过）', '[g:123] 是否判断：有（能自然接上话题就参与）', '[g:123] 是否判断：无', '[g:123] 图片回复：触发msgId=old-msg，引用msgId=old-source', '[g:123] 判断为不插嘴，跳过', '操作成功后发生错误，请排查'];
    const rows = old.map((body, i) => parseLogLine(`2026-11-08 13:00:00 [INFO] [pipeline] ${body}`, String(i)));
    expect(rows.map(row => row.hidden)).toEqual([true, true, true, true, true, true, true, false, false]);
    expect(filterLogRows(rows, new Set(LOG_LEVELS), '')).toHaveLength(2);
    expect(rows[7].message).toBe('判断为不插嘴，跳过');
    expect(parseLogLine('2026-11-08 13:00:00 [ERROR] [pipeline] [g:123] msgId=x task=y 成功', 'error').hidden).toBe(false);
    expect(parseLogLine('2026-11-08 13:00:00 [INFO] [main] 成功', 'main').hidden).toBe(false);
    for (const body of old.slice(0, 7)) expect(parseLogLine(envelope({ kind: 'notice', message: body }), body).hidden).toBe(true);
    const prefixed = parseLogLine(envelope({ kind: 'notice', message: '[g:123] msgId=old-msg task=old-task MOCK 真实事件' }), 'prefixed');
    expect(prefixed.message).toBe('MOCK 真实事件');
    expect(prefixed.hidden).toBe(false);
  });
  it('translates only legacy operational tool prefixes in pipeline/tools, preserving English identifiers and actual text', () => {
    const body = '模型请求工具：get_member_info';
    for (const scope of ['pipeline', 'tools']) {
      const raw = `2026-11-08 13:00:00 [INFO] [${scope}] ${body}`;
      expect(parseLogLine(raw, scope)).toMatchObject({ message: '模型请求工具：查看成员信息（get_member_info）', raw });
      expect(parseLogLine(envelope({ kind: 'notice', message: body }, 'INFO', scope), 'notice').message).toBe('模型请求工具：查看成员信息（get_member_info）');
      expect(parseLogLine(envelope({ kind: 'notice', message: '调用工具：查询群成员资料（get_member_info）' }, 'INFO', scope), 'chinese').message).toBe('调用工具：查询群成员资料（get_member_info）');
    }
    expect(parseLogLine('2026-11-08 13:00:00 [INFO] [main] 模型请求工具：get_member_info', 'other').message).toBe(body);
    expect(parseLogLine(envelope({ kind: 'reply', message: body, source: { ...source, text: body }, reply: body }), 'reply').event).toMatchObject({ message: body, source: { text: body }, reply: body });
    expect(parseLogLine(envelope({ kind: 'reply', message: body, reply: body }), 'reply').message).toBe(body);
    expect(parseLogLine(`2026-11-08 13:00:00 [INFO] [pipeline] @text ${JSON.stringify(body)}`, 'literal').message).toBe(body);
    expect(parseLogLine('2026-11-08 13:00:00 [INFO] [pipeline] 柚子回复：模型请求工具：get_member_info', 'old-reply').message).toBe('柚子回复：模型请求工具：get_member_info');
  });
  it('does not join records across batches and uses backend byte offsets even for encoded UTF8 multiline', () => {
    const raw = envelope({ kind: 'reply', message: '柚子回复', source, reply: '多段🙂\n\n中文' });
    const bytes = new TextEncoder().encode(`${raw}\n`).byteLength;
    const first = reconcileLogBatch(createLogBuffer(), { lines: [raw], fileSize: bytes + 7, nextOffset: bytes, file: 'mock.log' }).buffer;
    expect(first.rows).toHaveLength(1);
    expect(first.offset).toBe(bytes);
    expect(first.rows[0].event?.reply).toBe('多段🙂\n\n中文');
    expect(reconcileLogBatch(first, { lines: [], fileSize: bytes + 9, nextOffset: bytes, file: 'mock.log' }).buffer.rows).toBe(first.rows);
  });
});

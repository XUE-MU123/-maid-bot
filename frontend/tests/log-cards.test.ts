import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LogEntry } from '../src/components/LogEntry';
import { aggregateLogRows, createLogBuffer, filterLogRows, LOG_LEVELS, logImageUrl, parseLogLine, reconcileLogBatch } from '../src/lib/logs';

const context = { sessionKey: 'g:990001', sessionName: 'MOCK 虚构群', targetId: '990001', type: 'group', senderId: '990002', senderName: 'MOCK 甲', messageId: '-42' };
const quoted = { messageId: 'MOCK-quote', senderId: '990003', senderName: 'MOCK 乙', text: 'MOCK 嵌套引用检索' };
const source = { messageId: '-42', senderId: '990002', senderName: 'MOCK 甲', text: 'MOCK 图文 <script>bad</script>', images: [{ id: 'a'.repeat(64) }], quoted };
const raw = (kind: string, extra: object = {}, level = 'DEBUG') => `2026-11-08 14:00:00 [${level}] [pipeline] @event ${JSON.stringify({ v: 1, kind, message: `MOCK ${kind}`, context, ...extra })}`;
const rows = (...records: string[]) => records.map((line, i) => parseLogLine(line, String(i)));
const html = (records: string[]) => renderToStaticMarkup(createElement(LogEntry, { row: aggregateLogRows(rows(...records))[0] }));

describe('compact exact-identity lifecycle cards', () => {
  it('aggregates before SUCCESS filter and searches all original nodes/quotes', () => {
    const input = rows(raw('received', { source }), raw('trigger', { message: '触发：keyword MOCK暗号' }), raw('processing'), raw('reply', { source, reply: 'MOCK AI 完整\n\n正文' }, 'INFO'));
    const filtered = filterLogRows(input, new Set(['SUCCESS']), 'MOCK 嵌套引用检索');
    expect(filtered).toHaveLength(1); expect(filtered[0].nodes).toHaveLength(4); expect(filtered[0].level).toBe('SUCCESS');
    expect(filterLogRows(input, new Set(['DEBUG']), '')).toHaveLength(0);
    expect(filterLogRows(input, new Set(LOG_LEVELS), 'MOCK暗号')).toHaveLength(1);
    const rendered = renderToStaticMarkup(createElement(LogEntry, { row: filtered[0] }));
    expect(rendered.match(/class="log-row /g)).toHaveLength(1); expect(rendered).toContain('<blockquote');
    expect(rendered).toContain('MOCK AI 完整\n\n正文'); expect(rendered).toContain('&lt;script&gt;'); expect(rendered).not.toContain('<script>');
    expect(rendered).toContain('loading="lazy"'); expect(rendered).toContain(`/api/log-images/${'a'.repeat(64)}`);
  });
  it('shows delivered text/images even when an error reports partial delivery', () => {
    const rendered = html([raw('received', { source }), raw('error', { message: 'MOCK 第二段发送故障', reply: 'MOCK 第一段已发出', replyImages: [{ id: 'a'.repeat(64) }] }, 'ERROR')]);
    expect(rendered).toContain('data-level="ERROR"'); expect(rendered).toContain('MOCK 第一段已发出'); expect(rendered).toContain('MOCK 第二段发送故障');
    expect(rendered).toContain('log-reply-body'); expect(rendered).toContain('日志图片缩略图');
  });
  it('replaces repeated reply enrichment without duplicating body while retaining raw nodes', () => {
    const rendered = html([raw('received', { source }), raw('reply', { source: { ...quoted, text: 'MOCK 读取中' }, reply: 'MOCK UNIQUE AI' }), raw('reply', { source: quoted, reply: 'MOCK UNIQUE AI' })]);
    expect(rendered.match(/class="log-reply-body"/g)).toHaveLength(1);
    expect(rendered).toContain('原始日志 · 3 条'); expect(rendered).toContain('实际回复原消息（与当前触发不同）');
  });
  it('never merges different group/sender or incomplete context; accepts negative IDs', () => {
    const input = rows(raw('received', { source }), raw('reply'), raw('reply', { context: { ...context, sessionKey: 'g:990009' } }), raw('reply', { context: { ...context, senderId: '990004' } }), raw('reply', { context: { ...context, senderId: '' } }), raw('reply', { context: { ...context, senderId: '' } }));
    expect(aggregateLogRows(input)).toHaveLength(5); expect(aggregateLogRows(input)[0].nodes).toHaveLength(2);
  });
  it('keeps stable ID across batches and late received enrichment without regressing reply/error', () => {
    const first = reconcileLogBatch(createLogBuffer(), { lines: [raw('received', { source: { ...source, quoted: { ...quoted, text: 'MOCK 读取中' } } })], file: 'MOCK.log', fileSize: 10, nextOffset: 10 }).buffer;
    const id = aggregateLogRows(first.rows)[0].id;
    const next = reconcileLogBatch(first, { lines: [raw('reply', { reply: 'MOCK 已回复', incoming: source }), raw('received', { source }), raw('tool', { message: 'MOCK 工具故障' }, 'ERROR')], file: 'MOCK.log', fileSize: 20, nextOffset: 20 }).buffer;
    const combined = aggregateLogRows(next.rows)[0]; expect(combined.id).toBe(id); expect(combined.level).toBe('ERROR');
    const rendered = renderToStaticMarkup(createElement(LogEntry, { row: combined }));
    expect(rendered).toContain('MOCK 已回复'); expect(rendered).toContain('MOCK 嵌套引用检索'); expect(rendered).not.toContain('MOCK 读取中</div>');
    expect(rendered).toContain('log-fault');
    expect(aggregateLogRows(rows(raw('reply'), raw('received', { source })))[0].level).toBe('SUCCESS');
  });
  it('uses latest hydrated explicit incoming when INFO logging has no received records', () => {
    const placeholder = { ...source, quoted: { ...quoted, text: 'MOCK 读取中' } };
    const rendered = html([raw('trigger', { incoming: placeholder }), raw('processing', { incoming: placeholder }),
      raw('reply', { source: placeholder, incoming: placeholder, reply: 'MOCK DONE' }, 'INFO'),
      raw('reply', { source, incoming: source, reply: 'MOCK DONE' }, 'INFO')]);
    expect(rendered).toContain('MOCK 嵌套引用检索'); expect(rendered).not.toContain('MOCK 读取中</div>');
    expect(rendered.match(/class="log-reply-body"/g)).toHaveLength(1);
  });
  it('shows actual different reply target explicitly, keeps unknown quote text and two nested quotes', () => {
    const actual = { ...quoted, quoted: { ...quoted, messageId: 'MOCK-unknown', text: '', senderId: '', senderName: '' } };
    const rendered = html([raw('received', { source }), raw('reply', { source: actual, incoming: source, reply: 'MOCK AI' })]);
    expect(rendered).toContain('实际回复原消息（与当前触发不同）'); expect(rendered).toContain('（引用文本未知）');
    const nested = { ...source, quoted: { ...quoted, quoted } };
    expect(parseLogLine(raw('received', { source: nested }), 'nested').event?.source?.quoted?.quoted).toEqual(quoted);
    expect(parseLogLine(raw('received', { source: { ...nested, quoted: { ...nested } } }), 'too-deep').event).toBeUndefined();
  });
  it('accepts legacy received/trigger notices but hides only precise no-trigger bookkeeping', () => {
    expect(aggregateLogRows(rows(raw('notice', { message: '收到消息', source }), raw('notice', { message: '触发：@' }), raw('reply')))).toHaveLength(1);
    for (const kind of ['notice', 'skip']) for (const message of ['未命中任何触发', '不回复：未命中任何触发']) expect(parseLogLine(raw(kind, { message }), kind).hidden).toBe(true);
    for (const level of ['WARN', 'ERROR']) expect(parseLogLine(raw('skip', { message: '不回复：未命中任何触发' }, level), level).hidden).toBe(false);
    expect(parseLogLine(raw('skip', { message: '未命中任何触发但发生其他事' }), 'kept').hidden).toBe(false);
    expect(parseLogLine(raw('error', { message: '未命中任何触发' }), 'fault').hidden).toBe(false);
  });
  it('merges proactive tasks only by session and unique taskId', () => {
    const proactive = { ...context, messageId: '', senderId: '', senderName: '系统调度任务', taskId: 12 };
    expect(aggregateLogRows(rows(raw('processing', { context: proactive }), raw('reply', { context: proactive }), raw('reply', { context: { ...proactive, taskId: 13 } })))).toHaveLength(2);
  });
  it('places the exact task’s Chinese group role after its reply images or text', () => {
    const owner = { ...context, taskId: 17 }, admin = { ...context, taskId: 18 };
    const member = { ...context, taskId: 19, messageId: '-43' };
    const check = (role: string, checked = owner) => raw('notice', { context: checked, message: `[g:990001] 群身份检测：${role}` }, 'INFO');
    const records = [check('owner'), check('admin', admin), check('member（查询失败，按普通成员）', member),
      check('admin', { ...owner, senderId: 'different' }),
      raw('reply', { context: owner, incoming: source, reply: 'MOCK 图文回复', replyImages: [{ id: 'c'.repeat(64) }] }),
      raw('reply', { context: admin, incoming: source, reply: 'MOCK 纯文字' })];
    expect(aggregateLogRows(rows(...records))).toHaveLength(1);
    const main = html(records).split('<div class="log-details"')[0];
    expect(main).toMatch(/MOCK 图文回复[\s\S]*class="log-images"[\s\S]*class="log-group-role">群身份检测：群主/);
    expect(main).toMatch(/MOCK 纯文字<\/div><div class="log-group-role">群身份检测：管理员/);
    expect(main).not.toContain('普通成员');
    expect(filterLogRows(rows(...records), new Set(LOG_LEVELS), '群身份检测：群主')).toHaveLength(1);
    const fallback = html([check('member（查询失败，按普通成员）', member), raw('reply', { context: member, reply: 'MOCK 回复' })]);
    expect(fallback).toContain('群身份检测：普通成员（查询失败，按普通成员处理）');
    expect(aggregateLogRows(rows(check('member'), raw('reply', { context, reply: '任务编号缺失' })))[0].nodes).toBeUndefined();
    expect(parseLogLine(raw('reply', { reply: '群身份检测：owner' }), 'literal').groupRoleCheck).toBeUndefined();
  });
  it('hides both chat and vision diagnostics by default while keeping normal vision results and errors', () => {
    const diagnostic = (message: string, level = 'INFO') => raw('notice', { message }, level).replace('[pipeline]', '[llm]');
    const input = rows(diagnostic('模型调用诊断 MOCK-ok：响应通过'), diagnostic('模型调用诊断 MOCK-error：响应未通过', 'WARN'),
      diagnostic('识图调用诊断 MOCK-vision：响应通过'), diagnostic('识图调用诊断 MOCK-vision-fail：响应未通过', 'WARN'),
      raw('vision', { message: '逐图识别状态', vision: { items: [{ key: 'test-image', index: 1, status: 'success', description: '实际识图结果', source }] } }),
      raw('error', { message: '模型调用诊断相关错误' }, 'ERROR'), raw('reply', { reply: '模型调用诊断是正文，不隐藏' }));
    expect(input.filter(row => row.modelDiagnostic)).toHaveLength(4);
    expect(aggregateLogRows(input)).toHaveLength(1); // shared vision/error/reply card
    expect(aggregateLogRows(input, true)).toHaveLength(5);
    for (const query of ['MOCK-error', 'MOCK-vision-fail']) {
      expect(filterLogRows(input, new Set(LOG_LEVELS), query)).toHaveLength(0);
      expect(filterLogRows(input, new Set(['WARN']), query, true)).toHaveLength(1);
    }
    for (const query of ['实际识图结果', '模型调用诊断相关错误', '是正文，不隐藏']) {
      expect(filterLogRows(input, new Set(LOG_LEVELS), query)).toHaveLength(1);
    }
  });
  it('formats the saved 402 error as readable details without exposing the archive envelope', () => {
    const details = JSON.stringify({ id: 'test-diag', record: { outcome: 'rejected', httpStatus: 402, model: 'gemini-test',
      failure: '接口错误 HTTP 402（响应详情已隐藏）', response: { error: 'insufficient_tokens', message: '可调用模型的 tokens 不够（需要先冻结 300）。' } } });
    const record = raw('notice', { message: '模型调用诊断 test-diag：响应未通过', details }, 'WARN').replace('[pipeline]', '[llm]');
    const [row] = aggregateLogRows(rows(record), true);
    const rendered = renderToStaticMarkup(createElement(LogEntry, { row }));
    const detailBlock = rendered.split('class="log-message log-event-details">')[1]?.split('</div>')[0];
    expect(detailBlock).toContain('HTTP 402\n上游错误码：insufficient_tokens\n上游原文：可调用模型的 tokens 不够（需要先冻结 300）。');
    expect(detailBlock).not.toContain('响应详情已隐藏');
    expect(detailBlock).not.toContain('outcome');
  });
  it('fails closed for all image URL/path/query payloads while retaining readable text', () => {
    for (const id of ['https://evil.invalid/a.png', '../secret', `${'a'.repeat(64)}?x=1`, '/api/log-images/x', 'a'.repeat(63)]) expect(logImageUrl(id)).toBeUndefined();
    const rendered = html([raw('received', { source: { ...source, images: [{ id: 'https://evil.invalid/a.png' }] } })]);
    expect(rendered).toContain('图片不可用'); expect(rendered).not.toContain('<img');
    expect(logImageUrl('f'.repeat(64))).toBe(`/api/log-images/${'f'.repeat(64)}`);
  });
});

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LogEntry } from '../src/components/LogEntry';
import { aggregateLogRows, filterLogRows, LOG_LEVELS, parseLogLine } from '../src/lib/logs';

const context = { sessionKey: 'g:990001', sessionName: 'MOCK 动作群', type: 'group', targetId: '990001', senderId: '990002', senderName: 'MOCK 触发者', messageId: 'MOCK-original', taskId: 99 };
const incoming = { messageId: context.messageId, senderId: context.senderId, senderName: context.senderName, text: 'MOCK 请评价另一位群友' };
const other = { messageId: 'MOCK-other', senderId: '990003', senderName: 'MOCK 被评分人', text: 'MOCK 被评分人的独立消息' };
const line = (kind: string, message: string, extra: object = {}, scope = 'pipeline', level = 'INFO') => `2026-11-08 15:00:00 [${level}] [${scope}] @event ${JSON.stringify({ v: 1, kind, message, context, ...extra })}`;
const parse = (lines: string[]) => lines.map((raw, i) => parseLogLine(raw, String(i)));
const render = (lines: string[]) => renderToStaticMarkup(createElement(LogEntry, { row: aggregateLogRows(parse(lines))[0] }));
const primary = (html: string) => html.split('<div class="log-details"')[0];

describe('in-card operational actions and trusted legacy compatibility', () => {
  it('puts reply, favor and ignore actions in the original message main area, preserving reason/raw/search', () => {
    const lines = [line('received', '收到消息', { source: incoming }, 'pipeline', 'DEBUG'), line('trigger', '触发：被 @'),
      line('reply', '柚子回复', { incoming, source: incoming, reply: 'MOCK 已回复正文' }),
      line('action', '好感：MOCK 被评分人（990003）-1，1 → 0', { incoming, source: incoming, details: 'MOCK 原因：冒犯' }),
      line('action', '不理：柚子自行屏蔽 MOCK 被评分人（990003），10分钟', { incoming, source: incoming }),
      line('tool', 'get_member_info 完成')];
    const rows = aggregateLogRows(parse(lines)); expect(rows).toHaveLength(1); expect(rows[0].nodes).toHaveLength(6);
    const html = render(lines), main = primary(html);
    expect(main).toContain('MOCK 已回复正文'); expect(main).toContain('好感：MOCK 被评分人'); expect(main).toContain('不理：柚子自行屏蔽');
    expect(main.indexOf('log-actions')).toBeGreaterThan(main.indexOf('log-reply-body'));
    expect(main).not.toContain('MOCK 原因：冒犯'); expect(main).not.toContain('查看成员信息 完成');
    expect(html).toContain('MOCK 原因：冒犯'); expect(html).toContain('原始日志 · 6 条');
    for (const query of ['冒犯', '990003', 'get_member_info', '好感：', lines[4]]) expect(filterLogRows(parse(lines), new Set(LOG_LEVELS), query)).toHaveLength(1);
  });
  it('groups a newly ignored message with its own skip, never with the action-triggering old message', () => {
    const c = { ...context, messageId: 'MOCK-new' }, source = { ...incoming, messageId: c.messageId, text: 'MOCK 不理期新发言' };
    const lines = [line('action', '不理：柚子自行屏蔽，10分钟', { incoming }), line('received', '收到消息', { context: c, source }),
      line('skip', '未回复：处于不理期间（剩余9分钟）', { context: c, source })];
    const rows = aggregateLogRows(parse(lines)); expect(rows).toHaveLength(2); expect(rows[1].nodes).toHaveLength(2);
    const main = primary(renderToStaticMarkup(createElement(LogEntry, { row: rows[1] })));
    expect(main).toContain('MOCK 不理期新发言'); expect(main).toContain('未回复：处于不理期间');
    expect(main).not.toContain('柚子自行屏蔽');
  });
  it('uses context identity, not favor target, source author or another group, and never guesses missing keys', () => {
    const otherContext = { ...context, senderId: other.senderId, senderName: other.senderName, messageId: other.messageId };
    const lines = [line('received', '收到消息', { source: incoming }), line('reply', '柚子回复', { reply: 'MOCK 回复触发者' }),
      line('received', '收到消息', { context: otherContext, source: other }),
      line('action', '好感：MOCK 被评分人（990003）+1，0 → 1', { source: incoming }),
      line('action', '解除不理：MOCK 另一群', { context: { ...context, sessionKey: 'g:990009', targetId: '990009' }, incoming }),
      line('action', '好感：缺消息ID不猜', { context: { ...context, messageId: '' }, incoming }),
      line('action', '好感：缺发送人不猜', { context: { ...context, senderId: '' }, incoming })];
    const rows = aggregateLogRows(parse(lines)); expect(rows).toHaveLength(5); expect(rows[0].nodes).toHaveLength(3);
    expect(primary(renderToStaticMarkup(createElement(LogEntry, { row: rows[0] })))).toContain('好感：MOCK 被评分人');
    expect(primary(renderToStaticMarkup(createElement(LogEntry, { row: rows[1] })))).not.toContain('好感：');
  });
  it('uses exact action source as the trigger fallback, but keeps actual reply source distinct', () => {
    const main = primary(render([line('reply', '柚子回复', { source: other, reply: 'MOCK 跨消息回复' }), line('action', '好感：其他人-1', { source: incoming })]));
    expect(main).toContain('原消息 · MOCK 触发者'); expect(main).toContain('实际回复原消息（与当前触发不同）'); expect(main).toContain('好感：其他人-1');
  });
  it.each([
    ['favor', '好感 990003：1 → 0（-1）', 'action'], ['favor', '手动设置好感 990003：1 → 2', 'action'],
    ['ignore', '柚子 第 1 次标记不理 990003（g:990001）：10 分钟', 'action'], ['ignore', '柚子 解除不理 990003（g:990001），历史次数保留', 'action'],
    ['pipeline', '[g:990001] 好感 1 → 0（初识客套）', 'action'], ['pipeline', '好感评估：+0（无变动，已完成打分）', 'action'],
    ['pipeline', '老大下令 1 → 2（+1）', 'action'], ['pipeline', '好感设定 MOCK（990003） → 2', 'action'],
    ['pipeline', '[g:990001] MOCK成员 已被标记为不理，跳过', 'skip'],
  ])('upgrades only trusted %s legacy operation %s', (scope, message, kind) => {
    const raw = line('notice', message, { incoming, source: incoming }, scope);
    const row = parseLogLine(raw, 'legacy'); expect(row.event?.kind).toBe(kind); expect(row.raw).toBe(raw);
    expect(aggregateLogRows(parse([line('received', '收到消息', { source: incoming }), raw]))).toHaveLength(1);
    const main = primary(render([line('received', '收到消息', { source: incoming }), raw]));
    expect(main).toContain(message.startsWith('好感评估') ? '好感无变化' : row.message);
  });
  it('does not reinterpret ordinary notices, quoted/replied words, @text or arbitrary modules', () => {
    for (const [scope, message] of [['main', '好感：MOCK -1'], ['memory', '柚子 解除不理 990003'], ['pipeline', '普通日志提到好感 1 → 0'], ['pipeline', '用户说：MOCK 已被标记为不理，跳过'], ['ignore', '已把 3 条老的不理记录迁到新表'], ['favor', '好感数据库已加载']]) {
      const row = parseLogLine(line('notice', message, { source: incoming }, scope), message);
      // A colon-containing arbitrary user prefix must not masquerade as the old fixed skip format.
      expect(row.event?.kind).toBe('notice'); expect(aggregateLogRows(parse([line('received', '收到消息', { source: incoming }), row.raw]))).toHaveLength(2);
    }
    const body = '好感：用户正文 -1';
    expect(parseLogLine(`2026-11-08 15:00:00 [INFO] [pipeline] @text ${JSON.stringify(body)}`, 'literal').event).toBeUndefined();
    expect(parseLogLine(line('reply', body, { source: { ...incoming, text: body }, reply: body }), 'reply').event?.kind).toBe('reply');
  });
  it('retains ERROR priority even after action, reply and late received notices', () => {
    const lines = [line('error', 'MOCK 失败'), line('reply', '柚子回复', { reply: 'MOCK 部分成功' }), line('action', '解除不理：MOCK'), line('received', '收到消息', { source: incoming })];
    const row = aggregateLogRows(parse(lines))[0]; expect(row.level).toBe('ERROR'); expect(row.label).toBe('错误');
    const main = primary(render(lines)); expect(main).toContain('MOCK 失败'); expect(main).toContain('MOCK 部分成功'); expect(main).toContain('解除不理：MOCK');
  });
});

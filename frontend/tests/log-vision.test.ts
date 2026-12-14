import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LogEntry } from '../src/components/LogEntry';
import { aggregateLogRows, filterLogRows, latestVisionItems, LOG_LEVELS, parseLogLine, type LogVisionItem } from '../src/lib/logs';

const context = { sessionKey: 'g:mock', sessionName: 'MOCK 群', type: 'group', targetId: 'mock', senderId: 'trigger', senderName: 'MOCK 触发者', messageId: '-8', taskId: 7 };
const source = { messageId: 'old', senderId: 'author', senderName: 'MOCK 原作者', text: '<img src=x onerror=alert(1)> source正文', images: [{ id: 'a'.repeat(64) }] };
const incoming = { messageId: '-8', senderId: 'trigger', senderName: 'MOCK 触发者', text: 'MOCK 请看这两张图', quoted: source };
const item = (key: string, index: number, status: LogVisionItem['status'], extra = {}): LogVisionItem => ({ key, index, status, source, ...extra });
const event = (items: LogVisionItem[], extra = {}, level = 'INFO') => parseLogLine(`2026-11-08 20:31:00 [${level}] [pipeline] @event ${JSON.stringify({ v: 1, kind: 'vision', message: 'MOCK 识图进度', context, source: incoming, incoming, vision: { items }, ...extra })}`, Math.random().toString());
const reply = () => parseLogLine(`2026-11-08 20:31:01 [INFO] [pipeline] @event ${JSON.stringify({ v: 1, kind: 'reply', context, message: 'MOCK 回复', incoming, reply: 'MOCK 回复正文' })}`, 'reply');
const mainHtml = (rows: ReturnType<typeof event>[]) => renderToStaticMarkup(createElement(LogEntry, { row: aggregateLogRows(rows)[0] })).split('<div class="log-details"')[0];

describe('vision per-image log contract', () => {
  it('shows successful and cached descriptions as literal searchable content, distinct from source text', () => {
    for (const cacheHit of [true, false]) {
      const row = event([item('description', 1, 'success', { cacheHit, description: '识别到粉色花朵\n<script>unsafe</script>' })]);
      const html = mainHtml([row]);
      expect(html).toContain('识别内容'); expect(html).toContain('识别到粉色花朵\n&lt;script&gt;unsafe&lt;/script&gt;');
      expect(html).not.toContain('<script>');
      expect(filterLogRows([row], new Set(LOG_LEVELS), '识别到粉色花朵')).toHaveLength(1);
    }
  });
  it('shows failure reason without stale description and keeps old records honestly unavailable', () => {
    const rows = [event([item('one', 1, 'success', { description: '旧的识图描述' })]),
      event([item('one', 1, 'failed', { reason: '请求超时', description: '不该显示的旧描述' })], {}, 'WARN')];
    const html = mainHtml(rows);
    expect(html).toContain('失败原因：请求超时'); expect(html).not.toContain('旧的识图描述'); expect(html).not.toContain('不该显示的旧描述');
    expect(mainHtml([event([item('old', 1, 'success')])])).toContain('此条旧日志未保存识别内容');
    expect(event([item('bad', 1, 'success', { description: 7 })]).event).toBeUndefined();
  });
  it('accepts opaque keys, renders exact incoming and actual image source without received/reply', () => {
    const row = event([item('opaque-key: do not parse', 1, 'success', { cacheHit: true })]);
    expect(row.event?.kind).toBe('vision');
    const html = mainHtml([row]);
    expect(html).toContain('MOCK 请看这两张图'); expect(html).toContain('图片1来源 · MOCK 原作者（author）');
    expect(html).toContain('图片1 · 识图成功 · 使用缓存'); expect(html).toContain('/api/log-images/' + 'a'.repeat(64));
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; source正文'); expect(html).not.toContain('<img src="x"');
  });
  it('merges single-item reemits by key, keeps mixed failed/cache statuses and never paints failed reply green', () => {
    const rows = [event([item('one', 1, 'processing'), item('two', 2, 'processing')]), event([item('one', 1, 'success', { cacheHit: true })]), event([item('two', 2, 'failed')], {}, 'WARN'), reply()];
    const [card] = aggregateLogRows(rows);
    expect(card.level).toBe('WARN'); expect(card.nodes).toHaveLength(4);
    expect(latestVisionItems(card.nodes!)).toMatchObject([{ key: 'one', status: 'success', cacheHit: true }, { key: 'two', status: 'failed' }]);
    const html = mainHtml(rows); expect(html).toContain('图片1 · 识图成功 · 使用缓存'); expect(html).toContain('图片2 · 最终失败'); expect(html).not.toContain('正在识图');
  });
  it('retry to success replaces primary state but retains every raw record; no reply also clears transient WARN', () => {
    const rows = [event([item('one', 1, 'processing')]), event([item('one', 1, 'retrying')], {}, 'WARN'), event([item('one', 1, 'success')])];
    expect(aggregateLogRows(rows)[0].level).toBe('INFO');
    expect(mainHtml(rows)).not.toContain('首次未完成'); expect(mainHtml(rows)).toContain('图片1 · 识图重试成功');
    expect(latestVisionItems(rows)).toMatchObject([{ key: 'one', status: 'success', retried: true }]);
    expect(rows[2].event?.vision?.items[0]).not.toHaveProperty('retried');
    expect(filterLogRows(rows, new Set(LOG_LEVELS), '识图重试成功')).toHaveLength(1);
    const cachedRetry = [...rows, event([item('one', 1, 'success', { cacheHit: true })])];
    expect(mainHtml(cachedRetry)).toContain('图片1 · 识图重试成功 · 使用缓存');
    const card = aggregateLogRows([...rows, reply()])[0]; expect(card.level).toBe('SUCCESS');
    const html = renderToStaticMarkup(createElement(LogEntry, { row: card })); expect(html).toContain('&quot;status&quot;:&quot;retrying&quot;'); expect(card.nodes).toHaveLength(4);
  });
  it('isolates same message/item ids in different groups and never groups under source author', () => {
    const first = event([item('same-key', 1, 'success')]);
    const other = event([item('same-key', 1, 'failed')], { context: { ...context, sessionKey: 'g:other', targetId: 'other' } });
    const old = event([item('old', 1, 'success')], { context: { ...context, messageId: 'old', senderId: 'author' } });
    expect(aggregateLogRows([first, other, old])).toHaveLength(3);
    expect(aggregateLogRows([first, reply()])).toHaveLength(1);
  });
  it('never builds a media URL from message id or text and searches item sources, nested quotes and keys', () => {
    const row = event([item('opaque-search-key', 1, 'success', { source: { ...source, images: undefined, messageId: 'https://bad.invalid/id', quoted: { ...source, senderName: 'MOCK nested', images: undefined } } })], { incoming: { ...incoming, quoted: undefined }, source: undefined });
    const html = mainHtml([row]); expect(html).not.toContain('/api/log-images/'); expect(html).not.toContain('href=');
    for (const query of ['source正文', 'MOCK 原作者', 'author', 'opaque-search-key', 'MOCK nested', '图片1 · 识图成功']) expect(filterLogRows([row], new Set(LOG_LEVELS), query)).toHaveLength(1);
  });
  it('fails invalid vision payloads open as raw text without trusting image URLs', () => {
    for (const bad of [{ ...item('k', 1, 'success'), key: 7 }, { ...item('k', 1, 'success'), index: 0 }, { ...item('k', 1, 'success'), status: 'unknown' }, { ...item('k', 1, 'success'), source: {} }, { ...item('k', 1, 'success'), cacheHit: 'yes' }]) {
      expect(event([bad as LogVisionItem]).event).toBeUndefined();
    }
    expect(mainHtml([event([item('invalid-url', 1, 'success', { source: { ...source, images: [{ id: 'https://bad.invalid/image.png' }] } })])])).toContain('图片不可用');
  });
  it('only hides exact pipeline INFO vision bookkeeping, never warnings, other modules, user text or legacy LLM warnings', () => {
    const bodies = ['选取引用消息里的 2 张图', '选取本会话最近的 1 张图', '图片 2 张：成功 1，内容缓存 1，失败 1'];
    for (const body of bodies) {
      const raw = (level: string, module: string, text = body) => `2026-11-08 20:31:00 [${level}] [${module}] ${text}`;
      expect(parseLogLine(raw('INFO', 'pipeline'), 'x').hidden).toBe(true);
      for (const level of ['WARN', 'ERROR', 'DEBUG']) expect(parseLogLine(raw(level, 'pipeline'), 'x').hidden).toBe(false);
      expect(parseLogLine(raw('INFO', 'llm'), 'x').hidden).toBe(false);
      expect(parseLogLine(raw('INFO', 'pipeline', '@text ' + JSON.stringify(body)), 'x').hidden).toBe(false);
    }
    const warning = parseLogLine('2026-11-08 20:31:00 [WARN] [llm] 识图首次失败，正在重试', 'legacy');
    expect(warning.hidden).toBe(false); expect(mainHtml([warning])).toContain('识图首次失败，正在重试');
  });
});

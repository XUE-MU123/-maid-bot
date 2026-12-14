import { navigateFeature } from './feature-navigation';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test as base, type Page } from '@playwright/test';

// Exercise THIS local build, not the deployed panel. Every document, asset and API
// request is fulfilled in-process; no server is started and no real API/QQ is reached.
const dist = resolve(fileURLToPath(new URL('../../dist/', import.meta.url)));
const artifacts = fileURLToPath(new URL('../artifacts/', import.meta.url));
const context = { sessionKey: 'g:mock-group', sessionName: 'MOCK 茶话会', type: 'group', targetId: '990001', senderId: '990002', senderName: 'MOCK 触发者', messageId: 'internal-trigger-id', taskId: 72345 };
const source = { messageId: 'internal-source-id', senderId: '990003', senderName: 'MOCK 原消息作者', text: '原消息第一段\n\n原消息第二段 <script>window.UNSAFE=true</script>' };
const record = (kind: string, message: string, extra: object = {}, scope = 'pipeline') => `2026-11-08 13:00:00 [INFO] [${scope}] @event ${JSON.stringify({ v: 1, kind, message, context: { ...context, messageId: kind === 'reply' ? context.messageId : `MOCK-${kind}` }, ...extra })}`;
const reply = record('reply', '柚子回复', { source, reply: '第一段：你好呀🙂\n\n第二段：完整保留，不截断。\n第三段：search_history 是原文。', details: 'MOCK 已发送 2 段文字' });
const old = ['排队', '处理中', '成功', '成功（跳过）'].map(s => `2026-11-08 13:00:00 [INFO] [pipeline] [g:123] msgId=legacy-msg task=legacy-task ${s}`);
const initial = [reply, record('skip', '判断为不插嘴，跳过'), record('tool', 'search_history 已完成', { details: 'get_member_info 耗时 12ms' }, 'tools'), record('error', 'MOCK 模型请求失败'), `2026-11-08 13:00:00 [INFO] [memory] @text ${JSON.stringify('普通正文第一段\n\n普通正文第二段🙂')}`, ...old, '2026-11-08 13:00:00 [INFO] [pipeline] [g:123] 是否判断：有（能自然接上话题就参与）', '2026-11-08 13:00:00 [SUCCESS] [main] MOCK 启动完成'];
type State = { lines: string[]; file: string; pendingBytes: number; fail: boolean; cursors: number[]; reads: number; writes: string[]; unexpected: string[] };
const byteOffset = (lines: string[]) => new TextEncoder().encode(lines.map(line => `${line}\n`).join('')).byteLength;
const test = base.extend<{ mock: State }>({
  mock: async ({ page }, use) => {
    const state: State = { lines: [...initial], file: 'MOCK/bot.log', pendingBytes: 0, fail: false, cursors: [], reads: 0, writes: [], unexpected: [] };
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const request = route.request(); const url = new URL(request.url());
      if (url.origin !== 'http://127.0.0.1:3210') { state.unexpected.push(request.url()); return route.abort('blockedbyclient'); }
      if (url.pathname.startsWith('/api/')) {
        const respond = (json: unknown, status = 200) => route.fulfill({ json, status });
        if (request.method() !== 'GET') { state.writes.push(`${request.method()} ${url.pathname}`); return respond({ error: 'REAL WRITES BLOCKED' }, 501); }
        if (url.pathname === '/api/auth/session') return respond({ authenticated: true, csrfToken: 'mock', username: 'mock' });
        if (url.pathname === '/api/overview') return respond({ status: { onebotConnected: true, selfId: 'MOCK', reconnects: 0, lastError: '' }, stats: { messages: 42, sessions: 2 }, usage: { totalPrompt: 100, totalCompletion: 20 }, favorCount: 2, uptimeSec: 600, version: 'mock', masterStatus: { mode: 'none', primary: null, secondary: null } });
        if (url.pathname === '/api/config') return respond({ bot: { globalAutoReply: true } });
        if (url.pathname === '/api/groups') return respond({ groups: [] });
        if (url.pathname === '/api/friends') return respond({ friends: [] });
        if (url.pathname === '/api/logs') {
          state.reads++;
          const offset = Number(url.searchParams.get('tailOff') ?? 0);
          const size = byteOffset(state.lines);
          if (url.searchParams.has('tailOff')) state.cursors.push(offset);
          if (state.fail) return respond({ error: 'MOCK 暂时读取失败' }, 503);
          let start = 0;
          if (url.searchParams.has('tailOff') && offset <= size) {
            while (start < state.lines.length && byteOffset(state.lines.slice(0, start)) < offset) start++;
            expect(byteOffset(state.lines.slice(0, start)), 'UTF8 cursor must stay at complete record boundary').toBe(offset);
          }
          return respond({ lines: state.lines.slice(start), fileSize: size + state.pendingBytes, nextOffset: size, file: state.file });
        }
        state.unexpected.push(`${request.method()} ${url.pathname}`); return respond({ error: 'UNMOCKED API BLOCKED' }, 501);
      }
      const path = url.pathname === '/' ? resolve(dist, 'index.html') : resolve(dist, `.${url.pathname}`);
      if (!path.startsWith(`${dist}/`)) { state.unexpected.push(path); return route.abort(); }
      try {
        const body = await readFile(path);
        const contentType = ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' } as Record<string, string>)[extname(path)] ?? 'application/octet-stream';
        return route.fulfill({ body, contentType });
      } catch { state.unexpected.push(path); return route.abort(); }
    });
    await page.goto('/');
    await expect(page.getByLabel('最近运行日志', { exact: true }).locator('.log-row')).toHaveCount(6);
    await use(state);
    expect(state.writes, 'No real/synthetic mutations needed for log tests').toEqual([]);
    expect(state.unexpected, 'All requests are served from local build and synthetic APIs').toEqual([]);
    expect(errors).toEqual([]);
  },
});
async function fullLogs(page: Page) {
  await navigateFeature(page, /^日志/);
  await expect(page.getByRole('heading', { name: '日志', exact: true })).toBeVisible();
  return page.getByLabel('完整运行日志', { exact: true });
}
async function noOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
}

test('redesigned log events show full actual replies, true quote, Chinese modules/tools and folded IDs in both views', async ({ page, mock }) => {
  expect(mock.lines).toHaveLength(initial.length);
  const recent = page.getByLabel('最近运行日志', { exact: true });
  const row = recent.locator('[data-kind="reply"]');
  await expect(row.locator('.log-level')).toHaveText('回复');
  await expect(row).toHaveAttribute('data-level', 'SUCCESS');
  await expect(row.locator('.log-source')).toContainText('MOCK 原消息作者');
  await expect(row.locator('.log-source .log-message')).toHaveText(source.text);
  await expect(row.locator('.log-reply-body .log-message')).toHaveText('第一段：你好呀🙂\n\n第二段：完整保留，不截断。\n第三段：search_history 是原文。');
  await expect(row.locator('.log-trigger')).not.toBeVisible();
  await expect(row.getByText('internal-trigger-id', { exact: true })).not.toBeVisible();
  await expect(recent.locator('[data-kind="skip"]')).toHaveCount(1);
  await expect(recent.locator('[data-kind="skip"]')).toHaveAttribute('data-level', 'INFO');
  await expect(recent.locator('[data-kind="error"]')).toHaveAttribute('data-level', 'ERROR');
  await expect(recent.locator('[data-kind="tool"] .log-message').first()).toHaveText('搜索聊天记录 已完成');
  expect(await page.evaluate(() => (window as unknown as { UNSAFE?: boolean }).UNSAFE)).toBeUndefined();
  await row.locator(':scope > .log-content > .log-details-toggle').click();
  await expect(row.locator('.log-trigger')).toHaveText('当前触发人：MOCK 触发者（990002，与回复原消息不同）');
  await expect(row.getByText('internal-trigger-id', { exact: true })).toBeVisible();
  await expect(row.getByText('internal-source-id', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await recent.evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
  await page.locator('.ui-card').filter({ has: page.getByRole('heading', { name: '最近运行日志', exact: true }) }).screenshot({ path: resolve(artifacts, 'log-redesign-recent.png') });
  const logs = await fullLogs(page);
  await expect(logs.locator('.log-row')).toHaveCount(6);
  await expect(logs.locator('[data-kind="reply"] .log-level')).toHaveText('回复');
  const search = page.getByRole('searchbox', { name: '搜索日志', exact: true });
  for (const query of ['消息处理', '原消息第二段', '完整保留', 'internal-source-id', '回复']) {
    await search.fill(query);
    await expect(logs.locator('[data-kind="reply"]')).toHaveCount(1);
  }
  for (const query of ['工具调用', '搜索聊天记录', 'search_history']) {
    await search.fill(query);
    await expect(logs.locator('[data-kind="tool"]')).toHaveCount(1);
  }
  await search.fill('');
  await page.getByRole('button', { name: '回复 / 成功', exact: true }).click();
  await expect(logs.locator('[data-level="SUCCESS"]')).toHaveCount(0);
  await page.getByRole('button', { name: '回复 / 成功', exact: true }).click();
  await expect(logs.locator('[data-level="SUCCESS"]')).toHaveCount(2);
  // Switch off follow and scroll to top for readable complete-card screenshots.
  await page.getByRole('button', {name:'选项',exact:true}).click(); await page.getByRole('checkbox', { name: '跟随最新', exact: true }).uncheck();
  await logs.evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
  for (const theme of ['light', 'dark']) {
    await page.evaluate(value => document.documentElement.dataset.theme = value, theme);
    await noOverflow(page);
    await page.locator('.log-panel').screenshot({ path: resolve(artifacts, `log-redesign-${theme}.png`) });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await noOverflow(page);
  await page.screenshot({ path: resolve(artifacts, 'log-redesign-mobile.png'), fullPage: true });
});

test('structured full logs keep UTF8 cursors, partial tails, frozen reading, follow controls and rotation', async ({ page, mock }) => {
  mock.lines = Array.from({ length: 25 }, (_, i) => record('notice', `MOCK 第${i}条🙂\n第二段`));
  const initialOffset = byteOffset(mock.lines);
  mock.pendingBytes = 7;
  const logs = await fullLogs(page);
  await expect(logs.locator('.log-row')).toHaveCount(25);
  const distance = () => logs.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
  await expect.poll(distance).toBeLessThan(3);
  await logs.scrollIntoViewIfNeeded();
  await logs.evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
  const outer = await page.evaluate(() => window.scrollY);
  mock.lines.push(record('reply', '柚子回复', { source, reply: 'MOCK 新增完整多段🙂\n\n下一段' })); mock.pendingBytes = 0;
  await expect(page.locator('.log-file')).toContainText('缓存 26/1200');
  await expect(logs.locator('.log-row')).toHaveCount(25);
  await expect(logs.locator('.log-reply-body')).toHaveCount(0);
  await expect.poll(() => logs.evaluate(el => el.scrollTop)).toBeLessThan(3);
  expect(mock.cursors).toContain(initialOffset);
  await page.getByRole('button', { name: '跳到最新', exact: true }).click();
  await expect(logs.locator('.log-row')).toHaveCount(26);
  await expect.poll(distance).toBeLessThan(3);
  await page.getByRole('button', {name:'选项',exact:true}).click(); await page.getByRole('checkbox', { name: '跟随最新', exact: true }).uncheck();
  mock.lines.push(record('skip', 'MOCK 冻结时跳过'));
  await expect(page.locator('.log-file')).toContainText('缓存 27/1200');
  await expect(logs.locator('.log-row')).toHaveCount(26);
  await page.getByRole('checkbox', { name: '跟随最新', exact: true }).check();
  await expect(logs.locator('.log-row')).toHaveCount(27);
  await expect.poll(distance).toBeLessThan(3);
  expect(await page.evaluate(() => window.scrollY)).toBe(outer);
  const goodOffset = byteOffset(mock.lines);
  mock.fail = true;
  await expect(page.getByText('读取日志失败：MOCK 暂时读取失败', { exact: true })).toBeVisible();
  await expect(logs.locator('.log-row')).toHaveCount(27);
  mock.fail = false;
  mock.lines.push(record('notice', 'MOCK 失败后恢复'));
  await expect(logs.locator('.log-row')).toHaveCount(28);
  expect(mock.cursors.filter(offset => offset === goodOffset).length).toBeGreaterThanOrEqual(2);
  mock.file = 'MOCK/rotated.log'; mock.lines = [record('notice', 'MOCK 轮转后第一条🙂\n仍是一格')];
  await expect(logs.locator('.log-row')).toHaveCount(1);
  await expect(logs.locator('.log-message').first()).toHaveText('MOCK 轮转后第一条🙂\n仍是一格');
  expect(mock.cursors.at(-1)).toBe(0);
  await page.getByRole('checkbox', { name: '自动换行', exact: true }).uncheck();
  await expect(logs).toHaveClass(/log-nowrap/);
  await page.getByRole('checkbox', { name: '自动换行', exact: true }).check();
  await expect(logs).not.toHaveClass(/log-nowrap/);
});

test('structured recent log tail freezes snapshot on upward scrolling and resumes to latest', async ({ page, mock }) => {
  mock.lines = Array.from({ length: 18 }, (_, i) => record('notice', `MOCK 最近第${i}条🙂\n完整第二段`));
  await page.reload();
  const logs = page.getByLabel('最近运行日志', { exact: true });
  await expect(logs.locator('.log-row')).toHaveCount(18);
  const distance = () => logs.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
  await expect.poll(distance).toBeLessThan(3);
  await logs.scrollIntoViewIfNeeded();
  await logs.evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
  const reads = mock.reads;
  mock.lines = [...mock.lines.slice(1), record('reply', '柚子回复', { source, reply: 'MOCK 最近新增回复🙂\n\n完整第二段' })];
  await expect.poll(() => mock.reads).toBeGreaterThan(reads);
  await expect(logs.locator('.log-message').first()).toHaveText('MOCK 最近第0条🙂\n完整第二段');
  await expect(logs.locator('[data-kind="reply"]')).toHaveCount(0);
  await page.getByRole('button', { name: '回到最新', exact: true }).click();
  await expect(logs.locator('[data-kind="reply"]')).toHaveCount(1);
  await expect.poll(distance).toBeLessThan(3);
  const outer = await page.evaluate(() => window.scrollY);
  mock.lines = [...mock.lines.slice(1), record('error', 'MOCK 最近新增错误')];
  await expect(logs.locator('[data-kind="error"]')).toHaveCount(1);
  await expect.poll(distance).toBeLessThan(3);
  expect(await page.evaluate(() => window.scrollY)).toBe(outer);
});

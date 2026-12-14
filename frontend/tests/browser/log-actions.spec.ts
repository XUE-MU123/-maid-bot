import { navigateFeature } from './feature-navigation';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

// MOCK only. Serve local dist in-process; abort all non-fixture requests and all writes.
const dist = resolve(fileURLToPath(new URL('../../dist/', import.meta.url)));
const artifacts = fileURLToPath(new URL('../artifacts/', import.meta.url));
const context = { sessionKey: 'g:990001', sessionName: 'MOCK 动作验收群', type: 'group', targetId: '990001', senderId: '990002', senderName: 'MOCK 触发者', messageId: 'MOCK-original', taskId: 99 };
const incoming = { messageId: context.messageId, senderId: context.senderId, senderName: context.senderName, text: 'MOCK @柚子，请评价另一位群友的行为。' };
const otherContext = { ...context, senderId: '990003', senderName: 'MOCK 被评分人', messageId: 'MOCK-other' };
const other = { messageId: otherContext.messageId, senderId: otherContext.senderId, senderName: otherContext.senderName, text: 'MOCK 被评分人的独立发言，不能挂动作。' };
const ignoredContext = { ...otherContext, messageId: 'MOCK-new-ignored', taskId: 100 };
const ignored = { ...other, messageId: ignoredContext.messageId, text: 'MOCK 不理期间新消息：还在吗？' };
const record = (kind: string, message: string, extra: object = {}, scope = 'pipeline', level = 'INFO') => `2026-11-08 15:00:00 [${level}] [${scope}] @event ${JSON.stringify({ v: 1, kind, message, context, ...extra })}`;
const favor = '好感：MOCK 被评分人（990003）-1，1 → 0';
const ignore = '不理：柚子自行屏蔽 MOCK 被评分人（990003），10分钟';
const lines = [
  record('received', '收到消息', { source: incoming }, 'pipeline', 'DEBUG'), record('trigger', '触发：被 @', { incoming }),
  record('reply', '柚子回复', { incoming, source: incoming, reply: 'MOCK 柚子：这样打扰别人不太合适，我先不搭理他。' }),
  record('action', favor, { incoming, source: incoming, details: 'MOCK 原因：反复打扰' }), record('action', ignore, { incoming, source: incoming }),
  record('tool', 'get_member_info 完成', { details: 'MOCK 工具原因' }),
  record('received', '收到消息', { context: otherContext, source: other }, 'pipeline', 'DEBUG'),
  record('received', '收到消息', { context: ignoredContext, source: ignored }, 'pipeline', 'DEBUG'),
  record('skip', '未回复：处于不理期间（剩余9分钟）', { context: ignoredContext, source: ignored }),
  record('received', '收到消息', { context: { ...context, sessionKey: 'g:990009', targetId: '990009', sessionName: 'MOCK 另一群' }, source: incoming }, 'pipeline', 'DEBUG'),
  record('action', '解除不理：MOCK 另一群已解除', { context: { ...context, sessionKey: 'g:990009', targetId: '990009', sessionName: 'MOCK 另一群' }, source: incoming }),
  record('notice', 'MOCK 普通群日志，不参与消息聚合'),
];

async function mockBuild(page: import('@playwright/test').Page, data: string[]) {
  const unexpected: string[] = [], errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== 'http://127.0.0.1:3210' || request.method() !== 'GET') { unexpected.push(request.url()); return route.abort('blockedbyclient'); }
    if (url.pathname.startsWith('/api/')) {
      const send = (json: unknown) => route.fulfill({ json });
      if (url.pathname === '/api/auth/session') return send({ authenticated: true, csrfToken: 'MOCK', username: 'MOCK' });
      if (url.pathname === '/api/config') return send({ bot: { globalAutoReply: true }, llm: {model:'mock',baseUrl:'https://mock.invalid',apiKey:'mock'} });
      if (url.pathname === '/api/groups') return send({ groups: [] });
      if (url.pathname === '/api/friends') return send({ friends: [] });
      if (url.pathname === '/api/overview') return send({ status: { onebotConnected: true, selfId: '990099', reconnects: 0, lastError: '' }, stats: { messages: 3, sessions: 2 }, usage: { totalPrompt: 12, totalCompletion: 6 }, favorCount: 1, uptimeSec: 68, version: 'MOCK', masterStatus: { mode: 'none', primary: null, secondary: null } });
      if (url.pathname === '/api/logs') {
        const size = Buffer.byteLength(data.map(s => `${s}\n`).join(''));
        return send({ lines: Number(url.searchParams.get('tailOff') ?? 0) === size ? [] : data, file: 'MOCK/actions.log', fileSize: size, nextOffset: size });
      }
      unexpected.push(request.url()); return route.fulfill({ status: 501, json: { error: 'UNMOCKED API BLOCKED' } });
    }
    const path = resolve(dist, url.pathname === '/' ? 'index.html' : `.${url.pathname}`);
    if (!path.startsWith(`${dist}/`)) { unexpected.push(path); return route.abort(); }
    try { return route.fulfill({ body: await readFile(path), contentType: ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' } as Record<string, string>)[extname(path)] ?? 'application/octet-stream' }); }
    catch { unexpected.push(path); return route.abort(); }
  });
  return () => { expect(unexpected, 'Every request is local fixture GET, no network or mutations').toEqual([]); expect(errors).toEqual([]); };
}
async function full(page: import('@playwright/test').Page) {
  await navigateFeature(page, /^日志/);
  return page.getByLabel('完整运行日志', { exact: true });
}

test('MOCK action main area shares original reply card, skip shares new message, targets/groups remain isolated', async ({ page }) => {
  const verify = await mockBuild(page, lines); await page.goto('/');
  const recent = page.getByLabel('最近运行日志', { exact: true }); await expect(recent.locator('.log-row')).toHaveCount(5);
  await expect(recent.locator('.log-actions').getByText(favor, { exact: true })).toBeVisible();
  const logs = await full(page); await expect(logs.locator('.log-row')).toHaveCount(5);
  const replyCard = logs.locator('.log-row').filter({ has: page.locator('.log-reply-body') });
  await expect(replyCard).toHaveCount(1); await expect(replyCard.locator('.log-source').first()).toContainText(incoming.text);
  await expect(replyCard.locator('.log-reply-body')).toContainText('MOCK 柚子：这样打扰别人不太合适');
  await expect(replyCard.locator('.log-actions .log-action')).toHaveText([favor, ignore]);
  for (const action of [favor, ignore]) await expect(replyCard.locator('.log-actions').getByText(action, { exact: true })).toBeVisible();
  const details = replyCard.locator(':scope > .log-content > .log-drawer > .log-details');
  await expect(details).toHaveAttribute('hidden', ''); await expect(details.getByText('MOCK 原因：反复打扰', { exact: true })).not.toBeVisible();
  await expect(details.getByText('查看成员信息 完成', { exact: true })).not.toBeVisible();
  const skipCard = logs.locator('.log-row').filter({ has: page.locator('.log-outcome') });
  await expect(skipCard).toHaveCount(1); await expect(skipCard.locator('.log-source').first()).toContainText(ignored.text);
  await expect(skipCard.locator('.log-outcome')).toHaveText('未回复：处于不理期间（剩余9分钟）');
  await expect(skipCard.locator('.log-actions')).toHaveCount(0);
  const targetCard = logs.locator('.log-row').filter({ hasText: other.text }); await expect(targetCard).toHaveCount(1); await expect(targetCard.locator('.log-actions')).toHaveCount(0);
  const otherGroup = logs.locator('.log-row').filter({ hasText: 'MOCK 另一群（990009）' }); await expect(otherGroup.locator('.log-actions')).toHaveText('解除不理：MOCK 另一群已解除');
  await expect(replyCard).not.toContainText('MOCK 另一群已解除');

  // Preserve existing top-right details positioning, both open/closed, on desktop/mobile.
  await page.getByRole('button', {name:'选项',exact:true}).click(); await page.getByRole('checkbox', { name: '跟随最新', exact: true }).uncheck();
  await logs.evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1100 });
    const summary = replyCard.locator(':scope > .log-content > .log-details-toggle');
    const pos = () => summary.evaluate(el => { const r = el.getBoundingClientRect(), p = el.closest('.log-content')!.getBoundingClientRect(); return { top: r.top - p.top, right: p.right - r.right }; });
    const before = await pos(); await summary.click(); await expect(summary).toHaveAttribute('aria-expanded', 'true'); await expect(details).toBeVisible();
    await expect(details.getByText('MOCK 原因：反复打扰', { exact: true })).toBeVisible();
    const opened = await pos(); expect(Math.abs(opened.top - before.top)).toBeLessThan(1); expect(Math.abs(opened.right - before.right)).toBeLessThan(1);
    expect(opened.top).toBeLessThan(4); expect(opened.right).toBeLessThan(2);
    await page.keyboard.press('Escape'); await expect(details).toHaveAttribute('hidden', '');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  }
  await page.setViewportSize({ width: 1440, height: 1100 });
  await logs.evaluate(el => { el.style.height = `${el.scrollHeight}px`; el.scrollTop = 0; });
  await page.locator('.log-panel').screenshot({ path: resolve(artifacts, 'log-actions-MOCK.png') });
  const search = page.getByRole('searchbox', { name: '搜索日志' }); await search.fill('反复打扰');
  await expect(logs.locator('.log-row')).toHaveCount(1); await expect(logs.locator('.log-actions')).toContainText(favor);
  await search.fill(''); verify();
});

test('MOCK trusted legacy notices normalize into same main card while faults remain ERROR', async ({ page }) => {
  const legacy = [record('received', '收到消息', { source: incoming }, 'pipeline', 'DEBUG'), record('reply', '柚子回复', { source: incoming, reply: 'MOCK 旧记录回复' }),
    record('notice', '好感 990003：1 → 0（-1）', { source: incoming }, 'favor'),
    record('notice', '柚子 第 1 次标记不理 990003（g:990001）：10 分钟', { incoming }, 'ignore'),
    record('notice', '好感评估：+0（无变动，已完成打分）', { incoming }),
    record('notice', '[g:990001] MOCK 被评分人 已被标记为不理，跳过', { context: ignoredContext, source: ignored }),
    record('received', '收到消息', { context: ignoredContext, source: ignored }, 'pipeline', 'DEBUG'),
    record('error', 'MOCK 不可被后续动作覆盖的故障', { incoming }, 'pipeline', 'ERROR'), record('action', '解除不理：MOCK 已解除', { incoming }),
    record('notice', 'MOCK 普通群日志，好感和不理只是正文')];
  const verify = await mockBuild(page, legacy); await page.goto('/'); const logs = await full(page);
  await expect(logs.locator('.log-row')).toHaveCount(3);
  const fault = logs.locator('[data-level="ERROR"]'); await expect(fault).toHaveCount(1); await expect(fault.locator('.log-level')).toHaveText('错误');
  await expect(fault.locator('.log-actions .log-action')).toHaveText(['好感 990003：1 → 0（-1）', '柚子 第 1 次标记不理 990003（g:990001）：10 分钟', '好感无变化', '解除不理：MOCK 已解除']);
  await expect(fault.locator('.log-outcome')).toHaveText('MOCK 不可被后续动作覆盖的故障');
  await expect(logs.locator('[data-kind="skip"] .log-source').first()).toContainText(ignored.text);
  await expect(logs.locator('[data-kind="skip"] .log-outcome')).toHaveText('MOCK 被评分人 已被标记为不理，跳过');
  verify();
});

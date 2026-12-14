import { navigateFeature } from './feature-navigation';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

// MOCK fixtures only. Load local production dist with a fail-closed route: no service/server/network.
const dist = resolve(fileURLToPath(new URL('../../dist/', import.meta.url)));
const image1 = 'a'.repeat(64), image2 = 'b'.repeat(64);
const context = { sessionKey: 'g:990001', sessionName: 'MOCK 花园讨论群', type: 'group', targetId: '990001', senderId: '990002', senderName: 'MOCK 小雨', messageId: '-800', taskId: 77 };
const source1 = { messageId: 'old-outside-tail', senderId: '990003', senderName: 'MOCK 阿叶', text: 'MOCK 花园配色草图：粉色花朵与浅绿背景。', images: [{ id: image1 }] };
const source2 = { messageId: 'other-old-outside-tail', senderId: '990004', senderName: 'MOCK 小林', text: 'MOCK 另一张：湖边晚霞与倒影。', images: [{ id: image2 }] };
const incoming = { messageId: '-800', senderId: '990002', senderName: 'MOCK 小雨', text: 'MOCK @柚子，帮我看看这两张图，配色怎么样？', quoted: source1 };
const item = (key: string, index: number, status: string, source = source1, cacheHit = false) => ({ key, index, status, source, cacheHit,
  ...(status === 'success' ? { description: index === 1 ? 'MOCK 识别内容：浅绿色草地上有两朵粉色花，底部写着MOCK GARDEN。' : 'MOCK 识别内容：湖边晚霞。' } : status === 'failed' ? { reason: '请求超时' } : {}) });
const record = (items: object[], extra: object = {}, level = 'INFO') => `2026-11-08 20:35:00 [${level}] [pipeline] @event ${JSON.stringify({ v: 1, kind: 'vision', message: 'MOCK 逐图识图', context, source: incoming, incoming, vision: { items }, ...extra })}`;
const bytes = (lines: string[]) => Buffer.byteLength(lines.map(line => `${line}\n`).join(''));
async function mockBuild(page: Page, lines: string[]) {
  const state = { lines, unexpected: [] as string[], errors: [] as string[], imageRequests: [] as string[], reads: 0 };
  page.on('pageerror', error => state.errors.push(error.message));
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== 'http://127.0.0.1:3210' || req.method() !== 'GET') { state.unexpected.push(`${req.method()} ${req.url()}`); return route.abort('blockedbyclient'); }
    if (url.pathname.startsWith('/api/')) {
      const send = (json: unknown) => route.fulfill({ json });
      if (url.pathname === '/api/auth/session') return send({ authenticated: true, csrfToken: 'MOCK', username: 'MOCK' });
      if (url.pathname === '/api/config') return send({ bot: { globalAutoReply: true }, llm: {model:'mock',baseUrl:'https://mock.invalid',apiKey:'mock'} });
      if (url.pathname === '/api/groups') return send({ groups: [] });
      if (url.pathname === '/api/friends') return send({ friends: [] });
      if (url.pathname === '/api/overview') return send({ status: { onebotConnected: true, selfId: 'MOCK', reconnects: 0, lastError: '' }, stats: { messages: 3, sessions: 1 }, usage: { totalPrompt: 0, totalCompletion: 0 }, favorCount: 0, uptimeSec: 1, masterStatus: { mode: 'none' } });
      if (url.pathname === '/api/logs') {
        state.reads++; let start = 0; const offset = Number(url.searchParams.get('tailOff') ?? 0);
        if (url.searchParams.has('tailOff')) while (start < state.lines.length && bytes(state.lines.slice(0, start)) < offset) start++;
        return send({ lines: state.lines.slice(start), file: 'MOCK/vision.log', fileSize: bytes(state.lines), nextOffset: bytes(state.lines) });
      }
      if (url.pathname === `/api/log-images/${image1}` || url.pathname === `/api/log-images/${image2}`) {
        state.imageRequests.push(url.pathname);
        const second = url.pathname.endsWith(image2);
        return route.fulfill({ contentType: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180"><rect width="320" height="180" fill="${second ? '#d1b5e2' : '#d7e8c8'}"/><path d="M0 130 Q80 90 160 130 T320 130 V180 H0Z" fill="${second ? '#889bc1' : '#a9ccaa'}"/><circle cx="95" cy="75" r="34" fill="${second ? '#ffc18e' : '#eaa0b1'}"/><circle cx="215" cy="100" r="26" fill="${second ? '#f0d7a1' : '#efbdca'}"/><text x="12" y="166" fill="#4d4d60" font-size="15">MOCK ${second ? 'LAKE' : 'GARDEN'}</text></svg>` });
      }
      state.unexpected.push(req.url()); return route.fulfill({ status: 501, json: { error: 'UNMOCKED BLOCKED' } });
    }
    const path = resolve(dist, url.pathname === '/' ? 'index.html' : `.${url.pathname}`);
    if (!path.startsWith(`${dist}/`)) { state.unexpected.push(path); return route.abort(); }
    try { return route.fulfill({ body: await readFile(path), contentType: ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' } as Record<string, string>)[extname(path)] ?? 'application/octet-stream' }); }
    catch { state.unexpected.push(path); return route.abort(); }
  });
  await page.goto('/');
  await navigateFeature(page, /^日志/);
  return { state, logs: page.getByLabel('完整运行日志', { exact: true }) };
}

test('MOCK vision-only tail has exact trigger, per-image author/body/status and image modal; failed result stays warning', async ({ page }) => {
  const { state, logs } = await mockBuild(page, [record([item('opaque-one', 1, 'processing'), item('opaque-two', 2, 'processing', source2)]), record([item('opaque-one', 1, 'success', source1, true)]), record([item('opaque-two', 2, 'failed', source2)], {}, 'WARN')]);
  const card = logs.locator('.log-row'); await expect(card).toHaveCount(1); await expect(card).toHaveAttribute('data-level', 'WARN');
  await expect(card).toContainText(incoming.text);
  const items = card.locator('.log-vision-item'); await expect(items).toHaveCount(2);
  await expect(items.nth(0)).toContainText('图片1 · 识图成功 · 使用缓存'); await expect(items.nth(0)).toContainText('图片1来源 · MOCK 阿叶（990003）'); await expect(items.nth(0)).toContainText(source1.text);
  await expect(items.nth(1)).toContainText('图片2 · 最终失败'); await expect(items.nth(1)).toContainText('图片2来源 · MOCK 小林（990004）'); await expect(items.nth(1)).toContainText(source2.text);
  await expect(items.nth(0).locator('.log-vision-description')).toContainText('浅绿色草地上有两朵粉色花');
  await expect(items.nth(1).locator('.log-vision-reason')).toHaveText('失败原因：请求超时');
  await expect(items.nth(1).locator('.log-vision-description')).toHaveCount(0);
  await expect(items.nth(0).getByRole('img')).toHaveAttribute('src', `/api/log-images/${image1}`); await expect(items.nth(1).getByRole('img')).toHaveAttribute('src', `/api/log-images/${image2}`);
  await page.getByRole('button', {name:'选项',exact:true}).click(); await page.getByRole('checkbox', { name: '跟随最新', exact: true }).uncheck();
  await logs.evaluate(el => { el.style.height = `${el.scrollHeight}px`; el.scrollTop = 0; });
  await page.locator('.log-panel').screenshot({ path: fileURLToPath(new URL('../artifacts/log-vision-images-MOCK.png', import.meta.url)) });
  const thumbnail = items.nth(1).getByRole('button', { name: '放大日志图片' }); await thumbnail.click();
  const dialog = page.getByRole('dialog', { name: '日志图片', exact: true }); await expect(dialog.getByRole('img')).toHaveAttribute('src', `/api/log-images/${image2}`);
  await page.keyboard.press('Escape'); await expect(dialog).not.toBeVisible(); await expect(thumbnail).toBeFocused();
  await page.getByRole('searchbox', { name: '搜索日志' }).fill(source2.text); await expect(card).toHaveCount(1);
  expect(state.unexpected).toEqual([]); expect(state.errors).toEqual([]);
});

test('MOCK retry progress is replaced by latest success while raw history remains and tail frozen card survives', async ({ page }) => {
  const { state, logs } = await mockBuild(page, [record([item('one', 1, 'processing')]), record([item('one', 1, 'retrying')], {}, 'WARN')]);
  const card = logs.locator('.log-row'); await expect(card).toHaveAttribute('data-level', 'WARN'); await expect(card.locator('.log-vision-status')).toHaveText('图片1 · 首次未完成，正在重试');
  const id = await card.getAttribute('data-log-id');
  await card.locator('.log-details-toggle').click();
  const reads = state.reads; state.lines.push(record([item('one', 1, 'success')]));
  await expect.poll(() => state.reads).toBeGreaterThan(reads); await expect(card.locator('.log-vision-status')).toContainText('正在重试');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '跳到最新', exact: true }).click(); await expect(card).toHaveAttribute('data-log-id', id!);
  await expect(card).toHaveAttribute('data-level', 'INFO'); await expect(card.locator('.log-vision-status')).toHaveText('图片1 · 识图重试成功');
  await card.locator('.log-details-toggle').click();
  await card.locator('.log-raw summary').click(); await expect(card.locator('.log-raw')).toContainText('"status":"retrying"'); await expect(card.locator('.log-raw pre')).toHaveCount(3);
  expect(state.unexpected).toEqual([]); expect(state.errors).toEqual([]);
});

test('MOCK cross-group same ids stay separate; source id alone never creates image link and source text stays literal', async ({ page }) => {
  const textOnly = { ...source1, text: 'MOCK <img src=x onerror="window.MOCK_XSS=true"> 纯文本来源', images: undefined };
  const { state, logs } = await mockBuild(page, [record([item('same-key', 1, 'success', textOnly)], { incoming: { ...incoming, quoted: undefined } }), record([item('same-key', 1, 'failed', source2)], { context: { ...context, sessionKey: 'g:990009', targetId: '990009', sessionName: 'MOCK 另一群' } })]);
  await expect(logs.locator('.log-row')).toHaveCount(2);
  const first = logs.locator('.log-row').first(); await expect(first.locator('.log-vision-item')).toContainText(textOnly.text);
  await expect(first.locator('.log-vision-item img, .log-vision-item a')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { MOCK_XSS?: boolean }).MOCK_XSS)).toBeUndefined();
  await page.getByRole('searchbox', { name: '搜索日志' }).fill('MOCK 另一群'); await expect(logs.locator('.log-row')).toHaveCount(1);
  expect(state.unexpected).toEqual([]); expect(state.errors).toEqual([]);
});

import { navigateFeature } from './feature-navigation';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page, type Locator } from '@playwright/test';

// Local production build only: no server, real API, mutations, or external assets.
test.use({ hasTouch: true });
const dist = resolve(fileURLToPath(new URL('../../dist/', import.meta.url)));
const record = (i: number) => `2026-11-08 17:30:00 [INFO] [test] @event ${JSON.stringify({ v: 1, kind: 'notice', message: `MOCK 卡片 ${i}`, details: Array.from({ length: 28 }, (_, n) => `MOCK 详情 ${i} · ${n}`).join('\n') })}`;
const bytes = (lines: string[]) => Buffer.byteLength(lines.map(line => `${line}\n`).join(''));
async function mockBuild(page: Page, count: number) {
  const state = { lines: Array.from({ length: count }, (_, i) => record(i)), reads: 0, unexpected: [] as string[], errors: [] as string[] };
  page.on('pageerror', error => state.errors.push(error.message));
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== 'http://127.0.0.1:3210' || req.method() !== 'GET') { state.unexpected.push(`${req.method()} ${req.url()}`); return route.abort('blockedbyclient'); }
    if (url.pathname.startsWith('/api/')) {
      const send = (json: unknown) => route.fulfill({ json });
      if (url.pathname === '/api/auth/session') return send({ authenticated: true, csrfToken: 'MOCK', username: 'MOCK' });
      if (url.pathname === '/api/config') return send({ bot: { globalAutoReply: true } });
      if (url.pathname === '/api/groups') return send({ groups: [] });
      if (url.pathname === '/api/friends') return send({ friends: [] });
      if (url.pathname === '/api/overview') return send({ status: { onebotConnected: true, selfId: 'MOCK', reconnects: 0, lastError: '' }, stats: { messages: 3, sessions: 1 }, usage: { totalPrompt: 0, totalCompletion: 0 }, favorCount: 0, uptimeSec: 1, masterStatus: { mode: 'none' } });
      if (url.pathname === '/api/logs') {
        state.reads++;
        let start = 0; const offset = Number(url.searchParams.get('tailOff') ?? 0);
        if (url.searchParams.has('tailOff')) while (start < state.lines.length && bytes(state.lines.slice(0, start)) < offset) start++;
        return send({ lines: state.lines.slice(start), file: 'MOCK/geometry.log', fileSize: bytes(state.lines), nextOffset: bytes(state.lines) });
      }
      state.unexpected.push(req.url()); return route.fulfill({ status: 501, json: { error: 'UNMOCKED BLOCKED' } });
    }
    const path = resolve(dist, url.pathname === '/' ? 'index.html' : `.${url.pathname}`);
    if (!path.startsWith(`${dist}/`)) { state.unexpected.push(path); return route.abort(); }
    try { return route.fulfill({ body: await readFile(path), contentType: ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' } as Record<string, string>)[extname(path)] ?? 'application/octet-stream' }); }
    catch { state.unexpected.push(path); return route.abort(); }
  });
  return state;
}
async function position(button: Locator) {
  return button.evaluate(el => {
    const r = el.getBoundingClientRect(), scroller = el.closest('.log-scroll')!;
    return { x: r.x, y: r.y, width: r.width, height: r.height, outerX: window.scrollX, outerY: window.scrollY, scroll: scroller.scrollTop };
  });
}
async function unchanged(button: Locator, before: Awaited<ReturnType<typeof position>>) {
  await expect.poll(async () => {
    const now = await position(button);
    return Math.max(Math.abs(now.x - before.x), Math.abs(now.y - before.y), Math.abs(now.outerX - before.outerX), Math.abs(now.outerY - before.outerY));
  }).toBeLessThan(1);
}
for (const width of [1440, 390]) for (const view of ['recent', 'full'] as const) {
  for (const target of [0, 1, 2]) test(`MOCK ${width} ${view} pinned first/middle/last=${target}: viewport anchor survives toggle and polling`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const state = await mockBuild(page, 3); await page.goto('/');
    if (view === 'full') await navigateFeature(page, /^日志/);
    const logs = page.getByLabel(view === 'full' ? '完整运行日志' : '最近运行日志', { exact: true });
    await expect(logs.locator('.log-row')).toHaveCount(3);
    if (view === 'full') {
      await page.getByRole('button', { name:'选项', exact:true }).click();
      await expect(page.getByRole('checkbox', { name: '跟随最新', exact: true })).toBeChecked();
      await page.getByRole('button', { name:'选项', exact:true }).click();
    }
    await logs.scrollIntoViewIfNeeded();
    // All three real compact cards fit: every toggle is tested with default follow still pinned.
    await expect.poll(() => logs.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
    const button = logs.locator('.log-details-toggle').nth(target), body = logs.locator('.log-details').nth(target);
    await expect(button).toBeInViewport();
    const before = await position(button), point = { x: before.x + before.width / 2, y: before.y + before.height / 2 };
    if (target === 2) await page.screenshot({ path: fileURLToPath(new URL(`../artifacts/log-details-${width}-${view}-before-MOCK.png`, import.meta.url)) });
    await page.mouse.click(point.x, point.y);
    await expect(button).toHaveAttribute('aria-expanded', 'true'); await expect(body).toBeVisible();
    await unchanged(button, before);
    const reads = state.reads; state.lines.push(record(99));
    if (view === 'recent') state.lines = state.lines.slice(1); // Tail-window replacement must remain frozen too.
    await expect.poll(() => state.reads).toBeGreaterThan(reads);
    await expect(logs.locator('.log-row')).toHaveCount(3);
    await expect(logs).not.toContainText('MOCK 卡片 99'); await unchanged(button, before);
    if (target === 2) await page.screenshot({ path: fileURLToPath(new URL(`../artifacts/log-details-${width}-${view}-expanded-after-poll-MOCK.png`, import.meta.url)) });
    // The detail drawer is modal. Closing it must preserve the underlying row position.
    await page.getByRole('button', {name: '关闭日志详情'}).click();
    await expect(button).toHaveAttribute('aria-expanded', 'false'); await expect(body).not.toBeVisible();
    await unchanged(button, before);
    await button.focus(); await page.keyboard.press('Enter'); await expect(button).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Space'); await expect(button).toHaveAttribute('aria-expanded', 'false'); await expect(button).toBeFocused();
    await unchanged(button, before);
    if (width === 390) {
      await page.touchscreen.tap(point.x, point.y); await expect(button).toHaveAttribute('aria-expanded', 'true'); await unchanged(button, before);
      await page.getByRole('button', {name:'关闭日志详情'}).tap(); await expect(button).toHaveAttribute('aria-expanded', 'false'); await unchanged(button, before);
    }
    await page.getByRole('button', { name: view === 'full' ? '跳到最新' : '回到最新', exact: true }).click();
    await expect(logs).toContainText('MOCK 卡片 99');
    expect(state.unexpected).toEqual([]); expect(state.errors).toEqual([]);
  });
  test(`MOCK ${width} ${view} overflowing bottom: drawer keeps its anchor after poll; manual bottom resumes`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const state = await mockBuild(page, 18); await page.goto('/');
    if (view === 'full') await navigateFeature(page, /^日志/);
    const logs = page.getByLabel(view === 'full' ? '完整运行日志' : '最近运行日志', { exact: true });
    await expect(logs.locator('.log-row')).toHaveCount(18); await logs.scrollIntoViewIfNeeded();
    await expect.poll(() => logs.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
    const button = logs.locator('.log-details-toggle').last(), before = await position(button);
    const point = { x: before.x + before.width / 2, y: before.y + before.height / 2 };
    await page.mouse.click(point.x, point.y); await expect(button).toHaveAttribute('aria-expanded', 'true'); await unchanged(button, before);
    const reads = state.reads; state.lines.push(record(99)); if (view === 'recent') state.lines = state.lines.slice(1);
    await expect.poll(() => state.reads).toBeGreaterThan(reads); await unchanged(button, before);
    await page.keyboard.press('Escape'); await expect(button).toHaveAttribute('aria-expanded', 'false'); await unchanged(button, before);
    // Genuine manual up/down movement, not an explicit latest button, restores following.
    await logs.evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); });
    await logs.evaluate(el => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')); });
    await expect(logs).toContainText('MOCK 卡片 99');
    await expect.poll(() => logs.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
    expect(state.unexpected).toEqual([]); expect(state.errors).toEqual([]);
  });
}

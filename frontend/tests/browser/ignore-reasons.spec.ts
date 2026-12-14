import { navigateFeature } from './feature-navigation';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import type { IgnoreItem } from '../../src/lib/types';

// All pages, assets and APIs are fulfilled locally. No server or production/QQ/model call.
const dist = resolve(fileURLToPath(new URL('../../dist/', import.meta.url)));
const durations = ['5分钟', '10分钟', '30分钟', '1小时', '3小时', '6小时', '12小时', '24小时', '永久'];
const legacy: IgnoreItem = { qq: '990002', nickname: 'MOCK 旧记录', avatar: '', sessionKey: 'g:990001', sessionName: 'MOCK 花园群', remainText: '10分钟', untilText: 'MOCK 时间', times: 2 };
const xss = '<img src=x onerror="window.MOCK_XSS=true">' + 'VeryLongReasonWithoutSpaces'.repeat(12);
async function mockBuild(page: Page, options: { restricted?: boolean; sessionFailure?: boolean } = {}) {
  const state = { ignores: [legacy, { ...legacy, qq: '990003', nickname: 'MOCK 控制台成员', times: 0, reason: 'MOCK 临时降噪，稍后恢复互动。', actorKind: 'panel' }, { ...legacy, qq: '990004', nickname: 'MOCK AI成员', reason: xss, actorKind: 'bot' }] as IgnoreItem[], writes: [] as Record<string, unknown>[], reads: 0, failures: 0, postGate: undefined as Promise<void> | undefined, unexpected: [] as string[], errors: [] as string[], sessionFailure: !!options.sessionFailure, shared: true, sessionReads: 0 };
  page.on('pageerror', error => state.errors.push(error.message));
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    const send = (json: unknown, status = 200) => route.fulfill({ json, status });
    if (url.origin !== 'http://127.0.0.1:3210') { state.unexpected.push(req.url()); return route.abort('blockedbyclient'); }
    if (url.pathname.startsWith('/api/')) {
      if (req.method() === 'GET') {
        if (url.pathname === '/api/auth/session') return send({ authenticated: true, csrfToken: 'MOCK', username: 'MOCK' });
        if (url.pathname === '/api/config') return send({ bot: { globalAutoReply: true } });
        if (url.pathname === '/api/groups') return send({ groups: [] });
        if (url.pathname === '/api/friends') return send({ friends: [] });
        if (url.pathname === '/api/logs') return send({ lines: [], file: 'MOCK/empty.log', fileSize: 0, nextOffset: 0 });
        if (url.pathname === '/api/overview') return send({ status: { onebotConnected: true, selfId: 'MOCK', reconnects: 0, lastError: '' }, stats: { messages: 3, sessions: 3 }, usage: { totalPrompt: 0, totalCompletion: 0 }, favorCount: 0, uptimeSec: 1, masterStatus: { mode: 'none' } });
        if (url.pathname === '/api/ignores') { state.reads++; return send({ ignores: state.ignores, ...(options.restricted ? { durationOptions: ['10分钟', '永久', '非法时长'] } : {}) }); }
        if (url.pathname === '/api/sessions') { state.sessionReads++; return state.sessionFailure ? send({ error: 'MOCK 群列表失败' }, 503) : send({ sessions: [{ key: 'g:990001', name: 'MOCK 花园群（共享）', targetId: '990001', type: 'group', memoryShared: state.shared }, { key: 'g:990009', name: 'MOCK 独立群', targetId: '990009', type: 'group', memoryShared: false }, { key: 'p:990008', name: 'MOCK 私聊不能选', targetId: '990008', type: 'private', memoryShared: true }], counts: {} }); }
      }
      if (req.method() === 'POST' && url.pathname === '/api/ignores') {
        expect(req.headers()['x-csrf-token']).toBe('MOCK');
        const body = req.postDataJSON(); state.writes.push(body); await state.postGate;
        if (state.failures > 0) { state.failures--; return send({ error: 'MOCK 添加被拒绝，请重试' }, 400); }
        if (body.action === 'add') { if (body.expectedStateKey !== (body.sessionKey === 'g:990001' && state.shared ? 'shared' : body.sessionKey)) return send({ error: 'MOCK 作用域已变化，请重新确认' }, 409); state.ignores = [{ ...legacy, qq: body.qq, nickname: 'MOCK 新增成员', times: 0, sessionKey: body.expectedStateKey, sessionName: body.expectedStateKey === 'shared' ? '共享作用域（不是单一群）' : 'MOCK 独立群', scopeSessionKeys: [body.sessionKey], scopeWarning: body.expectedStateKey === 'shared' ? 'MOCK 可能影响所有开启记忆互通的会话，不仅限于当前选择的群' : '', reason: body.reason, actorKind: 'panel', remainText: body.duration }, ...state.ignores]; return send({ ok: true, sessionKey: body.sessionKey, stateKey: body.expectedStateKey, scopeWarning: body.expectedStateKey === 'shared' ? 'MOCK 可能影响所有开启记忆互通的会话，不仅限于当前选择的群' : '' }); }
        if (body.action === 'release') { state.ignores = state.ignores.filter(item => item.qq !== body.qq || (body.stateKey === 'shared' ? item.sessionKey !== 'shared' : item.sessionKey !== body.sessionKey)); return send({ ok: true }); }
      }
      state.unexpected.push(`${req.method()} ${url.pathname}`); return send({ error: 'UNMOCKED BLOCKED' }, 501);
    }
    if (req.method() !== 'GET') { state.unexpected.push(req.method()); return route.abort(); }
    const path = resolve(dist, url.pathname === '/' ? 'index.html' : `.${url.pathname}`);
    if (!path.startsWith(`${dist}/`)) { state.unexpected.push(path); return route.abort(); }
    try { return route.fulfill({ body: await readFile(path), contentType: ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' } as Record<string, string>)[extname(path)] ?? 'application/octet-stream' }); }
    catch { state.unexpected.push(path); return route.abort(); }
  });
  await page.goto('/');
  await navigateFeature(page, /^不理名单/);
  await expect(page.locator('.ignore-row')).toHaveCount(3);
  return state;
}
async function openAdd(page: Page) {
  await page.getByRole('button', { name: '添加不理', exact: true }).click();
  const modal = page.getByRole('dialog', { name: '添加不理', exact: true });
  await expect(modal.getByLabel('群聊（必选）').locator('option')).toHaveCount(3);
  return modal;
}
async function fillAdd(page: Page) {
  const modal = await openAdd(page);
  await modal.getByLabel('群聊（必选）').selectOption('g:990001');
  await modal.getByLabel('成员 QQ（必填）').fill('990006');
  await modal.getByLabel('不理时长（必选）').selectOption('10分钟');
  await modal.getByLabel('不理理由（必填）').fill('MOCK 请暂停刷屏，稍后恢复');
  return modal;
}
async function contained(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  for (const selector of ['.ignores-panel', '.ui-modal']) {
    for (const box of await page.locator(selector).all()) {
      const rect = await box.boundingBox(); if (rect) { expect(rect.x).toBeGreaterThanOrEqual(0); expect(rect.x + rect.width).toBeLessThanOrEqual(page.viewportSize()!.width + 1); }
    }
  }
}
function clean(state: Awaited<ReturnType<typeof mockBuild>>) { expect(state.unexpected).toEqual([]); expect(state.errors).toEqual([]); }

test('MOCK add requires each field and numeric bounded QQ / reason; whitelist and shared hint are exact', async ({ page }) => {
  const state = await mockBuild(page);
  const modal = await openAdd(page), submit = modal.getByRole('button', { name: '确认添加' });
  await submit.click(); await expect(modal.getByRole('alert')).toContainText('有效群聊');
  await modal.getByLabel('群聊（必选）').selectOption('g:990001');
  await expect(modal.getByRole('status')).toHaveText('此群已启用记忆互通：该操作可能影响所有开启记忆互通的会话，不仅限于当前选择的群，请确认影响范围。');
  await submit.click(); await expect(modal.getByRole('alert')).toContainText('纯数字 QQ');
  await modal.getByLabel('成员 QQ（必填）').fill('12abc'); await submit.click(); await expect(modal.getByRole('alert')).toContainText('纯数字 QQ');
  await modal.getByLabel('成员 QQ（必填）').fill('123'); await submit.click(); await expect(modal.getByRole('alert')).toContainText('4–12 位');
  await modal.getByLabel('成员 QQ（必填）').fill('1234567890123'); await expect(modal.getByLabel('成员 QQ（必填）')).toHaveValue('123456789012');
  await modal.getByLabel('成员 QQ（必填）').fill('990006'); await submit.click(); await expect(modal.getByRole('alert')).toContainText('请选择不理时长');
  await expect(modal.getByLabel('不理时长（必选）').locator('option')).toHaveText(['请选择时长', ...durations]);
  await modal.getByLabel('不理时长（必选）').selectOption('永久'); await submit.click(); await expect(modal.getByRole('alert')).toContainText('最多 120 字');
  await modal.getByLabel('不理理由（必填）').fill('   '); await submit.click(); await expect(modal.getByRole('alert')).toContainText('最多 120 字');
  const reason = modal.getByLabel('不理理由（必填）'); await reason.fill('长'.repeat(121)); await expect(reason).toHaveValue('长'.repeat(120));
  await expect(modal.getByLabel('成员 QQ（必填）')).toHaveAttribute('maxlength', '12');
  await modal.getByLabel('群聊（必选）').selectOption('g:990009'); await expect(modal.getByRole('status')).toContainText('此群使用独立记忆');
  expect(state.writes).toEqual([]); clean(state);
});

test('MOCK failure preserves all values, pending blocks duplicates and closing; success posts exact payload and refreshes', async ({ page }) => {
  const state = await mockBuild(page); state.failures = 1;
  const modal = await fillAdd(page), submit = modal.getByRole('button', { name: '确认添加' });
  let finish!: () => void; state.postGate = new Promise<void>(resolve => { finish = resolve; });
  await submit.click(); await expect.poll(() => state.writes.length).toBe(1); await expect(submit).toBeDisabled();
  await expect(modal.getByLabel('不理理由（必填）')).toBeDisabled();
  await page.keyboard.press('Escape'); await expect(modal).toBeVisible();
  await modal.locator('form').evaluate(form => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  expect(state.writes).toHaveLength(1); finish();
  await expect(modal.getByRole('alert')).toContainText('MOCK 添加被拒绝');
  await expect(modal.getByLabel('群聊（必选）')).toHaveValue('g:990001');
  await expect(modal.getByLabel('成员 QQ（必填）')).toHaveValue('990006');
  await expect(modal.getByLabel('不理时长（必选）')).toHaveValue('10分钟');
  await expect(modal.getByLabel('不理理由（必填）')).toHaveValue('MOCK 请暂停刷屏，稍后恢复');
  const reads = state.reads;
  await expect(submit).toBeEnabled(); await submit.click(); await expect(modal).not.toBeVisible();
  await expect(page.locator('.ignore-row')).toHaveCount(4); expect(state.reads).toBeGreaterThan(reads);
  await expect(page.locator('.ui-toast.toast-success')).toContainText('所有开启记忆互通的会话，不仅限于当前选择的群');
  await expect(page.locator('.ignore-row').first()).toContainText('共享作用域（不是单一群）');
  expect(state.writes).toEqual(Array.from({ length: 2 }, () => ({ action: 'add', sessionKey: 'g:990001', expectedStateKey: 'shared', qq: '990006', duration: '10分钟', reason: 'MOCK 请暂停刷屏，稍后恢复' })));
  await page.getByRole('button', { name: '查看MOCK 新增成员的详情' }).click(); await expect(page.locator('.ignore-details').first()).toContainText('AI累计不理0次');
  clean(state);
});

test('MOCK reason limit uses Unicode codepoints and submits all 120 astral characters', async ({ page }) => {
  const state = await mockBuild(page), modal = await fillAdd(page), reason = modal.getByLabel('不理理由（必填）');
  const text = '𠀀'.repeat(120); await reason.fill(text + '尾'); await expect(reason).toHaveValue(text); await expect(modal).toContainText('120 / 120 字');
  await modal.getByRole('button', { name: '确认添加' }).click(); await expect(modal).not.toBeVisible(); await expect(page.locator('.ignore-row')).toHaveCount(4);
  expect(state.writes).toEqual([{ action: 'add', sessionKey: 'g:990001', expectedStateKey: 'shared', qq: '990006', duration: '10分钟', reason: text }]); clean(state);
});

test('MOCK changed memory scope rejects stale add, refreshes sessions and requires retry with current expectedStateKey', async ({ page }) => {
  const state = await mockBuild(page), modal = await fillAdd(page), submit = modal.getByRole('button', { name: '确认添加' });
  const reads = state.sessionReads; state.shared = false; await submit.click();
  await expect(modal.getByRole('alert')).toContainText('作用域已变化'); await expect(modal.getByLabel('不理理由（必填）')).toHaveValue('MOCK 请暂停刷屏，稍后恢复');
  await expect(modal.getByRole('status')).toContainText('此群使用独立记忆'); expect(state.sessionReads).toBeGreaterThan(reads); await expect(page.locator('.ignore-row')).toHaveCount(3);
  await expect(submit).toBeEnabled(); await submit.click(); await expect(modal).not.toBeVisible(); await expect(page.locator('.ignore-row')).toHaveCount(4);
  expect(state.writes.map(({ expectedStateKey }) => expectedStateKey)).toEqual(['shared', 'g:990001']); clean(state);
});

test('MOCK independent group add posts its own expectedStateKey', async ({ page }) => {
  const state = await mockBuild(page), modal = await fillAdd(page);
  await modal.getByLabel('群聊（必选）').selectOption('g:990009'); await modal.getByRole('button', { name: '确认添加' }).click();
  await expect(modal).not.toBeVisible(); await expect(page.locator('.ignore-row')).toHaveCount(4);
  expect(state.writes).toEqual([{ action: 'add', sessionKey: 'g:990009', expectedStateKey: 'g:990009', qq: '990006', duration: '10分钟', reason: 'MOCK 请暂停刷屏，稍后恢复' }]); clean(state);
});

test('MOCK legacy fallback, source/reason search and XSS remain literal; release still needs confirmation', async ({ page }) => {
  const state = await mockBuild(page), rows = page.locator('.ignore-row');
  await expect(rows.first().locator('.ignore-context')).toContainText('旧记录未保存来源'); await expect(rows.first().locator('.ignore-reason')).toHaveText('理由：旧记录未保存理由');
  await expect(rows.nth(1)).toContainText('控制台添加'); await expect(rows.nth(2)).toContainText('AI自主添加');
  await expect(rows.nth(2).locator('.ignore-reason')).toHaveText(`理由：${xss}`);
  await expect(page.locator('.ignore-context img, .ignore-context script')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { MOCK_XSS?: boolean }).MOCK_XSS)).toBeUndefined();
  const search = page.getByRole('textbox', { name: '搜索不理名单' });
  for (const query of ['控制台添加', '临时降噪', 'AI自主添加', 'VeryLongReasonWithoutSpaces', '旧记录未保存理由', '旧记录未保存来源']) { await search.fill(query); await expect(rows).toHaveCount(1); }
  await search.fill('');
  await rows.first().getByRole('button', { name: '解除MOCK 旧记录的不理' }).click();
  const modal = page.getByRole('dialog', { name: '解除不理' }); expect(state.writes).toEqual([]);
  await modal.getByRole('button', { name: '取消' }).click(); expect(state.writes).toEqual([]);
  await rows.first().getByRole('button', { name: '解除MOCK 旧记录的不理' }).click(); await modal.getByRole('button', { name: '确认解除' }).click();
  await expect(rows).toHaveCount(2); expect(state.writes).toEqual([{ action: 'release', sessionKey: 'g:990001', qq: '990002' }]); clean(state);
});

test('MOCK server duration options only restrict whitelist and session read errors block add safely', async ({ page }) => {
  const state = await mockBuild(page, { restricted: true, sessionFailure: true });
  await page.getByRole('button', { name: '添加不理', exact: true }).click(); const modal = page.getByRole('dialog', { name: '添加不理' });
  await expect(modal.getByRole('alert')).toContainText('MOCK 群列表失败'); await expect(modal.getByRole('button', { name: '确认添加' })).toBeDisabled();
  state.sessionFailure = false; await modal.getByRole('button', { name: '重试', exact: true }).click();
  await expect(modal.getByLabel('群聊（必选）').locator('option')).toHaveCount(3);
  await expect(modal.getByLabel('不理时长（必选）').locator('option')).toHaveText(['请选择时长', '10分钟', '永久']); expect(state.writes).toEqual([]); clean(state);
});

test('MOCK release of legacy group/private buckets never removes same QQ shared bucket', async ({ page }) => {
  const state = await mockBuild(page);
  const shared = { ...legacy, sessionKey: 'shared', sessionName: '共享作用域（不是单一群）', scopeSessionKeys: ['g:990001'] };
  state.ignores = [legacy, shared, { ...legacy, sessionKey: 'p:990002', sessionName: 'MOCK 旧私聊' }];
  await page.getByRole('button', { name: '刷新', exact: true }).click(); await expect(page.locator('.ignore-row')).toHaveCount(3);
  await page.locator('.ignore-row').first().getByRole('button', { name: '解除MOCK 旧记录的不理' }).click();
  await page.getByRole('dialog', { name: '解除不理' }).getByRole('button', { name: '确认解除' }).click();
  await expect(page.locator('.ignore-row')).toHaveCount(2); await expect(page.locator('.ignore-row').first()).toContainText('共享作用域（不是单一群）');
  await page.locator('.ignore-row').last().getByRole('button', { name: '解除MOCK 旧记录的不理' }).click();
  await page.getByRole('dialog', { name: '解除不理' }).getByRole('button', { name: '确认解除' }).click();
  await expect(page.locator('.ignore-row')).toHaveCount(1); await expect(page.locator('.ignore-row')).toContainText('共享作用域（不是单一群）');
  expect(state.writes).toEqual([{ action: 'release', sessionKey: 'g:990001', qq: '990002' }, { action: 'release', sessionKey: 'p:990002', qq: '990002' }]); clean(state);
});

test('MOCK shared release requires an allowlisted memoryShared group, retains failed choice, and blocks orphan records', async ({ page }) => {
  const state = await mockBuild(page);
  state.ignores = [{ ...legacy, sessionKey: 'shared', sessionName: '共享作用域（不是单一群）', scopeWarning: 'MOCK 共享作用域，可能影响同组群聊', scopeSessionKeys: ['g:990001', 'g:990009', 'p:990008'] }];
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(page.locator('.ignore-row')).toHaveCount(1); await expect(page.locator('.ignore-context')).toContainText('MOCK 共享作用域');
  await page.getByRole('button', { name: '解除MOCK 旧记录的不理' }).click();
  const modal = page.getByRole('dialog', { name: '解除不理' }), select = modal.getByLabel('确认共享作用域内的群聊（必选）'), submit = modal.getByRole('button', { name: '确认解除' });
  await expect(select.locator('option')).toHaveText(['请选择对应共享群聊', 'MOCK 花园群（共享） · 990001']); await expect(submit).toBeDisabled();
  await select.selectOption('g:990001'); state.failures = 1; await submit.click();
  await expect(modal.getByRole('alert')).toContainText('MOCK 添加被拒绝'); await expect(select).toHaveValue('g:990001');
  await expect(submit).toBeEnabled(); await submit.click(); await expect(modal).not.toBeVisible(); await expect(page.locator('.ignore-row')).toHaveCount(0);
  expect(state.writes).toEqual(Array.from({ length: 2 }, () => ({ action: 'release', sessionKey: 'g:990001', qq: '990002', stateKey: 'shared' })));
  state.ignores = [{ ...legacy, sessionKey: 'shared', sessionName: '共享作用域（不是单一群）', scopeSessionKeys: [] }];
  await page.getByRole('button', { name: '刷新', exact: true }).click(); await expect(page.locator('.ignore-row')).toHaveCount(1);
  await page.getByRole('button', { name: '解除MOCK 旧记录的不理' }).click(); await expect(modal.getByRole('alert')).toContainText('没有对应的有效群聊'); await expect(submit).toBeDisabled(); expect(state.writes).toHaveLength(2); clean(state);
});

for (const width of [280, 390, 680, 1440]) {
  test(`MOCK ${width}px long reason and shared add modal stay contained`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 1440 ? 1000 : 844 }); const state = await mockBuild(page);
    await contained(page); await page.getByRole('button', { name: '查看MOCK 控制台成员的详情' }).click();
    await expect(page.locator('.ignore-details').nth(1)).toContainText('AI累计不理0次');
    if (width === 1440) await page.screenshot({ path: fileURLToPath(new URL('../artifacts/ignore-reasons-desktop-MOCK.png', import.meta.url)), fullPage: true });
    const modal = await fillAdd(page); await contained(page); await expect(modal.getByRole('status')).toContainText('所有开启记忆互通的会话，不仅限于当前选择的群');
    if (width === 390) await page.screenshot({ path: fileURLToPath(new URL('../artifacts/ignore-add-mobile-MOCK.png', import.meta.url)), fullPage: false });
    clean(state);
  });
}

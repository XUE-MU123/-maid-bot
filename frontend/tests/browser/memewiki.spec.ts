import { navigateFeature } from './feature-navigation';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import type { MemeConfig, MemeEntry, MemeSync } from '../../src/lib/types';

// Built dist only. Every request is intercepted; unknown URLs fail closed. No server/QQ/model.
const dist = resolve(fileURLToPath(new URL('../../dist/', import.meta.url)));
const entry = (title: string): MemeEntry => ({ title, slug: 'MOCK-slug', tags: 'MOCK,测试', aliases: 'MOCK别名', summary: 'MOCK 释义，仅为离线测试数据', usage: 'MOCK 用法', origin: 'MOCK 出处', other: 'MOCK 备注' });
const xss = '<img src=x onerror="window.MOCK_XSS=true">' + 'LONG'.repeat(40);
const idle = (): MemeSync => ({ status: 'idle', startedAt: '', finishedAt: '', added: 0, total: 24, output: [], error: '' });
async function mockBuild(page: Page, available = true) {
  const panelConfig = JSON.parse(await readFile(new URL('../../../config.example.json', import.meta.url), 'utf8'));
  panelConfig.bot.globalAutoReply = true;
  panelConfig.llm.baseUrl = 'https://model.example.test/v1';
  panelConfig.llm.model = 'example-model';
  panelConfig.llm.profiles = [];
  const state = {
    config: { enabled: true, autoPrefetch: true, trollEnabled: false, trollLevel: 50 } as MemeConfig,
    items: Array.from({ length: 24 }, (_, i) => ({ ...entry(`MOCK梗${String(i + 1).padStart(2, '0')}`), ...(i === 0 ? { summary: xss, revision: 'MOCK-revision' } : {}) })),
    writes: [] as { path: string; body: any }[], unexpected: [] as string[], errors: [] as string[], checks: 0, polls: 0, stateReads: 0,
    configFail: false, saveFail: false, deleteFail: false, syncFail: false, versionFail: false, staleConfig: false,
    configGate: undefined as Promise<void> | undefined, saveGate: undefined as Promise<void> | undefined, syncGate: undefined as Promise<void> | undefined, versionGate: undefined as Promise<void> | undefined,
    sync: idle(), pollFinish: false,
  };
  page.on('pageerror', error => state.errors.push(error.message));
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    const send = (json: unknown, status = 200) => route.fulfill({ json, status });
    if (url.origin !== 'http://127.0.0.1:3210') { state.unexpected.push(req.url()); return route.abort('blockedbyclient'); }
    if (path.startsWith('/api/')) {
      if (req.method() === 'GET') {
        if (path === '/api/auth/session') return send({ authenticated: true, csrfToken: 'MOCK', username: 'MOCK' });
        if (path === '/api/config') return send(panelConfig);
        if (path === '/api/groups') return send({ groups: [] });
        if (path === '/api/friends') return send({ friends: [] });
        if (path === '/api/logs') return send({ lines: [], file: 'MOCK/empty.log', fileSize: 0, nextOffset: 0 });
        if (path === '/api/overview') return send({ status: { onebotConnected: true, selfId: 'MOCK', reconnects: 0, lastError: '' }, stats: { messages: 3, sessions: 3 }, usage: { totalPrompt: 0, totalCompletion: 0 }, favorCount: 0, uptimeSec: 1, masterStatus: { mode: 'none' } });
        if (path === '/api/memewiki/state') { state.stateReads++; return send({ ok: true, available, config: state.staleConfig ? { ...state.config, enabled: true, trollLevel: 0 } : state.config, total: state.items.length, builtAt: 'MOCK 2026-11-09', upstreamVersion: '0.1.20', sync: state.sync }); }
        if (path === '/api/memewiki/list') { const q = url.searchParams.get('q') || '', offset = Number(url.searchParams.get('offset')), limit = Number(url.searchParams.get('limit')); const items = state.items.filter(item => Object.values(item).some(value => String(value).includes(q))); return send({ ok: true, total: items.length, items: items.slice(offset, offset + limit) }); }
        if (path === '/api/memewiki/get') return send({ ok: true, item: state.items.find(item => item.title === url.searchParams.get('title')) });
        if (path === '/api/memewiki/sync') { state.polls++; if (state.pollFinish) { state.sync = { ...state.sync, status: state.syncFail ? 'error' : 'done', finishedAt: 'MOCK finish', added: state.syncFail ? 0 : 1, total: 25, error: state.syncFail ? 'MOCK 同步失败，公开站点超时' : '', output: ['MOCK 公开 GET 进度', state.syncFail ? 'MOCK ERROR' : 'MOCK DONE'] }; if (!state.syncFail && !state.items.some(item => item.title === 'MOCK同步新增')) state.items.push(entry('MOCK同步新增')); } return send({ ok: true, sync: state.sync }); }
      }
      if (req.method() === 'POST' && path.startsWith('/api/memewiki/')) {
        expect(req.headers()['x-csrf-token']).toBe('MOCK');
        const body = req.postDataJSON(); state.writes.push({ path, body });
        if (path.endsWith('/config')) { await state.configGate; if (state.configFail) return send({ error: 'MOCK 配置保存失败' }, 503); state.config = body; return send({ ok: true, config: state.config }); }
        if (path.endsWith('/save')) {
          await state.saveGate;
          if (state.saveFail) return send({ error: 'MOCK 网络失败' }, 503);
          if (state.items.some(item => item.title === body.title && item.title !== body.oldTitle)) return send({ error: 'MOCK 标题已存在' }, 409);
          const item = Object.fromEntries(['title', 'slug', 'tags', 'aliases', 'summary', 'usage', 'origin', 'other'].map(key => [key, body[key]])) as unknown as MemeEntry;
          state.items = state.items.filter(item => item.title !== body.oldTitle); state.items.push(item); return send({ ok: true, item });
        }
        if (path.endsWith('/delete')) { if (state.deleteFail) return send({ error: 'MOCK 删除失败' }, 503); state.items = state.items.filter(item => item.title !== body.title); return send({ ok: true }); }
        if (path.endsWith('/sync')) { await state.syncGate; state.sync = { ...idle(), status: 'running', startedAt: 'MOCK start', output: ['MOCK 公开 GET 进度'] }; return send({ ok: true, sync: state.sync }); }
        if (path.endsWith('/check-update')) { state.checks++; await state.versionGate; return state.versionFail ? send({ error: 'MOCK 版本读取失败' }, 503) : send({ ok: true, current: '0.1.20', latest: '0.1.21', hasUpdate: true, repository: 'https://github.com/thawline/dsh-memewiki' }); }
      }
      state.unexpected.push(`${req.method()} ${path}`); return send({ error: 'UNMOCKED BLOCKED' }, 501);
    }
    if (req.method() !== 'GET') { state.unexpected.push(req.method()); return route.abort(); }
    const file = resolve(dist, path === '/' ? 'index.html' : `.${path}`);
    if (!file.startsWith(`${dist}/`)) { state.unexpected.push(file); return route.abort(); }
    try { return route.fulfill({ body: await readFile(file), contentType: ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' } as Record<string, string>)[extname(file)] ?? 'application/octet-stream' }); }
    catch { state.unexpected.push(file); return route.abort(); }
  });
  await page.goto('/');
  await navigateFeature(page, /^梗百科/);
  await expect(page.getByRole('switch', { name: '启用梗百科', exact: true })).toBeVisible();
  if (available) await expect(page.locator('.meme-list li')).toHaveCount(20);
  return state;
}
function clean(state: Awaited<ReturnType<typeof mockBuild>>) { expect(state.unexpected).toEqual([]); expect(state.errors).toEqual([]); expect(state.writes.some(item => /feedback|upload|credential|review/.test(item.path))).toBe(false); }
async function openEdit(page: Page) { await page.getByRole('button', { name: '查看词条 MOCK梗01', exact: true }).click(); await page.getByRole('button', { name: '编辑词条', exact: true }).click(); return page.getByRole('dialog', { name: '编辑本地词条', exact: true }); }
async function contained(page: Page) { expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true); for (const box of await page.locator('.memewiki-page .ui-card, .meme-modal').all()) { const rect = await box.boundingBox(); if (rect) { expect(rect.x).toBeGreaterThanOrEqual(0); expect(rect.x + rect.width).toBeLessThanOrEqual(page.viewportSize()!.width + 1); } } }

test('MOCK config draft, independent gates and keyboard slider survive refresh / failure; synchronous submit lock', async ({ page }) => {
  const state = await mockBuild(page);
  await expect(page.getByRole('switch', { name: '启用梗百科', exact: true })).toBeChecked();
  await page.locator('.meme-config .toggle-label').filter({ hasText: '启用梗百科' }).click();
  await page.locator('.meme-config .toggle-label').filter({ hasText: '自动思考梗（预查）' }).click();
  await page.locator('.meme-config .toggle-label').filter({ hasText: '手动接管玩梗尺度' }).click();
  const slider = page.getByRole('slider', { name: /串子程度/ }); await slider.focus(); await slider.press('ArrowRight'); await expect(slider).toHaveValue('55');
  await page.getByRole('button', { name: '刷新词库', exact: true }).click(); await expect(slider).toHaveValue('55');
  await navigateFeature(page, /^总览/);
  await navigateFeature(page, /^梗百科/);
  await expect(slider).toHaveValue('55');
  state.configFail = true; await page.getByRole('button', { name: '保存行为设置' }).click(); await expect(page.locator('.memewiki-page .error-notice')).toContainText('草稿已保留'); await expect(slider).toHaveValue('55');
  state.configFail = false; let finish!: () => void; state.configGate = new Promise(resolve => { finish = resolve; });
  const save = page.getByRole('button', { name: '保存行为设置' }); await save.click(); await expect(save).toBeDisabled(); await expect(slider).toBeDisabled();
  await save.evaluate(button => { button.dispatchEvent(new MouseEvent('click', { bubbles: true })); }); expect(state.writes.filter(item => item.path.endsWith('/config'))).toHaveLength(2); finish();
  await expect(save).toBeDisabled(); await expect(slider).toBeEnabled(); state.staleConfig = true;
  await page.getByRole('button', { name: '刷新词库', exact: true }).click(); await expect(slider).toHaveValue('55'); await expect(page.getByRole('switch', { name: '启用梗百科', exact: true })).not.toBeChecked();
  await expect(page.getByRole('button', { name: '新建词条' })).toBeEnabled();
  expect(state.writes[1].body).toEqual({ enabled: false, autoPrefetch: false, trollEnabled: true, trollLevel: 55 }); expect(state.checks).toBe(0); expect(state.polls).toBe(0); clean(state);
});

test('MOCK existing settings draft remains mounted when visiting new page', async ({ page }) => {
  const state = await mockBuild(page);
  const nav = page.getByRole('navigation', { name: '主导航' }); await nav.getByRole('button', { name: /^设置/ }).click();
  await page.getByRole('textbox', { name: '模型名称', exact: true }).fill('MOCK设置未保存草稿');
  await nav.getByRole('button', { name: /^梗百科/ }).click(); await page.getByRole('button', { name: '刷新词库', exact: true }).click();
  await nav.getByRole('button', { name: /^设置/ }).click(); await expect(page.getByRole('textbox', { name: '模型名称', exact: true })).toHaveValue('MOCK设置未保存草稿');
  expect(state.writes).toEqual([]); clean(state);
});

test('MOCK validation, all-field CRUD, rename collision / network errors preserve drafts and protect pending actions', async ({ page }) => {
  const state = await mockBuild(page); await page.getByRole('button', { name: '新建词条' }).click();
  let modal = page.getByRole('dialog', { name: '新建本地词条' }); await modal.getByRole('button', { name: '保存本地词条' }).click(); await expect(modal.getByRole('alert')).toContainText('标题'); expect(state.writes).toEqual([]);
  await modal.getByLabel('标题（必填）').fill('MOCK本地新增'); await modal.getByLabel('释义', { exact: true }).fill('MOCK完整草稿');
  await modal.getByRole('button', { name: '取消', exact: true }).click(); const discard = page.getByRole('dialog', { name: '放弃未保存的词条？' }); await expect(discard).toBeVisible(); await discard.getByRole('button', { name: '继续编辑' }).click(); await expect(modal.getByLabel('释义', { exact: true })).toHaveValue('MOCK完整草稿');
  state.saveFail = true; await modal.getByRole('button', { name: '保存本地词条' }).click(); await expect(modal.getByRole('alert')).toContainText('MOCK 网络失败'); await expect(modal.getByLabel('标题（必填）')).toHaveValue('MOCK本地新增');
  state.saveFail = false; let finish!: () => void; state.saveGate = new Promise(resolve => { finish = resolve; }); await modal.getByRole('button', { name: '保存本地词条' }).click(); await expect(modal.getByLabel('标题（必填）')).toBeDisabled(); await page.keyboard.press('Escape'); await expect(modal).toBeVisible();
  await modal.locator('form').evaluate(form => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); }); expect(state.writes).toHaveLength(2); finish(); await expect(modal).not.toBeVisible();
  expect(state.writes[1].body).toEqual({ ...entry('MOCK本地新增'), slug: '', tags: '', aliases: '', summary: 'MOCK完整草稿', usage: '', origin: '', other: '' });
  modal = await openEdit(page); await modal.getByLabel('标题（必填）').fill('MOCK梗02'); await modal.getByLabel('用法 / 怎么接').fill('MOCK重名草稿');
  await modal.getByRole('button', { name: '保存本地词条' }).click(); await expect(modal.getByRole('alert')).toContainText('标题已存在'); await expect(modal.getByLabel('用法 / 怎么接')).toHaveValue('MOCK重名草稿');
  await modal.getByLabel('标题（必填）').fill('MOCK改名成功'); await modal.getByRole('button', { name: '保存本地词条' }).click(); await expect(modal).not.toBeVisible(); expect(state.writes.at(-1)!.body.oldTitle).toBe('MOCK梗01');
  const search = page.getByRole('searchbox', { name: '搜索梗词条' }); await search.fill('MOCK改名成功'); await expect(page.locator('.meme-list li')).toHaveCount(1); await page.getByRole('button', { name: '查看词条 MOCK改名成功' }).click(); await page.getByRole('button', { name: '删除词条', exact: true }).click();
  const deletion = page.getByRole('dialog', { name: '删除本地词条', exact: true }); const before = state.writes.length; await deletion.getByRole('button', { name: '取消', exact: true }).click(); expect(state.writes).toHaveLength(before);
  await page.getByRole('button', { name: '删除词条', exact: true }).click(); state.deleteFail = true; await deletion.getByRole('button', { name: '确认删除' }).click(); await expect(deletion.getByRole('alert')).toContainText('删除失败'); state.deleteFail = false;
  await deletion.getByRole('button', { name: '确认删除' }).click(); await expect(deletion).not.toBeVisible(); await expect(page.locator('.meme-list li')).toHaveCount(0); clean(state);
});

test('MOCK literal XSS text, server pagination/search and explicit-only version check', async ({ page }) => {
  const state = await mockBuild(page); expect(state.checks).toBe(0); expect(state.polls).toBe(0);
  await expect(page.locator('.meme-excerpt').first()).toHaveText(xss); await expect(page.locator('.meme-list img, .meme-list script')).toHaveCount(0);
  await page.getByRole('button', { name: '查看词条 MOCK梗01', exact: true }).click(); await expect(page.locator('.meme-details')).toContainText(xss); await expect(page.locator('.meme-details img')).toHaveCount(0); await page.keyboard.press('Escape');
  expect(await page.evaluate(() => (window as unknown as { MOCK_XSS?: boolean }).MOCK_XSS)).toBeUndefined();
  await page.getByRole('button', { name: '下一页', exact: true }).click(); await expect(page.locator('.meme-list li')).toHaveCount(4); await expect(page.locator('.meme-pagination')).toContainText('第 2 / 2 页');
  await page.getByRole('searchbox', { name: '搜索梗词条' }).fill('MOCK梗24'); await expect(page.locator('.meme-list li')).toHaveCount(1); await expect(page.locator('.meme-pagination')).toContainText('第 1 / 1 页');
  state.versionFail = true; await page.getByRole('button', { name: '检查上游更新' }).click(); await expect(page.locator('.memewiki-page .error-notice')).toContainText('版本读取失败');
  state.versionFail = false; await page.getByRole('button', { name: '检查上游更新' }).click(); await expect(page.locator('.meme-version')).toContainText('发现新版本 0.1.21'); expect(state.checks).toBe(2); clean(state);
});

test('MOCK sync polls only running, completion refreshes total/list; failure remains visible', async ({ page }) => {
  const state = await mockBuild(page); expect(state.polls).toBe(0);
  await page.getByRole('button', { name: '下载同步新词条' }).click(); await expect(page.getByText('同步进行中', { exact: true })).toBeVisible(); await expect(page.getByRole('button', { name: '下载同步新词条' })).toBeDisabled();
  state.pollFinish = true; await expect(page.getByText('同步完成', { exact: true })).toBeVisible(); await expect(page.getByText('25 条本地词条', { exact: true })).toBeVisible(); await expect(page.getByLabel('同步输出')).toContainText('MOCK DONE');
  const polls = state.polls; await page.clock.install(); await page.clock.fastForward(6000); expect(state.polls).toBe(polls);
  state.syncFail = true; await page.getByRole('button', { name: '下载同步新词条' }).click(); await expect(page.getByText('同步进行中', { exact: true })).toBeVisible(); await page.clock.fastForward(1800); await expect(page.getByText('同步失败', { exact: true })).toBeVisible(); await expect(page.locator('.meme-sync .error-notice')).toContainText('公开站点超时');
  await page.getByRole('button', { name: '刷新词库', exact: true }).click(); await expect(page.locator('.meme-sync .error-notice')).toContainText('公开站点超时'); clean(state);
});

test('MOCK sync and version buttons synchronously reject duplicate pending clicks', async ({ page }) => {
  const state = await mockBuild(page); let finishSync!: () => void, finishVersion!: () => void;
  state.syncGate = new Promise(resolve => { finishSync = resolve; }); state.versionGate = new Promise(resolve => { finishVersion = resolve; });
  const syncButton = page.getByRole('button', { name: '下载同步新词条' }), versionButton = page.getByRole('button', { name: '检查上游更新' });
  await syncButton.click(); await expect(syncButton).toBeDisabled(); await syncButton.evaluate(button => { button.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await versionButton.click(); await expect(versionButton).toBeDisabled(); await versionButton.evaluate(button => { button.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  expect(state.writes.filter(item => item.path.endsWith('/sync'))).toHaveLength(1); expect(state.checks).toBe(1); finishSync(); finishVersion();
  await expect(page.getByText('同步进行中', { exact: true })).toBeVisible(); await expect(page.locator('.meme-version')).toContainText('发现新版本'); clean(state);
});

test('MOCK delete forwards revision guard and requires explicit confirmation', async ({ page }) => {
  const state = await mockBuild(page); await page.getByRole('button', { name: '查看词条 MOCK梗01', exact: true }).click(); await page.getByRole('button', { name: '删除词条', exact: true }).click();
  expect(state.writes).toEqual([]); await page.getByRole('dialog', { name: '删除本地词条', exact: true }).getByRole('button', { name: '确认删除' }).click();
  await expect(page.getByRole('dialog', { name: '删除本地词条', exact: true })).not.toBeVisible(); expect(state.writes[0].body).toEqual({ title: 'MOCK梗01', revision: 'MOCK-revision' }); clean(state);
});

test('MOCK missing DB is explicit error, not a fake green empty library', async ({ page }) => {
  const state = await mockBuild(page, false); await expect(page.getByRole('alert')).toContainText('词库缺失或不可用'); await expect(page.getByRole('button', { name: '新建词条' })).toBeDisabled(); await expect(page.getByText('词库不可用', { exact: true })).toBeVisible(); await expect(page.locator('.meme-list')).toHaveCount(0); clean(state);
});

for (const width of [1440, 390, 280]) {
  test(`MOCK ${width}px responsive light/dark and editor screenshots`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 1440 ? 1000 : 844 }); const state = await mockBuild(page); await contained(page);
    await page.screenshot({ path: fileURLToPath(new URL(`../artifacts/memewiki-${width}-light-MOCK.png`, import.meta.url)), fullPage: false });
    await page.getByRole('button', { name: '切换主题', exact: true }).click(); await contained(page);
    await page.screenshot({ path: fileURLToPath(new URL(`../artifacts/memewiki-${width}-dark-MOCK.png`, import.meta.url)), fullPage: false });
    if (width !== 280) { await page.getByRole('heading', { name: '手动下载同步', exact: true }).scrollIntoViewIfNeeded(); await page.screenshot({ path: fileURLToPath(new URL(`../artifacts/memewiki-sync-about-${width}-MOCK.png`, import.meta.url)), fullPage: false }); }
    const modal = await openEdit(page); await contained(page); await expect(modal.getByLabel('释义', { exact: true })).toHaveValue(xss);
    if (width === 390) await page.screenshot({ path: fileURLToPath(new URL('../artifacts/memewiki-editor-390-MOCK.png', import.meta.url)), fullPage: false });
    clean(state);
  });
}

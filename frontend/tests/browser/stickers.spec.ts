import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';
import { expect, test, type Page, type Request } from '@playwright/test';
import { DEFAULT_STICKER_CONFIG, stickerReportPreview, type StickerItem, type StickerState } from '../../src/lib/stickers';

// Fully intercepted local mock build. No server, upstream calls, deployment or QQ.
const origin = 'http://127.0.0.1:3210', dist = resolve(fileURLToPath(new URL('../../dist/', import.meta.url)));
const id = (n: number) => n.toString(16).padStart(64, '0');
const canvas = createCanvas(96, 72); canvas.getContext('2d').fillRect(0, 0, 96, 72); const png = canvas.toBuffer('image/png');
const fixture = (n: number): StickerItem => ({ id: id(n), summary: n === 1 ? '<img src=x onerror="window.STICKER_XSS=true">猫' : '猫' + n, description: '<script>window.STICKER_XSS=true</script>仅纯文字', emotions: ['开心', '调侃'], enabled: true, category: 'meme', fileName: `sticker-${n}.png`, createdAt: 1, updatedAt: 1, revision: 1, thumbnailUrl: `/api/stickers/${id(n)}/thumbnail`, imageUrl: `/api/stickers/${id(n)}/image` });
async function mock(page: Page, count = 43) {
  const mainConfig = JSON.parse(await readFile(new URL('../../../config.example.json', import.meta.url), 'utf8'));
  mainConfig.bot.globalAutoReply = true;
  mainConfig.llm.baseUrl = 'https://model.example.test/v1';
  mainConfig.llm.model = 'example-model'; mainConfig.llm.profiles = [];
  const state = { items: Array.from({ length: count }, (_, n) => fixture(n + 1)), user: [id(99)], lists: [] as string[], galleryLists: 0, thumbs: [] as string[], originals: [] as string[], updates: [] as any[], imports: [] as any[], configs: [] as any[], unexpected: [] as string[], errors: [] as string[], emotions: ['开心', '难过', '愤怒', '惊讶', '无语', '害羞', '安慰', '调侃', '其他'], emotionAdds: [] as string[], holdLists: false, heldLists: [] as (() => void)[], reorder: false, config: { ...DEFAULT_STICKER_CONFIG } as StickerState['config'], unauthorized: '', unauthorizedBody: '', holdConfig: false, heldConfig: undefined as (() => void) | undefined, holdThumbs: false, held: [] as (() => void)[], active: new Set<Request>(), peak: 0, importActive: 0, importPeak: 0 };
  page.on('pageerror', error => state.errors.push(error.message));
  page.on('requestfinished', request => state.active.delete(request)); page.on('requestfailed', request => state.active.delete(request));
  await page.addInitScript(() => {
    const blobs = { made: [] as string[], revoked: [] as string[] }; (window as any).STICKER_BLOBS = blobs;
    const make = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = blob => { const url = make(blob); blobs.made.push(url); return url; };
    URL.revokeObjectURL = url => { blobs.revoked.push(url); revoke(url); };
  });
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    const send = (json: unknown, status = 200) => route.fulfill({ json, status });
    if (url.origin !== origin) { state.unexpected.push(request.url()); return route.abort(); }
    if (path === state.unauthorized) return route.fulfill({ status: 401, contentType: 'text/html', body: state.unauthorizedBody });
    if (path.startsWith('/api/')) {
      if (path === '/api/auth/session') return send({ authenticated: true, csrfToken: 'MOCK', username: 'MOCK' });
      if (path === '/api/auth/logout') return send({ authenticated: false });
      if (path === '/api/overview') return send({ status: { onebotConnected: true, selfId: 'MOCK' }, stats: { messages: 0, sessions: 0 }, usage: { totalPrompt: 0, totalCompletion: 0 }, favorCount: 0, uptimeSec: 1 });
      if (path === '/api/config' && request.method() === 'GET') return send(mainConfig);
      if (path === '/api/groups') return send({ groups: [] });
      if (path === '/api/friends') return send({ friends: [] });
      if (path === '/api/logs') return send({ lines: [], file: 'MOCK', fileSize: 0, nextOffset: 0 });
      if (path === '/api/stickers/state') return send({ ok: true, config: state.config, emotions: state.emotions });
      if (request.method() === 'POST') expect(request.headers()['x-csrf-token']).toBe('MOCK');
      if (path === '/api/stickers/emotions') { const { name } = request.postDataJSON(); state.emotionAdds.push(name); const added = !state.emotions.includes(name); if (added) state.emotions.push(name); return send({ ok: true, emotions: state.emotions, added }); }
      if (path === '/api/stickers/config') { const config = request.postDataJSON(); state.configs.push(config); if (state.holdConfig) await new Promise<void>(done => { state.heldConfig = done; }); state.config = config; return send({ ok: true, config }); }
      if (path === '/api/stickers/update') {
        const update = request.postDataJSON(); state.updates.push(update);
        for (const key of update.ids) {
          const hash = key === 'legacy-gallery-id' ? id(99) : key;
          if (update.category === 'user') { state.items = state.items.filter(item => item.id !== hash); if (!state.user.includes(hash)) state.user.push(hash); }
          else if (update.category === 'meme') { state.user = state.user.filter(value => value !== hash); if (!state.items.some(item => item.id === hash)) state.items.unshift(fixture(Number.parseInt(hash, 16))); }
          else state.items = state.items.map(item => {
            if (item.id !== hash) return item;
            const next = { ...item, ...update, summary: (update.summary ?? item.summary).trim() };
            next.description = stickerReportPreview(update.description ?? item.description, next.summary, next.category, next.emotions);
            return next;
          });
        }
        if (state.reorder && !update.category) state.items.sort((a, b) => Number(update.ids.includes(b.id)) - Number(update.ids.includes(a.id)));
        return send({ ok: true, updated: update.ids.length, items: state.items.filter(item => update.ids.includes(item.id)) });
      }
      if (path === '/api/stickers/import') {
        state.importActive++; state.importPeak = Math.max(state.importPeak, state.importActive);
        const body = request.postDataJSON(); state.imports.push(body);
        try {
          if (body.fileName === 'fail.png') return await send({ error: 'MOCK坏文件' }, 400);
          const duplicate = body.fileName === 'duplicate.png';
          const item = fixture(100 + state.imports.length); if (!duplicate) state.items.push(item);
          return await send({ ok: true, item, duplicate, ...(body.analyze ? { analyzed: false, warning: '图片已安全导入，但识图未成功（MOCK）' } : {}) });
        } finally { state.importActive--; }
      }
      if (path === '/api/stickers') {
        state.lists.push(url.search); if (state.holdLists) await new Promise<void>(done => state.heldLists.push(done)); const emotion = url.searchParams.get('emotion')!, q = url.searchParams.get('q')!, size = Number(url.searchParams.get('pageSize'));
        expect(size).toBe(40);
        const items = state.items.filter(item => (!emotion || item.emotions.includes(emotion)) && (!q || item.summary.includes(q)));
        const number = Math.min(Number(url.searchParams.get('page')), Math.max(1, Math.ceil(items.length / 40)));
        return send({ ok: true, items: items.slice((number - 1) * 40, number * 40), total: items.length, page: number, pageSize: 40 });
      }
      if (path === '/api/vision-gallery') {
        state.galleryLists++; const category = url.searchParams.get('category'); expect(['user', 'generated']).toContain(category);
        const items = category === 'user' ? state.user.map(hash => ({ id: hash === id(99) ? 'legacy-gallery-id' : hash, assetId: hash, summary: '用户猫', description: '普通用户图片', category: 'user', fileName: `gallery-${hash}.png`, imageUrl: hash === id(99) ? null : `/api/vision-gallery/${hash}/image`, thumbnailUrl: hash === id(99) ? null : `/api/vision-gallery/${hash}/thumbnail`, sessionKey: '', lastSeen: 0, describedAt: 0, occurrences: 0 })) : [];
        return send({ ok: true, items, total: items.length, totalRecognized: items.length, page: 1, pageSize: 40, sessions: [] });
      }
      if (/^\/api\/(stickers|vision-gallery)\/[a-f0-9]{64}\/(thumbnail|image)$/.test(path)) {
        const thumb = path.endsWith('/thumbnail');
        (thumb ? state.thumbs : state.originals).push(path);
        if (thumb) { state.active.add(request); state.peak = Math.max(state.peak, state.active.size); }
        if (state.holdThumbs && thumb) await new Promise<void>(done => state.held.push(done));
        try { return await route.fulfill({ contentType: 'image/png', body: png }); } finally { state.active.delete(request); }
      }
      state.unexpected.push(request.method() + ' ' + path); return send({ error: 'unmocked' }, 501);
    }
    const file = resolve(dist, path === '/' ? 'index.html' : '.' + path);
    if (!file.startsWith(dist + '/')) { state.unexpected.push(path); return route.abort(); }
    try { return route.fulfill({ body: await readFile(file), contentType: ({ '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript' } as Record<string, string>)[extname(file)] ?? 'application/octet-stream' }); }
    catch { state.unexpected.push(path); return route.abort(); }
  });
  await page.goto('/'); return state;
}
async function nav(page: Page, label: string) {
  const navigation = page.getByRole('navigation', { name: '主导航' });
  await expect(page.locator('.app-shell')).toBeVisible();
  await expect(page.getByRole('dialog').filter({ has: page.getByRole('navigation', { name: '主导航' }) })).toBeHidden();
  const mobile = await page.locator('.sidebar').isHidden();
  if (mobile) {
    await expect(navigation).toBeHidden();
    await page.getByRole('button', { name: '打开导航' }).click();
  }
  await navigation.getByRole('button', { name: label, exact: true }).click();
  if (mobile) await expect(navigation).toBeHidden();
}
async function enter(page: Page, count = 40) { await nav(page, '表情包'); await expect(page.locator('.sticker-entry')).toHaveCount(count); await expect(page.locator('#sticker-panel-settings button').filter({ hasText: '保存表情包配置' })).toBeEnabled(); }
async function decoded(page: Page, count = 40) { await expect.poll(() => page.locator('.stickers-page .vision-gallery-thumbnail img').evaluateAll(images => images.filter(image => (image as HTMLImageElement).naturalWidth === 96).length)).toBe(count); }
function clean(state: Awaited<ReturnType<typeof mock>>) { expect(state.errors).toEqual([]); expect(state.unexpected).toEqual([]); expect(state.peak).toBeLessThanOrEqual(4); }

test('MOCK tabs default to gallery, retain unsaved settings/import drafts without any writes or cache reset', async ({ page }) => {
  const state = await mock(page, 2); await enter(page, 2); await decoded(page, 2);
  await expect(page.getByRole('tab')).toHaveText(['图库', '发送设置', '批量导入']);
  await expect(page.getByRole('tab', { name: '图库', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('spinbutton', { name: '发送概率（%）', exact: true })).toBeHidden();
  await expect(page.getByLabel('选择本地图片', { exact: true })).toBeHidden();
  const reads = state.lists.length, thumbs = state.thumbs.length;
  await page.getByRole('tab', { name: '图库', exact: true }).press('ArrowRight');
  await expect(page.getByRole('tab', { name: '发送设置', exact: true })).toBeFocused();
  await page.getByRole('spinbutton', { name: '每小时上限', exact: true }).fill('777');
  await page.getByRole('tab', { name: '批量导入', exact: true }).click();
  await page.getByRole('group', { name: '导入情绪（可多选）' }).getByLabel('害羞', { exact: true }).check();
  await page.getByRole('tab', { name: '图库', exact: true }).click(); await decoded(page, 2);
  await page.getByRole('tab', { name: '发送设置', exact: true }).click();
  await expect(page.getByRole('spinbutton', { name: '每小时上限', exact: true })).toHaveValue('777');
  await page.getByRole('tab', { name: '批量导入', exact: true }).click();
  await expect(page.getByRole('group', { name: '导入情绪（可多选）' }).getByLabel('害羞', { exact: true })).toBeChecked();
  expect(state.configs).toEqual([]); expect(state.updates).toEqual([]); expect(state.imports).toEqual([]);
  expect(state.lists.length).toBe(reads); expect(state.thumbs.length).toBe(thumbs); clean(state);
});

test('MOCK editable reports preview labels immediately, preserve typing during refresh, save canonical text and persist mocked reload', async ({ page }) => {
  const state = await mock(page, 2); state.items[0].description = '简述：旧\n分类：用户图片\n情绪标签：难过\n正文\n```\n情绪标签：代码原文\n```';
  await enter(page, 2); await page.getByRole('button', { name: '编辑表情包 sticker-1.png', exact: true }).click();
  const modal = page.getByRole('dialog'), summary = modal.getByLabel('简述', { exact: true }), description = modal.getByLabel('详细描述', { exact: true }), report = modal.getByLabel('报告预览', { exact: true });
  await summary.fill('x'.repeat(301)); await modal.getByRole('button', { name: '保存表情包编辑' }).click(); await expect(modal.getByRole('alert')).toContainText('300'); expect(state.updates).toEqual([]);
  await summary.fill(' 手工简述 '); await description.fill('x'.repeat(16001)); await modal.getByRole('button', { name: '保存表情包编辑' }).click(); await expect(modal.getByRole('alert')).toContainText('16000'); expect(state.updates).toEqual([]);
  await description.fill('详细正文\n```\n情绪标签：代码原文\n```');
  await modal.getByLabel('新增自定义情绪', { exact: true }).fill('期待'); await modal.getByRole('button', { name: '添加情绪', exact: true }).click(); await expect(modal.getByLabel('期待', { exact: true })).toBeChecked(); await modal.getByLabel('期待', { exact: true }).uncheck();
  await expect(summary).toHaveValue(' 手工简述 '); await expect(description).toHaveValue('详细正文\n```\n情绪标签：代码原文\n```');
  await modal.getByLabel('开心', { exact: true }).uncheck(); await modal.getByLabel('安慰', { exact: true }).check();
  await expect(report).toContainText('情绪标签：调侃、安慰'); await expect(report).not.toContainText('情绪标签：难过');
  await page.evaluate(() => window.dispatchEvent(new Event('maid-stickers-changed')));
  await expect(summary).toHaveValue(' 手工简述 '); await expect(description).toHaveValue('详细正文\n```\n情绪标签：代码原文\n```');
  await modal.getByRole('button', { name: '保存表情包编辑' }).click();
  await expect(summary).toHaveValue('手工简述'); await expect(description).toHaveValue('简述：手工简述\n分类：表情包\n情绪标签：调侃、安慰\n详细正文\n```\n情绪标签：代码原文\n```');
  expect(state.updates[0]).toMatchObject({ summary: ' 手工简述 ', description: '详细正文\n```\n情绪标签：代码原文\n```', emotions: ['调侃', '安慰'] });
  await modal.getByRole('button', { name: '保存表情包编辑' }).click(); await expect.poll(() => state.updates.length).toBe(2);
  expect(state.updates[1]).not.toHaveProperty('summary'); expect(state.updates[1]).not.toHaveProperty('description');
  await page.reload(); await enter(page, 2); await expect(page.locator('.sticker-entry').first()).toContainText('手工简述');
  await page.getByRole('button', { name: '编辑表情包 sticker-1.png', exact: true }).click(); await expect(summary).toHaveValue('手工简述'); await expect(modal.getByLabel('安慰', { exact: true })).toBeChecked(); clean(state);
});

test('MOCK independent stable hidden sticker page: 40 immediate cards, four thumb lanes, original independent, cache retained on return, logout revokes', async ({ page }) => {
  const state = await mock(page); expect(state.lists).toEqual([]); state.holdThumbs = true; await enter(page);
  await expect.poll(() => state.thumbs.length).toBe(4); expect(state.originals).toEqual([]);
  await page.getByRole('button', { name: '编辑表情包 sticker-1.png', exact: true }).click();
  await expect(page.getByRole('dialog').getByAltText('表情包原图')).toBeVisible(); expect(state.originals).toHaveLength(1);
  await page.keyboard.press('Escape'); state.holdThumbs = false; state.held.splice(0).forEach(done => done()); await decoded(page);
  const reads = state.lists.length, thumbs = state.thumbs.length;
  await nav(page, '识图图片'); await expect(page.getByRole('tab')).toHaveText(['用户图片', '自产图片']);
  await enter(page); await decoded(page); expect(state.lists).toHaveLength(reads); expect(state.thumbs).toHaveLength(thumbs);
  await page.getByRole('button', { name: '下一页', exact: true }).click(); await expect(page.locator('.sticker-entry')).toHaveCount(3); await decoded(page, 3);
  await page.getByRole('button', { name: '上一页', exact: true }).click(); await decoded(page); expect(state.lists).toHaveLength(2);
  await page.getByRole('button', { name: '退出登录', exact: true }).click(); await expect(page.getByRole('button', { name: '进入控制台' })).toBeVisible();
  expect(await page.evaluate(() => { const b = (window as any).STICKER_BLOBS; return b.made.every((url: string) => b.revoked.includes(url)); })).toBe(true); clean(state);
});

test('MOCK high and zero configuration values save independently, multitag editing/AI permission and emotion filter are exact, XSS stays inert', async ({ page }) => {
  const state = await mock(page, 2); await enter(page, 2); await decoded(page, 2);
  await page.getByRole('tab', { name: '发送设置', exact: true }).click();
  const values = { '发送概率（%）': '99.5', '偷到后原群回发概率（%）': '37.5', '冷却时间（秒）': '1000000000000.5', '每小时上限': '9007199254740991', '避重时间（秒）': '0', '每次回复最多张数': '999999' };
  for (const [label, value] of Object.entries(values)) await page.getByRole('spinbutton', { name: label, exact: true }).fill(value);
  await page.getByRole('checkbox', { name: '主动消息允许表情包', exact: true }).check(); await page.getByRole('button', { name: '保存表情包配置' }).click();
  await expect.poll(() => state.configs.length).toBe(1); expect(state.configs[0]).toEqual({ enabled: true, ordinaryEnabled: true, proactiveEnabled: true, selectionMode: 'search', probability: 99.5, collectReplyProbability: 37.5, cooldownSeconds: 1000000000000.5, hourlyLimit: Number.MAX_SAFE_INTEGER, repeatSeconds: 0, maxPerReply: 999999 });
  for (const label of ['发送概率（%）', '冷却时间（秒）', '每小时上限', '每次回复最多张数']) await page.getByRole('spinbutton', { name: label, exact: true }).fill('0');
  await page.getByRole('button', { name: '保存表情包配置' }).click(); await expect.poll(() => state.configs.length).toBe(2); expect(state.configs[1].maxPerReply).toBe(0); expect(state.configs[1].hourlyLimit).toBe(0);
  await page.getByRole('tab', { name: '图库', exact: true }).click(); await page.getByRole('button', { name: '编辑表情包 sticker-1.png', exact: true }).click(); const modal = page.getByRole('dialog');
  await expect(modal.getByLabel('详细描述', { exact: true })).toHaveValue('<script>window.STICKER_XSS=true</script>仅纯文字'); await expect(modal.locator('script, img:not([src^="blob:"])')).toHaveCount(0);
  await modal.getByRole('checkbox', { name: '开心', exact: true }).uncheck(); await modal.getByRole('checkbox', { name: '安慰', exact: true }).check(); await modal.getByRole('checkbox', { name: '允许 AI 使用此表情包' }).uncheck();
  await modal.getByRole('button', { name: '保存表情包编辑' }).click(); await expect(modal).toBeVisible(); await modal.getByRole('button', { name: '关闭详情' }).click();
  expect(state.updates[0]).toEqual({ ids: [id(1)], emotions: ['调侃', '安慰'], enabled: false });
  await page.getByRole('combobox', { name: '表情包情绪筛选' }).selectOption('安慰'); await expect(page.locator('.sticker-entry')).toHaveCount(1); expect(state.lists.at(-1)).toContain('emotion=%E5%AE%89%E6%85%B0');
  expect(await page.evaluate(() => (window as any).STICKER_XSS)).toBeUndefined(); clean(state);
});

test('MOCK held config save disables all config controls until response, preserving submitted draft exactly', async ({ page }) => {
  const state = await mock(page, 1); await enter(page, 1); await page.getByRole('tab', { name: '发送设置', exact: true }).click(); state.holdConfig = true;
  await page.getByRole('spinbutton', { name: '每次回复最多张数', exact: true }).fill('8765');
  await page.getByRole('checkbox', { name: '主动消息允许表情包', exact: true }).check();
  const mode = page.getByRole('combobox', { name: '表情包选择模式', exact: true }); await mode.selectOption('direct');
  await page.getByRole('button', { name: '保存表情包配置' }).click(); await expect.poll(() => state.configs.length).toBe(1);
  for (const control of await page.locator('.sticker-config-grid input, .sticker-config-flags input').all()) await expect(control).toBeDisabled();
  await expect(mode).toBeDisabled();
  await expect(page.getByRole('button', { name: '保存表情包配置' })).toBeDisabled();
  expect(state.configs[0]).toEqual({ ...DEFAULT_STICKER_CONFIG, selectionMode: 'direct', maxPerReply: 8765, proactiveEnabled: true });
  state.heldConfig!();
  await expect(page.getByRole('spinbutton', { name: '每次回复最多张数', exact: true })).toBeEnabled(); await expect(page.getByRole('spinbutton', { name: '每次回复最多张数', exact: true })).toHaveValue('8765');
  await expect(page.getByRole('checkbox', { name: '主动消息允许表情包', exact: true })).toBeChecked(); await expect(mode).toBeEnabled(); await expect(mode).toHaveValue('direct'); clean(state);
});

test('MOCK legacy mode defaults to search, legal modes roundtrip without frequency changes, and old save responses remain readable', async ({ page }) => {
  const state = await mock(page, 1); delete state.config.selectionMode; await enter(page, 1); await page.getByRole('tab', { name: '发送设置', exact: true }).click();
  const mode = page.getByRole('combobox', { name: '表情包选择模式', exact: true });
  await expect(mode).toHaveValue('search');
  await expect(mode.locator('option')).toHaveText(['搜索后选择（现有模式）', '全库直接选择（单次回复）']);
  await expect(page.locator('#sticker-selection-mode-hint')).toContainText('先搜索少量图卡再回复');
  await expect(page.locator('#sticker-selection-mode-hint')).toContainText('本轮全部允许发送表情的简述和情绪');
  await expect(page.locator('#sticker-selection-mode-hint')).toContainText('不随机截取');
  await expect(page.locator('#sticker-selection-mode-hint')).toContainText('增加输入 token');
  await expect(page.locator('#sticker-selection-mode-hint')).toContainText('普通/主动回复概率抽中时由 AI 挑图，漏选由本地兜底，不增加模型请求');
  const probability = page.getByRole('spinbutton', { name: '发送概率（%）', exact: true });
  const searchHint = '0–100，可填写小数；决定 AI 获得选图机会的概率，不保证实际发送';
  const directHint = '0–100，可填写小数；决定回复是否带图；50%长期约一半，仍受冷却/额度/可用图限制';
  await expect(probability).toHaveAccessibleDescription(searchHint);
  for (const selectionMode of ['search', 'direct', 'search']) {
    await mode.selectOption(selectionMode);
    await expect(probability).toHaveAccessibleDescription(selectionMode === 'direct' ? directHint : searchHint);
    await expect(page.locator('#sticker-probability-hint')).toHaveText(selectionMode === 'direct' ? directHint : searchHint);
    await page.getByRole('button', { name: '保存表情包配置' }).click();
    await expect.poll(() => state.configs.at(-1)?.selectionMode).toBe(selectionMode); await expect(mode).toBeEnabled();
    expect(state.configs.at(-1)).toEqual({ ...DEFAULT_STICKER_CONFIG, selectionMode }); await expect(mode).toHaveValue(selectionMode);
  }
  state.config.selectionMode = 'direct'; await page.reload(); await enter(page, 1); await page.getByRole('tab', { name: '发送设置', exact: true }).click(); await expect(mode).toHaveValue('direct');
  await expect(probability).toHaveAccessibleDescription(directHint);
  await page.route('**/api/stickers/config', route => { const { selectionMode: _mode, ...legacy } = route.request().postDataJSON(); return route.fulfill({ json: { ok: true, config: legacy } }); });
  await page.getByRole('button', { name: '保存表情包配置' }).click(); await expect(mode).toHaveValue('search'); await expect(mode).toBeEnabled();
  await expect(probability).toHaveAccessibleDescription(searchHint); clean(state);
});

test('MOCK malformed API modes cannot be submitted and injected options cannot change valid drafts', async ({ page }) => {
  const state = await mock(page, 1); (state.config as any).selectionMode = 'random'; await nav(page, '表情包'); await page.getByRole('tab', { name: '发送设置', exact: true }).click();
  await expect(page.locator('.stickers-page .error-notice')).toContainText('表情包配置响应异常');
  const mode = page.getByRole('combobox', { name: '表情包选择模式', exact: true });
  await expect(mode).toBeDisabled(); await expect(page.getByRole('button', { name: '保存表情包配置' })).toBeDisabled(); expect(state.configs).toEqual([]);
  state.config.selectionMode = 'search'; await page.locator('.stickers-page .error-notice').getByRole('button', { name: '重试' }).click(); await expect(mode).toBeEnabled();
  await mode.evaluate((select: HTMLSelectElement) => { select.add(new Option('invalid', 'random')); select.value = 'random'; select.dispatchEvent(new Event('change', { bubbles: true })); });
  await page.getByRole('button', { name: '保存表情包配置' }).click(); await expect.poll(() => state.configs.length).toBe(1); expect(state.configs[0]).toEqual(DEFAULT_STICKER_CONFIG); clean(state);
});

test('MOCK failed or invalid config responses retain direct mode and numeric drafts until explicit retry succeeds', async ({ page }) => {
  const state = await mock(page, 1); await enter(page, 1); await page.getByRole('tab', { name: '发送设置', exact: true }).click();
  const mode = page.getByRole('combobox', { name: '表情包选择模式', exact: true }), limit = page.getByRole('spinbutton', { name: '每小时上限', exact: true });
  await mode.selectOption('direct'); await limit.fill('1234');
  for (const malformed of [false, true]) {
    await page.route('**/api/stickers/config', route => route.fulfill(malformed ? { json: { ok: true, config: { ...route.request().postDataJSON(), selectionMode: 'random' } } } : { status: 502, contentType: 'text/html', body: '<html>temporary</html>' }));
    await page.getByRole('button', { name: '保存表情包配置' }).click(); await expect(page.locator('.stickers-page .error-notice')).toBeVisible();
    await expect(mode).toBeEnabled(); await expect(mode).toHaveValue('direct'); await expect(limit).toHaveValue('1234');
    await nav(page, '识图图片'); await enter(page, 1); await expect(mode).toHaveValue('direct'); await expect(limit).toHaveValue('1234');
    await page.unroute('**/api/stickers/config');
  }
  expect(state.configs).toEqual([]); await page.getByRole('button', { name: '保存表情包配置' }).click(); await expect.poll(() => state.configs.length).toBe(1);
  expect(state.configs[0]).toEqual({ ...DEFAULT_STICKER_CONFIG, selectionMode: 'direct', hourlyLimit: 1234 }); await expect(page.locator('.stickers-page .error-notice')).toHaveCount(0); clean(state);
});

test('MOCK local bulk import sends raw base64 serially with manual multitag or opted-in AI and per-file success duplicate failure', async ({ page }) => {
  const state = await mock(page, 1); await enter(page, 1); await page.getByRole('tab', { name: '批量导入', exact: true }).click();
  await page.getByRole('tab', { name: '批量导入', exact: true }).click(); const picker = page.getByRole('group', { name: '导入情绪（可多选）' }); await picker.getByRole('checkbox', { name: '开心', exact: true }).check(); await picker.getByRole('checkbox', { name: '害羞', exact: true }).check();
  const ai = page.getByRole('checkbox', { name: /使用 AI 识别情绪和描述/ }); await expect(ai).not.toBeChecked(); await expect(page.locator('.sticker-ai')).toContainText('费用');
  await page.getByLabel('选择本地图片', { exact: true }).setInputFiles(['success.png', 'duplicate.png', 'fail.png'].map(name => ({ name, mimeType: 'image/png', buffer: png })));
  const results = page.getByRole('list', { name: '逐文件导入结果' }); await expect(results).toContainText('success.png成功'); await expect(results).toContainText('duplicate.png重复'); await expect(results).toContainText('fail.png失败');
  expect(state.imports).toHaveLength(3); expect(state.importPeak).toBe(1);
  expect(state.imports.map(body => [body.emotions, body.analyze, body.data])).toEqual(Array.from({ length: 3 }, () => [['开心', '害羞'], false, png.toString('base64')]));
  await ai.check(); await page.getByLabel('选择本地图片', { exact: true }).setInputFiles({ name: 'ai.png', mimeType: 'image/png', buffer: png }); await expect(results).toContainText('ai.png成功'); await expect(results).toContainText('图片已安全导入，但识图未成功（MOCK）'); expect(state.imports[3].analyze).toBe(true); clean(state);
});

test('MOCK bulk and single transfers invalidate both visited view caches; legacy gallery IDs pass unchanged and imported local user routes remain protected', async ({ page }) => {
  const state = await mock(page, 3); await enter(page, 3); await nav(page, '识图图片'); await expect(page.locator('.vision-gallery-entry:not(.sticker-entry)')).toHaveCount(1);
  await page.getByRole('checkbox', { name: '全选本页识图图片' }).check(); await page.getByRole('button', { name: '移至表情包', exact: true }).click(); await expect(page.locator('.vision-gallery-entry:not(.sticker-entry)')).toHaveCount(0); await expect(page.getByText('没有可显示的图片，请调整搜索、会话或分类筛选。')).toBeVisible();
  expect(state.updates[0]).toEqual({ ids: ['legacy-gallery-id'], category: 'meme' });
  await enter(page, 4); await page.getByRole('checkbox', { name: '全选本页表情包' }).check(); await page.getByRole('button', { name: '移至用户图片', exact: true }).click(); await expect(page.locator('.sticker-entry')).toHaveCount(0); await expect(page.getByText('没有匹配的表情包。')).toBeVisible(); expect(state.updates[1].ids).toHaveLength(4);
  await nav(page, '识图图片'); await expect(page.locator('.vision-gallery-entry:not(.sticker-entry)')).toHaveCount(4);
  await page.getByRole('button', { name: new RegExp('查看识图详情 gallery-' + id(1)), exact: false }).click(); await page.getByRole('dialog').getByRole('button', { name: '移至表情包' }).click();
  // Wait for the debounced refresh after transferring one item, before leaving this view.
  await expect(page.locator('.vision-gallery-entry:not(.sticker-entry)')).toHaveCount(3);
  expect(state.updates[2]).toEqual({ ids: [id(1)], category: 'meme' }); await enter(page, 1); await page.getByRole('button', { name: '编辑表情包 sticker-1.png' }).click(); await page.getByRole('dialog').getByRole('button', { name: '移至用户图片' }).click(); await expect(page.locator('.sticker-entry')).toHaveCount(0); await expect(page.getByText('没有匹配的表情包。')).toBeVisible();
  await nav(page, '识图图片'); await expect(page.locator('.vision-gallery-entry:not(.sticker-entry)')).toHaveCount(4);
  expect(state.lists.length).toBe(5); expect(state.galleryLists).toBe(5); clean(state);
});

for (const width of [375, 1440]) test(`MOCK sticker ${width}px layout and drafts persist across hidden navigation`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height: 1000 }); const state = await mock(page, 4);
  await enter(page, 4); await decoded(page, 4); await page.getByRole('tab', { name: '发送设置', exact: true }).click(); await page.getByRole('spinbutton', { name: '每次回复最多张数', exact: true }).fill('888');
  await page.getByRole('combobox', { name: '表情包选择模式', exact: true }).selectOption('direct');
  await page.getByRole('tab', { name: '批量导入', exact: true }).click(); const picker = page.getByRole('group', { name: '导入情绪（可多选）' }); await picker.getByRole('checkbox', { name: '害羞', exact: true }).check();
  await nav(page, '识图图片');
  await enter(page, 4);
  await page.getByRole('tab', { name: '发送设置', exact: true }).click(); await expect(page.getByRole('spinbutton', { name: '每次回复最多张数', exact: true })).toHaveValue('888'); await expect(page.getByRole('combobox', { name: '表情包选择模式', exact: true })).toHaveValue('direct'); await page.getByRole('tab', { name: '批量导入', exact: true }).click(); await expect(picker.getByRole('checkbox', { name: '害羞', exact: true })).toBeChecked();
  expect(state.configs).toEqual([]);
  if (width < 768) {
    await expect(page.getByRole('button', { name: '打开导航' })).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('.sidebar')).toBeHidden();
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath(`MOCK-stickers-${width}.png`), fullPage: true }); clean(state);
});

for (const body of ['', '<html>login</html>']) for (const path of ['/api/stickers', '/api/stickers/state', '/api/stickers/config', `/api/stickers/${id(1)}/thumbnail`]) test(`MOCK 401 ${path} ${body ? 'html' : 'empty'} logs out and revokes cache`, async ({ page }) => {
  const state = await mock(page, 2); await enter(page, 2); await decoded(page, 2); state.unauthorized = path; state.unauthorizedBody = body;
  if (path === '/api/stickers/state') { await nav(page, '识图图片'); await page.evaluate(() => window.dispatchEvent(new Event('maid-auth-expired'))); }
  else if (path === '/api/stickers/config') { await page.getByRole('tab', { name: '发送设置', exact: true }).click(); await page.getByRole('combobox', { name: '表情包选择模式', exact: true }).selectOption('direct'); await page.getByRole('button', { name: '保存表情包配置' }).click(); }
  else if (path.endsWith('/thumbnail')) { await page.locator('.stickers-page .vision-gallery-thumbnail img').first().evaluate(image => image.dispatchEvent(new Event('error'))); await page.getByRole('button', { name: '重试缩略图' }).click(); }
  else await page.getByRole('button', { name: '刷新表情包' }).click();
  if (path === '/api/stickers/state') { // A fresh AuthGate mount exercises state 401 before parsing.
    await page.reload(); await nav(page, '表情包');
  }
  await expect(page.getByRole('button', { name: '进入控制台' })).toBeVisible(); await expect(page.locator('.stickers-page, .sticker-entry, img[src^="blob:"]')).toHaveCount(0);
  expect(await page.evaluate(() => { const b = (window as any).STICKER_BLOBS; return b.made.every((url: string) => b.revoked.includes(url)); })).toBe(true); clean(state);
});


test('MOCK custom emotions share import/edit/filter without clearing drafts or saving frequency', async ({ page }) => {
  const state = await mock(page, 2); state.emotions.push('期待'); await enter(page, 2); await decoded(page, 2); await page.getByRole('tab', { name: '批量导入', exact: true }).click();
  const picker = page.getByRole('group', { name: '导入情绪（可多选）' }); await expect(picker.getByLabel('期待', { exact: true })).toBeVisible();
  await picker.getByLabel('害羞', { exact: true }).check(); await page.getByRole('tab', { name: '发送设置', exact: true }).click(); await page.getByRole('spinbutton', { name: '每次回复最多张数', exact: true }).fill('9876');
  await page.getByRole('combobox', { name: '表情包选择模式', exact: true }).selectOption('direct');
  await page.getByRole('tab', { name: '批量导入', exact: true }).click(); await page.getByRole('checkbox', { name: /使用 AI 识别情绪和描述/ }).check();
  await page.getByRole('textbox', { name: '新增自定义情绪' }).fill('困困'); await page.getByRole('button', { name: '添加情绪' }).click();
  await expect(picker.getByLabel('困困', { exact: true })).toBeVisible(); await picker.getByLabel('困困', { exact: true }).check();
  await page.getByRole('tab', { name: '图库', exact: true }).click(); await page.getByRole('button', { name: '编辑表情包 sticker-1.png', exact: true }).click(); const modal = page.getByRole('dialog');
  await modal.getByLabel('困困', { exact: true }).check(); await modal.getByLabel('新增自定义情绪', { exact: true }).fill('期待'); await modal.getByRole('button', { name: '添加情绪' }).click();
  await expect.poll(() => state.emotionAdds).toEqual(['困困', '期待']); await expect(modal.getByLabel('困困', { exact: true })).toBeChecked();
  await modal.getByRole('button', { name: '保存表情包编辑' }).click(); await expect.poll(() => state.updates.length).toBe(1); await expect(modal).toBeVisible();
  await expect(modal.getByLabel('困困', { exact: true })).toBeChecked(); await modal.getByRole('button', { name: '关闭详情' }).click();
  await page.getByRole('tab', { name: '批量导入', exact: true }).click(); await expect(picker.getByLabel('害羞', { exact: true })).toBeChecked(); await expect(picker.getByLabel('困困', { exact: true })).toBeChecked();
  await page.getByRole('tab', { name: '批量导入', exact: true }).click(); await expect(page.getByRole('checkbox', { name: /使用 AI 识别情绪和描述/ })).toBeChecked(); await page.getByRole('tab', { name: '发送设置', exact: true }).click(); await expect(page.getByRole('spinbutton', { name: '每次回复最多张数', exact: true })).toHaveValue('9876');
  await expect(page.getByRole('combobox', { name: '表情包选择模式', exact: true })).toHaveValue('direct');
  await page.getByRole('tab', { name: '图库', exact: true }).click(); await page.getByRole('combobox', { name: '表情包情绪筛选' }).selectOption('困困'); await expect(page.locator('.sticker-entry')).toHaveCount(1); expect(state.configs).toEqual([]); clean(state);
});

test('MOCK second page save keeps modal original/drafts/window/modal scroll; held refresh keeps height/query/filter/page and latest scroll', async ({ page }) => {
  const state = await mock(page, 90); state.items[79].description = 'MOCK 长描述用于真实弹窗滚动回归。'.repeat(100); await enter(page); await decoded(page);
  await page.getByRole('searchbox', { name: '搜索表情包' }).fill('猫'); await page.getByRole('combobox', { name: '表情包情绪筛选' }).selectOption('开心');
  await expect.poll(() => state.lists.at(-1)).toContain('emotion=%E5%BC%80%E5%BF%83'); await expect(page.locator('.sticker-entry')).toHaveCount(40);
  await page.getByRole('button', { name: '下一页', exact: true }).click(); await expect(page.getByRole('navigation', { name: '表情包分页' })).toContainText('第 2 / 3 页'); await decoded(page);
  const target = page.getByRole('button', { name: '编辑表情包 sticker-80.png', exact: true }); await target.scrollIntoViewIfNeeded();
  const before = await page.evaluate(() => window.scrollY); state.reorder = true; await target.click(); const modal = page.getByRole('dialog');
  await expect(modal.getByAltText('表情包原图')).toBeVisible(); const original = await modal.getByAltText('表情包原图').getAttribute('src'), originals = state.originals.length;
  await modal.getByLabel('安慰', { exact: true }).check(); await modal.getByRole('button', { name: '保存表情包编辑' }).scrollIntoViewIfNeeded();
  const modalScroll = await modal.evaluate(element => element.scrollTop), reads = state.lists.length; expect(modalScroll).toBeGreaterThan(100); expect(before).toBeGreaterThan(100);
  const installed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/stickers' && response.request().method() === 'GET');
  await modal.getByRole('button', { name: '保存表情包编辑' }).click(); await installed; await expect.poll(() => state.lists.length).toBe(reads + 1);
  await expect(modal).toBeVisible(); await expect(modal.getByLabel('安慰', { exact: true })).toBeChecked(); await expect(modal.getByAltText('表情包原图')).toHaveAttribute('src', original!); expect(state.originals.length).toBe(originals);
  expect(Math.abs(await modal.evaluate(element => element.scrollTop) - modalScroll)).toBeLessThanOrEqual(2);
  await modal.getByRole('button', { name: '关闭详情' }).click(); expect(Math.abs(await page.evaluate(() => window.scrollY) - before)).toBeLessThan(250);
  state.holdLists = true; await page.getByRole('button', { name: '刷新表情包' }).evaluate((button: HTMLButtonElement) => button.click()); await expect.poll(() => state.heldLists.length).toBe(1);
  const height = await page.locator('.stickers-page').evaluate(element => element.getBoundingClientRect().height), thumbs = state.thumbs.length;
  await page.evaluate(() => window.scrollBy(0, -100)); const heldScroll = await page.evaluate(() => window.scrollY);
  await expect(page.locator('.sticker-entry')).toHaveCount(40); expect(await page.locator('.stickers-page').evaluate(element => element.getBoundingClientRect().height)).toBe(height);
  await expect(page.getByRole('searchbox', { name: '搜索表情包' })).toHaveValue('猫'); await expect(page.getByRole('combobox', { name: '表情包情绪筛选' })).toHaveValue('开心');
  await expect(page.getByRole('navigation', { name: '表情包分页' })).toContainText('第 2 / 3 页'); state.holdLists = false; state.heldLists.splice(0).forEach(done => done());
  await expect.poll(() => state.thumbs.length).toBe(thumbs); expect(Math.abs(await page.evaluate(() => window.scrollY) - heldScroll)).toBeLessThanOrEqual(2);
  await nav(page, '识图图片'); await enter(page); await decoded(page); await expect(page.getByRole('navigation', { name: '表情包分页' })).toContainText('第 2 / 3 页');
  expect(Math.abs(await page.evaluate(() => window.scrollY) - heldScroll)).toBeLessThanOrEqual(2); clean(state);
});

test('MOCK refresh HTML failure retains old cards and decoded images, then metadata refresh succeeds without redownload', async ({ page }) => {
  const state = await mock(page, 4); await enter(page, 4); await decoded(page, 4); const thumbs = state.thumbs.length;
  await page.route('**/api/stickers?*', route => route.fulfill({ status: 502, contentType: 'text/html', body: '<html>temporary</html>' }));
  await page.getByRole('button', { name: '刷新表情包' }).click(); await expect(page.locator('.stickers-page .error-notice')).toBeVisible();
  await expect(page.locator('.sticker-entry')).toHaveCount(4); await decoded(page, 4); expect(state.thumbs.length).toBe(thumbs);
  await page.unroute('**/api/stickers?*'); await page.getByRole('button', { name: '刷新表情包' }).click(); await expect(page.locator('.stickers-page .error-notice')).toHaveCount(0);
  await expect(page.locator('.sticker-entry')).toHaveCount(4); await decoded(page, 4); expect(state.thumbs.length).toBe(thumbs); clean(state);
});

test('MOCK actual reductions clamp only to valid last page and empty; inactive does not fetch', async ({ page }) => {
  const state = await mock(page, 43); await enter(page); await decoded(page); await page.getByRole('button', { name: '下一页', exact: true }).click(); await decoded(page, 3);
  await page.getByRole('checkbox', { name: '全选本页表情包' }).check(); await page.getByRole('button', { name: '移至用户图片', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '表情包分页' })).toContainText('第 1 / 1 页'); await expect(page.locator('.sticker-entry')).toHaveCount(40); await decoded(page);
  state.items = []; await page.getByRole('button', { name: '刷新表情包' }).click(); await expect(page.getByText('没有匹配的表情包。')).toBeVisible();
  await nav(page, '识图图片'); const reads = state.lists.length, thumbs = state.thumbs.filter(path => path.startsWith('/api/stickers/')).length; await page.evaluate(() => window.dispatchEvent(new Event('maid-stickers-changed')));
  await expect(page.locator('.vision-gallery-entry:not(.sticker-entry)')).toHaveCount(4); expect(state.lists.length).toBe(reads); expect(state.thumbs.filter(path => path.startsWith('/api/stickers/')).length).toBe(thumbs);
  await enter(page, 0); await expect(page.getByText('没有匹配的表情包。')).toBeVisible(); clean(state);
});

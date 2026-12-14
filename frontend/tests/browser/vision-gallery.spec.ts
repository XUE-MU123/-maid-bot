import { readFile, writeFile } from 'node:fs/promises';
import { createCanvas } from '@napi-rs/canvas';
import { resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page, type Request, type TestInfo } from '@playwright/test';
import type { VisionGalleryCategory, VisionGalleryItem } from '../../src/lib/types';

// All HTML/build assets, APIs, thumbnail/original bytes and auth responses are
// intercepted locally. Never forward a request to the real panel, QQ or upstream.
test.use({ timezoneId: 'America/Los_Angeles' });
const origin = 'http://127.0.0.1:3210';
const dist = resolve(fileURLToPath(new URL('../../dist/', import.meta.url)));
const xss = '<img src=x onerror="window.GALLERY_XSS=true">纯文本描述';
function fixturePng(width: number, height: number) {
  const canvas = createCanvas(width, height), ctx = canvas.getContext('2d');
  ctx.fillStyle = '#b7e8e8'; ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#147bc8'; ctx.fillRect(width / 4, height / 4, width / 2, height / 2);
  return canvas.toBuffer('image/png');
}
const thumbPng = fixturePng(96, 72), originalPng = fixturePng(640, 480);
const id = (index: number) => index.toString(16).padStart(64, '0');
const mediaPath = (index: number, kind: 'thumbnail' | 'image') => `/api/vision-gallery/${id(index)}/${kind}`;
const item = (index: number, category: VisionGalleryCategory = 'user'): VisionGalleryItem => ({
  id: id(index), category, categoryBasis: 'MOCK已保存分类依据',
  description: index === 1 ? xss + '\n' + '完整描述'.repeat(120) : '保存描述' + index,
  describedAt: Date.parse('2026-11-11T00:00:00Z') - index * 1000,
  fileName: '图片' + index + '.png', sessionKey: index % 2 ? 'g:10001' : 'p:20001',
  sessionName: index % 2 ? '最近群A' : '最近私聊B', senderId: 'sender-' + index,
  senderName: '最近发送者' + index, msgId: 'msg-' + index,
  lastSeen: Date.parse('2026-11-11T01:00:00Z'), occurrences: index + 1,
  thumbnailUrl: mediaPath(index, 'thumbnail'), imageUrl: mediaPath(index, 'image'),
});
const records = (count = 103, offset = 0, category: VisionGalleryCategory = 'user') => Array.from({ length: count }, (_, i) => item(i + offset + 1, category));
type Body = 'json' | 'html' | 'empty';
type Held = { path: string; release: () => void; done: Promise<void> };
async function mockBuild(page: Page, options: { items?: VisionGalleryItem[]; failed?: number[]; malformed?: number[]; heldThumbs?: number[]; holdOriginals?: number[]; thumbBytes?: Buffer; enter?: boolean } = {}) {
  const config = JSON.parse(await readFile(new URL('../../../config.example.json', import.meta.url), 'utf8'));
  config.bot.globalAutoReply = true;
  config.llm.baseUrl = 'https://model.example.test/v1';
  config.llm.model = 'example-model'; config.llm.profiles = [];
  const state = {
    items: options.items ?? records(), reads: [] as URL[], thumbReads: [] as string[], imageReads: [] as string[],
    failed: new Set(options.failed ?? []), malformed: new Set(options.malformed ?? []),
    holdThumbs: new Set(options.heldThumbs ?? []), holdOriginals: new Set(options.holdOriginals ?? []), held: [] as Held[],
    activeThumbs: new Set<Request>(), maxThumbs: 0, aborted: [] as string[],
    holdQuery: '', holdCategory: '', fail: false, unauthorizedList: false, unauthorizedMedia: '', unauthorizedBody: 'json' as Body,
    loginReads: 0, logoutReads: 0, authenticated: true, unexpected: [] as string[], errors: [] as string[],
  };
  const inFlight = new Set<Request>(); let inFlightAt401 = new Set<Request>();
  page.on('request', request => inFlight.add(request));
  page.on('requestfinished', request => inFlight.delete(request));
  page.on('requestfailed', request => inFlight.delete(request));
  await page.addInitScript(() => {
    const tracker = { created: [] as string[], revoked: [] as string[], sizes: {} as Record<string, number>, expired: 0, peakBytes: 0 };
    (window as any).GALLERY_BLOBS = tracker;
    const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = blob => { const url = create(blob); tracker.created.push(url); tracker.sizes[url] = blob.size; tracker.peakBytes = Math.max(tracker.peakBytes, Object.values(tracker.sizes).reduce((a, b) => a + b, 0)); return url; };
    URL.revokeObjectURL = url => { tracker.revoked.push(url); delete tracker.sizes[url]; revoke(url); };
    window.addEventListener('maid-auth-expired', () => { tracker.expired += 1; });
  });
  page.on('pageerror', error => state.errors.push(error.message));
  page.on('requestfailed', request => { state.activeThumbs.delete(request); state.aborted.push(new URL(request.url()).pathname); });
  page.on('requestfinished', request => state.activeThumbs.delete(request));
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    const send = (json: unknown, status = 200) => route.fulfill({ json, status });
    const deny = (body = state.unauthorizedBody) => {
      if (state.authenticated) inFlightAt401 = new Set(inFlight);
      state.authenticated = false;
      return body === 'json' ? send({ error: 'MOCK登录已过期' }, 401) : route.fulfill({ status: 401, contentType: 'text/html', body: body === 'html' ? '<!doctype html><title>MOCK unauthorized</title>' : '' });
    };
    const hold = async () => {
      let release!: () => void, finished!: () => void;
      const gate = new Promise<void>(done => { release = done; });
      const done = new Promise<void>(resolve => { finished = resolve; });
      state.held.push({ path, release, done }); await gate;
      return finished;
    };
    if (url.origin !== origin) { state.unexpected.push(req.method() + ' ' + req.url()); return route.abort(); }
    if (path.startsWith('/api/')) {
      if (path === '/api/auth/login' && req.method() === 'POST') {
        expect(req.headers()['x-csrf-token']).toBeUndefined();
        expect(req.postDataJSON()).toEqual({ username: 'MOCK-SECOND-SESSION', password: 'MOCK-LOCAL-ONLY' });
        state.loginReads++; state.authenticated = true;
        return send({ authenticated: true, csrfToken: 'MOCK-SECOND-TOKEN', username: 'MOCK-SECOND-SESSION' });
      }
      if (path === '/api/auth/logout' && req.method() === 'POST') {
        expect(req.headers()['x-csrf-token']).toBe('MOCK'); state.logoutReads++; state.authenticated = false;
        return send({ authenticated: false });
      }
      if (req.method() !== 'GET') { state.unexpected.push(req.method() + ' ' + path); return route.abort(); }
      if (path === '/api/auth/session') return send(state.authenticated ? { authenticated: true, csrfToken: 'MOCK', username: 'MOCK' } : { authenticated: false });
      // Record even concurrent 401-denied requests: evidence reports actual
      // requests, not only responses that reached the successful fixture branch.
      if (path === '/api/vision-gallery') state.reads.push(url);
      if (/^\/api\/vision-gallery\/[a-f0-9]{64}\/(thumbnail|image)$/.test(path) && !url.search) (path.endsWith('/thumbnail') ? state.thumbReads : state.imageReads).push(path);
      if (!state.authenticated) {
        // Four media requests may already be in flight when one gets a 401.
        // Allow ONLY those exact pre-denial Request objects to finish denying;
        // any newly started private request after auth expiration fails clean().
        if (!inFlightAt401.has(req)) state.unexpected.push('PRIVATE AFTER AUTH ' + path);
        return deny();
      }
      if (path === '/api/config') return send(config);
      if (path === '/api/overview') return send({ status: { onebotConnected: true, selfId: 'MOCK', reconnects: 0, lastError: '' }, stats: { messages: 0, sessions: 2 }, usage: { totalPrompt: 0, totalCompletion: 0 }, favorCount: 0, uptimeSec: 1, masterStatus: { mode: 'none' } });
      if (path === '/api/groups') return send({ groups: [] });
      if (path === '/api/friends') return send({ friends: [] });
      if (path === '/api/logs') return send({ lines: [], file: 'MOCK', fileSize: 0, nextOffset: 0 });
      if (path === '/api/vision-gallery') {
        if (state.unauthorizedList) return deny(); if (state.fail) return send({ error: 'MOCK列表读取失败' }, 503);
        const q = url.searchParams.get('q') || '', session = url.searchParams.get('session') || '', category = url.searchParams.get('category') || '';
        expect(['meme', 'user', 'generated']).toContain(category);
        const pageNumber = Number(url.searchParams.get('page')), size = Number(url.searchParams.get('pageSize'));
        expect(size).toBe(40); expect(Number.isInteger(pageNumber) && pageNumber > 0).toBe(true); expect(['newest', 'oldest']).toContain(url.searchParams.get('sort'));
        let filtered = state.items.filter(record => (!q || [record.description, record.fileName, record.senderName, record.sessionName, record.senderId, record.sessionKey].some(text => text.includes(q))) && (!session || session === record.sessionKey) && category === (record.category || 'user'));
        if (url.searchParams.get('sort') === 'oldest') filtered = [...filtered].reverse();
        const json = { ok: true, items: filtered.slice((pageNumber - 1) * size, pageNumber * size), total: filtered.length, totalRecognized: state.items.length, pendingCount: 7, page: pageNumber, pageSize: size, sessions: [{ key: 'g:10001', name: '最近群A' }, { key: 'p:20001', name: '最近私聊B' }] };
        const done = ((q && q === state.holdQuery) || (category && category === state.holdCategory)) ? await hold() : undefined;
        try { return await send(json); } finally { done?.(); }
      }
      if (/^\/api\/vision-gallery\/[a-f0-9]{64}\/(thumbnail|image)$/.test(path) && !url.search) {
        const thumb = path.endsWith('/thumbnail'), index = Number.parseInt(path.split('/')[3], 16);
        if (thumb) { state.activeThumbs.add(req); state.maxThumbs = Math.max(state.maxThumbs, state.activeThumbs.size); }
        // Capture old results before holding; refresh/filter/auth epochs must isolate late callbacks.
        const unauthorized = path === state.unauthorizedMedia, body = state.unauthorizedBody;
        const failed = thumb && state.failed.has(index), malformed = thumb && state.malformed.has(index);
        const done = (thumb ? state.holdThumbs : state.holdOriginals).has(index) ? await hold() : undefined;
        try {
          if (unauthorized) return await deny(body);
          if (failed) return await send({ error: 'MOCK缩略图不存在' }, 404);
          return await route.fulfill({ body: malformed ? Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) : thumb ? options.thumbBytes ?? thumbPng : originalPng, contentType: 'image/png' });
        } finally { state.activeThumbs.delete(req); done?.(); }
      }
      state.unexpected.push(path); return send({ error: 'UNMOCKED BLOCKED' }, 501);
    }
    if (req.method() !== 'GET') { state.unexpected.push(req.method() + ' ' + path); return route.abort(); }
    const file = resolve(dist, path === '/' ? 'index.html' : '.' + path);
    if (!file.startsWith(dist + '/')) { state.unexpected.push(path); return route.abort(); }
    try { return route.fulfill({ body: await readFile(file), contentType: ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' } as Record<string, string>)[extname(file)] ?? 'application/octet-stream' }); }
    catch { state.unexpected.push(file); return route.abort(); }
  });
  await page.goto('/'); if (options.enter !== false) await navigate(page, '识图图片');
  return state;
}
type State = Awaited<ReturnType<typeof mockBuild>>;
const entry = (page: Page, index = 0) => page.locator('.vision-gallery-entry').nth(index);
const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true });
const labels = (page: Page) => page.locator('.vision-gallery-entry').evaluateAll(elements => elements.map(element => element.getAttribute('aria-label')));
const names = (indices: number[]) => indices.map(index => '查看识图详情 图片' + index + '.png');
const indices = (count: number, start = 1) => Array.from({ length: count }, (_, i) => start + i);
const blobs = (page: Page) => page.evaluate(() => (window as any).GALLERY_BLOBS as { created: string[]; revoked: string[]; sizes: Record<string, number>; peakBytes: number; expired: number });
const basePageReads = (state: State, number = '1') => state.reads.filter(url => url.searchParams.get('page') === number && !url.searchParams.get('q') && !url.searchParams.get('session') && url.searchParams.get('category') === 'user' && url.searchParams.get('sort') === 'newest');
async function navigate(page: Page, name: string, underModal = false) {
  await expect(page.locator('.app-shell')).toBeVisible();
  const nav = page.getByRole('navigation', { name: '主导航', includeHidden: underModal });
  const mobile = !underModal && await page.locator('.sidebar').isHidden();
  if (mobile) {
    await expect(nav).toBeHidden();
    await page.getByRole('button', { name: '打开导航' }).click();
  }
  const button = nav.getByRole('button', { name, exact: true, includeHidden: underModal });
  if (underModal) await button.evaluate((element: HTMLButtonElement) => element.click());
  else await button.click();
  if (mobile) await expect(nav).toBeHidden();
}
async function cards(page: Page, count = 40) {
  await expect(page.locator('.vision-gallery-entry')).toHaveCount(count);
  await expect(page.getByRole('tabpanel')).toHaveAttribute('aria-busy', 'false');
  await expect(page.getByRole('button', { name: '刷新图片' })).toBeEnabled();
}
async function decoded(page: Page, count: number) {
  await expect.poll(() => page.locator('.vision-gallery-thumbnail img').evaluateAll(elements => elements.filter(element => (element as HTMLImageElement).complete && (element as HTMLImageElement).naturalWidth === 96).length)).toBe(count);
}
async function settled(page: Page, count = 40) { await cards(page, count); await decoded(page, count); }
async function releaseHeld(state: State) { const held = state.held.splice(0); held.forEach(task => task.release()); await Promise.all(held.map(task => task.done)); }
async function renderedFrame(page: Page) { await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))); }
function clean(state: State) {
  expect(state.unexpected).toEqual([]); expect(state.errors).toEqual([]);
  expect(state.maxThumbs).toBeLessThanOrEqual(4);
}
async function evidence(state: State, testInfo: TestInfo) {
  const counts = { list: state.reads.length, pages: state.reads.map(url => Object.fromEntries(url.searchParams)), thumbnails: state.thumbReads.length, originals: state.imageReads.length, aborted: state.aborted, maxThumbnailConcurrency: state.maxThumbs };
  await testInfo.attach('MOCK-exact-request-counts', { body: JSON.stringify(counts, null, 2), contentType: 'application/json' });
}
async function loginSecondSession(page: Page) {
  await page.getByRole('textbox', { name: '账号', exact: true }).fill('MOCK-SECOND-SESSION'); await page.getByLabel('密码', { exact: true }).fill('MOCK-LOCAL-ONLY');
  await page.getByRole('button', { name: '进入控制台', exact: true }).click(); await navigate(page, '识图图片');
}
async function privateCleared(page: Page) {
  await expect(page.getByRole('button', { name: '进入控制台', exact: true })).toBeVisible();
  await expect(page.locator('.vision-gallery-page, .vision-gallery-entry, .vision-gallery-modal, img[src^="blob:"]')).toHaveCount(0);
  const cache = await blobs(page); for (const url of cache.created) expect(cache.revoked).toContain(url); expect(cache.sizes).toEqual({});
}

test('MOCK unvisited inactive gallery never requests private lists or thumbnails', async ({ page }) => {
  await page.clock.install(); const state = await mockBuild(page, { enter: false });
  await page.clock.fastForward(5_000); expect(state.reads).toEqual([]); expect(state.thumbReads).toEqual([]); expect(state.imageReads).toEqual([]);
  await navigate(page, '日志'); await page.clock.fastForward(5_000); expect(state.reads).toEqual([]); expect(state.thumbReads).toEqual([]);
  await navigate(page, '识图图片'); await settled(page); expect(state.reads).toHaveLength(1); expect(state.thumbReads).toHaveLength(40); clean(state);
});

test('MOCK first thumbnail held forever: list installs all 40 cards, other 39 decode, no page2 scan or original request', async ({ page }, testInfo) => {
  const state = await mockBuild(page, { heldThumbs: [1] });
  await cards(page); expect(await labels(page)).toEqual(names(indices(40)));
  await expect(entry(page)).toBeVisible(); await expect(entry(page).locator('img')).toHaveCount(0);
  await decoded(page, 39); await expect(entry(page, 39).locator('img')).toBeVisible();
  await expect(page.getByRole('tabpanel').locator(':scope > .empty-state')).toHaveCount(0);
  expect(state.reads.map(url => url.searchParams.get('page'))).toEqual(['1']);
  await expect(page.getByRole('navigation', { name: '识图图片分页' })).toContainText('第 1 / 3 页');
  await expect(page.getByRole('button', { name: '下一页', exact: true })).toBeEnabled();
  expect([...state.thumbReads].sort()).toEqual(indices(40).map(index => mediaPath(index, 'thumbnail'))); expect(state.imageReads).toEqual([]);
  expect(state.held).toHaveLength(1); clean(state); await evidence(state, testInfo);
});

test('MOCK three slower thumbnails cannot barrier fourth lane or hide later completed cards', async ({ page }, testInfo) => {
  const state = await mockBuild(page, { heldThumbs: [1, 2, 3] }); await cards(page); await decoded(page, 37);
  for (const index of [0, 1, 2]) await expect(entry(page, index).locator('img')).toHaveCount(0);
  await expect(entry(page, 3).locator('img')).toBeVisible(); await expect(entry(page, 39).locator('img')).toHaveAttribute('src', /^blob:/);
  expect(state.held).toHaveLength(3); expect(state.thumbReads).toHaveLength(40); expect(state.reads).toHaveLength(1); expect(state.imageReads).toEqual([]);
  clean(state); await evidence(state, testInfo);
});

test('MOCK invalid thumbnail endpoints never fall back to originals, external URLs or subsequent pages', async ({ page }, testInfo) => {
  const items = records().map((record, index) => index === 0 ? { ...record, thumbnailUrl: null } : index === 1 ? { ...record, thumbnailUrl: 'https://upstream.invalid/token-secret.png' } : index === 2 ? { ...record, thumbnailUrl: record.imageUrl } : record);
  const state = await mockBuild(page, { items }); await cards(page); await decoded(page, 37);
  expect(await labels(page)).toEqual(names(indices(40))); expect(state.reads).toHaveLength(1); expect(state.imageReads).toEqual([]);
  expect(state.thumbReads).toHaveLength(37); expect([...state.thumbReads].sort()).toEqual(indices(37, 4).map(index => mediaPath(index, 'thumbnail')));
  for (const index of [0, 1, 2]) await expect(entry(page, index).locator('img')).toHaveCount(0);
  clean(state); await evidence(state, testInfo);
});

test('MOCK thumbnail 404 and malformed PNG retain exact failure slots and retry independently without backfill', async ({ page }, testInfo) => {
  const state = await mockBuild(page, { failed: [1], malformed: [2] }); await cards(page); await decoded(page, 38);
  expect(await labels(page)).toEqual(names(indices(40))); expect(state.reads.map(url => url.searchParams.get('page'))).toEqual(['1']);
  const firstRetry = page.locator('.vision-gallery-grid > li').nth(0).getByRole('button', { name: /重试缩略图/ });
  const secondRetry = page.locator('.vision-gallery-grid > li').nth(1).getByRole('button', { name: /重试缩略图/ });
  await expect(firstRetry).toBeVisible(); await expect(secondRetry).toBeVisible();
  state.failed.clear(); await firstRetry.click(); await decoded(page, 39);
  expect(state.thumbReads).toHaveLength(41); expect(state.thumbReads.filter(path => path === mediaPath(1, 'thumbnail'))).toHaveLength(2);
  expect(state.thumbReads.filter(path => path === mediaPath(2, 'thumbnail'))).toHaveLength(1); await expect(secondRetry).toBeVisible();
  state.malformed.clear(); await secondRetry.click(); await settled(page);
  expect(state.thumbReads).toHaveLength(42); expect(state.imageReads).toEqual([]); expect(state.reads).toHaveLength(1);
  expect(await labels(page)).toEqual(names(indices(40))); clean(state); await evidence(state, testInfo);
});

test('MOCK all 40 thumbnails failing still retain one complete ordinary page and never auto-fetch page2', async ({ page }, testInfo) => {
  const state = await mockBuild(page, { failed: indices(40) }); await cards(page);
  await expect(page.locator('.vision-gallery-grid').getByRole('button', { name: /重试缩略图/ })).toHaveCount(40);
  expect(await labels(page)).toEqual(names(indices(40))); expect(state.reads).toHaveLength(1); expect(state.thumbReads).toHaveLength(40); expect(state.imageReads).toEqual([]);
  await expect(page.getByRole('button', { name: '下一页', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: '下一页', exact: true }).click(); await settled(page);
  expect(await labels(page)).toEqual(names(indices(40, 41))); expect(state.reads).toHaveLength(2); expect(state.thumbReads).toHaveLength(80); clean(state); await evidence(state, testInfo);
});

for (const total of [40, 25, 65, 103]) test(`MOCK ready total ${total} uses ordinary 40-card pagination with exact page counts and cached back navigation`, async ({ page }, testInfo) => {
  const state = await mockBuild(page, { items: records(total) }); const pages = Math.ceil(total / 40);
  for (let number = 1; number <= pages; number++) {
    const count = Math.min(40, total - (number - 1) * 40); await settled(page, count);
    expect(await labels(page)).toEqual(names(indices(count, (number - 1) * 40 + 1)));
    await expect(page.getByRole('navigation', { name: '识图图片分页' })).toContainText(`第 ${number} / ${pages} 页`);
    if (number < pages) await page.getByRole('button', { name: '下一页', exact: true }).click();
  }
  await expect(page.getByRole('button', { name: '下一页', exact: true })).toBeDisabled();
  expect(state.reads.map(url => url.searchParams.get('page'))).toEqual(indices(pages).map(String));
  expect(state.thumbReads).toHaveLength(total); expect(state.imageReads).toEqual([]);
  if (pages > 1) { await page.getByRole('button', { name: '上一页', exact: true }).click(); await settled(page); expect(state.reads).toHaveLength(pages); expect(state.thumbReads).toHaveLength(total); }
  clean(state); await evidence(state, testInfo);
});

test('MOCK overview and logs preserve category/page/search/session/sort, loaded list and exact thumbnail Blob identity', async ({ page }, testInfo) => {
  const state = await mockBuild(page, { items: [...records(65), ...records(125, 200, 'generated')] }); await settled(page);
  await tab(page, '自产图片').click(); await settled(page);
  await page.getByRole('searchbox').fill('保存描述'); await settled(page);
  await page.getByRole('combobox', { name: '识图会话筛选' }).selectOption('g:10001'); await settled(page);
  await page.getByRole('combobox', { name: '识图时间排序' }).selectOption('oldest'); await settled(page);
  await page.getByRole('button', { name: '下一页', exact: true }).click(); await settled(page, 23);
  const before = { labels: await labels(page), src: await entry(page).locator('img').getAttribute('src'), lists: state.reads.length, thumbs: [...state.thumbReads], created: (await blobs(page)).created.length };
  await entry(page).click(); await expect(page.getByRole('dialog')).toBeVisible();
  await expect.poll(() => page.getByRole('dialog').locator('.vision-gallery-original img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(640);
  await navigate(page, '总览', true); await expect(page.getByRole('dialog')).toHaveCount(0); await expect(page.locator('.modal-overlay')).toHaveCount(0);
  for (const next of ['识图图片', '日志', '识图图片', '总览', '识图图片']) await navigate(page, next);
  await settled(page, 23); expect(await labels(page)).toEqual(before.labels);
  await expect(tab(page, '自产图片')).toHaveAttribute('aria-selected', 'true'); await expect(page.getByRole('searchbox')).toHaveValue('保存描述');
  await expect(page.getByRole('combobox', { name: '识图会话筛选' })).toHaveValue('g:10001'); await expect(page.getByRole('combobox', { name: '识图时间排序' })).toHaveValue('oldest');
  await expect(page.getByRole('navigation', { name: '识图图片分页' })).toContainText('第 2');
  expect(state.reads).toHaveLength(before.lists); expect(state.thumbReads).toEqual(before.thumbs); await expect(entry(page).locator('img')).toHaveAttribute('src', before.src!);
  expect((await blobs(page)).created).toHaveLength(before.created + 1); clean(state); await evidence(state, testInfo);
});

test('MOCK hidden gallery aborts only unfinished work and resumes it without repeating completed thumbnails or list', async ({ page }, testInfo) => {
  const state = await mockBuild(page, { heldThumbs: [1, 2, 3] }); await cards(page); await decoded(page, 37);
  const completed = await entry(page, 39).locator('img').getAttribute('src'), before = await blobs(page);
  await navigate(page, '日志'); await expect.poll(() => state.aborted.filter(path => [1, 2, 3].some(index => path === mediaPath(index, 'thumbnail'))).length).toBe(3);
  const readsWhileHidden = state.thumbReads.length; await renderedFrame(page); expect(state.thumbReads).toHaveLength(readsWhileHidden);
  state.holdThumbs.clear(); await releaseHeld(state); await navigate(page, '识图图片'); await settled(page);
  expect(state.reads).toHaveLength(1); expect(state.thumbReads).toHaveLength(43);
  for (const index of indices(40)) expect(state.thumbReads.filter(path => path === mediaPath(index, 'thumbnail'))).toHaveLength(index <= 3 ? 2 : 1);
  await expect(entry(page, 39).locator('img')).toHaveAttribute('src', completed!);
  for (const url of before.created) expect((await blobs(page)).revoked).not.toContain(url);
  expect(state.imageReads).toEqual([]); clean(state); await evidence(state, testInfo);
});

test('MOCK hiding pending list aborts it and resumes same query without installing stale response', async ({ page }, testInfo) => {
  const state = await mockBuild(page); await settled(page); state.holdQuery = '图片27.png';
  await page.getByRole('searchbox').fill('图片27.png'); await expect.poll(() => state.held.length).toBe(1);
  await navigate(page, '总览'); await expect.poll(() => state.aborted.filter(path => path === '/api/vision-gallery').length).toBe(1);
  const before = { lists: state.reads.length, thumbs: [...state.thumbReads] };
  await releaseHeld(state); await renderedFrame(page); expect(state.reads).toHaveLength(before.lists); expect(state.thumbReads).toEqual(before.thumbs);
  state.holdQuery = ''; await navigate(page, '识图图片'); await settled(page, 1);
  await expect(page.getByRole('searchbox')).toHaveValue('图片27.png'); expect(await labels(page)).toEqual(names([27]));
  expect(state.reads).toHaveLength(3); expect(state.thumbReads).toHaveLength(40); expect(state.imageReads).toEqual([]); clean(state); await evidence(state, testInfo);
});

test('MOCK original is requested only on detail click and uses original bytes rather than reusing the thumbnail', async ({ page }, testInfo) => {
  const state = await mockBuild(page); await settled(page); expect(state.imageReads).toEqual([]);
  const thumbnail = await entry(page).locator('img').getAttribute('src');
  await entry(page).click(); const modal = page.getByRole('dialog', { name: '识图图片详情', exact: true });
  await expect.poll(() => modal.locator('.vision-gallery-original img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(640);
  expect(state.imageReads).toEqual([mediaPath(1, 'image')]); expect(state.thumbReads).toHaveLength(40); expect(state.reads).toHaveLength(1);
  expect(await modal.locator('.vision-gallery-original img').getAttribute('src')).not.toBe(thumbnail);
  await expect(modal.locator('.vision-description-blocks p')).toHaveText(state.items[0].description);
  for (const text of ['最近出现来源', '不代表识图当时', 'g:10001', 'sender-1', 'msg-1', '2026/11/11 09:00:00', '2026/11/11 07:59:59', 'MOCK已保存分类依据', '最近记录文件名']) await expect(modal).toContainText(text);
  await expect(modal.getByRole('link', { name: '下载原图' })).toHaveAttribute('href', mediaPath(1, 'image'));
  await expect(modal.getByRole('link', { name: '下载原图' })).toHaveAttribute('download', '图片1.png');
  await expect(modal.locator('script, img[src="x"]')).toHaveCount(0); expect(await page.evaluate(() => (window as any).GALLERY_XSS)).toBeUndefined();
  await page.keyboard.press('Escape'); await expect(modal).toHaveCount(0); clean(state); await evidence(state, testInfo);
});

test('MOCK stalled original does not block other details or page controls and is aborted on close', async ({ page }, testInfo) => {
  const state = await mockBuild(page, { holdOriginals: [1] }); await settled(page); await entry(page).click();
  await expect.poll(() => state.imageReads.length).toBe(1); await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape'); await expect.poll(() => state.aborted.filter(path => path === mediaPath(1, 'image')).length).toBe(1);
  await entry(page, 1).click(); await expect.poll(() => page.getByRole('dialog').locator('.vision-gallery-original img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(640);
  await page.keyboard.press('Escape'); await page.getByRole('button', { name: '下一页', exact: true }).click(); await settled(page);
  expect(await labels(page)).toEqual(names(indices(40, 41))); expect(state.reads).toHaveLength(2); expect(state.thumbReads).toHaveLength(80); expect(state.imageReads).toEqual([mediaPath(1, 'image'), mediaPath(2, 'image')]);
  state.holdOriginals.clear(); await releaseHeld(state); await renderedFrame(page); expect(await labels(page)).toEqual(names(indices(40, 41))); clean(state); await evidence(state, testInfo);
});

test('MOCK two accessible tabs, default order, keyboard and filter caches remain exact', async ({ page }) => {
  const state = await mockBuild(page, { items: [...records(65), ...records(41, 200, 'generated')] }); await settled(page);
  await expect(page.getByRole('tab')).toHaveText(['用户图片', '自产图片']); await expect(tab(page, '用户图片')).toHaveAttribute('aria-selected', 'true');
  await expect(tab(page, '表情包')).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: '识图分类筛选' })).toHaveCount(0); await expect(page.getByRole('switch')).toHaveCount(0);
  await page.getByRole('button', { name: '下一页', exact: true }).click(); await settled(page, 25);
  for (const [name, start] of [['自产图片', 201], ['用户图片', 1]] as const) { await tab(page, name).click(); await settled(page); await expect(entry(page)).toHaveAttribute('aria-label', names([start])[0]); await expect(page.getByRole('button', { name: '上一页', exact: true })).toBeDisabled(); }
  const lists = state.reads.length, thumbs = [...state.thumbReads];
  await tab(page, '用户图片').focus(); await page.keyboard.press('ArrowRight'); await settled(page); await expect(tab(page, '自产图片')).toBeFocused();
  await page.keyboard.press('Home'); await settled(page); await expect(tab(page, '用户图片')).toBeFocused(); await page.keyboard.press('End'); await settled(page); await expect(tab(page, '自产图片')).toBeFocused();
  expect(state.reads).toHaveLength(lists); expect(state.thumbReads).toEqual(thumbs); expect(state.imageReads).toEqual([]); clean(state);
});

test('MOCK API summary/category labels and legacy presentation fallbacks are preserved', async ({ page }) => {
  const old = records(41, 200, 'generated').map(({ category: _category, categoryBasis: _basis, ...record }) => record);
  const state = await mockBuild(page, { items: [...records(103, 0, 'generated'), ...old] }); await settled(page); await tab(page, '自产图片').click(); await settled(page);
  await expect(entry(page).locator('.vision-gallery-card-summary')).not.toHaveText('图片1.png');
  state.items[0] = { ...state.items[0], summary: 'API短描述1', categoryBasis: 'MOCK明确分类依据' };
  await page.getByRole('button', { name: '刷新图片' }).click(); await settled(page);
  await expect(entry(page).locator('.vision-gallery-card-summary')).toHaveText('API短描述1'); await expect(entry(page).locator('.vision-gallery-category')).toHaveText('自产图片');
  await entry(page).click(); await expect(page.getByRole('dialog')).toContainText('MOCK明确分类依据'); await page.keyboard.press('Escape');
  await tab(page, '用户图片').click(); await settled(page); await expect(entry(page).locator('.vision-gallery-category')).toHaveText('用户图片');
  await expect(entry(page).locator('.vision-gallery-card-summary')).toHaveText('保存描述201'); clean(state);
});

test('MOCK search/session/sort reset page and reuse completed independent list and thumbnail caches', async ({ page }) => {
  const state = await mockBuild(page); await settled(page); const original = await labels(page);
  await page.getByRole('button', { name: '下一页', exact: true }).click(); await settled(page);
  const session = page.getByRole('combobox', { name: '识图会话筛选' }), sort = page.getByRole('combobox', { name: '识图时间排序' }), search = page.getByRole('searchbox');
  await session.selectOption('g:10001'); await settled(page); await expect(page.getByRole('button', { name: '上一页', exact: true })).toBeDisabled();
  await session.selectOption(''); await settled(page); await search.fill('图片27.png'); await settled(page, 1); expect(await labels(page)).toEqual(names([27]));
  await search.fill(''); await settled(page); await sort.selectOption('oldest'); await settled(page); expect(await labels(page)).toEqual(names(indices(40, 64).reverse()));
  await sort.selectOption('newest'); await settled(page); const before = { lists: state.reads.length, thumbs: [...state.thumbReads] };
  await session.selectOption('g:10001'); await settled(page); await session.selectOption(''); await settled(page);
  await search.fill('图片27.png'); await settled(page, 1); await search.fill(''); await settled(page); await sort.selectOption('oldest'); await settled(page); await sort.selectOption('newest'); await settled(page);
  expect(await labels(page)).toEqual(original); expect(state.reads).toHaveLength(before.lists); expect(state.thumbReads).toEqual(before.thumbs); expect(state.imageReads).toEqual([]); clean(state);
});

test('MOCK explicit refresh requeries list and thumbnails, revokes previous Blobs and restores failed same-ID card', async ({ page }, testInfo) => {
  const state = await mockBuild(page, { failed: [1] }); await cards(page); await decoded(page, 39);
  const old = (await blobs(page)).created; state.failed.clear(); state.items[0] = { ...state.items[0], summary: 'MOCK刷新后的摘要' };
  await page.getByRole('button', { name: '刷新图片' }).click(); await settled(page);
  expect(state.reads).toHaveLength(2); expect(state.thumbReads).toHaveLength(80); expect(state.imageReads).toEqual([]);
  for (const index of indices(40)) expect(state.thumbReads.filter(path => path === mediaPath(index, 'thumbnail'))).toHaveLength(2);
  for (const url of old) expect((await blobs(page)).revoked).toContain(url);
  await expect(entry(page).locator('.vision-gallery-card-summary')).toHaveText('MOCK刷新后的摘要'); clean(state); await evidence(state, testInfo);
});

test('MOCK rapid filter ignores aborted old list and thumbnail callbacks', async ({ page }) => {
  const state = await mockBuild(page, { items: [...records(), ...records(41, 200, 'generated'), ...records(41, 400, 'user')] }); await settled(page);
  state.holdQuery = '图片2.png'; await page.getByRole('searchbox').fill('图片2.png'); await expect.poll(() => state.held.length).toBe(1);
  await page.getByRole('searchbox').fill('图片27.png'); await settled(page, 1); const thumbs = [...state.thumbReads]; await releaseHeld(state); await renderedFrame(page);
  expect(await labels(page)).toEqual(names([27])); expect(state.thumbReads).toEqual(thumbs);
  await page.getByRole('searchbox').fill(''); await settled(page); state.holdThumbs = new Set([201, 202, 203, 204]);
  await tab(page, '自产图片').click(); await cards(page); await expect.poll(() => state.held.length).toBe(4);
  await tab(page, '用户图片').click(); await settled(page); const before = { labels: await labels(page), created: (await blobs(page)).created.length, thumbs: [...state.thumbReads] };
  state.holdThumbs.clear(); await releaseHeld(state); await renderedFrame(page);
  expect(await labels(page)).toEqual(before.labels); expect(state.thumbReads).toEqual(before.thumbs); expect((await blobs(page)).created).toHaveLength(before.created); clean(state);
});

test('MOCK held old category list and same-filter refresh callback cannot replace newer data', async ({ page }) => {
  const state = await mockBuild(page, { items: [...records(41, 400, 'user'), ...records(41, 200, 'generated')] }); await settled(page);
  state.holdCategory = 'generated'; await tab(page, '自产图片').click(); await expect.poll(() => state.held.length).toBe(1);
  await tab(page, '用户图片').click(); await settled(page); await releaseHeld(state); await renderedFrame(page); expect(await labels(page)).toEqual(names(indices(40, 401)));
  await tab(page, '自产图片').click(); await expect.poll(() => state.held.length).toBe(1); state.holdCategory = '';
  state.items = state.items.map(record => ({ ...record, summary: 'MOCK新一代摘要' })); await page.getByRole('button', { name: '刷新图片' }).click(); await settled(page);
  const before = { thumbs: [...state.thumbReads], created: (await blobs(page)).created.length }; await releaseHeld(state); await renderedFrame(page);
  await expect(entry(page).locator('.vision-gallery-card-summary')).toHaveText('MOCK新一代摘要'); expect(state.thumbReads).toEqual(before.thumbs); expect((await blobs(page)).created).toHaveLength(before.created); clean(state);
});

test('MOCK refresh aborts four old thumbnail failures and late callbacks cannot overwrite recovered same IDs', async ({ page }) => {
  const state = await mockBuild(page); await settled(page); state.holdThumbs = new Set([1, 2, 3, 4]); state.failed = new Set([1, 2, 3, 4]);
  await page.getByRole('button', { name: '刷新图片' }).click(); await cards(page); await expect.poll(() => state.held.length).toBe(4);
  state.holdThumbs.clear(); state.failed.clear(); await page.getByRole('button', { name: '刷新图片' }).click(); await settled(page);
  const before = { thumbs: [...state.thumbReads], created: (await blobs(page)).created.length }; await releaseHeld(state); await renderedFrame(page); await settled(page);
  expect(state.thumbReads).toEqual(before.thumbs); expect((await blobs(page)).created).toHaveLength(before.created); expect(await labels(page)).toEqual(names(indices(40))); clean(state);
});

test('MOCK no polling; list error retry and true empty result never invent cards or pages', async ({ page }) => {
  await page.clock.install(); const state = await mockBuild(page); await settled(page);
  expect(Object.fromEntries(state.reads[0].searchParams)).toEqual({ q: '', session: '', page: '1', pageSize: '40', sort: 'newest', category: 'user' });
  const before = { lists: state.reads.length, thumbs: state.thumbReads.length }; await page.clock.fastForward(16_000); expect(state.reads).toHaveLength(before.lists); expect(state.thumbReads).toHaveLength(before.thumbs);
  state.fail = true; await page.getByRole('button', { name: '刷新图片' }).click(); await expect(page.getByRole('alert')).toContainText('MOCK列表读取失败'); await expect(page.locator('.vision-gallery-entry')).toHaveCount(0);
  state.fail = false; await page.getByRole('button', { name: '重试', exact: true }).click(); await settled(page);
  await page.getByRole('searchbox').fill('无任何匹配'); await cards(page, 0); await expect(page.locator('.vision-gallery-page')).toContainText('没有可显示的图片');
  await expect(page.getByRole('navigation', { name: '识图图片分页' })).toHaveCount(0); expect(state.reads).toHaveLength(4); expect(state.thumbReads).toHaveLength(80); expect(state.imageReads).toEqual([]); clean(state);
});

// Every body variant must act on status BEFORE JSON/image decoding. All private
// Blobs must be revoked and no old data may return in a second same-document session.
for (const source of ['list', 'thumbnail', 'image'] as const) for (const body of ['json', 'html', 'empty'] as const) test(`MOCK ${source} ${body} 401 clears private data before decoding and second login cannot resurrect it`, async ({ page }, testInfo) => {
  const state = await mockBuild(page); await settled(page); state.unauthorizedBody = body;
  const original = await blobs(page);
  if (source === 'list') state.unauthorizedList = true; else state.unauthorizedMedia = mediaPath(source === 'thumbnail' ? 41 : 1, source);
  // Establish all four in-flight lane requests before delivering the 401. A
  // synchronous fulfill in the first route can otherwise beat Playwright's
  // request event for sibling requests already dispatched by the same JS turn.
  if (source === 'thumbnail') state.holdThumbs = new Set([41, 42, 43, 44]);
  if (source === 'image') await entry(page).click(); else await page.getByRole('button', { name: '下一页', exact: true }).click();
  if (source === 'thumbnail') {
    await expect.poll(() => state.held.length).toBe(4);
    state.held.find(task => task.path === mediaPath(41, 'thumbnail'))!.release();
  }
  await privateCleared(page); expect((await blobs(page)).expired).toBeGreaterThan(0);
  state.holdThumbs.clear(); await releaseHeld(state); await renderedFrame(page);
  await privateCleared(page);
  const lists = basePageReads(state).length, thumbs = state.thumbReads.length;
  state.unauthorizedList = false; state.unauthorizedMedia = ''; state.items = state.items.map(record => ({ ...record, summary: '第二会话私图', description: 'MOCK第二会话描述' }));
  await loginSecondSession(page); await settled(page); expect(state.loginReads).toBe(1); expect(basePageReads(state)).toHaveLength(lists + 1); expect(state.thumbReads).toHaveLength(thumbs + 40);
  await expect(entry(page).locator('.vision-gallery-card-summary')).toHaveText('第二会话私图'); expect(original.created).not.toContain(await entry(page).locator('img').getAttribute('src'));
  await entry(page).click(); await expect(page.getByRole('dialog')).toContainText('MOCK第二会话描述'); await expect(page.getByRole('dialog')).not.toContainText(xss); await page.keyboard.press('Escape'); clean(state); await evidence(state, testInfo);
});

test('MOCK explicit logout revokes cached hidden gallery, aborts old requests and cannot resurrect data after second login', async ({ page }, testInfo) => {
  const state = await mockBuild(page); await settled(page); state.holdThumbs = new Set([41, 42, 43, 44]);
  await page.getByRole('button', { name: '下一页', exact: true }).click(); await cards(page); await expect.poll(() => state.held.length).toBe(4);
  await navigate(page, '总览'); await page.getByRole('button', { name: '退出登录', exact: true }).click(); await privateCleared(page); expect(state.logoutReads).toBe(1);
  state.holdThumbs.clear(); state.items = state.items.map(record => ({ ...record, summary: 'MOCK退出后的新会话' }));
  await loginSecondSession(page); await settled(page); const before = { created: (await blobs(page)).created.length, thumbs: [...state.thumbReads] };
  await releaseHeld(state); await renderedFrame(page); await expect(entry(page).locator('.vision-gallery-card-summary')).toHaveText('MOCK退出后的新会话');
  expect(state.reads).toHaveLength(3); expect(state.thumbReads).toHaveLength(84); expect(state.thumbReads).toEqual(before.thumbs); expect((await blobs(page)).created).toHaveLength(before.created); expect(state.imageReads).toEqual([]); clean(state); await evidence(state, testInfo);
});

test('MOCK gallery remains within 64 MiB Blob ownership under oversized aggregate thumbnails', async ({ page }, testInfo) => {
  // Valid small-image PNG plus trailing fixture bytes: each is <=1MiB but
  // 103 completed thumbnails exceed the aggregate cap across three pages.
  const padded = Buffer.alloc(1024 * 1024); thumbPng.copy(padded);
  const state = await mockBuild(page, { thumbBytes: padded }); await settled(page);
  await page.getByRole('button', { name: '下一页', exact: true }).click(); await settled(page);
  await page.getByRole('button', { name: '下一页', exact: true }).click(); await settled(page, 23);
  expect(state.thumbReads).toHaveLength(103); expect(await labels(page)).toEqual(names(indices(23, 81)));
  expect((await blobs(page)).peakBytes).toBeLessThanOrEqual(64 * 1024 * 1024);
  // At least one real Blob proves this is a measured aggregate budget test,
  // not a vacuous pass where every synthetic image was rejected up front.
  expect(Object.values((await blobs(page)).sizes).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(64 * 1024 * 1024);
  expect((await blobs(page)).created).toHaveLength(103); expect((await blobs(page)).revoked.length).toBeGreaterThan(0);
  expect(state.reads).toHaveLength(3); expect(state.imageReads).toEqual([]); clean(state); await evidence(state, testInfo);
});

for (const mobile of [false, true]) for (const theme of ['light', 'dark']) test('MOCK ' + (mobile ? 'mobile ' : 'desktop ') + theme + ' layout and keyboard modal', async ({ page }, testInfo) => {
  const width = mobile ? 390 : 1440; await page.setViewportSize({ width, height: mobile ? 844 : 1000 });
  await page.addInitScript(theme => { localStorage.setItem('maid-theme', theme); localStorage.setItem('maid-effects', 'off'); }, theme);
  const state = await mockBuild(page); await settled(page); await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth); expect(await fits()).toBe(true);
  const boxes = await page.locator('.vision-gallery-entry').evaluateAll(elements => elements.map(el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; }));
  const columns = boxes.filter(box => Math.abs(box.y - boxes[0].y) < 1); expect(columns.length).toBeGreaterThanOrEqual(mobile ? 2 : 4);
  expect(columns.every((box, i) => box.width > 0 && box.height < box.width + 140 && (i === 0 || box.x > columns[i - 1].x))).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('MOCK-vision-gallery-' + (mobile ? 'mobile-' : 'desktop-') + theme + '.png') });
  await entry(page).focus(); await page.keyboard.press('Enter'); const modal = page.getByRole('dialog', { name: '识图图片详情', exact: true }); await expect(modal).toBeVisible();
  const box = await modal.boundingBox(); expect(box!.x).toBeGreaterThanOrEqual(0); expect(box!.x + box!.width).toBeLessThanOrEqual(width); expect(await modal.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('MOCK-vision-detail-' + (mobile ? 'mobile-' : 'desktop-') + theme + '.png') });
  await page.keyboard.press('Escape'); await expect(modal).toHaveCount(0); await expect(entry(page)).toBeFocused(); expect(await fits()).toBe(true); clean(state);
});

for (const width of [320, 375, 1000, 1600, 1920]) test('MOCK actual card geometry at ' + width + 'px without overflow', async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height: 1000 }); const state = await mockBuild(page); await settled(page);
  const geometry = await page.locator('.vision-gallery-entry').evaluateAll(elements => elements.map(el => { const box = el.getBoundingClientRect(); return { x: box.x, y: box.y, right: box.right, width: box.width, height: box.height }; }));
  const row = geometry.filter(box => Math.abs(box.y - geometry[0].y) < 1); const columns = row.length; expect(columns).toBeGreaterThanOrEqual(width <= 320 ? 1 : width < 600 ? 2 : 4); expect(new Set(row.map(box => Math.round(box.x))).size).toBe(columns); expect(geometry[columns].y).toBeGreaterThan(geometry[0].y);
  expect(geometry.every(box => box.x >= 0 && box.right <= width && box.width > 0 && box.height < box.width + 140)).toBe(true); expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expect(page.locator('.vision-gallery-notice')).toHaveCount(0); const header = await page.locator('.vision-gallery-page .card-header').boundingBox(), filters = await page.locator('.vision-gallery-filters').boundingBox(); expect(filters!.y - header!.y - header!.height).toBeLessThanOrEqual(36);
  const tabs = await page.getByRole('tab').evaluateAll(elements => elements.map(el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right }; })); expect(Math.max(...tabs.map(box => box.y)) - Math.min(...tabs.map(box => box.y))).toBeLessThan(2); expect(tabs.every(box => box.x >= 0 && box.right <= width)).toBe(true);
  const evidence = JSON.stringify({ width, columns: row.length, row, nextRow: geometry[columns], tabs }, null, 2); await writeFile(testInfo.outputPath('MOCK-card-geometry-' + width + '.json'), evidence); await testInfo.attach('MOCK-card-geometry-' + width, { body: evidence, contentType: 'application/json' });
  await page.screenshot({ path: testInfo.outputPath('MOCK-vision-gallery-' + width + 'px-' + columns + 'cols.png') }); clean(state);
});

test('MOCK readable old flattened description and preserved copyable fenced code are inert', async ({ page, context }, testInfo) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']); const state = await mockBuild(page); await settled(page);
  const code = 'function example() {\n  const markup = "<img src=x onerror=evil()>";\n\treturn "### 标题 * 条目 ---";\n}\n';
  state.items[0] = { ...state.items[0], summary: '猫咪表情与代码示例', category: 'user', categoryBasis: 'MOCK用户图片', description: '### 1. 图片内容 * 猫咪趴在桌上 * ' + xss + ' --- ### 2. 示例代码\n```javascript\n' + code + '```\n\n独立段落保留。\n\n第二段 [危险链接](javascript:alert(1)) 仅作文字。' };
  await page.getByRole('button', { name: '刷新图片' }).click(); await settled(page); await expect(entry(page).locator('.vision-gallery-card-summary')).toHaveText('猫咪表情与代码示例'); await entry(page).click();
  const modal = page.getByRole('dialog'), blocks = modal.locator('.vision-description-blocks'); await expect(blocks.getByRole('heading', { name: '1. 图片内容' })).toBeVisible(); await expect(blocks.locator('ul li')).toHaveCount(2); await expect(blocks.locator('hr')).toHaveCount(1); await expect(blocks.locator('p')).toHaveCount(2);
  expect(await blocks.locator('pre code').textContent()).toBe(code); await blocks.getByRole('button', { name: '复制代码' }).click(); await expect(blocks.getByRole('status')).toHaveText('已复制'); expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(code);
  await expect(blocks.locator('script, img, a')).toHaveCount(0); expect(await page.evaluate(() => (window as any).GALLERY_XSS)).toBeUndefined(); expect(state.items[0].description).toContain('### 1. 图片内容 * 猫咪'); await blocks.locator('pre').scrollIntoViewIfNeeded(); await expect(blocks.locator('ul')).toHaveCSS('list-style-type', 'disc');
  await page.screenshot({ path: testInfo.outputPath('MOCK-vision-readable-code-desktop.png'), fullPage: true }); await page.setViewportSize({ width: 375, height: 844 }); await blocks.locator('pre').scrollIntoViewIfNeeded(); expect(await modal.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true); await page.screenshot({ path: testInfo.outputPath('MOCK-vision-readable-code-mobile.png'), fullPage: true }); clean(state);
});

test('MOCK flattened template headings do not swallow paragraph bodies', async ({ page }, testInfo) => {
  const state = await mockBuild(page); await settled(page);
  const description = '###1.大概内容 画面整体设计为一张仿造代金券样式的横版手绘插画。画面主体分为两大部分，左侧有猫，右侧有狗。 ### 2. 图片类型 - 粗分类：手绘插画 --- ###3.具体细节： 左侧猫咪坐在窗边，右侧小狗戴着帽子。 ###4.表达含义 可能表达对朋友的问候。 ###5.发图人可能心情和意图 可能希望分享趣味图片。 ### 实际画面 实际可见猫和狗。 ### 回答用户问题 图片中有两只动物。 ### 不足与缺点 边缘略显模糊。 ### 原因与修改建议 建议提升线条清晰度。 ### 优化方案 保留原有构图并修正边缘。';
  state.items[0] = { ...state.items[0], description }; await page.getByRole('button', { name: '刷新图片' }).click(); await settled(page); await entry(page).click(); const modal = page.getByRole('dialog'), blocks = modal.locator('.vision-description-blocks');
  await expect(blocks.getByRole('heading')).toHaveText(['1.大概内容', '2. 图片类型', '3.具体细节', '4.表达含义', '5.发图人可能心情和意图', '实际画面', '回答用户问题', '不足与缺点', '原因与修改建议', '优化方案']); await expect(blocks.locator('p')).toHaveCount(9); await expect(blocks.locator('p').first()).toHaveText('画面整体设计为一张仿造代金券样式的横版手绘插画。画面主体分为两大部分，左侧有猫，右侧有狗。'); await expect(blocks.locator('ul li')).toHaveText(['粗分类：手绘插画']); expect(state.items[0].description).toBe(description);
  await blocks.locator('p').first().scrollIntoViewIfNeeded(); await page.screenshot({ path: testInfo.outputPath('MOCK-vision-flattened-template-desktop.png') }); await page.setViewportSize({ width: 375, height: 844 }); await blocks.locator('p').first().scrollIntoViewIfNeeded(); expect(await modal.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true); await page.screenshot({ path: testInfo.outputPath('MOCK-vision-flattened-template-mobile.png') }); await page.keyboard.press('Escape');
  const numbered = '1. 大概内容\n一只猫趴在桌上。\n2. 图片类型\n插画。\n3. 具体细节\n1. 蓝色背景\n2. 木质桌面'; state.items[0] = { ...state.items[0], description: numbered }; await page.getByRole('button', { name: '刷新图片' }).click(); await settled(page); await entry(page).click(); await expect(blocks.getByRole('heading')).toHaveText(['1. 大概内容', '2. 图片类型', '3. 具体细节']); await expect(blocks.locator('p')).toHaveText(['一只猫趴在桌上。', '插画。']); await expect(blocks.locator('ol li')).toHaveText(['蓝色背景', '木质桌面']); expect(state.items[0].description).toBe(numbered); clean(state);
});

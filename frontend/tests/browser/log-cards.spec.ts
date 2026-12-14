import { navigateFeature } from './feature-navigation';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { expect, test as base, type Page } from '@playwright/test';

// All fixtures are MOCK / fictional QQ identities. Local dist + fail-closed route only.
const dist = resolve(fileURLToPath(new URL('../../dist/', import.meta.url)));
const artifacts = fileURLToPath(new URL('../artifacts/', import.meta.url));
const imageId = 'a'.repeat(64), brokenId = 'b'.repeat(64);
const context = { sessionKey: 'g:990001', sessionName: 'MOCK 虚构花园群', targetId: '990001', type: 'group', senderId: '990002', senderName: 'MOCK 小雨', messageId: '-600', taskId: 'MOCK-task' };
const quote = { messageId: 'MOCK-q1', senderId: '990003', senderName: 'MOCK 阿叶', text: 'MOCK 我画了一张花园配色草图，大家看看。', images: [{ id: imageId }], quoted: { messageId: 'MOCK-q2', senderId: '990004', senderName: 'MOCK 星星', text: 'MOCK 周末一起去花园吧。' } };
const incoming = { messageId: '-600', senderId: '990002', senderName: 'MOCK 小雨', text: 'MOCK @柚子，阿叶这张花园草图配色怎么样？\n我觉得暖色很适合周末。', images: [{ id: imageId }], quoted: quote };
const record = (kind: string, extra: object = {}, level = 'DEBUG') => `2026-11-08 14:35:00 [${level}] [pipeline] @event ${JSON.stringify({ v: 1, kind, message: `MOCK ${kind}`, context, ...extra })}`;
const shortMessages = [
  record('received', { context: { ...context, messageId: 'MOCK-short-1' }, source: { messageId: 'MOCK-short-1', senderId: '990002', senderName: 'MOCK 小雨', text: 'MOCK 今天阳光真好。' } }),
  record('received', { context: { ...context, messageId: 'MOCK-short-2', senderId: '990005', senderName: 'MOCK 小林' }, source: { messageId: 'MOCK-short-2', senderId: '990005', senderName: 'MOCK 小林', text: 'MOCK 晚点一起散步。' } }),
];
const initial = [...shortMessages, record('received', { source: incoming }), record('trigger', { message: '触发：被 @（100%）· MOCK', incoming }), record('processing', { incoming }), record('reply', { source: quote, incoming, reply: 'MOCK AI：这张图像是一片暖色花园。\n\n我也看到了你引用的两层对话，完整正文保留。', details: 'MOCK 请求完成，耗时 68ms' }, 'INFO')];
function crc32(bytes: Buffer) { let crc = 0xffffffff; for (const byte of bytes) { crc ^= byte; for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); } return (crc ^ 0xffffffff) >>> 0; }
function chunk(type: string, body: Buffer) { const data = Buffer.concat([Buffer.from(type), body]); const size = Buffer.alloc(4), crc = Buffer.alloc(4); size.writeUInt32BE(body.length); crc.writeUInt32BE(crc32(data)); return Buffer.concat([size, data, crc]); }
function syntheticPng() {
  const width = 480, height = 260, header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const pixels = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) { const i = y * (width * 3 + 1) + 1 + x * 3; const flower = ((x - 140) ** 2 + (y - 108) ** 2 < 3000) || ((x - 335) ** 2 + (y - 130) ** 2 < 2100); pixels[i] = flower ? 236 : 238 - y / 7; pixels[i + 1] = flower ? 146 : 205 + y / 12; pixels[i + 2] = flower ? 145 : 182; }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}
const png = syntheticPng();
const bytes = (lines: string[]) => Buffer.byteLength(lines.map(line => `${line}\n`).join(''));
type State = { lines: string[]; imageRequests: string[]; unexpected: string[] };
const test = base.extend<{ mock: State }>({ mock: async ({ page }, use) => {
  const mock: State = { lines: [...initial], imageRequests: [], unexpected: [] }; const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin === 'http://127.0.0.1:3210' && url.pathname === '/api/llm/test' && req.method() === 'POST') {
      return route.fulfill({ json: { ok: false, model: 'mock-gemini', ms: 875, error: '接口错误 HTTP 402',
        details: '主模型：mock-gemini\nHTTP 402\n上游错误码：insufficient_tokens\n上游原文：可调用模型的 tokens 不够（需要先冻结 300）。' } });
    }
    if (url.origin !== 'http://127.0.0.1:3210' || req.method() !== 'GET') { mock.unexpected.push(req.url()); return route.abort('blockedbyclient'); }
    if (url.pathname.startsWith('/api/')) {
      if (url.pathname.startsWith('/api/log-images/')) { mock.imageRequests.push(url.pathname); if (url.search) { mock.unexpected.push(req.url()); return route.abort(); } return route.fulfill({ status: url.pathname.endsWith(imageId) ? 200 : 404, contentType: 'image/png', body: url.pathname.endsWith(imageId) ? png : Buffer.alloc(0) }); }
      const send = (json: unknown) => route.fulfill({ json });
      if (url.pathname === '/api/auth/session') return send({ authenticated: true, csrfToken: 'MOCK', username: 'MOCK' });
      if (url.pathname === '/api/config') return send({ bot: { globalAutoReply: true }, llm: {model:'mock',baseUrl:'https://mock.invalid',apiKey:'mock'} });
      if (url.pathname === '/api/groups') return send({ groups: [] });
      if (url.pathname === '/api/friends') return send({ friends: [] });
      if (url.pathname === '/api/overview') return send({ status: { onebotConnected: true, selfId: '990099', reconnects: 0, lastError: '' }, stats: { messages: 4, sessions: 1 }, usage: { totalPrompt: 12, totalCompletion: 6 }, favorCount: 1, uptimeSec: 68, version: 'MOCK', masterStatus: { mode: 'none', primary: null, secondary: null } });
      if (url.pathname === '/api/logs') {
        const offset = Number(url.searchParams.get('tailOff') ?? 0); let start = 0;
        if (url.searchParams.has('tailOff')) while (start < mock.lines.length && bytes(mock.lines.slice(0, start)) < offset) start++;
        return send({ lines: mock.lines.slice(start), file: 'MOCK/fictional.log', fileSize: bytes(mock.lines), nextOffset: bytes(mock.lines) });
      }
      mock.unexpected.push(req.url()); return route.fulfill({ status: 501, json: { error: 'UNMOCKED API BLOCKED' } });
    }
    const path = resolve(dist, url.pathname === '/' ? 'index.html' : `.${url.pathname}`);
    if (!path.startsWith(`${dist}/`)) { mock.unexpected.push(path); return route.abort(); }
    try { return route.fulfill({ body: await readFile(path), contentType: ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' } as Record<string, string>)[extname(path)] ?? 'application/octet-stream' }); }
    catch { mock.unexpected.push(path); return route.abort(); }
  });
  await page.goto('/'); await expect(page.getByLabel('最近运行日志', { exact: true }).locator('.log-row')).toHaveCount(3);
  await use(mock); expect(mock.unexpected).toEqual([]); expect(errors).toEqual([]);
} });
async function full(page: Page) { await navigateFeature(page, /^日志/); return page.getByLabel('完整运行日志', { exact: true }); }
async function screenshotReady(page: Page) { await page.getByRole('button', {name:'选项',exact:true}).click(); await page.getByRole('checkbox', { name: '跟随最新', exact: true }).uncheck(); await page.getByLabel('完整运行日志', { exact: true }).evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); }); }

test('MOCK details toggle stays at top right when opened and closed on desktop and mobile', async ({ page, mock }) => {
  expect(mock.lines.length).toBeGreaterThan(0);
  await full(page); await screenshotReady(page);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    const card = page.getByLabel('完整运行日志', { exact: true }).locator('[data-level="SUCCESS"]');
    const details = card.locator(':scope > .log-content > .log-drawer > .log-details');
    const summary = card.locator(':scope > .log-content > .log-details-toggle');
    const position = () => summary.evaluate(el => {
      const r = el.getBoundingClientRect(), parent = el.closest('.log-content')!.getBoundingClientRect();
      return { top: r.top - parent.top, right: parent.right - r.right };
    });
    const before = await position();
    await summary.click(); await expect(summary).toHaveAttribute('aria-expanded', 'true'); await expect(details).toBeVisible();
    const opened = await position();
    expect(Math.abs(opened.top - before.top)).toBeLessThan(1);
    expect(Math.abs(opened.right - before.right)).toBeLessThan(1);
    expect(opened.top).toBeLessThan(4); expect(opened.right).toBeLessThan(2);
    await page.keyboard.press('Escape'); await expect(summary).toHaveAttribute('aria-expanded', 'false'); await expect(details).not.toBeVisible();
    expect(await position()).toEqual(before);
  }
});

test('MOCK compact card keeps image, nested quote, trigger and AI together in light dark and mobile', async ({ page, mock }) => {
  expect(mock.lines).toHaveLength(6);
  const recent = page.getByLabel('最近运行日志', { exact: true }); await expect(recent.locator('[data-level="SUCCESS"]')).toHaveCount(1);
  const logs = await full(page), card = logs.locator('[data-level="SUCCESS"]'); await expect(logs.locator('.log-row')).toHaveCount(3); await expect(card).toHaveCount(1);
  await expect(logs).toContainText('MOCK 今天阳光真好。'); await expect(logs).toContainText('MOCK 晚点一起散步。');
  await expect(card.locator('.log-trigger-strip')).toContainText('被 @（100%）'); await expect(card.locator('.log-processing')).toHaveText('已回复');
  await expect(card.locator('.log-source').first()).toContainText('MOCK 星星（990004）'); await expect(card).toContainText('实际回复原消息（与当前触发不同）');
  await expect(card.locator('.log-reply-body .log-message')).toHaveText('MOCK AI：这张图像是一片暖色花园。\n\n我也看到了你引用的两层对话，完整正文保留。');
  await expect(card.locator('.log-thumbnail img').first()).toHaveJSProperty('naturalWidth', 480);
  expect(await page.evaluate(() => (window as unknown as { MOCK_XSS?: boolean }).MOCK_XSS)).toBeUndefined();
  await page.setViewportSize({ width: 1440, height: 1400 }); await screenshotReady(page);
  // Capture the whole bounded-scroll content for evidence, not a clipped viewport; restore afterwards.
  const expandCapture = () => logs.evaluate(el => { el.style.height = `${el.scrollHeight}px`; });
  await expandCapture();
  for (const theme of ['light', 'dark']) { await page.evaluate(value => document.documentElement.dataset.theme = value, theme); await page.locator('.log-panel').screenshot({ path: resolve(artifacts, `log-cards-MOCK-${theme}.png`) }); }
  await page.setViewportSize({ width: 390, height: 844 }); await page.evaluate(() => document.documentElement.dataset.theme = 'light');
  await expandCapture();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: resolve(artifacts, 'log-cards-MOCK-mobile.png'), fullPage: true });

  // Common-case primary screenshot: reply targets this incoming message, one quoted image,
  // no duplicate actual-target block. Keep the complex nested/different-target evidence above.
  const compactQuote = { messageId: quote.messageId, senderId: quote.senderId, senderName: quote.senderName, text: 'MOCK 花园配色草图，大家看看。', images: [{ id: imageId }] };
  const compactIncoming = { messageId: incoming.messageId, senderId: incoming.senderId, senderName: incoming.senderName, text: 'MOCK @柚子，阿叶这张图配色怎么样？', quoted: compactQuote };
  mock.lines = [...shortMessages,
    record('received', { source: compactIncoming }),
    record('trigger', { message: '触发：被 @（100%）· MOCK', incoming: compactIncoming }),
    record('processing', { incoming: compactIncoming }),
    record('reply', { source: compactIncoming, incoming: compactIncoming, reply: 'MOCK 柚子：暖粉配浅绿很清新，适合春日花园。' }, 'INFO'),
  ];
  await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto('/'); await page.reload();
  await expect(page.getByLabel('最近运行日志', { exact: true }).locator('.log-row')).toHaveCount(3);
  const compactLogs = await full(page); await screenshotReady(page);
  const compactCard = compactLogs.locator('[data-level="SUCCESS"]');
  await expect(compactLogs.locator('.log-row')).toHaveCount(3);
  await expect(compactCard.locator('blockquote')).toHaveCount(2);
  await expect(compactCard).not.toContainText('实际回复原消息（与当前触发不同）');
  await expect(compactCard.locator('.log-thumbnail img')).toHaveJSProperty('naturalWidth', 480);
  await expect(compactCard.locator('.log-reply-body')).toContainText('MOCK 柚子：暖粉配浅绿很清新，适合春日花园。');
  await page.locator('.log-panel').screenshot({ path: resolve(artifacts, 'log-cards-MOCK-compact.png') });
  mock.lines = [...initial];
});

test('MOCK Chinese group role sits below the image and both diagnostics share a styled opt-in', async ({ page, mock }) => {
  const diagnostic = record('notice', { message: '模型调用诊断 123abc：响应未通过（68ms）', details: JSON.stringify({ id: '123abc', record: { route: 'primary', model: 'mock-gemini', outcome: 'rejected', httpStatus: 402, response: { error: 'insufficient_tokens', message: '可调用模型的 tokens 不够（需要先冻结 300）。' } } }) }, 'WARN').replace('[pipeline]', '[llm]');
  const visionDiagnostic = record('notice', { message: '识图调用诊断 456abc：响应通过' }, 'INFO').replace('[pipeline]', '[llm]');
  mock.lines = [...shortMessages, record('processing', { incoming }), record('notice', { message: '[g:990001] 群身份检测：member' }, 'INFO'), diagnostic, visionDiagnostic,
    record('reply', { source: incoming, incoming, reply: 'MOCK 图文回复', replyImages: [{ id: imageId }] }, 'INFO')];
  await page.reload();
  const recent = page.getByLabel('最近运行日志', { exact: true });
  await expect(recent.locator('.log-row')).toHaveCount(3);
  await expect(recent.getByText('群身份检测：普通成员', { exact: true })).toBeVisible();
  await expect(recent.getByText(/(?:模型|识图)调用诊断/)).toHaveCount(0);
  const logs = await full(page);
  const reply = logs.locator('.log-reply-body');
  const role = reply.getByText('群身份检测：普通成员', { exact: true });
  await expect(role).toBeVisible();
  await expect(logs.locator('.log-row')).toHaveCount(3);
  const image = reply.locator('img');
  await expect(image).toHaveJSProperty('naturalWidth', 480);
  expect((await role.boundingBox())!.y).toBeGreaterThanOrEqual((await image.boundingBox())!.y + (await image.boundingBox())!.height - 1);
  await page.getByRole('button', {name:'选项',exact:true}).click();
  const toggle = page.getByRole('checkbox', { name: '显示模型调用诊断' });
  const diagnosticLabel = toggle.locator('..');
  const wrap = page.getByRole('checkbox', { name: '自动换行' });
  const wrapLabel = wrap.locator('..');
  const style = (label: typeof diagnosticLabel) => label.evaluate(el => {
    const s = getComputedStyle(el);
    return { height: el.getBoundingClientRect().height, border: s.borderColor, radius: s.borderRadius, background: s.backgroundColor, padding: s.padding };
  });
  await expect(toggle).not.toBeChecked();
  const diagnosticRow = logs.locator('.log-row').filter({ hasText: '模型调用诊断 123abc' });
  const visionRow = logs.locator('.log-row').filter({ hasText: '识图调用诊断 456abc' });
  await expect(diagnosticRow).toHaveCount(0);
  await expect(visionRow).toHaveCount(0);
  await wrap.uncheck();
  expect(await style(diagnosticLabel)).toEqual(await style(wrapLabel));
  expect((await style(diagnosticLabel)).border).not.toBe('rgba(0, 0, 0, 0)');
  await wrap.check();
  await toggle.check();
  expect(await style(diagnosticLabel)).toEqual(await style(wrapLabel));
  await expect(diagnosticRow).toBeVisible();
  await expect(visionRow).toBeVisible();
  await diagnosticRow.getByRole('button', { name: '详情' }).click();
  await expect(diagnosticRow.locator('.log-event-details')).toContainText('上游错误码：insufficient_tokens');
  await expect(diagnosticRow.locator('.log-event-details')).toContainText('上游原文：可调用模型的 tokens 不够（需要先冻结 300）。');
  await page.keyboard.press('Escape');
  await toggle.uncheck();
  await expect(diagnosticRow).toHaveCount(0);
  await expect(visionRow).toHaveCount(0);
});

test('MOCK dashboard test displays the actual upstream 402 reason', async ({ page, mock }) => {
  expect(mock.lines.length).toBeGreaterThan(0);
  await page.getByRole('button', { name: '测试模型连通性', exact: true }).click();
  const result = page.getByRole('status').filter({ hasText: '上游错误码' });
  await expect(result).toContainText('HTTP 402');
  await expect(result).toContainText('insufficient_tokens');
  await expect(result).toContainText('需要先冻结 300');
});

test('MOCK thumbnails open original API lightbox with keyboard escape and focus return', async ({ page, mock }) => {
  const logs = await full(page); await screenshotReady(page); const thumbnail = logs.getByRole('button', { name: '放大日志图片' }).first();
  await thumbnail.click(); const dialog = page.getByRole('dialog', { name: '日志图片', exact: true }); await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('img', { name: '日志图片原图' })).toHaveAttribute('src', `/api/log-images/${imageId}`);
  await expect(dialog.getByRole('img')).toHaveJSProperty('naturalWidth', 480);
  await page.screenshot({ path: resolve(artifacts, 'log-cards-MOCK-lightbox.png'), fullPage: true });
  await page.keyboard.press('Escape'); await expect(dialog).not.toBeVisible(); await expect(thumbnail).toBeFocused();
  expect(mock.imageRequests.every(path => /^\/api\/log-images\/[a-f0-9]{64}$/.test(path))).toBe(true);
});

test('MOCK cross-batch status and late quote enrichment stay on stable frozen card without severity regression', async ({ page, mock }) => {
  mock.lines = [record('received', { source: { ...incoming, quoted: { ...quote, text: 'MOCK 引用读取中' } } }), record('processing', { incoming })];
  const logs = await full(page); await expect(logs.locator('.log-row')).toHaveCount(1); const id = await logs.locator('.log-row').getAttribute('data-log-id');
  await screenshotReady(page);
  mock.lines.push(record('reply', { source: incoming, incoming, reply: 'MOCK 完成' }, 'INFO'), record('received', { source: incoming }));
  await expect(page.locator('.log-file')).toContainText('缓存 4/1200'); await expect(logs.locator('.log-processing')).toHaveText('处理中…');
  await page.getByRole('button', { name: '跳到最新', exact: true }).click(); await expect(logs.locator('.log-row')).toHaveCount(1);
  await expect(logs.locator('.log-row')).toHaveAttribute('data-log-id', id!); await expect(logs.locator('.log-row')).toHaveAttribute('data-level', 'SUCCESS');
  await expect(logs.locator('.log-source').first()).toContainText('MOCK 我画了一张花园配色草图，大家看看。');
  await page.getByRole('searchbox', { name: '搜索日志' }).fill('MOCK 周末一起去花园'); await expect(logs.locator('.log-row')).toHaveCount(1);
  await page.getByRole('button', { name: '调试', exact: true }).click(); await expect(logs.locator('.log-row')).toHaveCount(1);
});

test('MOCK ambiguous identities remain separate; invalid and expired images fail closed with visible fault', async ({ page, mock }) => {
  mock.lines = [record('received', { source: { ...incoming, text: 'MOCK <script>window.MOCK_XSS=true</script>', images: [{ id: 'https://invalid.example/MOCK.png' }, { id: brokenId }] } }), record('reply', { incoming, reply: 'MOCK 安全回复' }), record('error', { message: 'MOCK 故障不可丢失' }, 'ERROR'), record('reply', { context: { ...context, sessionKey: 'g:990009', sessionName: 'MOCK 另一虚构群', targetId: '990009' }, reply: 'MOCK 另一群' }), record('reply', { context: { ...context, senderId: '990008', senderName: 'MOCK 歧义发送人' }, reply: 'MOCK 不同发送人' }), record('skip', { message: '未命中任何触发', context: { ...context, messageId: 'MOCK-hidden' } })];
  const logs = await full(page); await expect(logs.locator('.log-row')).toHaveCount(3);
  const card = logs.locator('[data-level="ERROR"]'); await expect(card).toContainText('MOCK 故障不可丢失'); await expect(card.locator('.log-image-unavailable')).toHaveCount(2);
  await expect(logs).not.toContainText('未命中任何触发'); expect(mock.imageRequests).toContain(`/api/log-images/${brokenId}`);
  expect(mock.imageRequests.some(path => path.includes('invalid.example'))).toBe(false);
  await expect(card).toContainText('<script>window.MOCK_XSS=true</script>'); expect(await page.evaluate(() => (window as unknown as { MOCK_XSS?: boolean }).MOCK_XSS)).toBeUndefined();
});

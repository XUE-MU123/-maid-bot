import { navigateFeature } from './feature-navigation';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import type { ReminderTask } from '../../src/lib/types';

// Local dist with ALL network intercepted. No production, model, QQ or browser downloads.
// Intentionally non-Shanghai browser zone: wall-clock inputs must still stay Beijing.
test.use({ timezoneId: 'America/Los_Angeles' });
const dist = resolve(fileURLToPath(new URL('../../dist/', import.meta.url)));
const xss = '<img src=x onerror="window.MOCK_XSS=true">MOCK正文';
const task = (index: number): ReminderTask => ({ id: `MOCK-${index}`, sessionKey: 'group:MOCK', sessionName: 'MOCK测试群', type: 'group', targetId: 'MOCK', content: index === 1 ? xss : `MOCK提醒${index}`, kind: 'daily', time: '08:30:00', weekdays: [], status: index === 2 ? 'paused' : index === 3 ? 'missed' : index === 4 ? 'uncertain' : index === 5 ? 'cancelled' : 'active', nextRunAt: Date.parse('2099-01-01T00:30:00Z'), lastRunAt: null, lastResult: 'MOCK无真实发送', creatorKind: index % 2 ? 'panel' : 'chat', creatorQq: index % 2 ? null : 'MOCK-QQ', createdAt: 0, updatedAt: 0, revision: 7 });
async function mockBuild(page: Page) {
  const panelConfig = JSON.parse(await readFile(new URL('../../../config.example.json', import.meta.url), 'utf8'));
  panelConfig.bot.globalAutoReply = true;
  panelConfig.llm.baseUrl = 'https://model.example.test/v1';
  panelConfig.llm.model = 'example-model';
  panelConfig.llm.profiles = [];
  const state = { tasks: Array.from({ length: 24 }, (_, i) => task(i + 1)), writes: [] as { path: string; method: string; body: any }[], reads: 0, aiRuns: false, listFail: false, sessionFail: false, runFail: false, saveFail: false, conflict: false, gate: undefined as Promise<void> | undefined, unexpected: [] as string[], errors: [] as string[] };
  page.on('pageerror', error => state.errors.push(error.message));
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    const send = (json: unknown, status = 200) => route.fulfill({ json, status });
    if (url.origin !== 'http://127.0.0.1:3210') { state.unexpected.push(req.url()); return route.abort(); }
    if (path.startsWith('/api/')) {
      if (req.method() === 'GET') {
        if (path === '/api/auth/session') return send({ authenticated: true, csrfToken: 'MOCK', username: 'MOCK' });
        if (path === '/api/config') return send(panelConfig);
        if (path === '/api/overview') return send({ status: { onebotConnected: true, selfId: 'MOCK', reconnects: 0, lastError: '' }, stats: { messages: 0, sessions: 2 }, usage: { totalPrompt: 0, totalCompletion: 0 }, favorCount: 0, uptimeSec: 1, masterStatus: { mode: 'none' } });
        if (path === '/api/groups') return send({ groups: [] });
        if (path === '/api/friends') return send({ friends: [] });
        if (path === '/api/logs') return send({ lines: [], file: 'MOCK', fileSize: 0, nextOffset: 0 });
        if (path === '/api/sessions') return state.sessionFail ? send({ error: 'MOCK会话失败' }, 503) : send({ sessions: [{ key: 'group:DISABLED', name: 'MOCK停用群', type: 'group', targetId: 'DISABLED', enabled: false }, { key: 'group:MOCK', name: 'MOCK测试群', type: 'group', targetId: 'MOCK', enabled: true }], counts: {} });
        if (path === '/api/reminders') { state.reads++; if (state.listFail) return send({ error: 'MOCK列表失败' }, 503); const query = url.searchParams.get('query') || '', status = url.searchParams.get('status') || '', page = Number(url.searchParams.get('page')), pageSize = Number(url.searchParams.get('pageSize')); const tasks = state.tasks.filter(item => (!query || item.content.includes(query) || item.sessionName.includes(query)) && (!status || item.status === status)); return send({ tasks: tasks.slice((page - 1) * pageSize, page * pageSize), total: tasks.length, page, pageSize }); }
        if (/^\/api\/reminders\/MOCK-\d+\/runs$/.test(path)) return state.runFail ? send({ error: 'MOCK记录失败' }, 503) : send({ runs: [{ id: 'MOCK-run', taskId: path.split('/')[3], scheduledAt: Date.parse('2026-11-10T00:30:00Z'), startedAt: Date.parse('2026-11-10T00:30:01Z'), finishedAt: null, status: state.aiRuns ? 'sending' : 'uncertain', ...(state.aiRuns ? { phase: 'executing', resultText: `AI-TASKS-MOCK 产出 ${xss}` } : {}), messageId: null, reason: `${path.split('/')[3]} ${xss}` }] });
      }
      if ((req.method() === 'POST' || req.method() === 'PUT') && path.startsWith('/api/reminders')) {
        expect(req.headers()['x-csrf-token']).toBe('MOCK'); const body = req.postDataJSON(); state.writes.push({ path, method: req.method(), body }); await state.gate;
        if (state.saveFail) return send({ error: 'MOCK保存失败' }, 503);
        if (state.conflict) return send({ error: 'MOCK revision冲突，请刷新' }, 409);
        if (path === '/api/reminders') { const created = { ...task(99), ...body, runCount: 0, endAt: body.endAt ? Date.parse(`${body.endAt}+08:00`) : body.durationDays ? Date.parse('2099-01-01T00:00:00Z') + body.durationDays * 86400_000 : null, id: `MOCK-${state.tasks.length + 1}`, revision: 1 }; state.tasks.unshift(created); return send({ task: created }); }
        const selected = state.tasks.find(item => item.id === path.split('/')[3]);
        if (!selected) return send({ error: 'MOCK未找到' }, 404);
        expect(body.expectedRevision).toBe(selected.revision);
        if (req.method() === 'PUT') Object.assign(selected, body, { maxRuns: body.maxRuns ?? null, endAt: body.endAt ? Date.parse(`${body.endAt}+08:00`) : body.durationDays ? Date.parse('2099-01-01T00:00:00Z') + body.durationDays * 86400_000 : null });
        else selected.status = path.endsWith('/pause') ? 'paused' : path.endsWith('/resume') ? 'active' : 'cancelled';
        selected.revision++; return send({ task: selected });
      }
      state.unexpected.push(`${req.method()} ${path}`); return send({ error: 'UNMOCKED BLOCKED' }, 501);
    }
    const file = resolve(dist, path === '/' ? 'index.html' : `.${path}`);
    if (req.method() !== 'GET' || !file.startsWith(`${dist}/`)) { state.unexpected.push(req.url()); return route.abort(); }
    try { return route.fulfill({ body: await readFile(file), contentType: ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' } as Record<string, string>)[extname(file)] ?? 'application/octet-stream' }); }
    catch { state.unexpected.push(file); return route.abort(); }
  });
  await page.goto('/'); await navigateFeature(page, /^定时任务/); await expect(page.locator('.reminder-item')).toHaveCount(20); return state;
}
const row = (page: Page, index = 0) => page.locator('.reminders-page > .ui-card .reminder-item').nth(index);
function clean(state: Awaited<ReturnType<typeof mockBuild>>) { expect(state.unexpected).toEqual([]); expect(state.errors).toEqual([]); expect(state.writes.some(write => /delete|run$|execute/.test(write.path))).toBe(false); }
async function newDraft(page: Page) { await page.getByRole('button', { name: '新建任务', exact: true }).click(); return page.locator('.reminder-editor'); }
async function dailyDraft(page: Page) { const editor = await newDraft(page); await editor.getByLabel('目标会话（必选）').selectOption('group:MOCK'); await editor.getByLabel('提醒正文（纯文本）').fill('MOCK新建正文'); await editor.getByLabel('计划类型').selectOption('daily'); await editor.getByLabel('北京时间时分秒').fill('09:10:11'); return editor; }

test('MOCK CRUD / ISO weekdays / ref write lock / validation / cancel retains record', async ({ page }) => {
  const state = await mockBuild(page); const editor = await newDraft(page);
  await expect(editor.getByLabel('目标会话（必选）')).toHaveValue(''); await expect(editor.getByRole('option', { name: /MOCK停用群/ })).toHaveText(/已停用/);
  await editor.getByRole('button', { name: '保存任务' }).click(); await expect(editor.getByRole('alert')).toContainText('已有'); expect(state.writes).toHaveLength(0);
  await editor.getByLabel('目标会话（必选）').selectOption('group:MOCK'); await editor.getByLabel('提醒正文（纯文本）').fill('MOCK新建周计划'); await editor.getByLabel('计划类型').selectOption('weekly'); await editor.getByLabel('北京时间时分秒').fill('09:10:11');
  await editor.getByRole('button', { name: '保存任务' }).click(); await expect(editor.getByRole('alert')).toContainText('每周'); await editor.getByRole('checkbox', { name: '周一' }).check(); await editor.getByRole('checkbox', { name: '周日' }).check();
  await editor.getByLabel('提醒正文（纯文本）').fill('😀'.repeat(2001)); await editor.getByRole('button', { name: '保存任务' }).click(); await expect(editor.getByRole('alert')).toContainText('2000'); expect(state.writes).toHaveLength(0); await editor.getByLabel('提醒正文（纯文本）').fill('MOCK新建周计划');
  let finish!: () => void; state.gate = new Promise(resolve => { finish = resolve; }); await editor.getByRole('button', { name: '保存任务' }).click(); await expect(editor.getByLabel('提醒正文（纯文本）')).toBeDisabled();
  await editor.locator('form').evaluate(form => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); }); expect(state.writes).toHaveLength(1); finish(); await expect(editor).toHaveCount(0);
  expect(state.writes[0].body).toEqual({ sessionKey: 'group:MOCK', mode: 'text', content: 'MOCK新建周计划', kind: 'weekly', time: '09:10:11', weekdays: [1, 7] });
  await expect(row(page)).toContainText('MOCK新建周计划'); await row(page).getByRole('button', { name: '编辑任务' }).click(); const edit = page.locator('.reminder-editor'); await edit.getByLabel('提醒正文（纯文本）').fill('MOCK已编辑'); await edit.getByRole('button', { name: '保存任务' }).click(); await expect(edit).toHaveCount(0); expect(state.writes[1].body.expectedRevision).toBe(1); expect(state.writes[1].method).toBe('PUT');
  await expect(row(page)).toContainText('MOCK已编辑'); await row(page).getByRole('button', { name: '取消任务', exact: true }).click(); const confirm = page.getByRole('dialog', { name: '取消定时任务', exact: true }); expect(state.writes).toHaveLength(2); await confirm.getByRole('button', { name: '返回' }).click(); expect(state.writes).toHaveLength(2);
  await row(page).getByRole('button', { name: '取消任务', exact: true }).click(); await confirm.getByRole('button', { name: '确认取消任务' }).click(); await expect(confirm).not.toBeVisible(); await expect(row(page)).toContainText('已取消'); await expect(row(page).getByRole('button', { name: '恢复任务' })).toHaveCount(0); expect(state.tasks).toHaveLength(25); clean(state);
});

test('MOCK polling, errors, revision conflicts and page switching preserve draft; discard is explicit', async ({ page }) => {
  await page.clock.install(); const state = await mockBuild(page); await row(page).getByRole('button', { name: '编辑任务' }).click(); const editor = page.locator('.reminder-editor'); await editor.getByLabel('提醒正文（纯文本）').fill('MOCK未保存草稿');
  const before = state.reads; await page.clock.fastForward(11_000); await expect.poll(() => state.reads).toBeGreaterThan(before); await expect(editor.getByLabel('提醒正文（纯文本）')).toHaveValue('MOCK未保存草稿');
  state.listFail = true; state.sessionFail = true; await page.getByRole('button', { name: '刷新任务', exact: true }).click(); await expect(page.locator('.reminders-page')).toContainText('MOCK列表失败'); await expect(editor).toContainText('MOCK会话失败'); await expect(editor.getByLabel('提醒正文（纯文本）')).toHaveValue('MOCK未保存草稿');
  await navigateFeature(page, /^总览/); await navigateFeature(page, /^定时任务/); await expect(editor.getByLabel('提醒正文（纯文本）')).toHaveValue('MOCK未保存草稿');
  state.listFail = false; state.sessionFail = false; await page.getByRole('button', { name: '刷新任务', exact: true }).click(); await expect(editor.getByRole('button', { name: '保存任务' })).toBeEnabled();
  state.conflict = true; await editor.getByRole('button', { name: '保存任务' }).click(); await expect(editor.getByRole('alert')).toContainText('revision冲突'); await expect(editor.getByLabel('提醒正文（纯文本）')).toHaveValue('MOCK未保存草稿'); expect(state.writes[0].body.expectedRevision).toBe(7);
  state.conflict = false; state.saveFail = true; await editor.getByRole('button', { name: '保存任务' }).click(); await expect(editor.getByRole('alert')).toContainText('MOCK保存失败');
  await editor.getByRole('button', { name: '关闭草稿' }).click(); const discard = page.getByRole('dialog', { name: '放弃未保存的任务？' }); await discard.getByRole('button', { name: '继续编辑' }).click(); await expect(editor.getByLabel('提醒正文（纯文本）')).toHaveValue('MOCK未保存草稿'); await editor.getByRole('button', { name: '关闭草稿' }).click(); await discard.getByRole('button', { name: '放弃草稿' }).click(); await expect(editor).toHaveCount(0); clean(state);
});

test('MOCK pause/resume synchronous lock and terminal states only copy, never retry', async ({ page }) => {
  const state = await mockBuild(page); let finish!: () => void; state.gate = new Promise(resolve => { finish = resolve; }); const pause = row(page).getByRole('button', { name: '暂停任务' }); await pause.click(); await expect(pause).toBeDisabled(); await pause.evaluate(button => { button.dispatchEvent(new MouseEvent('click', { bubbles: true })); }); expect(state.writes).toHaveLength(1); finish(); await expect(row(page).getByRole('button', { name: '恢复任务' })).toBeVisible();
  await row(page).getByRole('button', { name: '恢复任务' }).click(); await expect(row(page).getByRole('button', { name: '暂停任务' })).toBeVisible(); expect(state.writes[1].body).toEqual({ expectedRevision: 8 });
  for (const index of [2, 3, 4]) { await expect(row(page, index).getByRole('button', { name: '恢复任务' })).toHaveCount(0); await expect(row(page, index).getByRole('button', { name: '编辑任务' })).toHaveCount(0); await expect(row(page, index).getByRole('button', { name: '取消任务', exact: true })).toHaveCount(0); }
  await row(page, 2).getByRole('button', { name: '复制新建' }).click(); const editor = page.locator('.reminder-editor'); await expect(editor.getByLabel('提醒正文（纯文本）')).toHaveValue('MOCK提醒3'); await editor.getByRole('button', { name: '保存任务' }).click(); await expect(editor).toHaveCount(0); expect(state.writes.at(-1)!.path).toBe('/api/reminders'); expect(state.writes.at(-1)!.body.expectedRevision).toBeUndefined(); clean(state);
});

test('MOCK server pagination/search/filter and runs error recovery with literal XSS', async ({ page }) => {
  const state = await mockBuild(page); await expect(row(page)).toContainText(xss); await expect(page.locator('.reminder-list img, .reminder-list script')).toHaveCount(0);
  await page.getByRole('button', { name: '下一页', exact: true }).click(); await expect(page.locator('.reminder-item')).toHaveCount(4); await expect(page.getByRole('navigation', { name: '定时任务分页' })).toContainText('第 2 / 2 页');
  await page.getByRole('searchbox', { name: '搜索定时任务' }).fill('MOCK提醒24'); await expect(page.locator('.reminder-item')).toHaveCount(1); await expect(page.getByRole('navigation', { name: '定时任务分页' })).toContainText('第 1 / 1 页');
  await page.getByRole('searchbox', { name: '搜索定时任务' }).fill(''); await page.getByRole('combobox', { name: '任务状态筛选' }).selectOption('paused'); await expect(page.locator('.reminder-item')).toHaveCount(1); await expect(row(page)).toContainText('MOCK提醒2');
  state.runFail = true; await row(page).getByRole('button', { name: '执行记录' }).click(); const modal = page.getByRole('dialog', { name: '任务执行记录' }); await expect(modal.getByRole('alert')).toContainText('MOCK记录失败'); state.runFail = false; await modal.getByRole('button', { name: '刷新执行记录' }).click(); await expect(modal).toContainText(xss); await expect(modal).toContainText('2026/11/10 08:30:00'); await expect(modal.locator('img, script')).toHaveCount(0); expect(await page.evaluate(() => (window as any).MOCK_XSS)).toBeUndefined(); await page.keyboard.press('Escape'); await page.getByRole('combobox', { name: '任务状态筛选' }).selectOption(''); await expect(page.locator('.reminders-page .reminder-item')).toHaveCount(20); await row(page).getByRole('button', { name: '执行记录' }).click(); await expect(modal.locator('.reminder-meta')).toContainText('MOCK-1'); await expect(modal.locator('.reminder-meta')).not.toContainText('MOCK-2'); expect(state.writes).toEqual([]); clean(state);
});

test('MOCK single date preserves Shanghai wall clock and omits unrelated fields', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' }); const state = await mockBuild(page); const editor = await newDraft(page); await editor.getByLabel('目标会话（必选）').selectOption('group:MOCK'); await editor.getByLabel('提醒正文（纯文本）').fill('MOCK单次'); await editor.getByLabel('北京时间日期时间').fill('2099-01-01T08:30:22'); await editor.getByRole('button', { name: '保存任务' }).click(); await expect(editor).toHaveCount(0); expect(state.writes[0].body).toEqual({ sessionKey: 'group:MOCK', mode: 'text', content: 'MOCK单次', kind: 'once', runAt: '2099-01-01T08:30:22' }); clean(state);
});

test('AI-TASKS-MOCK generic instruction / interval / combined caps / Beijing edits / safe runs and copy', async ({ page }) => {
  const state = await mockBuild(page); const editor = await newDraft(page);
  await editor.getByLabel('目标会话（必选）').selectOption('group:MOCK'); await editor.getByLabel('任务模式', { exact: true }).selectOption('ai');
  await expect(editor.getByLabel('提醒正文（纯文本）')).toHaveCount(0); await expect(editor).toContainText('不是成品');
  await editor.getByLabel('任务指令', { exact: true }).fill('AI-TASKS-MOCK 请按执行时资料写一段问候，可使用已接入只读工具；不可用则说明。');
  await editor.getByLabel('计划类型').selectOption('interval'); await editor.getByLabel('固定间隔（秒）').fill('59');
  await editor.getByRole('button', { name: '保存任务' }).click(); await expect(editor.getByRole('alert')).toContainText('固定间隔'); expect(state.writes).toHaveLength(0);
  await editor.getByLabel('固定间隔（秒）').fill('90'); await editor.getByLabel('执行次数上限（可选）').fill('4'); await editor.getByLabel('持续天数（可选）').fill('2');
  await expect(editor.getByLabel('截止时间（北京时间，可选）')).toBeDisabled(); await editor.getByRole('button', { name: '保存任务' }).click(); await expect(editor).toHaveCount(0);
  expect(state.writes[0].body).toEqual({ sessionKey: 'group:MOCK', mode: 'ai', content: 'AI-TASKS-MOCK 请按执行时资料写一段问候，可使用已接入只读工具；不可用则说明。', kind: 'interval', intervalSeconds: 90, maxRuns: 4, durationDays: 2 });
  await expect(row(page)).toContainText('AI任务'); await expect(row(page)).toContainText('每隔 90 秒'); await expect(row(page)).toContainText('已执行 0 次 / 最多 4 次 · 剩余 4 次');
  state.tasks[0].runCount = 2; await page.getByRole('button', { name: '刷新任务', exact: true }).click(); await expect(row(page)).toContainText('已执行 2 次');
  await row(page).getByRole('button', { name: '编辑任务' }).click(); await expect(editor.getByLabel('截止时间（北京时间，可选）')).toHaveValue('2099-01-03T08:00'); await expect(editor.getByLabel('持续天数（可选）')).toBeDisabled();
  await editor.getByLabel('截止时间（北京时间，可选）').fill('2099-01-04T09:10:11'); await editor.getByRole('button', { name: '保存任务' }).click(); await expect(editor).toHaveCount(0);
  expect(state.writes[1].body.endAt).toBe('2099-01-04T09:10:11'); expect(state.writes[1].body.expectedRevision).toBe(1); expect(state.writes[1].body.runCount).toBeUndefined(); expect(state.tasks[0].runCount).toBe(2);
  await row(page).getByRole('button', { name: '编辑任务' }).click(); await editor.getByLabel('截止时间（北京时间，可选）').fill(''); await editor.getByLabel('执行次数上限（可选）').fill(''); await editor.getByRole('button', { name: '保存任务' }).click(); await expect(editor).toHaveCount(0);
  expect(state.writes[2].body).not.toHaveProperty('endAt'); expect(state.writes[2].body).not.toHaveProperty('durationDays'); expect(state.writes[2].body).not.toHaveProperty('maxRuns'); expect(state.tasks[0].runCount).toBe(2);
  await expect(row(page)).toContainText('已执行 2 次 · 不限次数'); await expect(row(page)).toContainText('未设置');
  await page.getByRole('searchbox', { name: '搜索定时任务' }).fill('AI-TASKS-MOCK'); await expect(page.locator('.reminder-item')).toHaveCount(1);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/AI-TASKS-MOCK-list-1440.png', import.meta.url)) });
  state.aiRuns = true; await row(page).getByRole('button', { name: '执行记录' }).click(); const modal = page.getByRole('dialog', { name: '任务执行记录' }); await expect(modal).toContainText('AI执行中'); await expect(modal).toContainText(`AI-TASKS-MOCK 产出 ${xss}`); await expect(modal.locator('img, script')).toHaveCount(0);
  await page.screenshot({ path: fileURLToPath(new URL('../artifacts/AI-TASKS-MOCK-runs-1440.png', import.meta.url)) }); await page.keyboard.press('Escape');
  state.tasks[0].status = 'completed'; await page.getByRole('button', { name: '刷新任务', exact: true }).click(); await expect(row(page).getByRole('button', { name: '编辑任务' })).toHaveCount(0); await expect(row(page).getByRole('button', { name: '恢复任务' })).toHaveCount(0);
  await row(page).getByRole('button', { name: '复制新建' }).click(); await expect(editor.getByLabel('任务模式', { exact: true })).toHaveValue('ai'); await editor.getByRole('button', { name: '保存任务' }).click(); await expect(editor).toHaveCount(0); expect(state.writes[3].path).toBe('/api/reminders'); expect(state.writes[3].body).not.toHaveProperty('runCount'); expect(state.tasks[0].runCount).toBe(0); clean(state);
});

for (const width of [1440, 390, 280]) test(`AI-TASKS-MOCK ${width}px AI interval editor geometry`, async ({ page }) => {
  await page.setViewportSize({ width, height: 1000 }); const state = await mockBuild(page); const editor = await newDraft(page);
  await editor.getByLabel('目标会话（必选）').selectOption('group:MOCK'); await editor.getByLabel('任务模式', { exact: true }).selectOption('ai'); await editor.getByLabel('任务指令', { exact: true }).fill('AI-TASKS-MOCK 到点重新写一段问候'); await editor.getByLabel('计划类型').selectOption('interval'); await editor.getByLabel('固定间隔（秒）').fill('3600'); await editor.getByLabel('执行次数上限（可选）').fill('7'); await editor.getByLabel('持续天数（可选）').fill('3');
  const contained = async () => { expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true); for (const input of await editor.locator('input, select, textarea').all()) { const rect = await input.boundingBox(); if (rect) { expect(rect.x).toBeGreaterThanOrEqual(0); expect(rect.x + rect.width).toBeLessThanOrEqual(width + 1); } } };
  await editor.scrollIntoViewIfNeeded(); await contained(); await page.screenshot({ path: fileURLToPath(new URL(`../artifacts/AI-TASKS-MOCK-editor-${width}-light.png`, import.meta.url)) }); await page.getByRole('button', { name: '切换主题', exact: true }).click(); await editor.scrollIntoViewIfNeeded(); await contained(); await page.screenshot({ path: fileURLToPath(new URL(`../artifacts/AI-TASKS-MOCK-editor-${width}-dark.png`, import.meta.url)) }); expect(state.writes).toHaveLength(0); clean(state);
});

for (const width of [1440, 390, 280]) test(`MOCK ${width}px mobile/light/dark/editor geometry`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 }); const state = await mockBuild(page);
  const contained = async () => { expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true); for (const card of await page.locator('.reminders-page .ui-card').all()) { const rect = await card.boundingBox(); if (rect) { expect(rect.x).toBeGreaterThanOrEqual(0); expect(rect.x + rect.width).toBeLessThanOrEqual(width + 1); } } };
  await contained(); await page.screenshot({ path: fileURLToPath(new URL(`../artifacts/reminders-${width}-light-MOCK.png`, import.meta.url)) }); await page.getByRole('button', { name: '切换主题', exact: true }).click(); await contained(); await page.screenshot({ path: fileURLToPath(new URL(`../artifacts/reminders-${width}-dark-MOCK.png`, import.meta.url)) }); const editor = await dailyDraft(page); await editor.scrollIntoViewIfNeeded(); await contained(); if (width === 390) await page.screenshot({ path: fileURLToPath(new URL('../artifacts/reminders-editor-390-MOCK.png', import.meta.url)) }); clean(state);
});

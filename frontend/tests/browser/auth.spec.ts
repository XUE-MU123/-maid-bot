import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test as base, type Page } from '@playwright/test';
import type { Config } from '../../src/lib/types';

type ApiCall = { path: string; method: string; body: Record<string, unknown>; csrf?: string };
type AuthMock = {
  authenticated: boolean; expired: boolean; loginFailures: number; sessionFailures: number;
  sessionGate?: Promise<void>; loginGate?: Promise<void>;
  calls: ApiCall[]; privateBeforeAuth: string[]; unexpected: string[]; appChunks: string[];
};
const origin = 'http://127.0.0.1:3210';
const password = 'MOCK-only-password-never-persist-7351';
const csrfToken = 'mocktoken';

const test = base.extend<{ auth: AuthMock }>({
  auth: async ({ page }, use) => {
    const state: AuthMock = { authenticated: false, expired: false, loginFailures: 0, sessionFailures: 0, calls: [], privateBeforeAuth: [], unexpected: [], appChunks: [] };
    // Only an example file, never production configuration or credentials.
    const config = JSON.parse(await readFile(new URL('../../../config.example.json', import.meta.url), 'utf8')) as Config;
    config.llm.baseUrl = 'https://mock-auth.invalid/v1'; config.llm.apiKey = ''; config.llm.model = 'mock-auth-model'; config.llm.profiles = [];
    config.persona.systemPrompt = 'MOCK saved persona'; config.bot.globalAutoReply = true;
    config.bot.masterRoles = { primaryId: '', secondaryId: '', dualEnabled: false }; config.bot.masterIds = [];
    const pageErrors: string[] = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    // Observe only local built assets; API mocks below still fail closed for every method.
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.origin === origin && /\/App-[^/]+\.js$/.test(url.pathname)) state.appChunks.push(url.pathname);
    });
    // Every API method is intercepted before navigation; NEVER forward to a real API.
    await page.route('**/api/**', async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const method = request.method();
      const call: ApiCall = { path, method, body: request.postData() ? request.postDataJSON() : {}, csrf: request.headers()['x-csrf-token'] };
      state.calls.push(call);
      const respond = (data: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
      if (path === '/api/auth/session' && method === 'GET') {
        await state.sessionGate;
        if (state.sessionFailures > 0) { state.sessionFailures--; return respond({ error: 'MOCK session unavailable' }, 503); }
        return respond(state.authenticated ? { authenticated: true, username: 'laoda', csrfToken } : { authenticated: false });
      }
      if (path === '/api/auth/login' && method === 'POST') {
        expect(call.csrf, 'Anonymous login must not reuse a previous session token').toBeUndefined();
        await state.loginGate;
        if (state.loginFailures > 0) { state.loginFailures--; return respond({ error: 'MOCK 账号或密码错误' }, 401); }
        if (call.body.username !== 'laoda' || call.body.password !== password) return respond({ error: 'MOCK 账号或密码错误' }, 401);
        state.authenticated = true; state.expired = false;
        return respond({ authenticated: true, username: 'laoda', csrfToken });
      }
      if (path === '/api/auth/logout' && method === 'POST') {
        expect(call.csrf, 'Logout must carry the authenticated session CSRF token').toBe(csrfToken);
        state.authenticated = false;
        return respond({ authenticated: false });
      }
      if (!path.startsWith('/api/auth/')) {
        if (!state.authenticated) {
          state.privateBeforeAuth.push(`${method} ${path}`);
          return respond({ error: 'MOCK 尚未登录' }, 401);
        }
        if (state.expired) { state.authenticated = false; return respond({ error: 'MOCK 登录已过期' }, 401); }
        if (!['GET', 'HEAD'].includes(method)) expect(call.csrf, `${method} ${path} requires CSRF`).toBe(csrfToken);
        // Minimal dashboard/settings read contracts, not a second copy of the panel fixture.
        if (method === 'GET') {
          if (path === '/api/config') return respond(config);
          if (path === '/api/overview') return respond({ status: { onebotConnected: true, selfId: '900000', reconnects: 0, lastError: '' }, stats: { messages: 1234, sessions: 0 }, usage: { totalPrompt: 100, totalCompletion: 20 }, favorCount: 0, uptimeSec: 60, version: '0.1.1-auth-mock', masterStatus: { mode: 'none', primary: null, secondary: null } });
          if (path === '/api/groups') return respond({ groups: [] });
          if (path === '/api/friends') return respond({ friends: [] });
          if (path === '/api/logs') return respond({ lines: ['2026-01-01 16:00:00 [INFO] [auth] MOCK private log'], fileSize: 70, nextOffset: 70, file: 'MOCK/auth.log' });
        }
      }
      state.unexpected.push(`${method} ${path}`);
      return respond({ error: `Unmocked API blocked: ${method} ${path}` }, 501);
    });
    if (process.env.PANEL_LOCAL_BUILD === '1') {
      const dist = fileURLToPath(new URL('../../dist/', import.meta.url));
      await page.route(url => url.origin === origin && !url.pathname.startsWith('/api/'), async route => {
        const pathname = new URL(route.request().url()).pathname;
        const path = resolve(dist, pathname === '/' ? 'index.html' : `.${pathname}`);
        if (!path.startsWith(dist)) return route.abort('blockedbyclient');
        const contentType = ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' } as Record<string, string>)[extname(path)];
        return route.fulfill({ body: await readFile(path), contentType });
      });
    }
    // Only deployed HTML/static assets may leave the browser; external assets fail closed too.
    await page.route(url => url.origin !== origin && !url.pathname.startsWith('/api/'), route => route.abort('blockedbyclient'));
    await use(state);
    expect(state.unexpected, 'All API requests require an explicit synthetic mock').toEqual([]);
    expect(pageErrors, 'No client-side exceptions').toEqual([]);
  },
});

const loginHeading = (page: Page) => page.getByRole('heading', { name: '女仆大总管', exact: true });
const accountInput = (page: Page) => page.getByLabel('账号', { exact: true });
const passwordInput = (page: Page) => page.getByLabel('密码', { exact: true });
const loginButton = (page: Page) => page.getByRole('button', { name: '进入控制台', exact: true });
const privateCalls = (auth: AuthMock) => auth.calls.filter(call => !call.path.startsWith('/api/auth/'));
const loginCalls = (auth: AuthMock) => auth.calls.filter(call => call.path === '/api/auth/login');
function deferred() { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve; }); return { promise, release }; }
async function fillCredentials(page: Page) { await accountInput(page).fill('laoda'); await passwordInput(page).fill(password); }
async function login(page: Page) {
  await expect(loginHeading(page)).toBeVisible();
  await fillCredentials(page);
  await loginButton(page).click();
  await expect(page.locator('.topbar-title')).toHaveText('总览');
  await expect(loginHeading(page)).toHaveCount(0);
}
async function navigateSettings(page: Page) {
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: /^设置/ }).click();
  await page.getByRole('button', { name: '人格与触发', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '系统人格提示词', exact: true })).toHaveValue('MOCK saved persona');
}
async function expectNoPasswordStorage(page: Page) {
  const storage = await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } }));
  expect(JSON.stringify(storage)).not.toContain(password);
  expect(Object.keys(storage.local).join(' ')).not.toMatch(/password|csrf|token/i);
}
async function expectNoOverflow(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
}

// A deferred session makes the initial authentication boundary observable, not just a fast-response race.
test('pending and anonymous session never fetch the App chunk, mount App or request private APIs', async ({ page, auth }) => {
  const gate = deferred(); auth.sessionGate = gate.promise;
  await page.goto('/');
  await expect.poll(() => auth.calls.filter(call => call.path === '/api/auth/session').length).toBeGreaterThan(0);
  await expect(page.locator('.app-shell')).toHaveCount(0);
  expect(privateCalls(auth)).toEqual([]);
  expect(auth.appChunks, 'Pending session must not preload the private App bundle').toEqual([]);
  gate.release();
  await expect(loginHeading(page)).toBeVisible();
  await expect(accountInput(page)).toHaveAttribute('autocomplete', 'username');
  await expect(passwordInput(page)).toHaveAttribute('type', 'password');
  await expect(passwordInput(page)).toHaveAttribute('autocomplete', 'current-password');
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(privateCalls(auth)).toEqual([]);
  expect(auth.privateBeforeAuth).toEqual([]);
  expect(auth.appChunks, 'Anonymous login must not preload the private App bundle').toEqual([]);
  await login(page);
  await expect.poll(() => auth.appChunks.length, { message: 'Successful authentication should fetch the deferred App bundle' }).toBeGreaterThan(0);
  expect(auth.privateBeforeAuth).toEqual([]);
});

test('session check failure stays closed and an explicit retry recovers the login screen', async ({ page, auth }) => {
  // More than StrictMode's two mount requests: remain failed until the user explicitly retries.
  auth.sessionFailures = 10;
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('登录状态读取失败');
  await expect(page.locator('.app-shell')).toHaveCount(0);
  expect(privateCalls(auth)).toEqual([]);
  expect(auth.appChunks, 'Failed session bootstrap must not fetch App').toEqual([]);
  auth.sessionFailures = 0;
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(loginHeading(page)).toBeVisible();
  expect(privateCalls(auth)).toEqual([]);
  expect(auth.appChunks, 'Retrying an anonymous session must remain bundle-gated').toEqual([]);
  await login(page);
  await expect.poll(() => auth.appChunks.length).toBeGreaterThan(0);
  expect(auth.privateBeforeAuth).toEqual([]);
});

test('wrong credentials show an error and Enter retries without storing the password', async ({ page, auth }) => {
  auth.loginFailures = 1;
  await page.goto('/'); await fillCredentials(page);
  await passwordInput(page).press('Enter');
  await expect(page.getByRole('alert')).toContainText('登录未成功，请检查账号和密码，或稍后重试。');
  await expect(passwordInput(page)).toHaveValue('');
  await expect(loginButton(page)).toBeEnabled();
  expect(loginCalls(auth)).toHaveLength(1);
  expect(privateCalls(auth)).toEqual([]);
  await expectNoPasswordStorage(page);
  await fillCredentials(page); await passwordInput(page).press('Enter');
  await expect(page.locator('.topbar-title')).toHaveText('总览');
  expect(loginCalls(auth)).toHaveLength(2);
  expect(loginCalls(auth)[1].body).toEqual({ username: 'laoda', password });
  expect(auth.privateBeforeAuth).toEqual([]);
  await expectNoPasswordStorage(page);
});

test('busy login disables submit and rejects duplicate form submissions', async ({ page, auth }) => {
  const gate = deferred(); auth.loginGate = gate.promise;
  await page.goto('/'); await fillCredentials(page); await loginButton(page).click();
  await expect.poll(() => loginCalls(auth).length).toBe(1);
  const submit = page.locator('form button[type="submit"]');
  await expect(submit).toBeDisabled();
  await page.locator('form').evaluate(form => { (form as HTMLFormElement).requestSubmit(); (form as HTMLFormElement).requestSubmit(); });
  await page.keyboard.press('Enter');
  expect(loginCalls(auth)).toHaveLength(1);
  expect(privateCalls(auth)).toEqual([]);
  gate.release();
  await expect(page.locator('.topbar-title')).toHaveText('总览');
  expect(loginCalls(auth)).toHaveLength(1);
});

test('logout carries CSRF, removes private UI and destroys unsaved frontend state', async ({ page, auth }) => {
  await page.goto('/'); await login(page); await navigateSettings(page);
  const draft = 'MOCK private unsaved draft must be destroyed';
  await page.getByRole('textbox', { name: '系统人格提示词', exact: true }).fill(draft);
  await page.getByRole('button', { name: '退出登录', exact: true }).click();
  await expect(loginHeading(page)).toBeVisible();
  await expect(page.locator('.app-shell')).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: '主导航' })).toHaveCount(0);
  await expect(page.locator('textarea')).toHaveCount(0);
  expect(auth.authenticated).toBe(false);
  const logout = auth.calls.filter(call => call.path === '/api/auth/logout');
  expect(logout).toHaveLength(1); expect(logout[0].csrf).toBe(csrfToken);
  const privateCount = privateCalls(auth).length;
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(privateCalls(auth)).toHaveLength(privateCount);
  await login(page); await navigateSettings(page);
  await expect(page.getByRole('textbox', { name: '系统人格提示词', exact: true })).not.toHaveValue(draft);
  await expectNoPasswordStorage(page);
});

test('refresh restores authenticated server session without another login', async ({ page, auth }) => {
  await page.goto('/'); await login(page);
  const logins = loginCalls(auth).length;
  await page.reload();
  await expect(page.locator('.topbar-title')).toHaveText('总览');
  await expect(page.getByRole('button', { name: '退出登录', exact: true })).toBeVisible();
  expect(loginCalls(auth)).toHaveLength(logins);
  expect(auth.calls.filter(call => call.path === '/api/auth/session').length).toBeGreaterThanOrEqual(2);
  expect(auth.privateBeforeAuth).toEqual([]);
  await expectNoPasswordStorage(page);
});

test('private API 401 expires the gate and clears drafts before a fresh login', async ({ page, auth }) => {
  await page.goto('/'); await login(page); await navigateSettings(page);
  await page.getByRole('textbox', { name: '系统人格提示词', exact: true }).fill('MOCK expired private draft');
  auth.expired = true;
  // Returning to Dashboard starts real application reads; no synthetic DOM event bypasses the API helper.
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: /^总览/ }).click();
  await expect(loginHeading(page)).toBeVisible();
  await expect(page.locator('.app-shell')).toHaveCount(0);
  await expect(page.locator('textarea')).toHaveCount(0);
  await expect(page.getByText('MOCK private log', { exact: true })).toHaveCount(0);
  expect(auth.authenticated).toBe(false);
  await login(page); await navigateSettings(page);
  await expect(page.getByRole('textbox', { name: '系统人格提示词', exact: true })).toHaveValue('MOCK saved persona');
  await expectNoPasswordStorage(page);
});

type BackgroundFrame = { arcs: number[][]; glows: number[][]; lines: number[][] };
type BackgroundProbe = { step: (stamp: number) => BackgroundFrame; read: () => BackgroundFrame; restore: () => void };
declare global { interface Window { __backgroundProbe: BackgroundProbe } }

test('login is responsive and theme selection persists', async ({ page, auth }) => {
  expect(auth.authenticated).toBe(false);
  for (const width of [280, 390, 680, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/');
    await expect(loginHeading(page)).toBeVisible();
    await expect(loginButton(page)).toBeInViewport();
    await expectNoOverflow(page);
  }
  await page.screenshot({ path: fileURLToPath(new URL('../../test-results/workspace-login.png', import.meta.url)) });
  await page.getByRole('button', { name: '切换到深色主题' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute('content', 'dark');
  await page.reload();
  await expect(page.getByRole('button', { name: '切换到浅色主题' })).toBeVisible();
});

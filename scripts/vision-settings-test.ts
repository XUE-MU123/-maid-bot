// Offline vision settings regressions: synthetic temporary configuration/database and loopback panel only.
// No production files, OneBot/QQ, browser, or upstream LLM requests. Run: node scripts/vision-settings-test.ts
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { DEFAULT_CONFIG, loadConfig, saveConfig } from '../src/core/config.ts';
import { openDb } from '../src/core/db.ts';
import type { Config } from '../src/core/types.ts';
import type { OneBotClient } from '../src/onebot/client.ts';
import { startPanel } from '../src/server/panel.ts';

const root = mkdtempSync(join(tmpdir(), 'maid-vision-settings-'));
const configPath = join(root, 'config.json');
let checks = 0;
function check(label: string, fn: () => void) { fn(); checks++; console.log(`PASS ${label}`); }
let panel: Awaited<ReturnType<typeof startPanel>> | undefined;
let db: ReturnType<typeof openDb> | undefined;
try {
  check('new configuration defaults group recognition to on-demand', () => {
    assert.equal(DEFAULT_CONFIG.vision.groupAutoDescribe, false);
    assert.equal(loadConfig(root).config.vision.groupAutoDescribe, false);
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).vision.groupAutoDescribe, false);
  });
  check('legacy missing vision field is filled and persisted as false', () => {
    const legacy = structuredClone(DEFAULT_CONFIG);
legacy.bot.globalAutoReply = true;
    delete (legacy.vision as Partial<Config['vision']>).groupAutoDescribe;
    writeFileSync(configPath, JSON.stringify(legacy));
    const loaded = loadConfig(root);
    assert.equal(loaded.config.vision.groupAutoDescribe, false);
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).vision.groupAutoDescribe, false);
    assert.equal(loaded.config.bot.globalAutoReply, legacy.bot.globalAutoReply);
    assert.deepEqual(loaded.config.defaults, legacy.defaults);
  });
  check('previous standalone settings are retained with the new switch off', () => {
    const raw = structuredClone(DEFAULT_CONFIG);
raw.bot.globalAutoReply = true;
    delete (raw.vision as Partial<Config['vision']>).useSeparateApi;
    Object.assign(raw.vision, { baseUrl: 'https://vision.invalid/v1beta', apiKey: 'synthetic-vision-key', protocol: 'gemini' });
    writeFileSync(configPath, JSON.stringify(raw));
    const expected = { ...raw.vision, useSeparateApi: false };
    assert.deepEqual(loadConfig(root).config.vision, expected);
    assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')).vision, expected);
  });
  for (const value of [true, false]) {
    check(`load and save retain explicit boolean ${value}`, () => {
      const raw = structuredClone(DEFAULT_CONFIG);
raw.bot.globalAutoReply = true; raw.vision.groupAutoDescribe = value;
      writeFileSync(configPath, JSON.stringify(raw));
      const loaded = loadConfig(root);
      assert.equal(loaded.config.vision.groupAutoDescribe, value);
      saveConfig(loaded.config, configPath);
      assert.equal(loadConfig(root).config.vision.groupAutoDescribe, value);
    });
  }
  for (const value of ['true', 'false', 0, 1, null, [], {}]) {
    check(`invalid loaded group mode ${JSON.stringify(value)} heals to false`, () => {
      const raw = structuredClone(DEFAULT_CONFIG);
raw.bot.globalAutoReply = true;
      (raw.vision as unknown as Record<string, unknown>).groupAutoDescribe = value;
      writeFileSync(configPath, JSON.stringify(raw));
      assert.equal(loadConfig(root).config.vision.groupAutoDescribe, false);
      assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).vision.groupAutoDescribe, false);
    });
  }
  for (const value of [null, [], true, 'invalid']) {
    check(`invalid vision section ${JSON.stringify(value)} restores safe defaults`, () => {
      writeFileSync(configPath, JSON.stringify({ ...structuredClone(DEFAULT_CONFIG), vision: value }));
      assert.deepEqual(loadConfig(root).config.vision, DEFAULT_CONFIG.vision);
    });
  }

  check('defaults omit the retired input-token budget but retain output maxTokens', () => {
    assert.equal(Object.hasOwn(DEFAULT_CONFIG.bot, 'maxContextTokens'), false);
    assert.equal(DEFAULT_CONFIG.llm.maxTokens, 2000);
  });
  check('legacy budget is retained inertly and valid history limits above 200 survive load/save', () => {
    const legacy = structuredClone(DEFAULT_CONFIG);
legacy.bot.globalAutoReply = true;
    legacy.bot.maxContextTokens = 1;
    legacy.bot.historyLimit = 1001;
    legacy.llm.apiKey = 'synthetic-preserved-key';
    legacy.persona.systemPrompt = 'synthetic preserved persona';
    writeFileSync(configPath, JSON.stringify(legacy));
    const loaded = loadConfig(root).config;
    assert.deepEqual(loaded, legacy);
    saveConfig(loaded, configPath);
    assert.deepEqual(loadConfig(root).config, legacy);
  });
  for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '201', null]) {
    check(`invalid loaded history limit ${JSON.stringify(value)} restores a safe default`, () => {
      const raw = structuredClone(DEFAULT_CONFIG);
raw.bot.globalAutoReply = true;
      (raw.bot as unknown as Record<string, unknown>).historyLimit = value;
      writeFileSync(configPath, JSON.stringify(raw));
      assert.equal(loadConfig(root).config.bot.historyLimit, DEFAULT_CONFIG.bot.historyLimit);
    });
  }

  const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
  config.panel = { host: '127.0.0.1', port: 0 };
  config.llm.apiKey = 'synthetic-main-key'; config.vision.apiKey = 'synthetic-vision-key';
  const initial = structuredClone(config);
  db = openDb(root);
  let saves = 0, changes = 0;
  const modelChanges: string[] = [];
  const client = { isConnected: () => false } as unknown as OneBotClient;
  panel = await startPanel({ config, configPath, db, client, startedAt: Date.now(),
    getStatus: () => ({ onebotConnected: false, selfId: '', reconnects: 0, lastError: '' }),
    saveConfig: () => { saves++; saveConfig(config, configPath); }, onConfigChange: () => { changes++; },
    onMainModelChange: () => { modelChanges.push(loadConfig(root).config.llm.model); },
  });
  const base = `http://127.0.0.1:${panel.port}`;
  async function post(body: unknown) {
    const response = await fetch(`${base}/api/config`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    return response.json() as Promise<{ changed: string[]; config: Config }>;
  }
  for (const value of [true, false, 'true', 'false']) {
    const expected = value === true || value === 'true';
    const response = await post({ vision: { groupAutoDescribe: value } });
    check(`panel accepts existing strict asBool value ${JSON.stringify(value)} only for new leaf`, () => {
      assert.deepEqual(response.changed, ['vision.groupAutoDescribe']);
      assert.equal(response.config.vision.groupAutoDescribe, expected);
      assert.equal(config.vision.groupAutoDescribe, expected);
      assert.deepEqual(config, { ...initial, vision: { ...initial.vision, groupAutoDescribe: expected } });
      assert.equal(loadConfig(root).config.vision.groupAutoDescribe, expected);
      assert.notEqual(response.config.vision.apiKey, config.vision.apiKey);
      assert.notEqual(response.config.llm.apiKey, config.llm.apiKey);
    });
  }
  const savedCount = saves, changeCount = changes;
  for (const body of [{}, { vision: {} }, ...[0, 1, null, [], {}, '', 'yes', 'TRUE', ' false '].map(value => ({ vision: { groupAutoDescribe: value } }))]) {
    const before = structuredClone(config);
    const response = await post(body);
    check(`panel ignores absent, unchanged or invalid mode ${JSON.stringify(body)}`, () => {
      assert.deepEqual(response.changed, []);
      assert.deepEqual(config, before);
      assert.equal(saves, savedCount); assert.equal(changes, changeCount);
      assert.equal(response.config.vision.groupAutoDescribe, false);
    });
  }
  const unchanged = await post({ vision: { groupAutoDescribe: false } });
  check('unchanged boolean does not save or notify', () => {
    assert.deepEqual(unchanged.changed, []);
    assert.equal(saves, 4); assert.equal(changes, 4);
  });
  for (const value of [201, '1001', Number.MAX_SAFE_INTEGER, 1]) {
    const response = await post({ bot: { historyLimit: value } });
    check(`panel accepts exact positive safe history limit ${value} without clamping`, () => {
      assert.deepEqual(response.changed, ['bot.historyLimit']);
      assert.equal(config.bot.historyLimit, Number(value));
      assert.equal(response.config.bot.historyLimit, Number(value));
      assert.equal(loadConfig(root).config.bot.historyLimit, Number(value));
      assert.equal(config.llm.maxTokens, initial.llm.maxTokens);
    });
  }
  for (const value of ['', ' ', 'NaN', 'Infinity', 0, -1, 2.5, Number.MAX_SAFE_INTEGER + 1, null, true, [], {}]) {
    const before = structuredClone(config), beforeSaves = saves, beforeChanges = changes;
    const response = await fetch(`${base}/api/config`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bot: { historyLimit: value }, llm: { model: 'must-not-apply' } }),
    });
    check(`panel rejects invalid history limit ${JSON.stringify(value)} before applying any leaves`, () => {
      assert.equal(response.status, 400);
      assert.deepEqual(config, before);
      assert.equal(saves, beforeSaves); assert.equal(changes, beforeChanges);
    });
  }
  // Simulate the deprecated leaf already present in an online legacy runtime object.
  config.bot.maxContextTokens = 17;
  const budgetSaves = saves, budgetChanges = changes;
  const ignoredBudget = await post({ bot: { maxContextTokens: 99999 } });
  check('panel ignores legacy budget updates without saving, notifying or changing output tokens', () => {
    assert.deepEqual(ignoredBudget.changed, []);
    assert.equal(config.bot.maxContextTokens, 17);
    assert.equal(saves, budgetSaves); assert.equal(changes, budgetChanges);
    assert.equal(config.llm.maxTokens, initial.llm.maxTokens);
  });
  const outputTokens = await post({ llm: { maxTokens: 4321 }, bot: { maxContextTokens: 1, historyLimit: 501 } });
  check('output maxTokens remains independently editable and retired budget stays inert', () => {
    assert.deepEqual(outputTokens.changed, ['llm.maxTokens', 'bot.historyLimit']);
    assert.equal(config.llm.maxTokens, 4321);
    assert.equal(config.bot.historyLimit, 501);
    assert.equal(config.bot.maxContextTokens, 17);
    assert.equal(loadConfig(root).config.bot.maxContextTokens, 17);
    assert.equal(config.llm.apiKey, initial.llm.apiKey);
    assert.equal(config.persona.systemPrompt, initial.persona.systemPrompt);
  });
  const beforeVisionLimit = structuredClone(config), limitSaves = saves, limitChanges = changes;
  for (const maxChars of [1, 60, 240, 1000, 99999]) {
    const response = await post({ vision: { maxChars } });
    check(`retired vision.maxChars ${maxChars} cannot re-enable truncation or rewrite config`, () => {
      assert.deepEqual(response.changed, []); assert.deepEqual(config, beforeVisionLimit);
      assert.equal(saves, limitSaves); assert.equal(changes, limitChanges);
    });
  }
  const beforeInvalid = structuredClone(config);
  const invalid = await fetch(`${base}/api/config`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ vision: { useSeparateApi: true }, llm: { model: 'do-not-apply' } }),
  });
  check('incomplete standalone settings reject the entire patch', () => {
    assert.equal(invalid.status, 400);
    assert.deepEqual(config, beforeInvalid);
  });
  const dedicated = await post({ vision: { useSeparateApi: true, baseUrl: ' https://vision.invalid/v1beta ', protocol: 'gemini' } });
  check('enable independent routing with a stored key and keep that key masked', () => {
    assert(dedicated.changed.includes('vision.useSeparateApi'));
    assert.equal(dedicated.config.vision.useSeparateApi, true);
    assert.equal(dedicated.config.vision.protocol, 'gemini');
    assert.notEqual(dedicated.config.vision.apiKey, config.vision.apiKey);
    assert.equal(loadConfig(root).config.vision.useSeparateApi, true);
  });
  const followed = await post({ vision: { useSeparateApi: false } });
  check('follow main mode preserves the entire standalone configuration', () => {
    assert.deepEqual(followed.changed, ['vision.useSeparateApi']);
    assert.equal(followed.config.vision.useSeparateApi, false);
    assert.equal(followed.config.vision.baseUrl, dedicated.config.vision.baseUrl);
    assert.equal(followed.config.vision.apiKey, dedicated.config.vision.apiKey);
    assert.equal(followed.config.vision.protocol, dedicated.config.vision.protocol);
  });
  for (const muteMode of ['tag', 'tool'] as const) {
    const response = await post({ bot: { muteMode } });
    check(`panel saves mute mode ${muteMode}`, () => {
      assert.deepEqual(response.changed, ['bot.muteMode']);
      assert.equal(response.config.bot.muteMode, muteMode);
      assert.equal(loadConfig(root).config.bot.muteMode, muteMode);
    });
  }
  const badMuteMode = await fetch(`${base}/api/config`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ bot: { muteMode: 'both', historyLimit: 42 } }) });
  check('invalid mute mode leaves entire settings patch unchanged', () => {
    assert.equal(badMuteMode.status, 400);
    assert.equal(config.bot.muteMode, 'tool');
    assert.equal(config.bot.historyLimit, 501);
  });
  await post({ llm: { model: 'nickname-model-a' } });
  await post({ llm: { model: 'nickname-model-a' } });
  config.llm.profiles = [{ id: 'nickname-test', name: 'Test', baseUrl: 'https://example.com/v1', model: 'nickname-model-b', apiKey: 'synthetic' }];
  for (let i = 0; i < 2; i++) {
    const response = await fetch(`${base}/api/llm/profiles/apply`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'nickname-test' }) });
    assert.equal(response.status, 200);
    await response.json();
  }
  check('both main-model routes notify once per saved model change', () => {
    assert.deepEqual(modelChanges, ['nickname-model-a', 'nickname-model-b']);
  });
  console.log(`\n${checks} offline settings regression checks passed.`);
} finally {
  await panel?.close(); db?.close();
  // Delete only this exact test-owned directory after checking its resolved temporary scope.
  const resolved = realpathSync(root), temporaryRoot = realpathSync(tmpdir());
  assert.ok(resolved.startsWith(temporaryRoot + sep + 'maid-vision-settings-'));
  rmSync(resolved, { recursive: true, force: true });
}

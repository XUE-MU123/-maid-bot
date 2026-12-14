import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDb } from '../src/core/db.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';

test('sleep 完成前，即使没有其他任务，进程也应保持运行', () => {
  const url = new URL('../src/core/util.ts', import.meta.url);
  const script = `import { sleep } from '${url}'; sleep(20).then(() => console.log("done"))`;
  assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }), 'done\n');
});

test('数据库损坏时保留原文件并创建可用的新库', t => {
  const dir = mkdtempSync(join(tmpdir(), 'maid-recovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const original = Buffer.from('not a sqlite database');
  writeFileSync(join(dir, 'maid.db'), original);
  const db = openDb(dir);
  try {
    assert.equal(db.prepare('SELECT * FROM messages').get(), undefined);
    const copies = readdirSync(dir).filter(name => name.startsWith('maid.db.corrupt-'));
    assert.equal(copies.length, 1);
    assert.deepEqual(readFileSync(join(dir, copies[0])), original);
  } finally {
    db.close();
  }
});

test('示例配置仅监听本机，不携带账号、私人号码或凭据', () => {
  const config = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'),
    (key, value) => {
      if (/^(apiKey|accessToken|password|token)$/i.test(key)) assert.ok(value === '', `请清空示例中的 ${key}`);
      return value;
    });
  assert.ok(['127.0.0.1', '::1', 'localhost'].includes(config.panel.host));
  assert.deepEqual(config.bot.selfIds, []);
  assert.deepEqual(config.bot.masterIds, []);
  assert.deepEqual(config.bot.masterRoles, { primaryId: '', secondaryId: '', dualEnabled: false });
  assert.ok(!/\d{5,}/.test(JSON.stringify(config.persona)), '请移除示例人设中的账号');
});

test('nginx 通过本机登录网关转发请求，保留外部端口并覆盖转发头', () => {
  const text = readFileSync(new URL('../scripts/nginx-panel-cookie.conf', import.meta.url), 'utf8');
  const directives = text.replace(/#.*$/gm, '').split(/[;{}]/).map(line => line.trim().replace(/\s+/g, ' '));
  assert.deepEqual(directives.filter(line => line.startsWith('proxy_pass ')), ['proxy_pass http://127.0.0.1:3213']);
  for (const header of ['Host $http_host', 'X-Real-IP $remote_addr', 'X-Forwarded-Proto https', 'Authorization ""']) {
    assert.ok(directives.includes('proxy_set_header ' + header), `请设置 proxy_set_header ${header}`);
  }
});

test('发布示例首次运行保持模拟、关闭自动回复且无外部模型服务', () => {
  assert.equal(DEFAULT_CONFIG.bot.globalAutoReply, false);
  assert.equal(DEFAULT_CONFIG.llm.mock, true);
  assert.equal(DEFAULT_CONFIG.llm.baseUrl, '');
  assert.equal(DEFAULT_CONFIG.llm.apiKey, '');
  assert.equal(DEFAULT_CONFIG.render.mermaid, false);
  const example = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  assert.deepEqual(example, DEFAULT_CONFIG);
});

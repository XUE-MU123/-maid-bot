import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, chmodSync, utimesSync, symlinkSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { configureDiagnostics, recordLLMDiagnostic } from '../src/core/llm-diagnostics.ts';

// Intentionally imports no application bootstrap/config/database and uses temporary files only.
const root = mkdtempSync(join(tmpdir(), 'maid-llm-diagnostics-'));
try {
  const dir = join(root, 'private');
  configureDiagnostics(dir, 999);
  const secret = 'private-credential-123';
  const result = recordLLMDiagnostic({
    usage: { prompt_tokens: 123, completion_tokens: 456 }, maxTokens: 999, token: 'unconfigured-token',
    arguments: '{"apiKey":"nested-key","reasoning_content":"nested-thought","query":"safe"}',
    status: 502, message: `bad ${secret} https://host.invalid/signed?X-Amz-Signature=privateSig Bearer opaque-credential sk-keytest`,
    raw: JSON.stringify({ choices: [{ message: { content: 'visible answer', reasoning_content: 'hidden reasoning' } }], api_key: secret }),
    html: '<html><h1>Bad gateway</h1><img src="https://signed.invalid/a?sig=privateSig"></html>',
    image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA',
    nested: { thinking: 'hidden thinking', analysis: 'hidden analysis', authorization: 'hidden auth', password: 'hidden password' },
    [secret]: secret,
  }, [secret]);
  assert.match(result.id, /^[0-9a-f-]{36}$/);
  assert.ok(result.archive);
  const archive = readFileSync(result.archive, 'utf8');
  for (const text of [archive, result.details]) {
    for (const forbidden of [secret, 'privateSig', 'https://', 'hidden reasoning', 'reasoning_content', 'hidden thinking', 'hidden analysis', 'hidden auth', 'hidden password', 'opaque-credential', 'sk-keytest', 'iVBORw0KGgo']) assert.ok(!text.includes(forbidden), forbidden);
    const parsed = JSON.parse(text);
    assert.equal(parsed.record.raw.choices[0].message.content, 'visible answer');
    assert.deepEqual(parsed.record.usage, { prompt_tokens: 123, completion_tokens: 456 });
    assert.equal(parsed.record.maxTokens, 999);
    assert.equal(parsed.record.token, undefined);
    assert.deepEqual(parsed.record.arguments, { query: 'safe' });
    assert.match(parsed.record.html, /Bad gateway/);
  }
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(result.archive).mode & 0o777, 0o600);

  for (const raw of ['{"reasoning_content":"do not retain",BROKEN', '<think>do not retain</think>answer', '[analysis]do not retain', 'analysis: do not retain']) {
    assert.ok(!recordLLMDiagnostic({ raw }, []).details.includes('do not retain'));
  }
  const escaped = recordLLMDiagnostic({ raw: 'error https:\\/\\/host.invalid/a?signature=escapedSecret end' }, []);
  assert.ok(!escaped.details.includes('escapedSecret'));
  const boundarySecret = 'unique-secret-crosses-clip-boundary';
  const clipped = recordLLMDiagnostic({ text: 'x'.repeat(8180) + boundarySecret + 'y'.repeat(20000) }, [boundarySecret]);
  assert.ok(!clipped.details.includes('unique-secret'));
  assert.equal(JSON.parse(clipped.details).truncated, true);

  const large = recordLLMDiagnostic({ items: Array.from({ length: 200 }, () => ({ text: '界'.repeat(20000) })), depth: { a: { b: { c: { d: { e: { f: { g: { h: { i: 42 } } } } } } } } } }, []);
  assert.ok(Buffer.byteLength(large.details) <= 12 * 1024);
  assert.equal(JSON.parse(large.details).truncated, true);
  assert.ok(large.archive);
  assert.ok(statSync(large.archive).size <= 128 * 1024);
  assert.equal(JSON.parse(readFileSync(large.archive, 'utf8')).truncated, true);
  const fullEnvelope = recordLLMDiagnostic({ request: { model: 'model-a' }, response: {
    choices: [{ message: { tool_calls: [{ function: { name: 'lookup', arguments: '{"query":"visible query","api_key":"private nested","reasoning_content":"private nested thought"}' } }] }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 30, completion_tokens: 40 },
  } }, []);
  const fullParsed = JSON.parse(fullEnvelope.details);
  assert.deepEqual(fullParsed.record.response.choices[0].message.tool_calls[0].function.arguments, { query: 'visible query' });
  for (const response of [{ choices: [{ message: { content: 'big'.repeat(30000) }, finish_reason: 'length' }], usage: { prompt_tokens: 111, completion_tokens: 222 }, error: { code: 'upstream_error', message: 'useful failure' }, model: 'model-b', id: 'response-id' }]) {
    const bigResponse = recordLLMDiagnostic({ request: { model: 'model-b', maxTokens: 222 }, response }, []);
    assert.ok(bigResponse.archive);
    for (const text of [bigResponse.details, readFileSync(bigResponse.archive, 'utf8')]) {
      const parsed = JSON.parse(text);
      assert.equal(parsed.truncated, true);
      assert.deepEqual(parsed.record.response.usage, { prompt_tokens: 111, completion_tokens: 222 });
      assert.equal(parsed.record.response.error.code, 'upstream_error');
      assert.equal(parsed.record.response.error.message, 'useful failure');
      assert.equal(parsed.record.response.model, 'model-b');
      assert.equal(parsed.record.response.id, 'response-id');
      assert.equal(parsed.record.response.choices[0].finish_reason, 'length');
      assert.equal(parsed.record.request.maxTokens, 222);
    }
  }
  const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
  assert.match(recordLLMDiagnostic(cyclic, []).details, /circular/);
  const hostile = Object.defineProperty({}, 'getter', { enumerable: true, get() { throw new Error('must not run'); } });
  assert.match(recordLLMDiagnostic(hostile, []).details, /accessor omitted/);
  const proxy = new Proxy({}, { ownKeys() { throw new Error('hostile'); } });
  assert.doesNotThrow(() => recordLLMDiagnostic(proxy, []));

  // Failed configuration and post-configuration write refusal preserve inline details.
  const blocker = join(root, 'regular-file'); writeFileSync(blocker, 'block');
  configureDiagnostics(join(blocker, 'child'), 7);
  const failed = recordLLMDiagnostic({ message: 'still useful' }, []);
  assert.equal(failed.archive, undefined); assert.match(failed.details, /still useful/);
  configureDiagnostics(dir, 7); chmodSync(dir, 0o755);
  assert.equal(recordLLMDiagnostic({ message: 'unsafe permissions' }, []).archive, undefined);
  chmodSync(dir, 0o700);
  const linkDir = join(root, 'linked'); symlinkSync(dir, linkDir);
  configureDiagnostics(linkDir, 7);
  assert.equal(recordLLMDiagnostic({}, []).archive, undefined);

  const retention = join(root, 'retention'); mkdirSync(retention, { mode: 0o700 });
  const old = join(retention, `${randomUUID()}.json`); writeFileSync(old, '{}');
  const fifteenDaysAgo = new Date(Date.now() - 15 * 86400_000); utimesSync(old, fifteenDaysAgo, fifteenDaysAgo);
  const foreign = join(retention, 'not-ours.json'); writeFileSync(foreign, 'preserve'); utimesSync(foreign, fifteenDaysAgo, fifteenDaysAgo);
  const outside = join(root, 'outside'); writeFileSync(outside, 'preserve');
  const linkFile = join(retention, `${randomUUID()}.json`); symlinkSync(outside, linkFile);
  configureDiagnostics(retention, 1000);
  assert.equal(existsSync(old), false); assert.ok(existsSync(foreign)); assert.ok(existsSync(linkFile));
  assert.equal(readFileSync(outside, 'utf8'), 'preserve');

  const capped = join(root, 'capped'); mkdirSync(capped, { mode: 0o700 });
  for (let i = 0; i < 520; i++) writeFileSync(join(capped, `${randomUUID()}.json`), '{}', { mode: 0o600 });
  configureDiagnostics(capped, 7); recordLLMDiagnostic({ message: 'count bounded' }, []);
  assert.ok(readdirSync(capped).length <= 512);
  const bytesDir = join(root, 'byte-cap'); mkdirSync(bytesDir, { mode: 0o700 });
  for (let i = 0; i < 22; i++) writeFileSync(join(bytesDir, `${randomUUID()}.json`), Buffer.alloc(1024 * 1024), { mode: 0o600 });
  configureDiagnostics(bytesDir, 7); recordLLMDiagnostic({ message: 'bytes bounded' }, []);
  assert.ok(readdirSync(bytesDir).reduce((total, file) => total + statSync(join(bytesDir, file)).size, 0) <= 20 * 1024 * 1024);
  console.log('llm-diagnostics tests passed');
} finally {
  // Confirm the absolute deletion target belongs to the temporary root we created.
  assert.equal(dirname(resolve(root)), resolve(tmpdir()));
  assert.ok(root.startsWith(join(tmpdir(), 'maid-llm-diagnostics-')));
  rmSync(root, { recursive: true, force: true });
}

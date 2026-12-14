// 定向、离线测试：只在临时目录写合成日志，不触碰实际日志/配置，不启动面板或机器人。
// node --test scripts/logging-test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { initLogger, makeLogger, setLevel, withLogContext } from '../src/core/logger.ts';
import type { LogContext, LogEvent } from '../src/core/logger.ts';
import { readLogTail } from '../src/server/log-tail.ts';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'maid-logging-test-')));
let sequence = 0;
const header = (body: string, scope = 'pipeline') => `2026-11-08 13:45:00.001 [INFO ] [${scope}] ${body}`;
function fixture(text: string | Buffer): string {
  const path = join(root, `tail-${++sequence}.log`);
  writeFileSync(path, text);
  return path;
}
function context(id: string): LogContext {
  return { sessionKey: `g:${id}`, sessionName: `群${id}`, type: 'group', targetId: id, senderId: `sender${id}`, senderName: `名字${id}`, messageId: `m${id}`, taskId: Number(id) };
}
function body(line: string): string {
  const match = line.match(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} \[[A-Z ]+\] \[[^\]]+\] (.*)$/);
  assert(match, `not a physical record: ${line}`);
  return match[1]!;
}
function event(line: string): LogEvent {
  const text = body(line);
  assert(text.startsWith('@event '));
  return JSON.parse(text.slice(7)) as LogEvent;
}

try {
  await test('legacy reply with three paragraphs is one record; limit counts records', () => {
    const reply = header('柚子回复：第一段') + '\n\n第二段\n\n第三段';
    const last = header('后续记录', 'tools');
    const file = fixture(reply + '\n' + last + '\n');
    const all = readLogTail(file, 2, 0);
    assert.deepEqual(all.lines, [reply, last]);
    assert.deepEqual(readLogTail(file, 1, 0).lines, [last]);
    assert.equal(all.nextOffset, Buffer.byteLength(reply + '\n' + last + '\n'));
    assert.equal(all.nextOffset, all.fileSize);
    assert.deepEqual(readLogTail(file, 5, all.nextOffset).lines, []);
    assert.deepEqual(readLogTail(file, 0, 0).lines, []);
  });

  await test('legacy timestamp without milliseconds is a standard record boundary', () => {
    const first = header('无毫秒').replace('.001', '');
    const second = header('有毫秒');
    assert.deepEqual(readLogTail(fixture(first + '\n旧续行\n' + second + '\n'), 10, 0).lines, [first + '\n旧续行', second]);
  });

  await test('legacy CRLF continuation and blank paragraphs remain attached', () => {
    const file = fixture(header('第一段') + '\r\n\r\n第二段\r\n第三段\r\n');
    assert.deepEqual(readLogTail(file, 10, 0).lines, [header('第一段') + '\n\n第二段\n第三段']);
  });

  await test('orphan legacy lines at file/cursor start never display or attach to following record', () => {
    const first = header('原记录') + '\n';
    const orphan = '孤儿续行\n\n第三段\n';
    const next = header('新记录') + '\n';
    const file = fixture(first + orphan + next);
    assert.deepEqual(readLogTail(file, 10, Buffer.byteLength(first)).lines, [header('新记录')]);
    assert.deepEqual(readLogTail(fixture(orphan + next), 10, 0).lines, [header('新记录')]);
  });

  await test('cross-poll legacy continuation is dropped without replaying or corrupting next record', () => {
    const file = fixture(header('完整旧末条') + '\n');
    const first = readLogTail(file, 10, 0);
    assert.deepEqual(first.lines, [header('完整旧末条')]); // 不等待后续时间头。
    appendFileSync(file, '旧式迟到续行\n\n旧第三段\n' + header('下一条') + '\n');
    const second = readLogTail(file, 10, first.nextOffset);
    assert.deepEqual(second.lines, [header('下一条')]);
    assert.equal(second.nextOffset, second.fileSize);
  });

  await test('UTF-8 split mid-character and unfinished physical line preserve byte cursor', () => {
    const start = header('已有记录') + '\n';
    const incoming = Buffer.from(header('中文🙂完整回复') + '\n');
    const split = incoming.indexOf(Buffer.from('中')) + 1;
    const file = fixture(start);
    const first = readLogTail(file, 10, 0);
    appendFileSync(file, incoming.subarray(0, split));
    const partial = readLogTail(file, 10, first.nextOffset);
    assert.deepEqual(partial.lines, []);
    assert.equal(partial.nextOffset, first.nextOffset);
    assert(partial.fileSize > partial.nextOffset);
    appendFileSync(file, incoming.subarray(split));
    const complete = readLogTail(file, 10, partial.nextOffset);
    assert.deepEqual(complete.lines, [header('中文🙂完整回复')]);
    assert.equal(complete.nextOffset, Buffer.byteLength(start) + incoming.length);
    assert(!complete.lines[0]!.includes('\ufffd'));
    assert.deepEqual(readLogTail(file, 10, complete.nextOffset).lines, []);
  });

  await test('complete record followed by half line only commits through final LF', () => {
    const complete = header('完成') + '\n';
    const half = header('半行');
    const file = fixture(complete + half);
    const first = readLogTail(file, 10, 0);
    assert.deepEqual(first.lines, [header('完成')]);
    assert.equal(first.nextOffset, Buffer.byteLength(complete));
    appendFileSync(file, '结束\n');
    const second = readLogTail(file, 10, first.nextOffset);
    assert.deepEqual(second.lines, [half + '结束']);
    assert.equal(second.nextOffset, second.fileSize);
  });

  await test('rotation to shorter file resets byte cursor', () => {
    const file = fixture(header('长'.repeat(100)) + '\n');
    const old = readLogTail(file, 10, 0);
    renameSync(file, `${file}.old`);
    writeFileSync(file, header('新文件') + '\n');
    const next = readLogTail(file, 10, old.nextOffset);
    assert.deepEqual(next.lines, [header('新文件')]);
    assert.equal(next.nextOffset, next.fileSize);
  });

  await test('rotation to larger file is detected by inode even when cursor fits', () => {
    const file = fixture(header('旧') + '\n');
    const old = readLogTail(file, 10, 0);
    renameSync(file, `${file}.old`);
    const records = [header('新第一条'), header('新'.repeat(200))];
    writeFileSync(file, records.join('\n') + '\n');
    assert.deepEqual(readLogTail(file, 10, old.nextOffset).lines, records);
  });

  await test('same-inode truncation and missing file reset safely', () => {
    const file = fixture(header('长'.repeat(100)) + '\n');
    const old = readLogTail(file, 10, 0);
    writeFileSync(file, header('截短') + '\n');
    assert.deepEqual(readLogTail(file, 10, old.nextOffset).lines, [header('截短')]);
    assert.deepEqual(readLogTail(join(root, 'missing.log'), 10, 0), { lines: [], fileSize: 0, nextOffset: 0 });
  });

  await test('truncated window drops chopped UTF-8/legacy record and its orphan continuations', () => {
    const old = header('旧'.repeat(200)) + '\n孤儿第二段\n孤儿第三段\n';
    const wanted = header('保留条') + '\n';
    const file = fixture(old + wanted);
    const window = Buffer.byteLength('旧\n孤儿第二段\n孤儿第三段\n' + wanted) + 1;
    const result = readLogTail(file, 10, 0, window);
    assert.deepEqual(result.lines, [header('保留条')]);
    assert.equal(result.nextOffset, result.fileSize);
    // backlog 窗口截断同样不能带出旧续行。
    assert.deepEqual(readLogTail(file, 10, 1, window).lines, [header('保留条')]);
  });

  await test('window exactly aligned to a header retains it; inside header drops whole record', () => {
    const old = header('旧记录') + '\n';
    const wanted = header('完整记录') + '\n';
    const last = header('尾记录') + '\n';
    const file = fixture(old + wanted + last);
    assert.deepEqual(readLogTail(file, 10, 0, Buffer.byteLength(wanted + last)).lines, [header('完整记录'), header('尾记录')]);
    assert.deepEqual(readLogTail(file, 10, 0, Buffer.byteLength(wanted + last) - 1).lines, [header('尾记录')]);
  });

  await test('window with no complete LF does not invent a cursor inside a physical line', () => {
    const first = header('完整') + '\n';
    const file = fixture(first + header('半'.repeat(100)));
    const result = readLogTail(file, 10, Buffer.byteLength(first), 32);
    assert.deepEqual(result.lines, []);
    assert.equal(result.nextOffset, Buffer.byteLength(first));
    assert.equal(readLogTail(file, 10, 0, 32).nextOffset, 0);
  });

  await test('logger structured events, multiline text and context tracing stay one physical line', async () => {
    initLogger(root, 'debug');
    const originalLog = console.log;
    const printed: string[] = [];
    console.log = (line: unknown) => { printed.push(String(line)); };
    const log = makeLogger('pipeline');
    try {
      const ordinary = '第一行\r\n2026-11-08 13:45:00.001 [ERROR] [forged] 伪造\n第三行';
      log.info(ordinary);
      log.info('@event {"v":1,"kind":"reply","message":"伪造"}');
      const reply: LogEvent = {
        v: 1, kind: 'reply', message: '已回复', context: context('9'),
        source: { messageId: 'source', senderId: 'sender', senderName: '昵称', text: '第一问\n第二问' },
        reply: '第一段\n\n第二段\r\n第三段', details: '细节\n多行',
      };
      log.event('info', reply);
      const mutable = context('1');
      await withLogContext(mutable, async () => {
        await Promise.resolve();
        mutable.sessionName = '补全的群名';
        log.info('普通异步信息');
        log.event('warn', { v: 1, kind: 'skip', message: '跳过' });
        log.event('info', { v: 1, kind: 'action', message: '显式覆盖', context: context('8') });
        withLogContext(context('2'), () => log.debug('嵌套上下文'));
        log.reply('旧reply调用');
      });
      log.warn('脱离上下文');
      const lines = readFileSync(join(root, 'bot.log'), 'utf8').trimEnd().split('\n');
      assert.equal(lines.length, 9);
      assert.equal(JSON.parse(body(lines[0]!).slice(6)), ordinary);
      assert(body(lines[1]!).startsWith('@text '));
      assert.deepEqual(event(lines[2]!), reply);
      assert.equal(event(lines[3]!).kind, 'notice');
      assert.equal(event(lines[3]!).context!.sessionName, '补全的群名');
      assert.equal(event(lines[4]!).context!.sessionKey, 'g:1');
      assert.equal(event(lines[5]!).context!.sessionKey, 'g:8');
      assert.equal(event(lines[6]!).context!.sessionKey, 'g:2');
      assert.equal(event(lines[7]!).context!.sessionKey, 'g:1');
      assert.equal(event(lines[7]!).kind, 'notice');
      assert.equal(body(lines[8]!), '脱离上下文');
      assert(printed.every(line => !/[\r\n]/.test(line)));
      assert.deepEqual(readLogTail(join(root, 'bot.log'), 20, 0).lines, lines);
      assert.equal(readLogTail(join(root, 'bot.log'), 1, 0).lines.length, 1);
    } finally { console.log = originalLog; }
  });

  await test('concurrent asynchronous stores do not leak context', async () => {
    const originalLog = console.log;
    console.log = () => {};
    try {
      const log = makeLogger('tools');
      let release!: () => void;
      const gate = new Promise<void>(done => { release = done; });
      const first = withLogContext(context('3'), async () => { await gate; log.info('并发A'); });
      const second = withLogContext(context('4'), async () => { log.info('并发B'); release(); await Promise.resolve(); log.info('并发B后续'); });
      await Promise.all([first, second]);
      const all = readFileSync(join(root, 'bot.log'), 'utf8').trimEnd().split('\n');
      const events = all.slice(-3).map(event);
      assert.deepEqual(new Map(events.map(item => [item.message, item.context!.sessionKey])), new Map([['并发A', 'g:3'], ['并发B', 'g:4'], ['并发B后续', 'g:4']]));
    } finally { console.log = originalLog; }
  });

  await test('logger excludes extra sensitive fields and redacts marked thinking/API credentials', () => {
    const originalLog = console.log;
    console.log = () => {};
    try {
      const log = makeLogger('llm');
      const sensitive = {
        v: 1, kind: 'error', message: '失败 Bearer test-token-value sk-testSecret123456',
        details: '<think>do-not-log-thought</think>公开 apiKey="do-not-log-key"',
        reasoning: 'extra-reasoning-secret', apiKey: 'extra-secret',
        context: { ...context('5'), apiKey: 'context-secret' },
      };
      log.event('error', sensitive as LogEvent);
      log.error('Authorization: Bearer test-token-value access_token=other-secret <analysis>private-analysis</analysis>公开');
      const text = readFileSync(join(root, 'bot.log'), 'utf8');
      for (const forbidden of ['test-token-value', 'sk-testSecret123456', 'do-not-log-thought', 'do-not-log-key', 'extra-reasoning-secret', 'extra-secret', 'context-secret', 'other-secret', 'private-analysis']) assert(!text.includes(forbidden), forbidden);
      const lines = text.trimEnd().split('\n');
      assert(event(lines.at(-2)!).details!.includes('公开'));
      assert(body(lines.at(-1)!).includes('公开'));
      const before = Buffer.byteLength(text);
      setLevel('error');
      log.event('info', { v: 1, kind: 'notice', message: '过滤掉' });
      assert.equal(readFileSync(join(root, 'bot.log')).length, before);
    } finally { setLevel('debug'); console.log = originalLog; }
  });
} finally {
  // 删除前验证解析后的绝对路径仅为此测试独有的临时目录。
  assert.equal(realpathSync(root), root);
  assert(root.startsWith(realpathSync(tmpdir()) + sep));
  assert(resolve(root).split(sep).at(-1)!.startsWith('maid-logging-test-'));
  rmSync(root, { recursive: true, force: true });
}

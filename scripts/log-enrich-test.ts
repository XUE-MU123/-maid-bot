// node --test scripts/log-enrich-test.ts — 内存 SQLite，无网络/生产文件。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { enrichLogLines } from '../src/server/log-enrich.ts';
import type { LogEvent } from '../src/core/logger.ts';

const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE sessions(key TEXT PRIMARY KEY,type TEXT,target_id TEXT,name TEXT);
CREATE TABLE messages(id INTEGER PRIMARY KEY,session_key TEXT,origin_session_key TEXT,role TEXT,content TEXT,sender_id TEXT,sender_name TEXT,msg_id TEXT);
INSERT INTO sessions VALUES('g:100','group','100','原群'),('g:200','group','200','另一个群'),('p:300','private','300','私聊名字');
INSERT INTO messages VALUES
 (1,'g:100','g:100','user','当时问题','55555','当时昵称','501'),
 (2,'g:100','g:100','user','后来的问题','55555','最新昵称','502'),
 (3,'shared','g:200','user','别群问题','66666','别群昵称','501'),
 (4,'shared',NULL,'user','来源丢失','77777','不能猜','503'),
 (5,'shared','g:100','user','共享原群问题','88888','共享昵称','504'),
 (6,'p:300','p:300','user','私聊问题','300','私聊当时昵称','505'),
 (7,'g:100','g:100','assistant','助手正文',NULL,NULL,'506'),
 (8,'g:100','g:100','user','重复msgId一','90001','一','507'),
 (9,'g:100','g:100','user','重复msgId二','90002','二','507'),
 (10,'g:100','g:100','user','无昵称问题','90003','','508');`);
const header = '2026-11-08 13:45:00.001 [INFO ] [pipeline] ';
const line = (text: string) => header + text;
function event(text: string): LogEvent {
  assert(text.startsWith(header + '@event '));
  return JSON.parse(text.slice((header + '@event ').length));
}
function enrich(text: string): LogEvent { return event(enrichLogLines(db, [line(text)])[0]!); }
try {
  await test('task uses exact historical user row, not latest nickname or message', () => {
    const e = enrich('[g:100] msgId=501 task=1 触发：at');
    assert.equal(e.kind, 'notice');
    assert.equal(e.context!.sessionName, '原群');
    assert.equal(e.context!.senderName, '当时昵称');
    assert.equal(e.context!.taskId, 1);
    assert.equal(e.source!.text, '当时问题');
    assert.equal(e.details, '[g:100] msgId=501 task=1 触发：at');
  });
  await test('message ID is scoped to strict origin even when same ID exists in other group', () => {
    assert.equal(enrich('[g:100] msgId=501 不回复：概率').source!.senderName, '当时昵称');
    assert.equal(enrich('[g:200] msgId=501 跳过').source!.senderName, '别群昵称');
    assert.equal(enrich('[g:100] msgId=501 不回复：概率').kind, 'skip');
  });
  await test('shared task uses original group; missing origin cannot cross scopes', () => {
    assert.equal(enrich('[g:100] task=5 动作：测试').source!.senderName, '共享昵称');
    assert.equal(enrich('[g:100] task=4 动作：测试').source, undefined);
    assert.equal(enrich('[g:100] task=3 动作：测试').source, undefined);
    assert.equal(enrich('[g:100] msgId=503 跳过').source, undefined);
  });
  await test('task/message conflict, assistant task and ambiguous duplicate ID never guess source', () => {
    assert.equal(enrich('[g:100] msgId=502 task=1 处理').source, undefined);
    assert.equal(enrich('[g:100] msgId=501 task=3 处理').source, undefined);
    assert.equal(enrich('[g:100] task=7 处理').source, undefined);
    assert.equal(enrich('[g:100] msgId=507 处理').source, undefined);
    assert.equal(enrich('[g:100] task=999 处理').source, undefined);
  });
  await test('old three-paragraph reply without IDs has reply kind/context but no fabricated source', () => {
    const text = '[g:100] 柚子回复：第一段\n\n第二段\n\n第三段 task=1 msgId=501';
    const e = enrich(text);
    assert.equal(e.kind, 'reply');
    assert.equal(e.reply, '第一段\n\n第二段\n\n第三段 task=1 msgId=501');
    assert.equal(e.source, undefined);
    assert.equal(e.context!.senderId, '');
    assert.equal(e.context!.senderName, '昵称暂未获取');
    assert.equal(e.context!.messageId, '');
    assert.equal(e.details, text);
  });
  await test('private and missing session names show honest display names/placeholders', () => {
    const privateEvent = enrich('[p:300] msgId=505 收到消息');
    assert.equal(privateEvent.context!.type, 'private');
    assert.equal(privateEvent.context!.sessionName, '私聊名字');
    assert.equal(privateEvent.source!.senderName, '私聊当时昵称');
    assert.equal(enrich('[g:999] 未知会话').context!.sessionName, '群名暂未获取');
    assert.equal(enrich('[p:999] 未知会话').context!.sessionName, '私聊名暂未获取');
    assert.equal(enrich('[g:100] task=10 收到消息').source!.senderName, '昵称暂未获取');
  });
  await test('task-only legacy log can use known origin; msgId-only never searches all groups', () => {
    const task = enrich('task=5 处理');
    assert.equal(task.context!.sessionKey, 'g:100');
    assert.equal(task.source!.senderName, '共享昵称');
    assert.equal(enrichLogLines(db, [line('task=4 处理')])[0], line('task=4 处理'));
    assert.equal(enrichLogLines(db, [line('msgId=501 处理')])[0], line('msgId=501 处理'));
  });
  await test('new event, encoded plain text, other scope and unscoped logs stay unchanged', () => {
    const values = [line('@event {"v":1,"kind":"notice","message":"task=1"}'), line('@text "[g:100] msgId=501"'), line('普通日志 [g:100] task=1'), line('[g:100] 旧记录').replace('[pipeline]', '[memory]')];
    assert.deepEqual(enrichLogLines(db, values), values);
  });
  await test('ignore embedded origin and scoped actions add target nickname without fabricating source', () => {
    const text = line('机器人 第 2 次标记不理 55555（g:100）：测试').replace('[pipeline]', '[ignore]');
    const output = enrichLogLines(db, [text])[0]!;
    const e = JSON.parse(output.slice(output.indexOf('@event ') + 7)) as LogEvent;
    assert.equal(e.context!.sessionName, '原群');
    assert.equal(e.source, undefined);
    assert(e.message.includes('最新昵称（QQ 55555）'));
    assert.equal(e.details, '机器人 第 2 次标记不理 55555（g:100）：测试');
    const other = line('[g:200] 好感 55555：0 → 1').replace('[pipeline]', '[favor]');
    assert(!enrichLogLines(db, [other])[0]!.includes('最新昵称'));
    const favor = line('手动设置好感 55555：0 → 1').replace('[pipeline]', '[favor]');
    assert(enrichLogLines(db, [favor])[0]!.includes('最新昵称（QQ 55555）'));
  });
  await test('new notice known action decorates only message, not reply/source/details/IDs', () => {
    const e: LogEvent = { v: 1, kind: 'notice', message: '手动设置好感 55555：0 → 1 task=55555 msgId=55555', context: { sessionKey: 'g:100', sessionName: '原群', type: 'group', targetId: '100', senderId: '55555', senderName: '当时昵称', messageId: '55555', taskId: 55555 }, source: { messageId: '55555', senderId: '55555', senderName: '当时昵称', text: '用户好感 55555：原文' }, reply: '回复好感 55555：原文', details: '技术串55555' };
    const encoded = line('@event ' + JSON.stringify(e)).replace('[pipeline]', '[favor]');
    const output = enrichLogLines(db, [encoded])[0]!;
    const result = JSON.parse(output.slice(output.indexOf('@event ') + 7)) as LogEvent;
    assert.equal(result.message, '手动设置好感 最新昵称（QQ 55555）：0 → 1 task=55555 msgId=55555');
    assert.deepEqual(result.context, e.context);
    assert.deepEqual(result.source, e.source);
    assert.equal(result.reply, e.reply);
    assert.equal(result.details, e.details);
    const reply = line('@event ' + JSON.stringify({ ...e, kind: 'reply' }));
    assert.deepEqual(enrichLogLines(db, [reply]), [reply]);
    const alreadyNamed = line('@event ' + JSON.stringify({ ...e, message: '禁言 昵称（QQ 55555）' }));
    assert.deepEqual(enrichLogLines(db, [alreadyNamed]), [alreadyNamed]);
  });
  await test('old bookkeeping remains original while WARN/ERROR preserve operational severity', () => {
    for (const body of ['排队', '处理中', '成功', '成功（跳过）', '是否判断：测试', '图片回复：测试']) {
      const original = line('[g:100] msgId=501 task=1 ' + body);
      assert.deepEqual(enrichLogLines(db, [original]), [original]);
    }
    for (const level of ['WARN ', 'ERROR']) {
      const original = line('[g:100] msgId=501 task=1 跳过失败').replace('[INFO ]', `[${level}]`);
      const result = enrichLogLines(db, [original])[0]!;
      assert(result.includes(`[${level}]`));
      assert.equal((JSON.parse(result.slice(result.indexOf('@event ') + 7)) as LogEvent).kind, 'error');
    }
  });
  await test('reply target-looking user text is untouched and names use explicit unknown fallback', () => {
    const e = enrich('[g:100] 柚子回复：好感 55555：保持正文');
    assert.equal(e.reply, '好感 55555：保持正文');
    assert.equal(e.source, undefined);
    const unknown = enrich('[g:100] 好感设定 99999 → 1');
    assert.equal(unknown.message, '好感设定 昵称暂未获取（QQ 99999） → 1');
  });
  await test('legacy timestamp without milliseconds and old schema still support exact scoped source', () => {
    const original = line('[g:100] msgId=501 收到消息').replace('.001', '');
    const output = enrichLogLines(db, [original])[0]!;
    assert(output.startsWith(header.replace('.001', '') + '@event '));
    const old = new DatabaseSync(':memory:');
    try {
      old.exec(`CREATE TABLE sessions(key TEXT,type TEXT,target_id TEXT,name TEXT);
      CREATE TABLE messages(id INTEGER,session_key TEXT,role TEXT,content TEXT,sender_id TEXT,sender_name TEXT,msg_id TEXT);
      INSERT INTO messages VALUES(1,'g:100','user','旧库正文','55555','旧库昵称','501');`);
      const e = event(enrichLogLines(old, [line('[g:100] msgId=501 收到消息')])[0]!);
      assert.equal(e.source!.senderName, '旧库昵称');
      assert.equal(e.source!.text, '旧库正文');
    } finally { old.close(); }
  });
  await test('batch caches avoid per-record SQL and only SELECT/PRAGMA are used', () => {
    let queries = 0;
    const proxy = { prepare(sql: string) { queries++; assert.match(sql, /^(SELECT|PRAGMA)\b/); return db.prepare(sql); } } as DatabaseSync;
    const values = Array.from({ length: 500 }, () => line('[g:100] msgId=501 task=1 处理'));
    assert.equal(enrichLogLines(proxy, values).length, 500);
    assert.equal(queries, 4); // schema, tasks, msgIds, sessions，均每批一次。
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n, 10);
  });
  await test('database lookup failure preserves log text/details with safe unknown identity', () => {
    const closed = new DatabaseSync(':memory:');
    closed.close();
    const text = '[g:100] msgId=501 task=1 不回复：概率';
    const e = event(enrichLogLines(closed, [line(text)])[0]!);
    assert.equal(e.kind, 'skip');
    assert.equal(e.context!.sessionName, '群名暂未获取');
    assert.equal(e.source, undefined);
    assert.equal(e.details, text);
  });
} finally { db.close(); }

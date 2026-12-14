// Offline explicit-ignore regressions: in-memory DB and synthetic QQ IDs only.
// Run: node scripts/ignore-choice-test.ts. No production config/DB or real QQ/LLM calls.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { migrate } from '../src/core/db.ts';
import type { NormalizedMessage, Session } from '../src/core/types.ts';
import {
  FOREVER, IGNORE_DURATIONS, IGNORE_TEMP_DURATIONS, getIgnoreTimes,
  isIgnored, listIgnores, markIgnore, markPanelIgnore, parseIgnoreDuration, releaseIgnore,
} from '../src/modules/ignore.ts';
import { effectiveKey } from '../src/modules/memory.ts';
import { buildSystemPrompt } from '../src/modules/prompt.ts';
import { parseTags } from '../src/modules/tags.ts';

const db = new DatabaseSync(':memory:');
migrate(db);
const USER = '965003', OTHER = '965004', GROUP = '966001';
db.prepare('INSERT INTO favor (qq,score,daily_gain,day,updated_at) VALUES (?,?,?,?,?)')
  .run(USER, -123, 4, '2026-11-08', 456);
const favorBefore = db.prepare('SELECT * FROM favor ORDER BY qq').all();
const session: Session = {
  key: `g:${GROUP}`, type: 'group', targetId: GROUP, name: '离线合成群', enabled: true,
  prompt: '', memoryShared: false, atProb: 1, keywordProb: 1, keywords: '', randomProb: 0,
  proactiveEnabled: false, proactiveMinMinutes: 10, proactiveMaxMinutes: 20,
  proactiveMaxRounds: 1, createdAt: 0, updatedAt: 0,
};
const msg: NormalizedMessage = {
  sessionKey: session.key, type: 'group', targetId: GROUP, sessionName: session.name,
  senderId: USER, senderName: '离线群友', senderRole: 'member', senderTitle: '', messageId: '43',
  text: '普通闲聊', images: [], imageFiles: [], atSelf: true, atOthers: [], replyTo: null,
  quotedText: null, raw: {}, time: 0,
};
const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
config.persona.systemPrompt = '合成人设原文，保留性格与专属称呼。';
config.persona.favorHint = false;
config.bot.autoFavor = false;
config.render.enabled = false;
const seed = (qq: string, times: number, until = 0, key = session.key): void => {
  db.prepare(`INSERT INTO ignore_state(session_key,qq,times,until,last_at) VALUES (?,?,?,?,?) ON CONFLICT(session_key,qq)
    DO UPDATE SET times=excluded.times,until=excluded.until,last_at=excluded.last_at`)
    .run(key, qq, times, until, 123);
};
const snapshot = () => db.prepare('SELECT * FROM ignore_state ORDER BY session_key,qq').all();
const prompt = (message: NormalizedMessage | undefined = msg, current = session, proactive = false) =>
  buildSystemPrompt({ config, db, session: current, msg: message, isMaster: false, proactive });
let checks = 0, networkCalls = 0;
const savedFetch = globalThis.fetch;
globalThis.fetch = async () => { networkCalls++; throw new Error('offline test forbids network'); };
function check(label: string, run: () => void): void {
  run(); checks++; console.log(`PASS ${label}`);
}
try {
  check('canonical duration contract has exactly eight temporary options and one gated option', () => {
    assert.deepEqual(IGNORE_TEMP_DURATIONS, ['5分钟', '10分钟', '30分钟', '1小时', '3小时', '6小时', '12小时', '24小时']);
    assert.deepEqual(IGNORE_DURATIONS, [...IGNORE_TEMP_DURATIONS, '永久']);
    for (const duration of IGNORE_DURATIONS) assert.equal(parseIgnoreDuration(duration), duration);
    assert.equal(parseIgnoreDuration('１０ 分钟'), '10分钟');
    for (const value of ['', '10', '2小时', '60分钟', '1天', '永远', 'forever', '10分钟垃圾', 5, null, undefined]) {
      assert.equal(parseIgnoreDuration(value), null, String(value));
    }
  });
  const expectedMs = [300_000, 600_000, 1800_000, 3600_000, 10800_000, 21600_000, 43200_000, 86400_000];
  for (const [i, duration] of IGNORE_TEMP_DURATIONS.entries()) {
    check(`explicit ${duration}: exact milliseconds, no automatic upgrade even above ten times`, () => {
      const qq = String(965100 + i);
      seed(qq, 20);
      const before = Date.now();
      const result = markIgnore(db, session.key, qq, '柚子', { duration, reason: '反复刷屏影响讨论' });
      const after = Date.now();
      assert.ok(result);
      assert.equal(result.durationMs, expectedMs[i]);
      assert.equal(result.times, 21);
      assert.ok(result.until >= before + expectedMs[i] && result.until <= after + expectedMs[i]);
      assert.ok(result.until < FOREVER);
      assert.equal(isIgnored(db, session.key, qq), true);
      const parsed = parseTags(`回复[不理 ${qq} ${duration} 反复刷屏影响讨论]`);
      assert.equal(parsed.text, '回复'); assert.equal(parsed.ignore, qq); assert.equal(parsed.ignoreDuration, duration);
      assert.equal(parsed.ignoreInvalid, null); assert.equal(parsed.ignoreReason, '反复刷屏影响讨论');
    });
  }
  check('missing/invalid duration and invalid QQ do not create or change any record', () => {
    seed(USER, 9, Date.now() + 500_000);
    const before = snapshot();
    for (const qq of [USER, '965999']) {
      assert.equal(markIgnore(db, session.key, qq, '柚子'), null);
      for (const duration of ['', '永久', '2小时', '60分钟', '1天', '10分钟 extra']) {
        assert.equal(markIgnore(db, session.key, qq, '柚子', { duration, reason: '反复刷屏影响讨论' }), null);
      }
    }
    assert.equal(markIgnore(db, session.key, 'not-a-qq', '柚子', { reason: '反复刷屏影响讨论', duration: '5分钟' }), null);
    assert.equal(markIgnore(db, '', USER, '柚子', { reason: '反复刷屏影响讨论', duration: '5分钟' }), null);
    assert.deepEqual(snapshot(), before);
  });
  check('nine previous times cannot choose permanent as the tenth operation; next round after ten can', () => {
    seed(USER, 9);
    const before = snapshot();
    assert.doesNotMatch(prompt(), /永久/);
    assert.equal(markIgnore(db, session.key, USER, '柚子', { reason: '反复刷屏影响讨论', duration: '永久' }), null);
    assert.deepEqual(snapshot(), before);
    const tenth = markIgnore(db, session.key, USER, '柚子', { reason: '反复刷屏影响讨论', duration: '5分钟' });
    assert.equal(tenth?.times, 10); assert.equal(tenth?.durationMs, 300_000);
    assert.match(prompt(), new RegExp(`\\[不理 ${USER} 永久 具体理由\\]`));
    const next = markIgnore(db, session.key, USER, '柚子', { reason: '反复刷屏影响讨论', duration: '永久' });
    assert.equal(next?.times, 11); assert.equal(next?.until, FOREVER); assert.equal(next?.durationMs, FOREVER);
  });
  check('manual operations cannot increase bot count or unlock the gate; release preserves history', () => {
    seed(OTHER, 9);
    for (const who of ['面板', '测试', '柚子 ']) {
      assert.equal(markIgnore(db, session.key, OTHER, who, { reason: '反复刷屏影响讨论', duration: '10分钟' })?.times, 9);
    }
    const before = snapshot();
    assert.equal(markIgnore(db, session.key, OTHER, '面板', { reason: '反复刷屏影响讨论', duration: '永久' }), null);
    assert.deepEqual(snapshot(), before, 'legacy caller name is not a trusted panel bypass');
    const manualPermanent = markPanelIgnore(db, session.key, OTHER, { reason: '面板手动永久理由', duration: '永久' });
    assert.equal(manualPermanent?.until, FOREVER);
    assert.equal(manualPermanent?.times, 9);
    assert.equal(getIgnoreTimes(db, session.key, OTHER), 9);
    const panelEntry = listIgnores(db).find(row => row.qq === OTHER)!;
    assert.equal(panelEntry.reason, '面板手动永久理由'); assert.equal(panelEntry.actorKind, 'panel');
    const panelState: any = db.prepare('SELECT * FROM ignore_state WHERE session_key=? AND qq=?').get(session.key, OTHER);
    assert.equal(panelState.reason, panelEntry.reason); assert.equal(panelState.actor_kind, 'panel');
    releaseIgnore(db, session.key, OTHER, '面板');
    assert.equal(getIgnoreTimes(db, session.key, OTHER), 9);
    assert.equal(isIgnored(db, session.key, OTHER), false);
    seed('965998', 0);
    assert.equal(markIgnore(db, session.key, '965998', '面板', { reason: '反复刷屏影响讨论', duration: '5分钟' })?.times, 0);
    releaseIgnore(db, session.key, USER);
    assert.equal(getIgnoreTimes(db, session.key, USER), 11);
    assert.equal(isIgnored(db, session.key, USER), false);
    assert.ok(!listIgnores(db).some(row => row.qq === USER));
  });
  check('trusted panel can choose permanent with zero AI history, but must supply a valid reason', () => {
    const qq = '965997'; const before = snapshot();
    for (const reason of ['', ' ', '理由', '具体理由', '无', '因'.repeat(121), '𠀀'.repeat(121)]) {
      assert.equal(markPanelIgnore(db, session.key, qq, { duration: '永久', reason }), null);
      assert.deepEqual(snapshot(), before);
    }
    const result = markPanelIgnore(db, session.key, qq, { duration: '永久', reason: '人工确认长期屏蔽' });
    assert.equal(result?.times, 0); assert.equal(result?.until, FOREVER);
    assert.equal(getIgnoreTimes(db, session.key, qq), 0);
    const entry = listIgnores(db).find(row => row.qq === qq)!;
    assert.equal(entry.actorKind, 'panel'); assert.equal(entry.reason, '人工确认长期屏蔽');
  });
  check('legacy/malformed ignore control tags are stripped, not silently defaulted', () => {
    for (const content of [`不理 ${USER}`, '不理', '不理 永久', `不理 ${USER} 2小时`,
      `不理 ${USER} 10`, `无视 ${USER}`, `忽略 ${USER} 60分钟`, '不理 not-a-qq 5分钟']) {
      const parsed = parseTags(`前文[${content}]后文`);
      assert.equal(parsed.text, '前文后文', content);
      assert.equal(parsed.ignore, null, content); assert.equal(parsed.ignoreDuration, null, content);
      assert.ok(parsed.ignoreInvalid, content);
    }
  });
  check('explicit aliases, fullwidth digits/brackets and whitespace normalize without guessing', () => {
    for (const alias of ['不理', '无视', '忽略']) {
      const parsed = parseTags(`回复[${alias} ${USER} 10分钟 反复刷屏影响讨论]`);
      assert.equal(parsed.ignore, USER); assert.equal(parsed.ignoreDuration, '10分钟'); assert.equal(parsed.text, '回复');
    }
    const full = parseTags('回复［不理　９６５００３　１０　分钟　反复刷屏影响讨论］');
    assert.equal(full.ignore, USER); assert.equal(full.ignoreDuration, '10分钟'); assert.equal(full.text, '回复');
    const permanent = parseTags(`[不理 ${USER} 永久 反复刷屏影响讨论]`);
    assert.equal(permanent.ignore, USER); assert.equal(permanent.ignoreDuration, '永久');
    seed(USER, 9);
    const before = snapshot();
    assert.equal(markIgnore(db, session.key, permanent.ignore!, '柚子', { duration: permanent.ignoreDuration!, reason: permanent.ignoreReason! }), null);
    assert.deepEqual(snapshot(), before, 'parser recognizing a choice never bypasses backend gate');
    const unignore = parseTags(`回来[理会 ${USER}]`);
    assert.equal(unignore.unignore, USER); assert.equal(unignore.text, '回来');
  });
  check('reason consumes the whole Chinese text after a spaced/fullwidth duration', () => {
    const reason = '反复刷屏 并且打断正在进行的讨论';
    for (const duration of ['10分钟', '10 分钟', '１０　分钟']) {
      const parsed = parseTags(`前文[不理 ${USER} ${duration} ${reason}]后文`);
      assert.equal(parsed.ignore, USER); assert.equal(parsed.ignoreDuration, '10分钟');
      assert.equal(parsed.ignoreReason, reason); assert.equal(parsed.ignoreInvalid, null);
      assert.equal(parsed.text, '前文后文');
    }
    const full = parseTags('前文［不理　９６５００３　１　小时　反复刷屏 并且打断讨论］后文');
    assert.equal(full.ignore, USER); assert.equal(full.ignoreDuration, '1小时');
    assert.equal(full.ignoreReason, '反复刷屏 并且打断讨论'); assert.equal(full.text, '前文后文');
  });
  check('missing/blank/overlong reasons are hidden and invalid, Unicode limit counts code points', () => {
    const before = snapshot();
    for (const reason of ['', ' ', '\t\u3000', '\0', '\x1b', '\u200b', '\u2060', '理由', '具体理由', '无', '因'.repeat(121), '𠀀'.repeat(121), '长'.repeat(250)]) {
      const parsed = parseTags(`前文[不理 ${USER} 10分钟 ${reason}]后文`);
      assert.equal(parsed.ignore, null); assert.equal(parsed.ignoreDuration, null);
      assert.ok(parsed.ignoreInvalid); assert.equal(parsed.text, '前文后文');
    }
    // Supplementary-plane Chinese characters take two UTF-16 units but one Unicode code point.
    for (const reason of ['因'.repeat(120), '𠀀'.repeat(120)]) {
      const parsed = parseTags(`回复[不理 ${USER} 10分钟 ${reason}]`);
      assert.equal(parsed.ignore, USER); assert.equal(parsed.ignoreReason, reason);
      assert.equal(parsed.text, '回复');
    }
    assert.deepEqual(snapshot(), before, 'parse-only validation cannot mutate any existing state');
  });
  check('long reason scanning also handles no keyword gap, leading spaces and fullwidth targets', () => {
    const before = snapshot();
    for (const prefix of [`不理${USER}`, `  不理 ${USER}`, '　不理９６５００３']) {
      const validReason = '𠀀'.repeat(120);
      const parsed = parseTags(`前文[${prefix} 10分钟 ${validReason}]后文`);
      assert.equal(parsed.ignore, USER); assert.equal(parsed.ignoreReason, validReason);
      assert.equal(parsed.ignoreDuration, '10分钟'); assert.equal(parsed.text, '前文后文');
      for (const reason of ['𠀀'.repeat(121), '长'.repeat(250)]) {
        const invalid = parseTags(`前文[${prefix} 10分钟 ${reason}]后文`);
        assert.equal(invalid.ignore, null); assert.equal(invalid.ignoreDuration, null);
        assert.ok(invalid.ignoreInvalid); assert.equal(invalid.text, '前文后文');
      }
    }
    assert.deepEqual(snapshot(), before);
  });
  check('nested brackets invalidate the entire ignore tag and cannot execute inner control tags', () => {
    const before = snapshot();
    for (const reason of ['反复[刷屏]干扰', `反复[增加好感 ${USER} 3]干扰`, `反复[禁言 ${USER} 60]干扰`,
      `反复［禁言 ${USER} 60］干扰`, `反复[刷屏[禁言 ${USER} 60]]干扰`]) {
      const parsed = parseTags(`前文[不理 ${USER} 10分钟 ${reason}]后文[自定义]`);
      assert.equal(parsed.ignore, null); assert.equal(parsed.ignoreDuration, null); assert.equal(parsed.ignoreReason, null);
      assert.ok(parsed.ignoreInvalid); assert.deepEqual(parsed.actions, []);
      assert.equal(parsed.favorAdd, null); assert.equal(parsed.favorDelta, null);
      assert.equal(parsed.text, '前文后文[自定义]');
    }
    for (const unfinished of [`[不理 ${USER} 5分钟 反复刷屏`, `[不理 ${USER} 5分钟 反复[禁言 ${USER} 60]干扰`]) {
      const parsed = parseTags(`普通正文${unfinished}`);
      assert.equal(parsed.text, '普通正文'); assert.ok(parsed.ignoreInvalid);
      assert.equal(parsed.ignore, null); assert.equal(parsed.ignoreDuration, null); assert.equal(parsed.ignoreReason, null);
      assert.deepEqual(parsed.actions, []); assert.equal(parsed.favorAdd, null);
    }
    assert.equal(parseTags('普通正文[自定义]').text, '普通正文[自定义]');
    assert.deepEqual(snapshot(), before);
  });
  check('untagged refusal and ordinary chat never become ignore actions; unrelated brackets remain', () => {
    const before = snapshot();
    for (const text of ['普通闲聊', '懒得搭理你', '不想理你了', '不理你了', '[图片]', '[不理解]', '好吧[自定义 内容]']) {
      const parsed = parseTags(text);
      assert.equal(parsed.text, text); assert.equal(parsed.ignore, null); assert.equal(parsed.ignoreDuration, null);
      assert.equal(parsed.ignoreInvalid, null);
    }
    assert.deepEqual(snapshot(), before);
  });
  check('prompt options follow only current sender and effective key, never someone else', () => {
    seed(USER, 9); seed(OTHER, 50);
    const before = snapshot();
    const text = prompt();
    for (const duration of IGNORE_TEMP_DURATIONS) assert.ok(text.includes(duration), duration);
    assert.doesNotMatch(text, /永久/);
    assert.ok(!text.includes('[不理 QQ号]'));
    assert.match(text, /必须自己明确选择时长/);
    assert.ok(text.includes('[不理 QQ号 时长 理由]'));
    assert.ok(!text.includes('[不理 QQ号 时长]'));
    assert.match(text, /理由必填/); assert.match(text, /120/);
    assert.ok(text.includes(config.persona.systemPrompt));
    assert.match(prompt({ ...msg, senderId: OTHER }), new RegExp(`\\[不理 ${OTHER} 永久 具体理由\\]`));
    assert.doesNotMatch(prompt({ ...msg, senderId: OTHER }), new RegExp(`\\[不理 ${USER} 永久 具体理由\\]`));
    const shared = { ...session, memoryShared: true };
    assert.equal(effectiveKey(shared), 'shared');
    seed(USER, 10, 0, 'shared');
    assert.match(prompt(msg, shared), new RegExp(`\\[不理 ${USER} 永久 具体理由\\]`));
    assert.doesNotMatch(prompt(), /永久/);
    // Active/proactive generation has no authentic conversational sender eligible for the extra choice.
    assert.doesNotMatch(prompt({ ...msg, senderId: OTHER }, session, true), /永久/);
    assert.doesNotMatch(prompt({ ...msg, senderId: '' }, session, true), /永久/);
    assert.doesNotMatch(prompt({ ...msg, senderId: '' }), /永久/);
    assert.doesNotMatch(buildSystemPrompt({ config, db, session, isMaster: false }), /永久/);
    assert.deepEqual(snapshot().filter(row => row.session_key !== 'shared'), before);
  });
  check('all read/parse/prompt tests are offline and existing unrelated rows survive', () => {
    assert.equal(networkCalls, 0);
    assert.equal(getIgnoreTimes(db, 'missing', USER), 0);
    assert.equal(getIgnoreTimes(db, session.key, 'missing'), 0);
    assert.equal(getIgnoreTimes(db, session.key, '965100'), 21);
    assert.deepEqual(db.prepare('SELECT * FROM favor ORDER BY qq').all(), favorBefore);
    assert.deepEqual(db.prepare('SELECT * FROM favor_log').all(), []);
  });
  console.log(`PASS ${checks} ignore-choice checks; zero network calls; only in-memory SQLite`);
} finally {
  globalThis.fetch = savedFetch;
  db.close();
}

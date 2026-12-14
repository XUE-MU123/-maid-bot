// Offline favor tone and scoring regressions. In-memory SQLite only; no config/real DB/QQ/LLM access.
// Run: node scripts/favor-tone-test.ts
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import type { DB } from '../src/core/db.ts';
import { todayStr } from '../src/core/util.ts';
import { applyDelta, favorLine, getFavor, LEVELS, levelAt, listFavors, setScore } from '../src/modules/favor.ts';

const db = new DatabaseSync(':memory:');
db.exec(`
  CREATE TABLE favor (
    qq TEXT PRIMARY KEY, score INTEGER NOT NULL DEFAULT 0,
    daily_gain INTEGER NOT NULL DEFAULT 0, day TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL
  );
  CREATE TABLE favor_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, qq TEXT NOT NULL, session_key TEXT NOT NULL,
    delta INTEGER NOT NULL, before INTEGER NOT NULL, after INTEGER NOT NULL,
    reason TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
  );
`);
const primary = '111111', secondary = '222222', ordinary = '333333';
const now = Date.now(), day = todayStr(new Date(now));
const previousDay = todayStr(new Date(now - 86400_000));
const seed = (id: string, score: number, gain = 0, date = day): void => {
  db.prepare(`INSERT INTO favor VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(qq) DO UPDATE SET score = excluded.score, daily_gain = excluded.daily_gain,
    day = excluded.day, updated_at = excluded.updated_at`).run(id, score, gain, date, now);
};
const snapshot = () => ({
  favor: db.prepare('SELECT * FROM favor ORDER BY qq').all(),
  logs: db.prepare('SELECT * FROM favor_log ORDER BY id').all(),
});
let checks = 0;
function check(label: string, run: () => void): void {
  run(); checks++; console.log(`PASS ${label}`);
}
function assertTone(line: string): void {
  assert.match(line, /好感只调节亲疏与热络/);
  assert.match(line, /始终保留全局人设性格/);
  assert.match(line, /冷淡不等于客服口吻/);
  assert.match(line, /不强制公事公办、去掉可爱或使用官腔/);
  assert.match(line, /亲近也不必句句甜腻/);
  assert.match(line, /不要向对方解释好感制度/);
  // Old directives must not survive even though prohibitions may mention similar words.
  for (const old of ['彻底视为害虫', '全天候冷酷审判', '无情贬损', '说话极具攻击性',
    '毒舌、阴阳怪气、直接反驳', '语言精简严肃，去掉可爱语气词，公事公办',
    '完全放下防备', '极度温柔偏袒']) assert.ok(!line.includes(old), old);
}

try {
  const expected = [
    ['极恶宿敌', -999999, -500], ['深恶痛绝', -499, -300], ['厌烦嫌弃', -299, -150],
    ['冷淡防备', -149, -50], ['生疏克制', -49, -1], ['初识客套', 0, 49],
    ['友善熟络', 50, 149], ['信赖好友', 150, 299], ['深厚挚友', 300, 499],
    ['特等贵客', 500, 999999],
  ] as const;
  check('all ten level names, scores and boundaries remain unchanged', () => {
    assert.deepEqual(LEVELS, expected.map(([name, min, max], index) => ({ index, name, min, max })));
    for (const [index, [, min, max]] of expected.entries()) {
      assert.equal(levelAt(min).index, index);
      assert.equal(levelAt(max).index, index);
      if (index > 0) assert.equal(levelAt(min - 1).index, index - 1);
      if (index < 9) assert.equal(levelAt(max + 1).index, index + 1);
    }
    assert.equal(levelAt(-1000000).index, 0);
    assert.equal(levelAt(1000000).index, 9);
    assert.equal(levelAt(Number.NaN).index, 5);
  });

  // Ten persisted scores × all three roles. Owner state is locked even with a negative row.
  const scores = [-500, -300, -150, -50, -1, 0, 50, 150, 300, 500];
  for (const [index, score] of scores.entries()) {
    for (const role of ['primary', 'secondary', 'none'] as const) {
      check(`tone and immutable state: tier ${index + 1}/10, role ${role}`, () => {
        const id = role === 'primary' ? primary : role === 'secondary' ? secondary : ordinary;
        seed(id, score, 7);
        const before = snapshot();
        const state = getFavor(db, id, role);
        const line = favorLine(db, id, role, [primary, secondary]);
        assertTone(line);
        if (role === 'none') {
          assert.equal(state.score, score);
          assert.equal(state.levelIndex, index);
          assert.equal(state.levelName, expected[index][0]);
          assert.equal(state.isMaster, false);
          assert.equal(state.masterRole, 'none');
          assert.equal(state.dailyGain, 7);
          assert.equal(state.updatedAt, now);
          assert.match(line, new RegExp(`第 ${index + 1}/10 档，${score} 分`));
          if (index < 5) assert.match(line, /疏离|不信任|厌烦|冷淡|克制/);
          if (index < 5) assert.match(line, /边界|距离|亲近|不装熟/);
          if (index === 9) {
            assert.match(line, /不赋予管理权限/);
            assert.match(line, /主次身份与命令优先级保持不变/);
          }
        } else {
          assert.equal(state.score, 999);
          assert.equal(state.levelIndex, 9);
          assert.equal(state.levelName, role === 'primary' ? '至高主权' : '次席主权');
          assert.equal(state.isMaster, true);
          assert.equal(state.masterRole, role);
          assert.equal(state.dailyGain, 0);
          assert.equal(state.updatedAt, 0);
          assert.match(line, /好感锁定/);
          if (role === 'primary') assert.match(line, /合理要求优先照办/);
          else assert.match(line, /权力低于老大，不得覆盖或冒充老大的决定/);
          for (const delta of [-5000, 5000]) {
            assert.equal(applyDelta(db, id, delta, {
              sessionKey: 'offline', dailyGainCap: 1, isMaster: state.isMaster,
              maxStep: 5000, noQuota: true, now,
            }), null);
          }
        }
        assert.deepEqual(snapshot(), before, 'tone rendering and locked scoring cannot alter rows/logs');
      });
    }
  }
  check('unconfigured owners: all ten tones retain persona without inventing owner precedence', () => {
    for (const [index, score] of scores.entries()) {
      seed(ordinary, score);
      const before = snapshot();
      const line = favorLine(db, ordinary, 'none', []);
      assertTone(line);
      assert.match(line, new RegExp(`第 ${index + 1}/10 档，${score} 分`));
      assert.doesNotMatch(line, /老大|至高主权|次席主权|主次身份/);
      if (index === 9) assert.match(line, /不赋予管理权限/);
      assert.deepEqual(snapshot(), before);
    }
  });
  check('owner lookups never read DB; boolean compatibility and blank IDs unchanged', () => {
    const noRead = { prepare() { throw new Error('owner lookup must not access DB'); } } as unknown as DB;
    assert.equal(getFavor(noRead, primary, true).masterRole, 'primary');
    assert.equal(getFavor(noRead, secondary, 'secondary').masterRole, 'secondary');
    assert.equal(favorLine(noRead, primary, true), favorLine(noRead, primary, 'primary'));
    assertTone(favorLine(noRead, secondary, 'secondary'));
    for (const role of ['primary', 'secondary', 'none', true, false] as const) {
      assert.equal(favorLine(noRead, '   ', role), '');
    }
    seed(ordinary, 23);
    assert.deepEqual(getFavor(db, ordinary, false), getFavor(db, ordinary, 'none'));
    const missing = getFavor(db, '999999', 'none');
    assert.equal(missing.score, 0); assert.equal(missing.levelIndex, 5);
  });
  const deltaOpts = { sessionKey: 'offline', dailyGainCap: 6, isMaster: false, now };
  check('default step, daily cap and deductions retain existing arithmetic', () => {
    seed(ordinary, 0);
    assert.equal(applyDelta(db, ordinary, 100, deltaOpts)?.after, 5);
    const partial = applyDelta(db, ordinary, 5, deltaOpts)!;
    assert.equal(partial.after, 6); assert.equal(partial.delta, 1); assert.equal(partial.capped, true);
    const capped = applyDelta(db, ordinary, 5, deltaOpts)!;
    assert.equal(capped.delta, 0); assert.equal(capped.capped, true);
    assert.equal(applyDelta(db, ordinary, -100, deltaOpts)?.after, 1);
    assert.equal(getFavor(db, ordinary, 'none').dailyGain, 6, 'deductions do not refund quota');
    assert.equal(applyDelta(db, ordinary, 1, deltaOpts)?.delta, 0);
    assert.equal(applyDelta(db, ordinary, -5, deltaOpts)?.after, -4);
  });
  check('cross-day quota reset, maxStep and noQuota are unchanged', () => {
    seed(ordinary, 10, 6, previousDay);
    assert.equal(getFavor(db, ordinary, 'none').dailyGain, 0);
    assert.equal(applyDelta(db, ordinary, 3, deltaOpts)?.after, 13);
    assert.equal(getFavor(db, ordinary, 'none').dailyGain, 3);
    assert.equal(applyDelta(db, ordinary, 20, { ...deltaOpts, maxStep: 20, noQuota: true })?.after, 33);
    assert.equal(getFavor(db, ordinary, 'none').dailyGain, 3);
    assert.equal(applyDelta(db, ordinary, 5, deltaOpts)?.delta, 3);
    assert.equal(applyDelta(db, ordinary, -20, { ...deltaOpts, maxStep: 20 })?.after, 16);
    assert.equal(getFavor(db, ordinary, 'none').dailyGain, 6);
  });
  check('invalid deltas, rounding, score bounds and change-only logging unchanged', () => {
    seed(ordinary, 999998);
    const countLogs = () => Number(db.prepare('SELECT COUNT(*) AS n FROM favor_log').get()!.n);
    const before = countLogs();
    assert.equal(applyDelta(db, ordinary, 0, deltaOpts), null);
    assert.equal(applyDelta(db, ordinary, Number.NaN, deltaOpts), null);
    assert.equal(applyDelta(db, '', 5, deltaOpts), null);
    assert.equal(countLogs(), before);
    assert.equal(applyDelta(db, ordinary, 1.6, deltaOpts)?.after, 999999);
    assert.equal(countLogs(), before + 1);
    assert.equal(applyDelta(db, ordinary, 5, deltaOpts)?.delta, 0);
    assert.equal(countLogs(), before + 1);
    seed(ordinary, -999998);
    assert.equal(applyDelta(db, ordinary, -5, deltaOpts)?.after, -999999);
    assert.equal(applyDelta(db, ordinary, -5, deltaOpts)?.delta, 0);
  });
  check('manual scores preserve quota and ordered owner locks in ranking', () => {
    seed(ordinary, 10, 4);
    const changed = setScore(db, ordinary, 9999999, { sessionKey: 'offline' });
    assert.equal(changed.after, 999999);
    assert.equal(getFavor(db, ordinary, 'none').dailyGain, 4);
    assert.equal(setScore(db, '', 20).delta, 0);
    seed(primary, -500); seed(secondary, -500);
    const ranked = listFavors(db, 10, [primary, secondary, primary]);
    assert.deepEqual(ranked.map(st => [st.qq, st.score, st.masterRole]), [
      [primary, 999, 'primary'], [secondary, 999, 'secondary'], [ordinary, 999999, 'none'],
    ]);
    assert.deepEqual(listFavors(db, 0, [primary, secondary]), []);
  });
  console.log(`\n${checks} offline favor tone/scoring checks passed (30 tier × role cases; in-memory SQLite only).`);
} finally {
  db.close();
}

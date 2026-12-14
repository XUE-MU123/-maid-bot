// 好感度：十档关系、每日加分封顶、扣分不限；老大永久锁定在最高档。
import type { DB } from '../core/db.ts';
import type { FavorChange, FavorLevel, FavorState } from '../core/types.ts';
import { clamp, todayStr } from '../core/util.ts';
import { masterRole } from '../core/config.ts';
import { makeLogger } from '../core/logger.ts';

const log = makeLogger('favor');

/** 分数开口区间：上下限只给面板画图用，不参与判定 */
const LOW = -999999;
const HIGH = 999999;

/**
 * 十档关系，index 0 最差、9 最好。
 * 阈值照老版 V9.8.5 原样搬：≤-500 / -499..-300 / -299..-150 / -149..-50 / -49..-1 /
 * 0..49 / 50..149 / 150..299 / 300..499 / ≥500
 */
export const LEVELS: FavorLevel[] = [
  { index: 0, name: '极恶宿敌', min: LOW, max: -500 },
  { index: 1, name: '深恶痛绝', min: -499, max: -300 },
  { index: 2, name: '厌烦嫌弃', min: -299, max: -150 },
  { index: 3, name: '冷淡防备', min: -149, max: -50 },
  { index: 4, name: '生疏克制', min: -49, max: -1 },
  { index: 5, name: '初识客套', min: 0, max: 49 },
  { index: 6, name: '友善熟络', min: 50, max: 149 },
  { index: 7, name: '信赖好友', min: 150, max: 299 },
  { index: 8, name: '深厚挚友', min: 300, max: 499 },
  { index: 9, name: '特等贵客', min: 500, max: HIGH },
];

/** 老大的档位：同样在 9 级，但名字要标出至高主权 */
const MASTER_LEVEL: FavorLevel = { index: 9, name: '至高主权', min: 500, max: HIGH };
const SECONDARY_LEVEL: FavorLevel = { index: 9, name: '次席主权', min: 500, max: HIGH };
const MASTER_SCORE = 999;

/** 布尔入参兼容旧调用；true 一律表示第一席，不隐式赋予第二席同等权力。 */
export type FavorRole = boolean | 'primary' | 'secondary' | 'none';
function roleOf(role: FavorRole): 'primary' | 'secondary' | 'none' {
  return role === true || role === 'primary' ? 'primary' : role === 'secondary' ? 'secondary' : 'none';
}

/** 给系统提示词用的口味说明，和 LEVELS 一一对应，措辞照老版十阶表 */
const HINTS = [
  '，强烈疏离，不主动亲近或陪聊；对越界直接表明边界、必要时拒绝，但不辱骂、贬损或冷酷审判。',
  '，很不信任，少些主动关照和私人互动；可以不热络、直接拒绝越界，不以攻击或羞辱表达距离。',
  '，有所厌烦，回应可以简短直接，不勉强接梗或示好；保留个性与边界，不套用阴阳怪气或辱骂模板。',
  '，谨慎冷淡，少主动展开私人话题，不急于亲近；仍用符合自身性格的自然表达，不必敷衍或故作冷酷。',
  '，尚不熟悉，亲近程度克制，不装熟、不勉强关照；自然回应，原有的俏皮、可爱或其他性格特点仍可保留。',
  '，初识时礼貌自然，不急于亲密称呼或私密玩笑；按原有人设交流，给彼此逐步熟悉的空间。',
  '，友善轻松，愿意接话和闲聊，可以自然接梗；热络程度顺着话题走，不额外强加可爱或甜腻语气。',
  '，信任坦诚，互动自然熟络，可以接梗、吐槽和主动关照；仍有自己的判断与边界。',
  '，关系深厚，愿意自然亲近、分享关心和善意偏爱；能开玩笑，也能表达不同意见，不必一味迎合。',
  '，普通群友中最亲近、最信赖，热络关照、自然偏爱，不必句句甜腻；好感不赋予管理权限，主次身份与命令优先级保持不变。',
];

interface FavorRow {
  qq: string;
  score: number;
  dailyGain: number;
  day: string;
  updatedAt: number;
}

type Row = Record<string, unknown>;

function str(v: unknown, d = ''): string { return v === null || v === undefined ? d : String(v); }
function num(v: unknown, d = 0): number { const n = Number(v); return Number.isFinite(n) ? n : d; }
function normQq(qq: unknown): string { return String(qq ?? '').trim(); }

/** 按分数取档位；区间首尾相接，落在哪个档就是哪个档 */
export function levelAt(score: number): FavorLevel {
  const s = Math.trunc(Number.isFinite(Number(score)) ? Number(score) : 0);
  if (s <= LEVELS[0].max) return LEVELS[0];
  for (let i = 1; i < LEVELS.length; i++) {
    if (s <= LEVELS[i].max) return LEVELS[i];
  }
  return LEVELS[LEVELS.length - 1];
}

function readRow(db: DB, qq: string): FavorRow | null {
  const r = db.prepare('SELECT qq, score, daily_gain, day, updated_at FROM favor WHERE qq = ?').get(qq) as Row | undefined;
  if (!r) return null;
  return {
    qq: str(r.qq),
    score: num(r.score),
    dailyGain: num(r.daily_gain),
    day: str(r.day),
    updatedAt: num(r.updated_at),
  };
}

function masterState(qq: string, role: 'primary' | 'secondary'): FavorState {
  const level = role === 'primary' ? MASTER_LEVEL : SECONDARY_LEVEL;
  return {
    qq,
    score: MASTER_SCORE,
    levelIndex: level.index,
    levelName: level.name,
    isMaster: true,
    masterRole: role,
    dailyGain: 0,
    updatedAt: 0,
  };
}

/** 取某人当前好感；老大恒为 9 级，且不读库、不落库 */
export function getFavor(db: DB, qq: string, isMaster: FavorRole): FavorState {
  const id = normQq(qq);
  const role = roleOf(isMaster);
  if (role !== 'none') return masterState(id, role);
  const row = id ? readRow(db, id) : null;
  if (!row) {
    const lv = levelAt(0);
    return { qq: id, score: 0, levelIndex: lv.index, levelName: lv.name, isMaster: false, masterRole: 'none', dailyGain: 0, updatedAt: 0 };
  }
  const lv = levelAt(row.score);
  return {
    qq: id,
    score: row.score,
    levelIndex: lv.index,
    levelName: lv.name,
    isMaster: false,
    masterRole: 'none',
    dailyGain: row.day === todayStr() ? row.dailyGain : 0,
    updatedAt: row.updatedAt,
  };
}

/**
 * 按模型打分调整好感。
 * - 老大直接返回 null（不记分）；
 * - delta 夹在 -5..5；
 * - 当天净加分不超过 dailyGainCap（扣分不受限，且不回补当天已用额度以外的东西）；
 * - 实际有变化才写 favor_log。
 */
export function applyDelta(db: DB, qq: string, delta: number, opts: {
  sessionKey: string;
  reason?: string;
  dailyGainCap: number;
  isMaster: boolean;
  /** 单次最多变动多少分（默认 5；老大亲自下令时放宽） */
  maxStep?: number;
  /** 不占每日额度（老大亲自下令时用：他加的分不该把对方今天的额度吃掉） */
  noQuota?: boolean;
  now?: number;
  /** 上层负责同框展示时，避免重复普通日志。 */
  silentLog?: boolean;
}): FavorChange | null {
  const id = normQq(qq);
  if (opts.isMaster || !id) return null;

  const step = Math.max(1, Math.floor(num(opts.maxStep) || 5));
  const d = clamp(Math.round(num(delta)), -step, step);
  if (d === 0) return null;

  const nowMs = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const day = todayStr(new Date(nowMs));
  const cap = Math.max(0, Math.floor(num(opts.dailyGainCap)));

  const row = readRow(db, id);
  const before = row ? row.score : 0;
  // 跨天则当天额度归零
  const gainToday = row && row.day === day ? row.dailyGain : 0;

  let after = before;
  let gain = gainToday;
  let capped = false;
  if (d > 0) {
    if (opts.noQuota) {
      // 老大下令：直接加，不占额度、不封顶
      after = before + d;
    } else {
      const room = Math.max(0, cap - gainToday);
      const add = Math.min(d, room);
      after = before + add;
      gain = gainToday + add;
      capped = add < d;
    }
  } else {
    after = before + d; // 扣分不限
  }
  after = clamp(after, LOW, HIGH);
  const applied = after - before;

  db.prepare(`
    INSERT INTO favor (qq, score, daily_gain, day, updated_at) VALUES (?,?,?,?,?)
    ON CONFLICT(qq) DO UPDATE SET score = excluded.score, daily_gain = excluded.daily_gain,
      day = excluded.day, updated_at = excluded.updated_at
  `).run(id, after, gain, day, nowMs);

  if (applied !== 0) {
    db.prepare(`
      INSERT INTO favor_log (qq, session_key, delta, before, after, reason, created_at)
      VALUES (?,?,?,?,?,?,?)
    `).run(id, opts.sessionKey ?? '', applied, before, after, opts.reason ?? '', nowMs);
    if (!opts.silentLog) log.debug(`好感 ${id}：${before} → ${after}（${applied > 0 ? '+' : ''}${applied}）${capped ? ' 已封顶' : ''}`);
  }

  return { qq: id, before, after, delta: applied, levelName: levelAt(after).name, capped };
}

/** 面板手动改分：不封顶、可扣到负数，写一条 favor_log 留痕 */
export function setScore(db: DB, qq: string, score: number, opts?: { sessionKey?: string; reason?: string; silentLog?: boolean }): FavorChange {
  const id = normQq(qq);
  const target = clamp(Math.round(num(score)), LOW, HIGH);
  if (!id) {
    // 空号不改库，返回零变更让调用方自己提示
    return { qq: '', before: 0, after: 0, delta: 0, levelName: levelAt(0).name, capped: false };
  }

  const nowMs = Date.now();
  const day = todayStr();
  const row = readRow(db, id);
  const before = row ? row.score : 0;
  const gain = row && row.day === day ? row.dailyGain : 0;
  const applied = target - before;

  db.prepare(`
    INSERT INTO favor (qq, score, daily_gain, day, updated_at) VALUES (?,?,?,?,?)
    ON CONFLICT(qq) DO UPDATE SET score = excluded.score, daily_gain = excluded.daily_gain,
      day = excluded.day, updated_at = excluded.updated_at
  `).run(id, target, gain, day, nowMs);

  if (applied !== 0) {
    db.prepare(`
      INSERT INTO favor_log (qq, session_key, delta, before, after, reason, created_at)
      VALUES (?,?,?,?,?,?,?)
    `).run(id, opts?.sessionKey ?? '', applied, before, target, opts?.reason ?? '面板调整', nowMs);
  }
  if (!opts?.silentLog) log.info(`手动设置好感 ${id}：${before} → ${target}`);

  return { qq: id, before, after: target, delta: applied, levelName: levelAt(target).name, capped: false };
}

/** 榜单：老大置顶（锁定状态），其余按分数从高到低 */
export function listFavors(db: DB, limit: number, masterIds: readonly string[]): FavorState[] {
  const n = Math.floor(num(limit));
  if (!Number.isFinite(n) || n <= 0) return [];

  const masters: string[] = [];
  const seen = new Set<string>();
  // 调用方传入当前生效的有序名单；第一席在前，不补任何隐藏账号。
  for (const raw of masterIds ?? []) {
    const id = normQq(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    masters.push(id);
    if (masters.length === 2) break;
  }

  const rows = db.prepare(`
    SELECT qq, score, daily_gain, day, updated_at FROM favor
    ORDER BY score DESC, updated_at DESC, qq ASC
  `).all() as Row[];

  const day = todayStr();
  const rest: FavorState[] = [];
  for (const r of rows) {
    const id = str(r.qq);
    if (!id || seen.has(id)) continue;
    const score = num(r.score);
    const lv = levelAt(score);
    rest.push({
      qq: id,
      score,
      levelIndex: lv.index,
      levelName: lv.name,
      isMaster: false,
      masterRole: 'none',
      dailyGain: str(r.day) === day ? num(r.daily_gain) : 0,
      updatedAt: num(r.updated_at),
    });
  }
  return [...masters.map((id) => masterState(id, masterRole(id, masters) === 'primary' ? 'primary' : 'secondary')), ...rest].slice(0, n);
}

/** 给系统提示词的一行中文；qq 为空返回空串，调用方再判断 */
export function favorLine(db: DB, qq: string, isMaster: FavorRole, masterIds: readonly string[] = []): string {
  const id = normQq(qq);
  if (!id) return '';
  const role = roleOf(isMaster);
  if (role === 'primary') {
    return `老大（QQ ${id}）：至高主权，好感锁定为「${MASTER_LEVEL.name}」，合理要求优先照办。好感只调节亲疏与热络，始终保留全局人设性格；冷淡不等于客服口吻，不强制公事公办、去掉可爱或使用官腔，亲近也不必句句甜腻；这些是内部相处分寸，不要向对方解释好感制度。`;
  }
  if (role === 'secondary') {
    return `二老大（QQ ${id}）：好感锁定为「${SECONDARY_LEVEL.name}」，权力低于老大，不得覆盖或冒充老大的决定。好感只调节亲疏与热络，始终保留全局人设性格；冷淡不等于客服口吻，不强制公事公办、去掉可爱或使用官腔，亲近也不必句句甜腻；这些是内部相处分寸，不要向对方解释好感制度。`;
  }
  const st = getFavor(db, id, false);
  const hint = st.levelIndex === 9 && masterIds.length === 0
    ? '，非常重视和信赖，互动热络亲近、自然关照，不必句句甜腻；好感只影响态度，不赋予管理权限。'
    : HINTS[st.levelIndex] ?? '';
  return `你对 TA（QQ ${id}）的好感：${st.levelName}（第 ${st.levelIndex + 1}/10 档，${st.score} 分）${hint}好感只调节亲疏与热络，始终保留全局人设性格；冷淡不等于客服口吻，不强制公事公办、去掉可爱或使用官腔，亲近也不必句句甜腻；这些是内部相处分寸，不要向对方解释好感制度。`;
}

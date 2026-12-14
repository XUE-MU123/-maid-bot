// 数据库层：node:sqlite（Node 24 自带，零依赖），一张 db 文件搞定。
// 表结构是三个模块的共享契约，改动前先在群里喊一声。
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';

export type DB = DatabaseSync;

export const SKIPPED_TASK_NOTE = '（判断为不插嘴，跳过）';
export const FAILED_TASK_NOTE = '【该条请求处理失败且已结束；后续任务不要补答或重发这条】';

/** 只认受控元数据和完整内部 marker，绝不扫描/改写用户正文。供旧手工库兼容。 */
export function legacyChatVisibleSql(alias = ''): string {
  if (alias && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) throw new Error('无效SQL别名');
  const p = alias ? `${alias}.` : '';
  return `(${p}role IN ('user','assistant')
    AND NOT (${p}role='user' AND COALESCE(${p}sender_id,'')='' AND COALESCE(${p}msg_id,'')=''
      AND COALESCE(${p}sender_name,'')='系统调度任务' AND COALESCE(${p}dialog_tag,'')='[系统调度任务:主动发言]')
    AND NOT (${p}role='assistant' AND COALESCE(${p}sender_id,'')='' AND COALESCE(${p}msg_id,'')=''
      AND ${p}content IN ('${SKIPPED_TASK_NOTE}','${FAILED_TASK_NOTE}')))`;
}

export function openDb(dataDir: string): DB {
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, 'maid.db');
  let db: DatabaseSync;
  try {
    db = openAndPrepare(dbPath);
  } catch {
    // 数据文件坏了（被截断、不是 sqlite、磁盘错误）：挪走留档，重建空库，绝不卡住启动
    const bad = dbPath + '.corrupt-' + Date.now();
    try { renameSync(dbPath, bad); } catch { /* 忽略 */ }
    for (const ext of ['-wal', '-shm']) {
      try { renameSync(dbPath + ext, bad + ext); } catch { /* 文件不存在就算了 */ }
    }
    db = openAndPrepare(dbPath);
  }
  // 新连接的首次聊天分类迁移可能需要临时排序；不依赖宿主临时目录。
  const needsChatMigration = !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").get()
    || !db.prepare("SELECT 1 FROM meta WHERE key='chat_visible_v1'").get();
  const originalTempStore = Number((db.prepare('PRAGMA temp_store').get() as { temp_store: number }).temp_store);
  if (needsChatMigration) db.exec('PRAGMA temp_store=MEMORY');
  try { migrate(db); }
  finally { if (needsChatMigration) db.exec(`PRAGMA temp_store=${originalTempStore}`); }
  return db;
}

function openAndPrepare(path: string): DatabaseSync {
  const d = new DatabaseSync(path);
  d.exec('PRAGMA journal_mode = WAL;');
  d.exec('PRAGMA synchronous = NORMAL;');
  d.exec('PRAGMA foreign_keys = ON;');
  d.prepare('SELECT 1').get();
  return d;
}

/** 给老库补列：已经存在就跳过，不会报错 */
function addColumnIfMissing(db: DB, table: string, column: string, ddl: string): void {
  try {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    if (cols.some((c) => String(c.name) === column)) return;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl};`);
  } catch {
    /* 加不上就算了，读取时走默认值 */
  }
}

export function migrate(db: DB): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      key                 TEXT PRIMARY KEY,
      type                TEXT NOT NULL CHECK(type IN ('group','private')),
      target_id           TEXT NOT NULL,
      name                TEXT NOT NULL DEFAULT '',
      enabled             INTEGER NOT NULL DEFAULT 1,
      prompt              TEXT NOT NULL DEFAULT '',
      memory_shared       INTEGER NOT NULL DEFAULT 0,
      at_prob             REAL NOT NULL DEFAULT 1.0,
      keyword_prob        REAL NOT NULL DEFAULT 1.0,
      random_prob         REAL NOT NULL DEFAULT 0,
      proactive_enabled   INTEGER NOT NULL DEFAULT 0,
      proactive_min_min   INTEGER NOT NULL DEFAULT 30,
      proactive_max_min   INTEGER NOT NULL DEFAULT 90,
      proactive_max_rounds INTEGER NOT NULL DEFAULT 2,
      created_at          INTEGER NOT NULL,
      updated_at          INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      session_key TEXT NOT NULL,
      role        TEXT NOT NULL CHECK(role IN ('user','assistant','system')),
      content     TEXT NOT NULL,
      sender_id   TEXT,
      sender_name TEXT,
      msg_id      TEXT,
      reply_to_id INTEGER,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_msg_session ON messages(session_key, id);
    CREATE INDEX IF NOT EXISTS idx_msg_created ON messages(created_at);
    -- 来自框架的出图事实，不混入聊天正文，也不把模型草稿当作发送凭证。
    CREATE TABLE IF NOT EXISTS figure_delivery_outcomes (
      source_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      session_key TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('render_failed','send_failed','send_uncertain','accepted')),
      image_count INTEGER NOT NULL DEFAULT 0,
      notice_sent INTEGER NOT NULL DEFAULT 0
    );
    -- 模型私有协议独立保存，面板/消息正文查询绝不携带 reasoning 或工具结果。
    CREATE TABLE IF NOT EXISTS assistant_protocols (
      assistant_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      provider_scope TEXT NOT NULL,
      messages_json TEXT NOT NULL
    );
    -- 已送达的机器人图片只保留内部媒体引用，随原聊天记录清理。
    CREATE TABLE IF NOT EXISTS chat_reply_media (
      assistant_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      media_id TEXT NOT NULL,
      PRIMARY KEY (assistant_id, position)
    );
    -- 不理名单：保留每一次记录，times 只增不减；until=0 表示当前没在生效
    CREATE TABLE IF NOT EXISTS ignore_state (
      session_key TEXT NOT NULL,
      qq          TEXT NOT NULL,
      times       INTEGER NOT NULL DEFAULT 0,
      until       INTEGER NOT NULL DEFAULT 0,
      last_at     INTEGER NOT NULL DEFAULT 0,
      reason      TEXT NOT NULL DEFAULT '',
      actor_kind  TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (session_key, qq)
    );
    -- 执行事实独立于聊天，保存明确操作者/目标/时长与触发原消息，不占聊天条数。
    CREATE TABLE IF NOT EXISTS relationship_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_key TEXT NOT NULL,
      state_key TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('ignore','unignore')),
      actor_kind TEXT NOT NULL CHECK(actor_kind IN ('bot','panel')),
      actor_id TEXT NOT NULL DEFAULT '',
      actor_name TEXT NOT NULL DEFAULT '',
      target_id TEXT NOT NULL,
      target_name TEXT NOT NULL DEFAULT '',
      source_row_id INTEGER,
      source_msg_id TEXT NOT NULL DEFAULT '',
      source_sender_id TEXT NOT NULL DEFAULT '',
      source_text TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      duration_ms INTEGER NOT NULL DEFAULT 0,
      until_ms INTEGER NOT NULL DEFAULT 0,
      times INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      event_key TEXT UNIQUE
    );
    CREATE INDEX IF NOT EXISTS idx_relationship_session ON relationship_events(session_key,id);
    CREATE INDEX IF NOT EXISTS idx_relationship_target ON relationship_events(session_key,target_id,id);
    CREATE TABLE IF NOT EXISTS favor (
      qq          TEXT PRIMARY KEY,
      score       INTEGER NOT NULL DEFAULT 0,
      daily_gain  INTEGER NOT NULL DEFAULT 0,
      day         TEXT NOT NULL DEFAULT '',
      updated_at  INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS favor_log (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      qq          TEXT NOT NULL,
      session_key TEXT NOT NULL,
      delta       INTEGER NOT NULL,
      before      INTEGER NOT NULL,
      after       INTEGER NOT NULL,
      reason      TEXT NOT NULL DEFAULT '',
      created_at  INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS images (
      fingerprint TEXT PRIMARY KEY,
      url         TEXT NOT NULL DEFAULT '',
      file_name   TEXT NOT NULL DEFAULT '',
      msg_id      TEXT NOT NULL DEFAULT '',
      session_key TEXT NOT NULL DEFAULT '',
      sender_id   TEXT NOT NULL DEFAULT '',
      desc        TEXT NOT NULL DEFAULT '',
      desc_at     INTEGER NOT NULL DEFAULT 0,
      seen_count  INTEGER NOT NULL DEFAULT 1,
      first_seen  INTEGER NOT NULL,
      last_seen   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_images_session ON images(session_key, last_seen);
    -- 源身份只负责登记/展示；视觉描述只能按真实内容 SHA256 + 模型接口 scope 复用。
    CREATE TABLE IF NOT EXISTS vision_descriptions (
      content_hash TEXT NOT NULL,
      scope        TEXT NOT NULL,
      description  TEXT NOT NULL,
      created_at   INTEGER NOT NULL,
      PRIMARY KEY (content_hash, scope)
    );
    CREATE TABLE IF NOT EXISTS vision_sources (
      fingerprint  TEXT NOT NULL,
      scope        TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      PRIMARY KEY (fingerprint, scope)
    );
    CREATE TABLE IF NOT EXISTS image_occurrences (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      fingerprint TEXT NOT NULL,
      url         TEXT NOT NULL,
      file_name   TEXT NOT NULL DEFAULT '',
      msg_id      TEXT NOT NULL DEFAULT '',
      session_key TEXT NOT NULL,
      sender_id   TEXT NOT NULL DEFAULT '',
      seen_at     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_image_occurrences_session ON image_occurrences(session_key, seen_at, id);
    CREATE INDEX IF NOT EXISTS idx_image_occurrences_source ON image_occurrences(session_key, fingerprint, seen_at, id);
    CREATE INDEX IF NOT EXISTS idx_image_occurrences_message ON image_occurrences(session_key, msg_id, fingerprint, id);

    -- 可信本地绘图的实际交付记录；不属于识图描述缓存，不按图片内容传播作者。
    CREATE TABLE IF NOT EXISTS generated_image_deliveries (
      session_key TEXT NOT NULL,
      msg_id TEXT NOT NULL,
      image_index INTEGER NOT NULL,
      sender_id TEXT NOT NULL,
      image_count INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      render_kind TEXT NOT NULL CHECK(render_kind IN ('draw','svg')),
      source_msg_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (session_key, msg_id, image_index)
    );

    CREATE TABLE IF NOT EXISTS token_usage (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      model       TEXT NOT NULL,
      prompt_tok  INTEGER NOT NULL DEFAULT 0,
      complet_tok INTEGER NOT NULL DEFAULT 0,
      created_at  INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS event_log (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      level       TEXT NOT NULL DEFAULT 'info',
      scope       TEXT NOT NULL DEFAULT '',
      message     TEXT NOT NULL,
      created_at  INTEGER NOT NULL
    );
    -- 长期记忆小本本：人物专属卡(profile)、群备忘录(session)、老黄历故事(episodic)
    CREATE TABLE IF NOT EXISTS memory_points (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      scope              TEXT NOT NULL DEFAULT 'profile' CHECK(scope IN ('profile','session','episodic')),
      session_key        TEXT NOT NULL DEFAULT '',
      origin_session_key TEXT NOT NULL DEFAULT '',
      target_qq          TEXT NOT NULL DEFAULT '',
      target_name        TEXT NOT NULL DEFAULT '',
      category           TEXT NOT NULL DEFAULT 'fact' CHECK(category IN ('profile','preference','promise','rule','event','fact')),
      content            TEXT NOT NULL,
      keywords           TEXT NOT NULL DEFAULT '',
      importance         INTEGER NOT NULL DEFAULT 3 CHECK(importance BETWEEN 1 AND 5),
      pinned             INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0, 1)),
      source_msg_id      TEXT NOT NULL DEFAULT '',
      source_sender_id   TEXT NOT NULL DEFAULT '',
      creator_kind       TEXT NOT NULL DEFAULT 'bot' CHECK(creator_kind IN ('bot','master','panel','digest')),
      hit_count          INTEGER NOT NULL DEFAULT 0,
      last_hit_at        INTEGER NOT NULL DEFAULT 0,
      created_at         INTEGER NOT NULL,
      updated_at         INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_points_target ON memory_points(target_qq, pinned DESC, importance DESC, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_memory_points_session ON memory_points(session_key, scope, pinned DESC, importance DESC, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_memory_points_updated ON memory_points(updated_at DESC, id DESC);
    -- 群黑话词典：严格按群 session_key 隔离，常驻注入该群系统提示词，支持主动玩梗
    CREATE TABLE IF NOT EXISTS group_slang (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      session_key TEXT NOT NULL,
      term        TEXT NOT NULL,
      meaning     TEXT NOT NULL,
      usage       TEXT NOT NULL DEFAULT '',
      status      TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled')),
      source      TEXT NOT NULL DEFAULT 'auto' CHECK(source IN ('auto','panel')),
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL,
      UNIQUE(session_key, term)
    );
    CREATE INDEX IF NOT EXISTS idx_group_slang_session ON group_slang(session_key, status, updated_at DESC);
  `);
  db.exec(`
    SAVEPOINT migrate_slang_evidence;
    UPDATE group_slang SET status = 'disabled' WHERE source = 'auto' AND status = 'active'
      AND NOT EXISTS (SELECT 1 FROM meta WHERE key = 'group_slang_evidence_v1');
    DELETE FROM meta WHERE key GLOB 'slang_learn_cursor:*'
      AND NOT EXISTS (SELECT 1 FROM meta WHERE key = 'group_slang_evidence_v1');
    INSERT OR IGNORE INTO meta(key, value) VALUES ('group_slang_evidence_v1', '1');
    RELEASE migrate_slang_evidence;
  `);
  // 一次性保留老库尚能恢复的最近一次出现；不推断丢失的历史、不搬运旧描述进权威缓存。
  if (!db.prepare("SELECT 1 FROM meta WHERE key = 'image_occurrences_v1'").get()) {
    db.exec(`
      SAVEPOINT migrate_image_occurrences;
      INSERT INTO image_occurrences (fingerprint, url, file_name, msg_id, session_key, sender_id, seen_at)
      SELECT fingerprint, url, file_name, msg_id, session_key, sender_id, last_seen FROM images;
      INSERT INTO meta (key, value) VALUES ('image_occurrences_v1', '1');
      RELEASE migrate_image_occurrences;
    `);
  }
  addColumnIfMissing(db, 'memory_points', 'sources_json', "sources_json TEXT NOT NULL DEFAULT '[]'");
  addColumnIfMissing(db, 'group_slang', 'sources_json', "sources_json TEXT NOT NULL DEFAULT '[]'");
  db.exec(`INSERT OR IGNORE INTO meta(key,value)
    SELECT 'learning_start_v2', CAST(COALESCE(MAX(id),0) AS TEXT) FROM messages;`);
  // 旧记录未知理由/来源留空，绝不根据次数或聊天猜测回填。
  addColumnIfMissing(db, 'ignore_state', 'reason', "reason TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, 'ignore_state', 'actor_kind', "actor_kind TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, 'relationship_events', 'reason', "reason TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, 'sessions', 'keywords', "keywords TEXT NOT NULL DEFAULT ''");
  // 身份三件套：群身份、群头衔、会话标记。老库补列，读取时空值当没有
  addColumnIfMissing(db, 'messages', 'sender_role', 'sender_role TEXT');
  addColumnIfMissing(db, 'messages', 'sender_title', 'sender_title TEXT');
  addColumnIfMissing(db, 'messages', 'dialog_tag', 'dialog_tag TEXT');
  addColumnIfMissing(db, 'messages', 'reply_to_id', 'reply_to_id INTEGER');
  // 仅新增可空引用元数据列，旧消息正文和行数原样保留，不推断/回填历史引用。
  addColumnIfMissing(db, 'messages', 'quote_context', 'quote_context TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_msg_reply_to ON messages(reply_to_id);');
  // 元数据单独迁移，不删除/改写任何聊天原文；失败真实 user 仍是可见聊天。
  addColumnIfMissing(db, 'messages', 'chat_visible', 'chat_visible INTEGER NOT NULL DEFAULT 1');
  addColumnIfMissing(db, 'messages', 'origin_session_key', 'origin_session_key TEXT');
  if (!db.prepare("SELECT 1 FROM meta WHERE key='chat_visible_v1'").get()) {
    db.exec('SAVEPOINT migrate_chat_visible');
    try {
      db.exec(`UPDATE messages SET chat_visible=CASE WHEN ${legacyChatVisibleSql()} THEN 1 ELSE 0 END;
        UPDATE messages SET origin_session_key=session_key WHERE session_key<>'shared' AND origin_session_key IS NULL;
        INSERT INTO meta(key,value) VALUES('chat_visible_v1','1');
        RELEASE migrate_chat_visible;`);
    } catch (err) {
      db.exec('ROLLBACK TO migrate_chat_visible; RELEASE migrate_chat_visible');
      throw err;
    }
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_msg_chat_session ON messages(session_key,chat_visible,id);
    CREATE INDEX IF NOT EXISTS idx_msg_chat_origin ON messages(origin_session_key,chat_visible,id);`);
}

export function now(): number { return Date.now(); }

/** 读一条 key-value（meta 表），没有就返回 null */
export function getMeta(db: DB, key: string): string | null {
  try {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value?: string } | undefined;
    return row && row.value !== undefined ? String(row.value) : null;
  } catch {
    return null;
  }
}

/** 写一条 key-value，空值就当删除 */
export function setMeta(db: DB, key: string, value: string | null): void {
  try {
    if (value === null) {
      db.prepare('DELETE FROM meta WHERE key = ?').run(key);
      return;
    }
    db.prepare('INSERT INTO meta (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  } catch {
    /* meta 只是辅助，写不进不影响主流程 */
  }
}

// 图片仓库：收到图先登记（几乎零成本），真要看了才识别，识别结果缓存复用。
// 设计原则：登记不花钱，识别才花钱，同一张图只认一次。
import { createHash } from 'node:crypto';
import type { DB } from '../core/db.ts';
import { makeLogger } from '../core/logger.ts';

const log = makeLogger('imagebook');

export interface ImageRecord {
  fingerprint: string;
  url: string;
  fileName: string;
  msgId: string;
  sessionKey: string;
  senderId: string;
  desc: string;
  descAt: number;
  seenCount: number;
  firstSeen: number;
  lastSeen: number;
}

type Row = Record<string, unknown>;

function str(v: unknown, d = ''): string { return v === null || v === undefined ? d : String(v); }
function num(v: unknown, d = 0): number { const n = Number(v); return Number.isFinite(n) ? n : d; }

function rowToImage(r: Row): ImageRecord {
  return {
    fingerprint: str(r.fingerprint),
    url: str(r.url),
    fileName: str(r.file_name),
    msgId: str(r.msg_id),
    sessionKey: str(r.session_key),
    senderId: str(r.sender_id),
    desc: str(r.desc),
    descAt: num(r.desc_at),
    seenCount: num(r.seen_count, 1),
    firstSeen: num(r.first_seen),
    lastSeen: num(r.last_seen),
  };
}

/** v2 源身份仅用于登记，不是内容缓存键。普通文件名绝不可信，始终优先 URL。
 * QQ multimedia 的 /download 必须保留完整 fileid/appid 及其他资源参数；
 * 仅在认识的 QQ 资源格式里去掉已知短期鉴权，未知 URL 则逐字保留（包括 query）。
 */
export function fingerprintOf(url: string, _fileName = ''): string {
  const source = String(url || '').trim();
  if (!source) return '';
  let identity = source;
  try {
    const u = new URL(source);
    const multimedia = u.hostname === 'multimedia.nt.qq.com.cn' &&
      /^\/download\/?$/.test(u.pathname) && !!u.searchParams.get('fileid');
    const legacy = ['gchat.qpic.cn', 'c2cpicdw.qpic.cn'].includes(u.hostname) &&
      /^\/(?:gchatpic_new|offpic_new)\/.+\/[^/]+\/\d+\/?$/.test(u.pathname);
    if (multimedia || legacy) {
      for (const key of [...u.searchParams.keys()]) {
        if (/^(rkey|term|rkey_ttl|rkey_create_time)$/i.test(key)) u.searchParams.delete(key);
      }
      u.searchParams.sort();
      u.hash = '';
      identity = u.toString();
    }
  } catch { /* 非 URL 输入也按原文隔离；不退回普通文件名。 */ }
  return 'v2:' + createHash('sha256').update(identity).digest('hex');
}

/** 登记一张图：已存在就只更新"最近一次出现"和次数，不碰描述 */
export function registerImage(db: DB, input: {
  url: string;
  fileName?: string;
  msgId: string;
  sessionKey: string;
  senderId: string;
}): ImageRecord | null {
  const fp = fingerprintOf(input.url, input.fileName);
  if (!fp) return null;
  const now = Date.now();
  const exist = db.prepare('SELECT * FROM images WHERE fingerprint = ?').get(fp) as Row | undefined;
  if (exist) {
    db.prepare(`
      UPDATE images SET url = ?, msg_id = ?, session_key = ?, sender_id = ?,
        seen_count = seen_count + 1, last_seen = ?
      WHERE fingerprint = ?
    `).run(input.url, input.msgId, input.sessionKey, input.senderId, now, fp);
  } else {
    db.prepare(`
      INSERT INTO images (fingerprint, url, file_name, msg_id, session_key, sender_id,
        desc, desc_at, seen_count, first_seen, last_seen)
      VALUES (?,?,?,?,?,?,'',0,1,?,?)
    `).run(fp, input.url, input.fileName ?? '', input.msgId, input.sessionKey, input.senderId, now, now);
  }
  db.prepare(`
    INSERT INTO image_occurrences (fingerprint, url, file_name, msg_id, session_key, sender_id, seen_at)
    VALUES (?,?,?,?,?,?,?)
  `).run(fp, input.url, input.fileName ?? '', input.msgId, input.sessionKey, input.senderId, now);
  return getImage(db, fp);
}

export function getImage(db: DB, fingerprint: string): ImageRecord | null {
  const row = db.prepare('SELECT * FROM images WHERE fingerprint = ?').get(fingerprint) as Row | undefined;
  return row ? rowToImage(row) : null;
}

/** 写回识别结果 */
export function saveDescription(db: DB, fingerprint: string, desc: string): void {
  db.prepare('UPDATE images SET desc = ?, desc_at = ? WHERE fingerprint = ?').run(desc, Date.now(), fingerprint);
}

/** 使该源展示描述和已知的内容缓存失效；强制重识别前/失败后可调用。 */
export function clearDescription(db: DB, fingerprint: string): void {
  db.prepare('UPDATE images SET desc = ?, desc_at = 0 WHERE fingerprint = ?').run('', fingerprint);
  db.prepare(`DELETE FROM vision_descriptions WHERE (content_hash, scope) IN
    (SELECT content_hash, scope FROM vision_sources WHERE fingerprint = ?)` ).run(fingerprint);
}

/** 仅清图片相关表；绝不更动聊天记录、好感等数据。 */
export function clearAllImageCaches(db: DB): void {
  db.exec(`
    BEGIN;
    DELETE FROM vision_descriptions;
    DELETE FROM vision_sources;
    DELETE FROM image_occurrences;
    DELETE FROM images;
    COMMIT;
  `);
}

/** 仅展示兼容接口：不可作为视觉识别缓存的权威。 */
export function cachedDescription(db: DB, fingerprint: string): string {
  const row = db.prepare('SELECT desc FROM images WHERE fingerprint = ?').get(fingerprint) as Row | undefined;
  return row ? str(row.desc) : '';
}

/**
 * 找最近的一批图：优先同一个发送者（"我刚发的这张"），其次本会话所有人的。
 * 时间窗口默认 10 分钟，最多 4 张。
 */
export function recentImages(db: DB, opts: {
  sessionKey: string;
  senderId?: string;
  /** 严格作者模式：无匹配作者时返回空，绝不退回本群其他人的图。 */
  strict?: boolean;
  withinMs?: number;
  limit?: number;
}): ImageRecord[] {
  const within = Math.max(60_000, opts.withinMs ?? 10 * 60_000);
  const limit = Math.max(1, Math.min(4, opts.limit ?? 4));
  const since = Date.now() - within;

  const query = (senderId?: string): ImageRecord[] => {
    const rows = db.prepare(`
      SELECT i.*, o.url AS url, o.file_name AS file_name, o.msg_id AS msg_id,
        o.session_key AS session_key, o.sender_id AS sender_id, o.seen_at AS last_seen
      FROM image_occurrences o JOIN images i ON i.fingerprint = o.fingerprint
      WHERE o.session_key = ? AND o.seen_at >= ? ${senderId ? 'AND o.sender_id = ?' : ''}
        AND o.id = (SELECT o2.id FROM image_occurrences o2
          WHERE o2.fingerprint = o.fingerprint AND o2.session_key = o.session_key
            ${senderId ? 'AND o2.sender_id = o.sender_id' : ''}
          ORDER BY o2.seen_at DESC, o2.id DESC LIMIT 1)
      ORDER BY o.seen_at DESC, o.id DESC LIMIT ?
    `).all(...(senderId ? [opts.sessionKey, since, senderId, limit] : [opts.sessionKey, since, limit])) as Row[];
    return rows.map(rowToImage);
  };
  if (opts.senderId) {
    const own = query(opts.senderId);
    if (own.length || opts.strict) return own;
  }
  // strict without a usable author must not silently broaden the source.
  if (opts.strict) return [];
  return query();
}

/** 精确获取本会话某条消息的原图；没有图片就返回空，不回退到其他消息。 */
export function imagesForMessage(db: DB, sessionKey: string, msgId: string): ImageRecord[] {
  const rows = db.prepare(`
    SELECT i.*, o.url AS url, o.file_name AS file_name, o.msg_id AS msg_id,
      o.session_key AS session_key, o.sender_id AS sender_id, o.seen_at AS last_seen
    FROM image_occurrences o JOIN images i ON i.fingerprint = o.fingerprint
    WHERE o.session_key = ? AND o.msg_id = ?
      AND o.id = (SELECT MAX(o2.id) FROM image_occurrences o2
        WHERE o2.fingerprint = o.fingerprint AND o2.session_key = o.session_key AND o2.msg_id = o.msg_id)
    ORDER BY o.id ASC
  `).all(sessionKey, msgId) as Row[];
  return rows.map(rowToImage);
}

/** 面板用：看看存了哪些图、哪些已经识过 */
export function listImages(db: DB, limit = 100): ImageRecord[] {
  const rows = db.prepare('SELECT * FROM images ORDER BY last_seen DESC LIMIT ?').all(limit) as Row[];
  return rows.map(rowToImage);
}

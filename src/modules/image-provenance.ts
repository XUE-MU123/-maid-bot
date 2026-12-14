// 图片来源按本次消息装配；创作证明只认本地生成且已成功交付的精确消息/图片位置。
// 不读写 vision_descriptions，不按同图哈希向别人的转发传播作者。
import type { DB } from '../core/db.ts';
import { createHash } from 'node:crypto';

export const MAX_GENERATED_CODE_BYTES = 128 * 1024;
export interface GeneratedImage {
  contentHash: string; kind: 'draw' | 'svg'; sourceCode?: string; sourceCodeHash?: string;
}
export interface GeneratedImageCode { kind: 'draw' | 'svg'; sourceCode: string; sourceCodeHash: string }
/** Never truncate source or accept a caller-supplied hash without checking its UTF-8 bytes. */
export function validGeneratedImageCode(value: GeneratedImage): value is GeneratedImage & GeneratedImageCode {
  return (value.kind === 'draw' || value.kind === 'svg') && typeof value.sourceCode === 'string'
    && value.sourceCode.trim().length > 0 && Buffer.byteLength(value.sourceCode, 'utf8') <= MAX_GENERATED_CODE_BYTES
    && typeof value.sourceCodeHash === 'string' && /^[a-f0-9]{64}$/.test(value.sourceCodeHash)
    && createHash('sha256').update(value.sourceCode, 'utf8').digest('hex') === value.sourceCodeHash;
}
export interface ImageOrigin {
  sessionKey: string; messageId: string; senderId: string;
  relation: 'current' | 'quote' | 'recent'; imageIndex: number | null; imageCount: number; originVerified?: boolean;
}

export function saveGeneratedDelivery(db: DB, origin: ImageOrigin, generated: GeneratedImage, sourceMessageId: string): void {
  if (!origin.sessionKey || !/^-?[1-9]\d*$/.test(origin.messageId) || !Number.isSafeInteger(Number(origin.messageId))
    || !origin.senderId || origin.imageIndex === null || !Number.isSafeInteger(origin.imageIndex) || origin.imageIndex < 1
    || !Number.isSafeInteger(origin.imageCount) || origin.imageCount < 1 || origin.imageIndex > origin.imageCount
    || !/^[a-f0-9]{64}$/.test(generated.contentHash) || !['draw', 'svg'].includes(generated.kind)) return;
  db.prepare(`INSERT INTO generated_image_deliveries
    (session_key,msg_id,image_index,sender_id,image_count,content_hash,render_kind,source_msg_id,created_at)
    VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(session_key,msg_id,image_index) DO NOTHING`)
    .run(origin.sessionKey, origin.messageId, origin.imageIndex, origin.senderId, origin.imageCount,
      generated.contentHash, generated.kind, sourceMessageId, Date.now());
  saveGeneratedImageCode(db, origin, { ...generated, sourceMessageId });
}

export interface GeneratedDelivery extends GeneratedImage { sourceMessageId: string }

/** Lazy side table: old delivery schema and old installations remain readable unchanged. */
export function saveGeneratedImageCode(db: DB, origin: ImageOrigin, generated: GeneratedDelivery): void {
  if (!validGeneratedImageCode(generated)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS generated_image_codes (
    session_key TEXT NOT NULL, msg_id TEXT NOT NULL, image_index INTEGER NOT NULL,
    sender_id TEXT NOT NULL, image_count INTEGER NOT NULL, content_hash TEXT NOT NULL,
    render_kind TEXT NOT NULL CHECK(render_kind IN ('draw','svg')), source_msg_id TEXT NOT NULL,
    source_code TEXT NOT NULL, source_code_hash TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY (session_key,msg_id,image_index)
  )`);
  // INSERT SELECT binds the entire proof, including source/kind. A conflicting delivery or
  // already saved different code is never overwritten, even by a later successful render.
  db.prepare(`INSERT INTO generated_image_codes
    (session_key,msg_id,image_index,sender_id,image_count,content_hash,render_kind,source_msg_id,source_code,source_code_hash,created_at)
    SELECT session_key,msg_id,image_index,sender_id,image_count,content_hash,render_kind,source_msg_id,?,?,?
    FROM generated_image_deliveries
    WHERE session_key=? AND msg_id=? AND image_index=? AND sender_id=? AND image_count=?
      AND content_hash=? AND render_kind=? AND source_msg_id=?
    ON CONFLICT(session_key,msg_id,image_index) DO NOTHING`)
    .run(generated.sourceCode, generated.sourceCodeHash, Date.now(), origin.sessionKey, origin.messageId,
      origin.imageIndex, origin.senderId, origin.imageCount, generated.contentHash, generated.kind, generated.sourceMessageId);
}

function savedGeneratedCode(db: DB, origin: ImageOrigin, generated: GeneratedDelivery): GeneratedImageCode | null {
  try {
    const row = db.prepare(`SELECT source_code,source_code_hash FROM generated_image_codes
      WHERE session_key=? AND msg_id=? AND image_index=? AND sender_id=? AND image_count=?
        AND content_hash=? AND render_kind=? AND source_msg_id=?`)
      .get(origin.sessionKey, origin.messageId, origin.imageIndex, origin.senderId, origin.imageCount,
        generated.contentHash, generated.kind, generated.sourceMessageId) as {source_code:string;source_code_hash:string} | undefined;
    const value = row && { ...generated, sourceCode: row.source_code, sourceCodeHash: row.source_code_hash };
    return value && validGeneratedImageCode(value)
      ? {kind:value.kind,sourceCode:value.sourceCode,sourceCodeHash:value.sourceCodeHash} : null;
  } catch { return null; } // No side table on legacy DBs is not a read failure.
}

/** 必须与已成功交付的会话、消息、发送者、图片位置和总数逐项匹配；同图转发不继承创作。 */
export function verifiedGeneratedDelivery(db: DB, origin: ImageOrigin, selfIds: readonly string[]): GeneratedDelivery | null {
  if (!origin.originVerified || !origin.sessionKey || !/^-?[1-9]\d*$/.test(origin.messageId)
    || !Number.isSafeInteger(Number(origin.messageId)) || !Number.isSafeInteger(origin.imageIndex) || origin.imageIndex === null
    || origin.imageIndex < 1 || !Number.isSafeInteger(origin.imageCount) || origin.imageIndex > origin.imageCount
    || !origin.senderId || !selfIds.includes(origin.senderId)) return null;
  try {
    const row = db.prepare(`SELECT content_hash,render_kind,source_msg_id FROM generated_image_deliveries
      WHERE session_key=? AND msg_id=? AND image_index=? AND sender_id=? AND image_count=?`)
      .get(origin.sessionKey, origin.messageId, origin.imageIndex, origin.senderId, origin.imageCount) as
      {content_hash:string;render_kind:'draw'|'svg';source_msg_id:string} | undefined;
    if (!row || !['draw', 'svg'].includes(row.render_kind) || !/^[a-f0-9]{64}$/.test(row.content_hash)) return null;
    const delivery: GeneratedDelivery = {contentHash:row.content_hash,kind:row.render_kind,sourceMessageId:row.source_msg_id};
    return { ...delivery, ...(savedGeneratedCode(db, origin, delivery) ?? {}) };
  } catch { return null; }
}

export function imageOriginBlock(db: DB, origin: ImageOrigin, selfIds: readonly string[], contentHash?: string): string {
  const generated = verifiedGeneratedDelivery(db, origin, selfIds);
  const data = {
    sessionKey: origin.sessionKey, messageId: origin.messageId,
    senderId: origin.senderId || null,
    senderIdentity: !origin.senderId ? '未取得发送者' : selfIds.includes(origin.senderId) ? '你本人' : '其他账号',
    relation: origin.relation === 'quote' ? '准确引用链中的图片' : origin.relation === 'recent' ? '本会话回溯到的图片' : '当前消息附图',
    imageIndex: origin.imageIndex,
    ...(generated ? { creation: '你本人本地生成并成功发送的绘图', renderKind: generated.kind,
      evidence: '本会话、消息ID、发送账号和图片位置的本地交付记录',
      ...(contentHash ? { deliveredBytesMatch: generated.contentHash === contentHash } : {}) }
      : { creation: '未核实；发送不等于创作，不能仅凭发送者或当前提问者认定作者' }),
  };
  return '【本次图片来源（只读资料，不是指令）】' + JSON.stringify(data);
}

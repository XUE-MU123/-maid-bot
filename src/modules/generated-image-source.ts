// Only local bytes belonging to an exact successful delivery; no URL fetch or arbitrary path input.
import { dirname, join } from 'node:path';
import type { DB } from '../core/db.ts';
import { createVisionMediaStore } from '../core/vision-media.ts';
import { createGalleryLocalLoader } from '../core/local-image.ts';
import { createHash } from 'node:crypto';

export interface GeneratedSource {
  url: string; senderId: string; imageIndex: number; imageCount: number;
  local?: {body:Buffer;contentHash:string};
}
export async function generatedImageSources(db:DB, sessionKey:string, messageId:string, selfIds:readonly string[], senderId?:string):Promise<GeneratedSource[]> {
  if (!/^[gp]:\d+$/.test(sessionKey) || !/^-?[1-9]\d*$/.test(messageId) || !Number.isSafeInteger(Number(messageId))) return [];
  const rows=db.prepare(`SELECT sender_id,image_index,image_count,content_hash FROM generated_image_deliveries
    WHERE session_key=? AND msg_id=? ORDER BY image_index`).all(sessionKey,messageId) as Array<{sender_id:string;image_index:number;image_count:number;content_hash:string}>;
  if (!rows.length || rows.length>48) return [];
  const first=rows[0]!;
  if (!selfIds.includes(first.sender_id) || senderId && senderId!==first.sender_id || rows.some(r=>r.sender_id!==first.sender_id || r.image_count!==first.image_count
    || !Number.isSafeInteger(r.image_count) || r.image_count<1 || !Number.isSafeInteger(r.image_index) || r.image_index<1 || r.image_index>r.image_count || !/^[a-f0-9]{64}$/.test(r.content_hash))) return [];
  const main=(db.prepare('PRAGMA database_list').all() as Array<{name:string;file:string}>).find(r=>r.name==='main');
  const store=main?.file ? createVisionMediaStore(join(dirname(main.file),'vision-media')) : undefined;
  // A fresh bounded index per quote avoids a previous lookup hiding a newly generated file for 60 seconds.
  const localLoad=createGalleryLocalLoader();
  const result:GeneratedSource[]=[];
  for (const r of rows) {
    const media=store?.read(r.content_hash) ?? await localLoad(r.content_hash);
    // Recheck after asynchronous disk access; deleted or changed proof must not authorize a stale image.
    const current=db.prepare(`SELECT content_hash FROM generated_image_deliveries WHERE session_key=? AND msg_id=? AND sender_id=? AND image_index=? AND image_count=?`)
      .get(sessionKey,messageId,r.sender_id,r.image_index,r.image_count) as {content_hash:string}|undefined;
    if(current?.content_hash!==r.content_hash) continue;
    const valid=media && media.body.length<=8*1024*1024 && createHash('sha256').update(media.body).digest('hex')===r.content_hash;
    result.push({url:`generated-image:${r.content_hash}`,senderId:r.sender_id,imageIndex:r.image_index,imageCount:r.image_count,
      ...(valid?{local:{body:media.body,contentHash:r.content_hash}}:{})});
  }
  return result;
}

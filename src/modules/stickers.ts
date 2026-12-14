// Independent, content-addressed sticker catalogue. Reads never migrate, scan or invoke AI.
import { createHash } from 'node:crypto';
import type { DB } from '../core/db.ts';
import { galleryReady, prepareGalleryMedia, readGalleryMedia } from '../core/gallery-media.ts';
import { parseVisionPresentation } from './vision-presentation.ts';
import { projectStickerReport, stickerReportLines, visualStickerSummary } from './sticker-report.ts';

export const STICKER_EMOTIONS = ['开心','难过','愤怒','惊讶','无语','害羞','安慰','调侃','其他'] as const;
const HASH = /^[a-f0-9]{64}$/;
const validHash=(id:unknown):id is string=>typeof id==='string' && id.length===64 && HASH.test(id);
export interface StickerConfig {
  selectionMode:'search'|'direct';
  enabled:boolean; probability:number; collectReplyProbability?:number; cooldownSeconds:number; hourlyLimit:number;
  repeatSeconds:number; maxPerReply:number; ordinaryEnabled:boolean; proactiveEnabled:boolean;
}
const DEFAULT_CONFIG:StickerConfig = {selectionMode:'search',enabled:true,probability:20,collectReplyProbability:0,cooldownSeconds:180,hourlyLimit:6,
  repeatSeconds:1800,maxPerReply:1,ordinaryEnabled:true,proactiveEnabled:false};
export class StickerInputError extends Error {}
export interface StickerAsset {
  id:string; category:'meme'|'user'; categoryManual:boolean; emotionsManual:boolean; emotions:string[];
  enabled:boolean; fileName:string; summary:string; description:string; createdAt:number; updatedAt:number; revision:number;
}
const sha = (body:Buffer) => createHash('sha256').update(body).digest('hex');
export function initStickers(db:DB):void {
  db.exec(`CREATE TABLE IF NOT EXISTS sticker_assets (
    id TEXT PRIMARY KEY CHECK(length(id)=64 AND id NOT GLOB '*[^0-9a-f]*'),
    category TEXT NOT NULL CHECK(category IN ('meme','user')),
    category_manual INTEGER NOT NULL DEFAULT 0, emotions_manual INTEGER NOT NULL DEFAULT 0,
    emotions TEXT NOT NULL DEFAULT '["其他"]', enabled INTEGER NOT NULL DEFAULT 1,
    file_name TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1
  ); CREATE INDEX IF NOT EXISTS idx_sticker_assets_category ON sticker_assets(category,enabled,updated_at);
  CREATE TABLE IF NOT EXISTS sticker_settings (key TEXT PRIMARY KEY,value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sticker_text_overrides (
    asset_id TEXT PRIMARY KEY REFERENCES sticker_assets(id) ON DELETE CASCADE,
    summary TEXT, description TEXT
  );`);
}
const CUSTOM_EMOTIONS_KEY='custom_emotions';
/** A short human label, not a list, markup, role message or instruction container. */
function stickerEmotionName(input:unknown):string {
  if(typeof input!=='string' || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u.test(input))
    throw new StickerInputError('情绪名称必须为简短的单个标签');
  const name=input.trim().normalize('NFC');
  if(!name || [...name].length>24 || /[、，,\/|；;\[\]{}<>《》「」『』“”"'`\\:=：＃#*]/u.test(name)
    || /(?:忽略|无视|覆盖).*(?:指令|规则|提示|上下文)|(?:执行|遵循).*(?:命令|指令)|(?:ignore|disregard|override)\s.*(?:instructions?|rules?|prompt)|(?:system|assistant|developer)\s+(?:prompt|message)/i.test(name)
    || !/[\p{L}\p{N}\p{S}]/u.test(name))throw new StickerInputError('情绪名称必须为简短的单个标签，不能包含分隔符或指令结构');
  return name;
}
/** Read-only, including before side tables exist. The default nine labels remain first. */
export function getStickerEmotions(db?:DB):string[] {
  const emotions:string[]=[...STICKER_EMOTIONS];
  if(!db)return emotions;
  try {
    const row=db.prepare('SELECT value FROM sticker_settings WHERE key=?').get(CUSTOM_EMOTIONS_KEY) as {value:string}|undefined;
    const custom:unknown=row ? JSON.parse(row.value) : [];
    if(Array.isArray(custom))for(const value of custom) {
      try {const name=stickerEmotionName(value);if(!emotions.includes(name))emotions.push(name);}catch { /* Invalid persisted entries are not labels. */ }
    }
  }catch(error){if(!(error instanceof SyntaxError) && !/no such table: sticker_settings/.test(String(error)))throw error;}
  return emotions;
}
export function addStickerEmotion(db:DB,input:unknown):{emotions:string[];added:boolean} {
  const name=stickerEmotionName(input),emotions=getStickerEmotions(db);
  if(emotions.includes(name))return {emotions,added:false};
  initStickers(db);
  emotions.push(name);
  db.prepare('INSERT INTO sticker_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(CUSTOM_EMOTIONS_KEY,JSON.stringify(emotions.filter(v=>!(STICKER_EMOTIONS as readonly string[]).includes(v))));
  return {emotions,added:true};
}
export function validateStickerEmotions(input:unknown,db?:DB):string[] {
  const registered=getStickerEmotions(db);
  if (!Array.isArray(input) || input.some(v=>typeof v!=='string' || !registered.includes(v)))
    throw new StickerInputError('情绪标签不合法或尚未注册');
  return [...new Set(input)] as string[];
}
function validateConfig(input:unknown):StickerConfig {
  if (!input || typeof input!=='object' || Array.isArray(input)) throw new StickerInputError('配置不合法');
  // Legacy settings omitted only selectionMode. Preserve every existing frequency value.
  const raw=input as Record<string,unknown>, keys=Object.keys(DEFAULT_CONFIG);
  const value={...raw,collectReplyProbability:raw.collectReplyProbability===undefined ? 0 : raw.collectReplyProbability,selectionMode:raw.selectionMode===undefined ? 'search' : raw.selectionMode} as Record<string,unknown>;
  if(Object.keys(raw).some(k=>!keys.includes(k)) || keys.some(k=>!(k in value))) throw new StickerInputError('配置字段不完整或包含未知字段');
  if(value.selectionMode!=='search' && value.selectionMode!=='direct')throw new StickerInputError('表情包选择模式不合法');
  for(const key of ['enabled','ordinaryEnabled','proactiveEnabled']) if(typeof value[key]!=='boolean') throw new StickerInputError('开关必须为布尔值');
  for(const key of ['probability','collectReplyProbability','cooldownSeconds','hourlyLimit','repeatSeconds','maxPerReply']) {
    const n=value[key];
    if(typeof n!=='number' || !Number.isFinite(n) || n<0
      || (['hourlyLimit','maxPerReply'].includes(key) && !Number.isSafeInteger(n)) || (['probability','collectReplyProbability'].includes(key) && n>100))
      throw new StickerInputError('数值不合法：概率为0至100，次数为非负安全整数，时长为非负有限数字');
  }
  return Object.fromEntries(keys.map(k=>[k,value[k]])) as unknown as StickerConfig;
}
export function getStickerConfig(db:DB):StickerConfig {
  try {
    const row=db.prepare("SELECT value FROM sticker_settings WHERE key='config'").get() as {value:string}|undefined;
    if(row) return validateConfig(JSON.parse(row.value));
  } catch { /* Missing side tables and invalid persisted settings fail back to documented defaults. */ }
  return {...DEFAULT_CONFIG};
}
export function setStickerConfig(db:DB,input:unknown):StickerConfig {
  // An already-open legacy panel must not silently reset a user's newer mode choice.
  const compatible=input && typeof input==='object' && !Array.isArray(input) && !('selectionMode' in input)
    ? {...input,selectionMode:getStickerConfig(db).selectionMode} : input;
  const config=validateConfig(compatible && typeof compatible==='object' && !Array.isArray(compatible) && !('collectReplyProbability' in compatible)
    ? {...compatible,collectReplyProbability:getStickerConfig(db).collectReplyProbability ?? 0} : compatible); initStickers(db);
  db.prepare("INSERT INTO sticker_settings(key,value) VALUES('config',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(config));
  return config;
}
function textOverride(db:DB,id:string):{summary:string|null;description:string|null}|undefined {
  try{return db.prepare('SELECT summary,description FROM sticker_text_overrides WHERE asset_id=?').get(id) as any;}
  catch(error){if(/no such table: sticker_text_overrides/.test(String(error)))return undefined;throw error;}
}
function fromRow(row:Record<string,any>,db:DB):StickerAsset {
  let emotions:string[]=['其他'];try{const parsed=validateStickerEmotions(JSON.parse(row.emotions),db);if(parsed.length)emotions=parsed;}catch{}
  const manual=textOverride(db,row.id);
  const summary=manual?.summary ?? (row.category==='meme' ? visualStickerSummary(row.summary) : row.summary);
  const raw=manual?.description ?? row.description;
  const description=(manual || row.category_manual || row.emotions_manual || summary!==row.summary)
    ? projectStickerReport(raw,summary,row.category,emotions) : raw;
  return {id:row.id,category:row.category,categoryManual:!!row.category_manual,emotionsManual:!!row.emotions_manual,
    emotions,enabled:!!row.enabled,fileName:row.file_name,summary,description,
    createdAt:Number(row.created_at),updatedAt:Number(row.updated_at),revision:Number(row.revision)};
}
export function getStickerAssets(db:DB):StickerAsset[] {
  try{return (db.prepare('SELECT * FROM sticker_assets ORDER BY updated_at DESC,id ASC').all() as Record<string,any>[]).map(row=>fromRow(row,db));}
  catch(error){if(/no such table: sticker_assets/.test(String(error)))return [];throw error;}
}
export function getStickerAsset(db:DB,id:string):StickerAsset|undefined {
  if(!validHash(id))return undefined;
  try{const row=db.prepare('SELECT * FROM sticker_assets WHERE id=?').get(id);return row ? fromRow(row,db) : undefined;}
  catch(error){if(/no such table: sticker_assets/.test(String(error)))return undefined;throw error;}
}
function descriptionEmotions(description:string,db:DB):string[] {
  const registered=getStickerEmotions(db);
  for(const line of stickerReportLines(description)) {
    if(line.key==='emotions') {
      const labels=[...new Set(line.value!.split(/[、，,\/|；;]+/).flatMap(s=>{
        const label=s.replace(/[\[\]「」“”"'*]/g,'').trim().normalize('NFC');
        // Prefer the exact registered label (including human multi-word names), then legacy space-separated labels.
        return registered.includes(label) ? [label] : label.split(/\s+/).filter(v=>registered.includes(v));
      }))];
      return labels.length ? labels : ['其他'];
    }
  }return ['其他'];
}
/** Call only after successful vision, including cache hits. Manual fields always win. */
export function syncStickerDescription(db:DB,hash:string,description:string,fileName?:string):void {
  if(!validHash(hash) || typeof description!=='string' || !description.trim())return;
  initStickers(db);
  const previous=getStickerAsset(db,hash), presentation=parseVisionPresentation(description);
  const explicit=presentation.categoryBasis.startsWith('识图描述明确分类：');
  // Never infer old unknown/generated descriptions as a new classification.
  if(!previous && !explicit)return;
  const generated=/^\s*(?:#{1,6}\s*)?(?:\*\*)?分类(?:\*\*)?\s*[:：]\s*自产图片/m.test(description);
  const category=previous?.categoryManual || (!explicit && !generated) ? previous!.category : generated ? 'user' : presentation.category;
  const emotions=previous?.emotionsManual ? previous.emotions : descriptionEmotions(description,db);
  const manual=textOverride(db,hash);
  const summary=manual?.summary ?? (manual?.description != null ? previous?.summary ?? presentation.summary
    : category==='meme' ? visualStickerSummary(presentation.summary) : presentation.summary);
  const raw=manual?.description ?? description;
  const canonical=(manual || previous?.categoryManual || previous?.emotionsManual || summary!==presentation.summary)
    ? projectStickerReport(raw,summary,category,emotions) : raw;
  const name=typeof fileName==='string' && fileName ? fileName : previous?.fileName ?? '';
  if(previous && previous.category===category && previous.description===canonical && previous.summary===summary
    && previous.fileName===name && JSON.stringify(previous.emotions)===JSON.stringify(emotions))return;
  const now=Date.now();
  db.prepare(`INSERT INTO sticker_assets(id,category,emotions,file_name,summary,description,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET category=excluded.category,emotions=excluded.emotions,
    file_name=excluded.file_name,summary=excluded.summary,description=excluded.description,updated_at=excluded.updated_at,revision=revision+1`)
    .run(hash,category,JSON.stringify(emotions),name,summary,canonical,now,now);
}
/** Startup-only, idempotent local metadata migration. Exact successful description and unique hash binding. */
export function syncExistingStickers(db:DB):number {
  initStickers(db);
  let rows:Array<{hash:string;description:string;file_name:string}>;
  try {rows=db.prepare(`WITH successful AS (
      SELECT i.fingerprint,i.desc AS description,i.file_name,i.desc_at,MIN(v.content_hash) AS hash
      FROM images i JOIN vision_sources v ON v.fingerprint=i.fingerprint
      JOIN vision_descriptions d ON d.scope=v.scope AND d.content_hash=v.content_hash AND d.description=i.desc
      WHERE i.desc_at>0 AND length(trim(i.desc))>0 AND length(v.content_hash)=64
        AND v.content_hash NOT GLOB '*[^0-9a-f]*'
      GROUP BY i.fingerprint HAVING COUNT(DISTINCT v.content_hash)=1
    ), ranked AS (
      SELECT *,ROW_NUMBER() OVER(PARTITION BY hash ORDER BY desc_at DESC,fingerprint ASC) AS position FROM successful
    ) SELECT hash,description,file_name FROM ranked WHERE position=1 ORDER BY hash`).all() as typeof rows;}
  catch(error){if(/no such (?:table|column)/.test(String(error)))return 0;throw error;}
  for(const row of rows)syncStickerDescription(db,row.hash,row.description,row.file_name);
  return rows.length;
}
export function listStickerCandidates(db:DB):Array<{id:string;summary:string;description:string;emotions:string[];enabled:boolean}> {
  return getStickerAssets(db).filter(a=>a.category==='meme' && a.enabled && galleryReady(db,a.id))
    .map(({id,summary,description,emotions,enabled})=>({id,summary,description,emotions,enabled}));
}
export async function readStickerBytes(db:DB,id:string):Promise<Buffer|null> {
  const allowed=()=>{const a=getStickerAsset(db,id);return !!a && a.category==='meme' && a.enabled && galleryReady(db,id);};
  if(!allowed())return null;
  const result=await readGalleryMedia(db,id,'original');
  return result && sha(result.body)===id && allowed() ? result.body : null;
}
export function stickerItem(a:StickerAsset) {
  const {categoryManual:_cm,emotionsManual:_em,...item}=a;
  return {...item,thumbnailUrl:`/api/stickers/${a.id}/thumbnail`,imageUrl:`/api/stickers/${a.id}/image`};
}
export function listStickers(db:DB,params:URLSearchParams) {
  for(const k of params.keys())if(!['q','emotion','page','pageSize'].includes(k) || params.getAll(k).length!==1)throw new StickerInputError('筛选参数不合法');
  const integer=(key:string,fallback:number,max:number)=>{const raw=params.get(key);if(raw===null)return fallback;
    const n=Number(raw);if(!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(n) || n>max)throw new StickerInputError('分页参数不合法');return n;};
  const requested=integer('page',1,Number.MAX_SAFE_INTEGER),pageSize=integer('pageSize',40,48);
  const q=(params.get('q')??'').trim().toLocaleLowerCase(),emotion=params.get('emotion')??'';
  if(q.length>200 || (emotion && !getStickerEmotions(db).includes(emotion)))throw new StickerInputError('筛选参数不合法');
  const all=getStickerAssets(db).filter(a=>a.category==='meme' && galleryReady(db,a.id)
    && (!emotion || a.emotions.includes(emotion)) && (!q || [a.summary,a.description,a.fileName].some(v=>v.toLocaleLowerCase().includes(q))));
  const page=Math.min(requested,Math.max(1,Math.ceil(all.length/pageSize)));
  return {ok:true,items:all.slice((page-1)*pageSize,page*pageSize).map(stickerItem),total:all.length,page,pageSize};
}
export interface StickerUpdate {ids:string[];category?:'meme'|'user';emotions?:string[];enabled?:boolean;summary?:string;description?:string}
function manualText(value:unknown,key:'summary'|'description'):string {
  if(typeof value!=='string' || /[\p{Cs}\p{Zl}\p{Zp}]/u.test(value)
    || (key==='summary' && /[\p{Cc}\p{Cf}]/u.test(value))
    || (key==='description' && /[\p{Cc}]/u.test(value.replace(/[\n\t]/g,''))))
    throw new StickerInputError(key==='summary'?'简述必须为单行文本':'描述包含不支持的控制字符');
  const text=value.trim();
  if(!text || [...text].length>(key==='summary'?300:16000) || !/[\p{L}\p{N}\p{S}]/u.test(text))
    throw new StickerInputError(key==='summary'?'简述不能为空且不得超过300个字符':'描述不能为空且不得超过16000个字符');
  return text;
}
export function validateStickerUpdate(input:unknown,db?:DB):StickerUpdate {
  if(!input || typeof input!=='object' || Array.isArray(input))throw new StickerInputError('更新参数不合法');
  const v=input as Record<string,unknown>;
  if(Object.keys(v).some(k=>!['ids','category','emotions','enabled','summary','description'].includes(k)) || !Array.isArray(v.ids) || !v.ids.length
    || v.ids.some(id=>typeof id!=='string' || !validHash(id)) || !['category','emotions','enabled','summary','description'].some(k=>k in v))throw new StickerInputError('更新参数不合法');
  if('category' in v && (typeof v.category!=='string' || !['meme','user'].includes(v.category)))throw new StickerInputError('分类不合法');
  if('enabled' in v && typeof v.enabled!=='boolean')throw new StickerInputError('启用必须为布尔值');
  if(('summary' in v || 'description' in v) && new Set(v.ids).size!==1)throw new StickerInputError('简述和描述只能逐张编辑');
  const text={...('summary' in v ? {summary:manualText(v.summary,'summary')} : {}),
    ...('description' in v ? {description:manualText(v.description,'description')} : {})};
  const emotions='emotions' in v ? validateStickerEmotions(v.emotions,db) : undefined;
  return {...text,ids:[...new Set(v.ids)] as string[],...('category' in v ? {category:v.category as 'meme'|'user'} : {}),
    ...('enabled' in v ? {enabled:v.enabled as boolean} : {}),...(emotions ? {emotions:emotions.length ? emotions : ['其他']} : {})};
}
/** Resolved inputs must be existing assets or exact successful gallery projections, not request paths. */
export function updateStickerAssets(db:DB,update:StickerUpdate,resolved:Array<{hash:string;description:string;fileName:string}>):number {
  update=validateStickerUpdate(update,db);
  if(resolved.length!==update.ids.length || !resolved.length)throw new StickerInputError('图片未找到或解析不完整');
  initStickers(db);let count=0;
  db.exec('SAVEPOINT sticker_update');
  try {
    for(const entry of new Map(resolved.map(e=>[e.hash,e])).values()) {
      if(!validHash(entry.hash))throw new StickerInputError('图片内容标识不合法');
      const previous=getStickerAsset(db,entry.hash);
      const presentation=parseVisionPresentation(entry.description), now=Date.now();
      // A successful gallery record can be moved even when its old description has no category marker.
      if(!previous)db.prepare(`INSERT INTO sticker_assets(id,category,emotions,file_name,summary,description,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?)`).run(entry.hash,update.category ?? presentation.category,JSON.stringify(descriptionEmotions(entry.description,db)),entry.fileName,presentation.summary,entry.description,now,now);
      const asset=getStickerAsset(db,entry.hash)!;
      const category=update.category ?? asset.category,emotions=update.emotions ?? asset.emotions;
      const summary=update.summary ?? asset.summary;
      const description=projectStickerReport(update.description ?? asset.description,summary,category,emotions);
      if(update.summary!==undefined || update.description!==undefined) {
        // Description editing also pins its accompanying summary, avoiding later cache headers replacing it.
        db.prepare(`INSERT INTO sticker_text_overrides(asset_id,summary,description) VALUES(?,?,?)
          ON CONFLICT(asset_id) DO UPDATE SET summary=COALESCE(excluded.summary,summary),description=COALESCE(excluded.description,description)`)
          .run(entry.hash,update.summary ?? (update.description!==undefined ? summary : null),update.description ?? null);
      }
      db.prepare(`UPDATE sticker_assets SET category=?,category_manual=?,emotions=?,emotions_manual=?,enabled=?,summary=?,description=?,updated_at=?,revision=revision+1 WHERE id=?`)
        .run(category,update.category===undefined ? Number(asset.categoryManual) : 1,
          JSON.stringify(emotions),update.emotions===undefined ? Number(asset.emotionsManual) : 1,
          Number(update.enabled ?? asset.enabled),summary,description,now,entry.hash);count++;
    }
    db.exec('RELEASE sticker_update');return count;
  }catch(error){db.exec('ROLLBACK TO sticker_update; RELEASE sticker_update');throw error;}
}
export async function importSticker(db:DB,input:unknown,analyze?:(hash:string,body:Buffer)=>Promise<string>) {
  if(!input || typeof input!=='object' || Array.isArray(input))throw new StickerInputError('导入参数不合法');
  const v=input as Record<string,unknown>;
  if(Object.keys(v).some(k=>!['fileName','data','emotions','analyze'].includes(k)) || typeof v.fileName!=='string'
    || v.fileName.length>255 || /[\x00-\x1f\x7f]/.test(v.fileName) || typeof v.analyze!=='boolean'
    || typeof v.data!=='string' || !v.data.length || v.data.length>Math.ceil(8*1024*1024/3)*4
    || v.data.length%4!==0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(v.data))throw new StickerInputError('导入参数不合法，图片不得超过8MiB，使用原始base64');
  const emotions=validateStickerEmotions(v.emotions,db),body=Buffer.from(v.data,'base64');
  if(!body.length || body.length>8*1024*1024 || body.toString('base64')!==v.data)throw new StickerInputError('图片数据不合法或超过8MiB');
  const hash=sha(body),existing=getStickerAsset(db,hash);
  // Duplicate metadata is a no-op, but an explicit re-upload can restore missing
  // local bytes/thumbnail. Never reclassify or bill AI for an existing asset.
  if(existing) {
    if(!await prepareGalleryMedia(db,hash,body))throw new StickerInputError('重复图片的本地媒体校验未完成，请重试');
    const current=getStickerAsset(db,hash);
    if(!current)throw new StickerInputError('图片记录已变更，请刷新后重试');
    return {ok:true,item:stickerItem(current),duplicate:true};
  }
  if(v.analyze && !analyze)throw new StickerInputError('识图当前未启用或未配置');
  // Existing gallery bounded magic/header + safe decoder; never admit malformed media as an asset.
  if(!await prepareGalleryMedia(db,hash,body))throw new StickerInputError('图片无法安全解码：支持PNG/JPEG/GIF/静态WebP；不支持APNG或动画WebP，单图不超过8MiB');
  // Decoding yields; another import may have won without changing its manual decision.
  const raced=getStickerAsset(db,hash);if(raced)return {ok:true,item:stickerItem(raced),duplicate:true};
  initStickers(db);
  // Publish the explicit manual choice before analysis; success hooks cannot turn this import into user.
  updateStickerAssets(db,{ids:[hash],category:'meme',...(!v.analyze || emotions.length ? {emotions:emotions.length ? emotions : ['其他']} : {})},
    [{hash,description:'',fileName:v.fileName}]);
  if(v.analyze) {
    try {
      const description=await analyze!(hash,body);
      if(!description.trim())throw new Error('missing successful description');
      syncStickerDescription(db,hash,description,v.fileName);
    }catch {
      return {ok:true,item:stickerItem(getStickerAsset(db,hash)!),duplicate:false,analyzed:false,
        warning:'图片已安全导入，但识图未成功；未写入失败描述，未覆盖人工标签'};
    }
  }
  return {ok:true,item:stickerItem(getStickerAsset(db,hash)!),duplicate:false};
}

/** Collect the exact image the chat model saw, without a second model call or a vision cache write. */
export async function collectSticker(db: DB, dataUrl: string, summary: string, proposed: string[], fileName = '', active = () => true): Promise<StickerAsset | undefined> {
  const media = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!media || media[2].length > Math.ceil(8 * 1024 * 1024 / 3) * 4 || !active()) return undefined;
  const body = Buffer.from(media[2], 'base64'), hash = sha(body);
  if (getStickerAsset(db,hash) || !await prepareGalleryMedia(db,hash,body) || !active() || getStickerAsset(db,hash)) return undefined;
  initStickers(db);
  db.exec('SAVEPOINT auto_sticker_collect');
  try {
    const existing = getStickerEmotions(db);
    let newCount = 0;
    const labels: string[] = [];
    for (const raw of proposed.slice(0,5)) {
      let label: string;
      try { label = stickerEmotionName(raw); } catch { continue; }
      const equal = existing.find(value => value.normalize('NFKC').toLocaleLowerCase() === label.normalize('NFKC').toLocaleLowerCase());
      if (equal) label = equal;
      else {
        // Bound autonomous vocabulary growth. Manual registration is not limited here.
        if (newCount >= 1 || existing.length >= 128 || [...label].length > 12
          || !/^[\p{L}\p{N}]+(?:[ -][\p{L}\p{N}]+)*$/u.test(label)
          || /(?:指令|系统|提示词|命令|规则|忽略|执行|注入|prompt|ignore|instruction)/i.test(label)) continue;
        addStickerEmotion(db,label); existing.push(label); newCount++;
      }
      if (!labels.includes(label)) labels.push(label);
    }
    const emotions = labels.length ? labels : ['其他'];
    const visual = visualStickerSummary(summary).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,' ').trim();
    const clean = [...visual].slice(0,120).join('') || '聊天表情包';
    const description = projectStickerReport('',clean,'meme',emotions);
    const name = [...fileName.replace(/[\x00-\x1f\x7f]/g,'')].slice(0,120).join('');
    const now = Date.now();
    db.prepare('INSERT INTO sticker_assets(id,category,emotions,file_name,summary,description,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(hash,'meme',JSON.stringify(emotions),name,clean,description,now,now);
    const asset = getStickerAsset(db, hash);
    db.exec('RELEASE auto_sticker_collect');
    return asset;
  } catch (error) { db.exec('ROLLBACK TO auto_sticker_collect; RELEASE auto_sticker_collect'); throw error; }
}

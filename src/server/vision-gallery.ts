// Read-only gallery projection. Never calls vision or mutates image/description tables.
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DB } from '../core/db.ts';
import { logMediaMime } from '../core/log-media.ts';
import { galleryReady, readGalleryMedia } from '../core/gallery-media.ts';
import { parseVisionPresentation } from '../modules/vision-presentation.ts';
import { getStickerAssets } from '../modules/stickers.ts';
import type { VisionGalleryCategory } from '../modules/vision-presentation.ts';
export { createGalleryLocalLoader } from '../core/local-image.ts';

type Row = Record<string, any>;
const HASH = /^[a-f0-9]{64}$/;
const headers = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
const digest = (body: Buffer | string) => createHash('sha256').update(body).digest('hex');
const text = (value: unknown) => String(value ?? '');
class GalleryInputError extends Error {}
interface Entry { id: string; hash: string; row: Row; rows: Row[]; }

const projections=new WeakMap<DB,{version:string;entries:Entry[]}>();
function entries(db: DB): Entry[] {
  const version=JSON.stringify([db.prepare('PRAGMA data_version').get(),db.prepare('SELECT total_changes() AS n').get()]);
  const previous=projections.get(db);if(previous?.version===version)return previous.entries;
  // Only successful display descriptions. A recorded source/hash alone is NOT success.
  const rows = db.prepare(`WITH latest_occurrences AS (
    SELECT *,ROW_NUMBER() OVER(PARTITION BY fingerprint,session_key ORDER BY seen_at DESC,id DESC) AS position FROM image_occurrences
  ) SELECT i.*,
    COALESCE(o.session_key,i.session_key) AS session_key,COALESCE(o.sender_id,i.sender_id) AS sender_id,
    COALESCE(o.msg_id,i.msg_id) AS msg_id,COALESCE(o.file_name,i.file_name) AS file_name,
    COALESCE(o.url,i.url) AS url,COALESCE(o.seen_at,i.last_seen) AS last_seen,
    (SELECT CASE WHEN COUNT(DISTINCT v.content_hash)=1 THEN MIN(v.content_hash) ELSE NULL END
      FROM vision_sources v JOIN vision_descriptions d ON d.scope=v.scope AND d.content_hash=v.content_hash
      WHERE v.fingerprint=i.fingerprint AND d.description=i.desc) AS content_hash,
    COALESCE(s.name,'') AS session_name
    FROM images i LEFT JOIN latest_occurrences o ON o.fingerprint=i.fingerprint AND o.position=1
    LEFT JOIN sessions s ON s.key=COALESCE(o.session_key,i.session_key)
    WHERE i.desc_at>0 AND length(trim(i.desc))>0
    ORDER BY i.desc_at DESC,i.fingerprint ASC`).all() as Row[];
  const names = new Map<string,string>();
  const ids = [...new Set(rows.map(row=>text(row.msg_id)).filter(Boolean))];
  if(ids.length) {
    const messages=db.prepare(`SELECT msg_id,sender_id,sender_name,COALESCE(origin_session_key,session_key) AS origin
      FROM messages WHERE msg_id IN (SELECT value FROM json_each(?)) AND role IN ('user','assistant') ORDER BY id ASC`).all(JSON.stringify(ids)) as Row[];
    for(const m of messages) names.set(JSON.stringify([m.origin,m.msg_id,m.sender_id]),text(m.sender_name));
  }
  // A hash is not authorship. Bind proof to this exact visible occurrence, never a
  // different group/message/sender which happened to deliver identical pixels.
  const generated=db.prepare(`SELECT 1 FROM generated_image_deliveries
    WHERE session_key=? AND msg_id=? AND sender_id=? AND content_hash=?
      AND image_index>=1 AND image_index<=image_count AND render_kind IN ('draw','svg') LIMIT 1`);
  for(const row of rows) {
    row.sender_name=names.get(JSON.stringify([row.session_key,row.msg_id,row.sender_id])) || '';
    row.generated=HASH.test(text(row.content_hash)) && !!text(row.session_key) && !!text(row.msg_id) && !!text(row.sender_id)
      && !!generated.get(row.session_key,row.msg_id,row.sender_id,row.content_hash);
  }
  const groups = new Map<string, Entry>();
  for (const row of rows) {
    const hash = HASH.test(text(row.content_hash)) ? text(row.content_hash) : '';
    const key = hash ? 'content:' + hash : 'source:' + row.fingerprint;
    const existing = groups.get(key);
    if (existing) existing.rows.push(row);
    else groups.set(key, { id: digest('vision-gallery-v1:' + key), hash, row, rows: [row] });
  }
  // Imported assets have no fabricated chat occurrence. Reuse gallery media URLs and
  // exact hash verification, even after the imagebook/source caches are cleared.
  for(const asset of getStickerAssets(db)) {
    const key='content:'+asset.id;
    if(groups.has(key))continue;
    const row:Row={fingerprint:'',desc:asset.description,desc_at:asset.updatedAt,file_name:asset.fileName,
      session_key:'',session_name:'',sender_id:'',sender_name:'',msg_id:'',last_seen:asset.updatedAt,seen_count:0,generated:false};
    groups.set(key,{id:digest('vision-gallery-v1:'+key),hash:asset.id,row,rows:[row]});
  }
  const result=[...groups.values()];projections.set(db,{version,entries:result});return result;
}

// Dependency injection stays at the same read-only boundary as production. Tests
// need neither a media schema nor a filesystem importer to exercise HTTP routes.
export interface GalleryMedia {
  ready: typeof galleryReady;
  read: typeof readGalleryMedia;
}
const defaultMedia: GalleryMedia = {ready:galleryReady,read:readGalleryMedia};
function isReady(db:DB,entry:Entry,io:GalleryMedia):boolean {
  return HASH.test(entry.hash) && io.ready(db,entry.hash);
}

/** Mutation resolver: only exact successful gallery groups, never arbitrary request hashes. */
export function resolveVisionGalleryAsset(db:DB,id:string):{hash:string;description:string;fileName:string}|undefined {
  if(!HASH.test(id))return undefined;
  const entry=entries(db).find(e=>e.id===id || e.hash===id);
  return entry?.hash ? {hash:entry.hash,description:text(entry.row.desc),fileName:text(entry.row.file_name)} : undefined;
}

export function listVisionGallery(db: DB, params: URLSearchParams, io:GalleryMedia=defaultMedia) {
  for (const key of params.keys()) if (!['q','session','category','page','pageSize','sort'].includes(key) || params.getAll(key).length !== 1) throw new GalleryInputError('参数不合法');
  const integer = (key: string, fallback: number, max: number) => {
    const raw = params.get(key); if (raw === null) return fallback;
    if (!/^[1-9]\d{0,6}$/.test(raw) || Number(raw)>max) throw new GalleryInputError('分页参数不合法'); return Number(raw);
  };
  const requestedPage = integer('page',1,1000000), pageSize=integer('pageSize',40,48);
  const q = (params.get('q') ?? '').trim().toLocaleLowerCase();
  const session = params.get('session') ?? '';
  const sort = params.get('sort') ?? 'newest';
  const category = params.get('category') ?? '';
  if (q.length>200 || (session && !/^[gp]:\d{1,20}$/.test(session)) || !['newest','oldest'].includes(sort)
    || !['','meme','user','generated'].includes(category)) throw new GalleryInputError('筛选参数不合法');
  const assets=new Map(getStickerAssets(db).map(a=>[a.id,a]));
  const all=entries(db).filter(e=>assets.get(e.hash)?.category!=='meme');
  // Pure SQL readiness, before slicing pages. HTTP never scans, imports or
  // prepares media, including when an old database has no gallery index yet.
  const ready=all.filter(e=>isReady(db,e,io));
  const sessions = new Map<string,string>();
  for (const e of ready) for (const r of e.rows) if (/^[gp]:\d+$/.test(text(r.session_key))) sessions.set(r.session_key,r.session_name || r.session_key);
  // Filter a single consistent source set before choosing description and source metadata.
  const filtered=ready.map(e=>({...e,rows:e.rows.filter(r=>!session || r.session_key===session)}))
    .filter(e=>e.rows.length>0).map(e=>{
      // Prefer generated only when this filtered source set itself contains proof.
      // Description, category evidence and visible source all refer to the chosen row.
      const row=e.rows.find(r=>r.generated) ?? e.rows[0]!;
      const presentation=parseVisionPresentation(text(row.desc));
      const asset=assets.get(e.hash), manualUser=asset?.categoryManual && asset.category==='user';
      return {...e,row,...presentation,
        summary:!text(row.session_key) && asset ? asset.summary : presentation.summary,
        category:(manualUser ? 'user' : row.generated ? 'generated' : asset?.category ?? presentation.category) as VisionGalleryCategory,
        categoryBasis:manualUser ? '人工分类：用户图片（全内容哈希优先）' : row.generated ? '本地生成交付记录：会话、消息、发送者及图片内容校验一致'
          : asset && asset.category!==presentation.category ? '全局内容分类：用户图片（采用该内容最新成功识图分类）' : presentation.categoryBasis};
    })
    .filter(e=>!category || e.category===category)
    .filter(e=>!q || e.rows.some(r=>[r.desc,r.file_name,r.session_key,r.session_name,r.sender_id,r.sender_name,r.msg_id]
      .some(v=>text(v).toLocaleLowerCase().includes(q))));
  filtered.sort((a,b)=>(sort==='oldest' ? 1 : -1)*(Number(a.row.desc_at)-Number(b.row.desc_at)) || a.id.localeCompare(b.id));
  const page=Math.min(requestedPage,Math.max(1,Math.ceil(filtered.length/pageSize)));
  const items=filtered.slice((page-1)*pageSize,page*pageSize).map(e=>{
    const source=e.row;
    return {id:e.id,assetId:e.hash || undefined,description:text(e.row.desc),summary:e.summary,category:e.category,categoryBasis:e.categoryBasis,
      describedAt:Number(e.row.desc_at),fileName:text(source.file_name),
      sessionKey:text(source.session_key),sessionName:text(source.session_name || source.session_key),senderId:text(source.sender_id),senderName:text(source.sender_name),
      msgId:text(source.msg_id),lastSeen:Number(source.last_seen),occurrences:[...new Map(e.rows.map(r=>[r.fingerprint,Number(r.seen_count)])).values()].reduce((sum,n)=>sum+n,0),
      thumbnailUrl:'/api/vision-gallery/'+e.id+'/thumbnail',
      imageUrl:'/api/vision-gallery/'+e.id+'/image'};
  });
  const snapshot=digest(JSON.stringify(filtered.map(e=>[e.id,e.row.desc_at,e.row.desc,e.row.session_key,e.row.sender_id,e.row.msg_id,e.category])));
  return {ok:true,items,total:filtered.length,totalRecognized:all.length,pendingCount:all.length-ready.length,page,pageSize,snapshot,sessions:[...sessions].map(([key,name])=>({key,name})).sort((a,b)=>a.key.localeCompare(b.key))};
}
type Failure = {ok:false;code:string;error:string};
const recentStatus=new WeakMap<DB,Map<string,Failure>>();
function statusMap(db:DB) {let map=recentStatus.get(db);if(!map){map=new Map();recentStatus.set(db,map);}return map;}
// Bound local reads, with a small abortable queue for a 40-tile page.
let activeImages=0;
const waiters:Array<{signal:AbortSignal;wake:()=>void}>=[];
async function acquire(signal:AbortSignal):Promise<(()=>void)|null> {
  if(signal.aborted)return null;
  if(activeImages>=4) {
    if(waiters.length>=48)return null;
    const allowed=await new Promise<boolean>(done=>{
      const item={signal,wake:()=>{signal.removeEventListener('abort',cancel);done(true);}};
      const cancel=()=>{const index=waiters.indexOf(item);if(index>=0)waiters.splice(index,1);done(false);};
      waiters.push(item);signal.addEventListener('abort',cancel,{once:true});
    });
    if(!allowed)return null;
  } else activeImages++;
  let released=false;
  return ()=>{if(released)return;released=true;const next=waiters.shift();if(next)next.wake();else activeImages--;};
}

/** Same cookie gate as every /api route; image bytes never bypass successful-record checks. */
export async function handleVisionGallery(req:IncomingMessage,res:ServerResponse,url:URL,db:DB,io:GalleryMedia=defaultMedia) {
  const json=(status:number,data:unknown)=>{res.writeHead(status,{...headers,'content-type':'application/json; charset=utf-8'});res.end(JSON.stringify(data));};
  if(req.method!=='GET'){res.setHeader('allow','GET');json(405,{ok:false,error:'仅支持查看'});return;}
  if(url.pathname==='/api/vision-gallery') {
    try {json(200,listVisionGallery(db,url.searchParams,io));} catch(error) {
      json(error instanceof GalleryInputError ? 400 : 503,{ok:false,error:error instanceof GalleryInputError ? '筛选参数不合法' : '识图记录暂时无法读取，请稍后重试'});
    }return;
  }
  const match=/^\/api\/vision-gallery\/([a-f0-9]{64})\/(thumbnail|image)$/.exec(url.pathname);
  const isStatus = url.search === '?status=1';
  if(!match || (url.search && !isStatus)){json(404,{ok:false,code:'UNVERIFIED',error:'图片地址不合法'});return;}
  let entry:Entry|undefined;
  try {entry=entries(db).find(e=>e.id===match[1]);}
  catch {json(503,{ok:false,code:'GALLERY_UNAVAILABLE',error:'识图记录暂时无法读取'});return;}
  if(!entry?.hash){json(404,{ok:false,code:'UNVERIFIED',error:'记录缺少可验证原图，不能确认图片与描述对应'});return;}
  const kind=match[2]==='thumbnail' ? 'thumbnail' : 'original';
  const statusKey=entry.id+':'+kind;
  if(isStatus){json(200,statusMap(db).get(statusKey) ?? {ok:false,code:'LOCAL_UNCONFIRMED',error:'本地图片尚未读取确认；本接口不会尝试准备图片'});return;}
  const failure=(status:number,code:string,error:string)=>{
    const result:Failure={ok:false,code,error};const map=statusMap(db);map.delete(statusKey);map.set(statusKey,result);
    if(map.size>2048)map.delete(map.keys().next().value!);json(status,result);
  };
  const controller=new AbortController();const cancel=()=>controller.abort();
  req.once('aborted',cancel);res.once('close',cancel);
  let release:(()=>void)|null=null;
  try {
    release=await acquire(controller.signal);
    if(!release || controller.signal.aborted){if(!res.destroyed)failure(503,'IMAGE_BUSY','图片加载队列已满或请求已取消，请刷新重试');return;}
    if(!isReady(db,entry,io)){failure(404,'LOCAL_UNAVAILABLE','图片尚未在本地准备完成或已经不可用');return;}
    // This is the entire HTTP media IO surface: one fixed-hash local read.
    // Core verifies both original and thumbnail hashes against the prepared index.
    const result=await io.read(db,entry.hash,kind);
    const mime=result ? logMediaMime(result.body) : null;
    // Recheck current success/readiness after awaits (a clear/unlink may race a read).
    const current=entries(db).find(e=>e.id===entry.id && e.hash===entry.hash);
    if(!result || !mime || (kind==='original' && digest(result.body)!==entry.hash)
      || !current || !isReady(db,current,io)) {
      if(!res.destroyed)failure(404,'LOCAL_UNAVAILABLE','本地图片不可用或记录已清除；请等待后台准备完成');return;
    }
    if(!res.destroyed && !controller.signal.aborted){
      statusMap(db).delete(statusKey);
      res.writeHead(200,{...headers,'content-type':mime,'content-length':result.body.length});res.end(result.body);}
  } catch {if(!res.destroyed)failure(404,'LOCAL_UNAVAILABLE','本地图片读取失败，当前不可用');}
  finally {release?.();req.off('aborted',cancel);res.off('close',cancel);}
}

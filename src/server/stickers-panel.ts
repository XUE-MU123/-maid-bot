// Authenticated by the existing panel cookie/CSRF gateway; no URL/path import surface.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DB } from '../core/db.ts';
import type { Config } from '../core/types.ts';
import { resolveVisionApi } from '../core/config.ts';
import { readGalleryMedia, galleryReady } from '../core/gallery-media.ts';
import { getStickerEmotions, addStickerEmotion, StickerInputError, getStickerAsset, getStickerConfig, setStickerConfig,
  listStickers, validateStickerUpdate, updateStickerAssets, importSticker, stickerItem } from '../modules/stickers.ts';
import { resolveVisionGalleryAsset } from './vision-gallery.ts';
const headers={'cache-control':'private, no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer'};
const BODY_LIMIT=12*1024*1024;
class BodyTooLarge extends StickerInputError {}
async function readBody(req:IncomingMessage,maxBytes:number):Promise<unknown> {
  const declared=Number(req.headers['content-length']);
  if(Number.isFinite(declared) && declared>maxBytes){req.resume();throw new BodyTooLarge('请求体超过大小限制');}
  const text=await new Promise<string>((resolve,reject)=>{
    const chunks:Buffer[]=[];let size=0;
    const cleanup=()=>{req.off('data',data);req.off('end',end);req.off('error',error);req.off('aborted',aborted);};
    const error=()=>{cleanup();reject(new StickerInputError('请求体读取失败'));};
    const aborted=()=>{cleanup();reject(new StickerInputError('请求已取消'));};
    const data=(raw:Buffer|string)=>{
      const chunk=Buffer.isBuffer(raw) ? raw : Buffer.from(raw);size+=chunk.length;
      if(size>maxBytes){cleanup();req.resume();reject(new BodyTooLarge('请求体超过大小限制'));return;}chunks.push(chunk);
    };
    const end=()=>{cleanup();resolve(Buffer.concat(chunks,size).toString('utf8'));};
    req.on('data',data);req.once('end',end);req.once('error',error);req.once('aborted',aborted);
  });
  try{return JSON.parse(text);}
  catch{throw new StickerInputError('请求必须为JSON');}
}
let activeImports=0,activeMedia=0;
export async function handleStickers(req:IncomingMessage,res:ServerResponse,url:URL,db:DB,config:Config):Promise<void> {
  const json=(status:number,data:unknown)=>{if(res.destroyed)return;res.writeHead(status,{...headers,'content-type':'application/json; charset=utf-8'});res.end(JSON.stringify(data));};
  try {
    if(req.method==='GET') {
      if(url.pathname==='/api/stickers'){json(200,listStickers(db,url.searchParams));return;}
      if(url.pathname==='/api/stickers/state') {
        if(url.search)throw new StickerInputError('不接受额外参数');
        json(200,{ok:true,config:getStickerConfig(db),emotions:getStickerEmotions(db)});return;
      }
      const match=/^\/api\/stickers\/([a-f0-9]{64})\/(thumbnail|image)$/.exec(url.pathname);
      if(!match || url.search){json(404,{ok:false,error:'图片地址不合法'});return;}
      const id=match[1]!,kind=match[2]==='thumbnail' ? 'thumbnail' : 'original';
      // Management media intentionally permits disabled and user assets. Sending uses readStickerBytes.
      const allowed=()=>!!getStickerAsset(db,id) && galleryReady(db,id);
      if(!allowed()){json(404,{ok:false,error:'本地图片不可用'});return;}
      if(activeMedia>=4){json(503,{ok:false,error:'图片加载繁忙，请稍后重试'});return;}
      activeMedia++;
      try {
        const media=await readGalleryMedia(db,id,kind);
        if(!media || !allowed()){json(404,{ok:false,error:'本地图片不可用'});return;}
        if(!res.destroyed){res.writeHead(200,{...headers,'content-type':media.mime,'content-length':media.body.length});res.end(media.body);}
      }finally{activeMedia--;}
      return;
    }
    if(req.method!=='POST'){res.setHeader('allow','GET, POST');json(405,{ok:false,error:'不支持该请求方法'});return;}
    if(url.search)throw new StickerInputError('不接受额外参数');
    if(!['/api/stickers/config','/api/stickers/update','/api/stickers/import','/api/stickers/emotions'].includes(url.pathname)) {req.resume();json(404,{ok:false,error:'接口不存在'});return;}
    if(url.pathname==='/api/stickers/import' && activeImports>=2){req.resume();json(503,{ok:false,error:'导入繁忙，请稍后重试'});return;}
    const importing=url.pathname==='/api/stickers/import';
    if(importing)activeImports++;
    try {
      const input=await readBody(req,importing ? BODY_LIMIT : 1024*1024);
      if(url.pathname==='/api/stickers/config'){json(200,{ok:true,config:setStickerConfig(db,input)});return;}
      if(url.pathname==='/api/stickers/emotions') {
        if(!input || typeof input!=='object' || Array.isArray(input) || Object.keys(input).length!==1 || !('name' in input)
          || typeof input.name!=='string')throw new StickerInputError('新增情绪参数必须为{name:string}');
        json(200,{ok:true,...addStickerEmotion(db,input.name)});return;
      }
      if(url.pathname==='/api/stickers/update') {
        const update=validateStickerUpdate(input,db);
        // Resolve everything before writing so one forged/ambiguous id cannot cause a partial move.
        const resolved=update.ids.map(id=>{
          const asset=getStickerAsset(db,id);
          const entry=asset ? {hash:asset.id,description:asset.description,fileName:asset.fileName} : resolveVisionGalleryAsset(db,id);
          if(!entry)throw new StickerInputError('图片未找到或缺少唯一成功内容校验');return entry;
        });
        const updated=updateStickerAssets(db,update,resolved);
        const items=[...new Set(resolved.map(entry=>entry.hash))].map(id=>getStickerAsset(db,id)!).map(stickerItem);
        json(200,{ok:true,updated,items});return;
      }
      let analyze:((hash:string,body:Buffer)=>Promise<string>)|undefined;
      if (config.vision.enabled && config.vision.model && resolveVisionApi(config.vision, config.llm)) {
        analyze=async(hash,body)=>{
          const {describeImages}=await import('../modules/llm.ts');
          // Only this explicit POST analyze=true branch can invoke AI. Supplied bytes, not URLs.
          const result=await describeImages(config,[`generated-image:${hash}`],{db,localImages:[{body,contentHash:hash}]});
          if(!result[0]?.ok)throw new StickerInputError('图片已导入，但识图未成功；请稍后重试显式识图');
          return result[0].text;
        };
      }
      json(200,await importSticker(db,input,analyze));
    }finally{if(importing)activeImports--;}
  }catch(error){json(error instanceof BodyTooLarge ? 413 : error instanceof StickerInputError ? 400 : 503,
    {ok:false,error:error instanceof StickerInputError ? error.message : '表情包资产暂时不可用，请稍后重试'});}
}

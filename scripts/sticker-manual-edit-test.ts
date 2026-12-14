// Offline manual edit regression: only temporary SQLite, in-memory media and local HTTP. No production inputs.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request } from 'node:http';
import { createHash } from 'node:crypto';
import { createCanvas } from '@napi-rs/canvas';
import { migrate } from '../src/core/db.ts';
import { configureGalleryMedia, prepareGalleryMedia } from '../src/core/gallery-media.ts';
import { getStickerAsset, getStickerAssets, getStickerConfig, initStickers, syncStickerDescription, syncExistingStickers,
  updateStickerAssets, validateStickerUpdate } from '../src/modules/stickers.ts';
import { stickerReportLines, projectStickerReport } from '../src/modules/sticker-report.ts';
import { parseVisionPresentation } from '../src/modules/vision-presentation.ts';
import { prepareDirectStickers } from '../src/modules/sticker-direct.ts';
import { prepareStickerSearch, searchStickers } from '../src/modules/sticker-search.ts';
import { handleStickers } from '../src/server/stickers-panel.ts';
const root=realpathSync(mkdtempSync(join(tmpdir(),'sticker-manual-edit-'))),path=join(root,'fixture.db');
let db=new DatabaseSync(path);migrate(db);initStickers(db);
const savedFetch=globalThis.fetch;globalThis.fetch=async()=>{throw Error('No network permitted');};
let cases=0;
const check=async(name:string,run:()=>unknown|Promise<unknown>)=>{await run();console.log(`ok ${++cases} - ${name}`);};
const canvas=createCanvas(3,2),body=canvas.toBuffer('image/png'),id=createHash('sha256').update(body).digest('hex');
const old='简述：旧猫咪\n分类：表情包\n情绪标签：开心、调侃\n详细描述：旧猫咪坐着。';
const entry={hash:id,description:old,fileName:'fixture.png'};
const save=(value:Record<string,unknown>)=>updateStickerAssets(db,validateStickerUpdate({ids:[id],...value},db),[entry]);
const row=()=>db.prepare('SELECT * FROM sticker_assets WHERE id=?').get(id) as any;
const store=()=>({save(){return true;},read(){return {body,mime:'image/png'};}});
const media=async()=>{configureGalleryMedia(db,{originalStore:store(),thumbnailStore:store(),localLoader:null});assert(await prepareGalleryMedia(db,id,body));};
try {
  syncStickerDescription(db,id,old);await media();
  const settings=db.prepare('SELECT * FROM sticker_settings').all(),config=getStickerConfig(db);
  await check('emotion replacement/removal synchronizes SQL report without marking description manual',()=>{
    save({emotions:['难过']});assert.match(row().description,/情绪标签：难过/);assert(!row().description.includes('开心'));
    assert.equal(db.prepare('SELECT * FROM sticker_text_overrides').all().length,0);
    save({emotions:[]});assert.match(row().description,/情绪标签：其他/);
    syncStickerDescription(db,id,old.replace('旧猫咪坐着','新视觉事实'));
    assert.match(row().description,/新视觉事实/);assert.match(row().description,/情绪标签：其他/);
  });
  await check('old manually marked emotions project read-only canonical metadata without a database rewrite',()=>{
    db.prepare('UPDATE sticker_assets SET description=?,emotions=?,emotions_manual=1 WHERE id=?').run(old,JSON.stringify(['安慰']),id);
    const before=row();assert.match(getStickerAsset(db,id)!.description,/情绪标签：安慰/);
    assert.match(getStickerAssets(db)[0]!.description,/情绪标签：安慰/);assert.deepEqual(row(),before);
  });
  await check('summary-only protection leaves vision body live and does not create a description override',()=>{
    save({summary:'单独手改简述'});syncStickerDescription(db,id,old.replace('旧猫咪坐着','更新的非手工正文'));
    assert.equal(getStickerAsset(db,id)!.summary,'单独手改简述');assert.match(row().description,/更新的非手工正文/);
    assert.equal((db.prepare('SELECT description FROM sticker_text_overrides WHERE asset_id=?').get(id) as any).description,null);
  });
  const fenced='````md\n情绪标签：开心\n```\n分类：用户图片\n````';
  const draft='## **简述**：错简述\n**分类**：用户图片\n情绪标签：开心\n### 情绪大类：调侃\n详细描述：银色机器人举着紫色扳手。\n'+fenced+'\n结尾原文。';
  await check('summary/description edit pins independent text and canonicalizes duplicate headers, preserving fenced body',()=>{
    save({summary:'银色机器人举着紫色扳手',description:draft,emotions:['惊讶']});
    const asset=getStickerAsset(db,id)!;assert.equal(asset.summary,'银色机器人举着紫色扳手');
    assert.match(asset.description,/^简述：银色机器人举着紫色扳手\n分类：表情包\n情绪标签：惊讶\n/);
    assert(asset.description.includes(fenced));assert(asset.description.endsWith('结尾原文。'));
    assert.deepEqual(stickerReportLines(asset.description).filter(v=>v.key).map(v=>v.key),['summary','category','emotions']);
    assert.equal(projectStickerReport(asset.description,asset.summary,asset.category,asset.emotions),asset.description);
    assert.equal(parseVisionPresentation(asset.description).summary,asset.summary);assert.equal(row().description,asset.description);
  });
  await check('new facts are visible immediately to SQL-backed search/direct consumers',()=>{
    const direct=prepareDirectStickers(db,'g:manual',false,'给我机器人表情包',()=>0);
    assert.equal(direct.cards!.get(id)!.visual,'银色机器人举着紫色扳手');
    const offer=prepareStickerSearch(db,'g:manual',false,'给我机器人表情包',()=>0);
    const result=searchStickers(db,'g:manual',offer,{query:'紫色扳手'}).result;
    assert.equal(result.cards[0]!.id,id);assert.equal(result.cards[0]!.visual,'银色机器人举着紫色扳手');
  });
  await check('actual restart and startup cached sync cannot overwrite manual text or labels; raw vision remains untouched',async()=>{
    db.prepare('INSERT INTO images(fingerprint,file_name,session_key,desc,desc_at,first_seen,last_seen) VALUES(?,?,?,?,100,100,100)').run('fixture','x','g:manual',old);
    db.prepare('INSERT INTO vision_sources VALUES(?,?,?)').run('fixture','scope',id);
    db.prepare('INSERT INTO vision_descriptions VALUES(?,?,?,100)').run(id,'scope',old);
    const before=getStickerAsset(db,id)!;db.close();db=new DatabaseSync(path);await media();
    assert.equal(syncExistingStickers(db),1);syncStickerDescription(db,id,old);
    const after=getStickerAsset(db,id)!;assert.equal(after.summary,before.summary);assert.equal(after.description,before.description);
    assert.deepEqual(after.emotions,['惊讶']);assert.equal((db.prepare('SELECT description FROM vision_descriptions').get() as any).description,old);
    assert.deepEqual(db.prepare('SELECT * FROM sticker_settings').all(),settings);assert.deepEqual(getStickerConfig(db),config);
  });
  await check('strict text bounds, Unicode code points, types, controls and single-ID contract reject atomically',()=>{
    const before=row(),overrides=db.prepare('SELECT * FROM sticker_text_overrides').all();
    for(const value of [null,1,{},'', ' \n ', 'a'.repeat(301),'a\nline','a\tline','a\u0000','a\u007f','a\ud800'])assert.throws(()=>save({summary:value}));
    for(const value of [null,1,{},'', 'a'.repeat(16001),'a\rline','a\u0000','a\u0085'])assert.throws(()=>save({description:value}));
    assert.throws(()=>validateStickerUpdate({ids:[id,'f'.repeat(64)],summary:'多图'},db));
    assert.throws(()=>updateStickerAssets(db,{ids:[id],summary:'有效'},[]));
    assert.equal(validateStickerUpdate({ids:[id],summary:'😀'.repeat(300)},db).summary!.length,600);
    assert.equal(validateStickerUpdate({ids:[id],description:'正文\n\t缩进'},db).description,'正文\n\t缩进');
    assert.deepEqual(row(),before);assert.deepEqual(db.prepare('SELECT * FROM sticker_text_overrides').all(),overrides);
  });
  await check('database failure rolls back text overrides, report, revision and labels together',()=>{
    const before=row(),overrides=db.prepare('SELECT * FROM sticker_text_overrides').all();
    db.exec("CREATE TEMP TRIGGER reject_manual BEFORE UPDATE ON sticker_assets BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
    assert.throws(()=>save({summary:'失败事务',description:'不能保存',emotions:['愤怒']}));db.exec('DROP TRIGGER reject_manual');
    assert.deepEqual(row(),before);assert.deepEqual(db.prepare('SELECT * FROM sticker_text_overrides').all(),overrides);
  });
  const server=createServer((req,res)=>{void handleStickers(req,res,new URL(req.url!,'http://localhost'),db,{vision:{enabled:false},llm:{}} as any);});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const post=(value:unknown)=>new Promise<{status:number;data:any}>((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port:(server.address() as any).port,path:'/api/stickers/update',method:'POST',headers:{'content-type':'application/json'}},res=>{
      const chunks:Buffer[]=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>resolve({status:res.statusCode!,data:JSON.parse(Buffer.concat(chunks).toString())}));
    });req.on('error',reject);req.end(JSON.stringify(value));
  });
  try {await check('HTTP returns actual canonical items including user category, and never succeeds on missing IDs',async()=>{
    const response=await post({ids:[id],summary:'手工新简述',category:'user',emotions:['难过']});assert.equal(response.status,200);
    assert.equal(response.data.updated,1);assert.equal(response.data.items.length,1);assert.equal(response.data.items[0].summary,'手工新简述');
    assert.equal(response.data.items[0].category,'user');assert.match(response.data.items[0].description,/分类：用户图片\n情绪标签：难过/);
    const before=row();assert.equal((await post({ids:['f'.repeat(64)],summary:'失踪'})).status,400);
    assert.equal((await post({ids:[id,'f'.repeat(64)],emotions:['开心']})).status,400);assert.deepEqual(row(),before);
  });}finally{await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
  console.log(`PASS ${cases} manual sticker edit checks; no production DB/config/network/restarts`);
} finally {
  globalThis.fetch=savedFetch;db.close();assert.equal(realpathSync(root),root);assert(root.startsWith(realpathSync(tmpdir())+'/sticker-manual-edit-'));
  rmSync(root,{recursive:true,force:true});
}

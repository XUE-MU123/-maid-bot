// Receipt-backed quoted-image cache regression. Memory DB + synthetic chat only; all vision/network denied.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { withStickerPipelineFixture } from './sticker-mode-pipeline-test.ts';
import { stickerCachedImages } from '../src/modules/sticker-delivery.ts';

await withStickerPipelineFixture(async h=>{
  const {fixture,configure,deliver,test,setProvider,answer,allText,calls}=h;
  function seedVision(f:Awaited<ReturnType<typeof fixture>>,index:number) {
    const a=f.assets[index]!,base=(f.config.vision.baseUrl||f.config.llm.baseUrl).replace(/\/+$/,'');
    const endpoint=base.endsWith('/chat/completions')?base:base+'/chat/completions';
    const scope=createHash('sha256').update(JSON.stringify([endpoint,f.config.vision.model,'detailed-v1',null])).digest('hex');
    f.db.prepare('INSERT INTO vision_descriptions(content_hash,scope,description,created_at) VALUES(?,?,?,?)').run(a.id,scope,a.description,Date.now());
    return 'data:image/png;base64,'+a.body.toString('base64');
  }
  for(const mode of ['direct','search'] as const) for(const text of ['我复活又不是你复活 你饿个毛啊','不要解释这张图','仔细看这张图']) await test(mode+' quoted picture always supplies existing description without vision: '+text,async()=>{
    const f=await fixture();const id=await deliver(f);configure(f,{selectionMode:mode,probability:0});
    // Deliberately no vision_descriptions at this provider scope, as in production.
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM vision_descriptions').get()!.n,0);
    const before=calls();setProvider(body=>{assert(allText(body).includes('白色星星'));return answer('收到。');});
    const r=await f.turn(text,{replyTo:id});assert.equal(calls()-before,1);
    assert(r.msg.text.includes('白色星星'));assert.doesNotMatch(r.msg.text,/本次.*识别失败/);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM vision_descriptions').get()!.n,0,'no cross-provider cache copied or AI result fabricated');
  });
  await test('quote cache does not swallow current user image and keeps correct source labels',async()=>{
    const f=await fixture();const id=await deliver(f);configure(f,{probability:0});const url=seedVision(f,1);
    setProvider(body=>{const text=allText(body);assert(text.includes('白色星星'));assert(text.includes('小猫戴着红色围巾'));return answer('两张都看到了。');});
    const before=calls();const r=await f.turn('这句说错了',{replyTo:id,images:[url]});assert.equal(calls()-before,1);
    assert(r.msg.text.includes('引用图片1内容'));assert(r.msg.text.includes('当前消息图片2内容'));
  });
  await test('mixed packet preserves uncached non-sticker slot and exact order',async()=>{
    const f=await fixture();const id=await deliver(f);configure(f,{probability:0});const url=seedVision(f,1);
    f.db.prepare('UPDATE sticker_deliveries SET image_count=2 WHERE message_id=?').run(id);
    const cached='https://no-download.invalid/exact-sticker';
    (f.pipeline as any).fetchQuoted=async(msgId:string)=>msgId===id?{senderId:'990001',senderName:'机器人',text:'混合两图',images:[cached,url],replyTo:null,originVerified:true,chainComplete:true}:null;
    setProvider(body=>{assert(allText(body).includes('白色星星'));assert(allText(body).includes('小猫戴着红色围巾'));return answer('两张都在。');});
    const before=calls();const r=await f.turn('这句说错了',{replyTo:id});assert.equal(calls()-before,1);
    assert(r.msg.text.indexOf('白色星星')<r.msg.text.indexOf('小猫戴着红色围巾'));
  });
  await test('quote chain retains a separate older user image alongside cached sticker',async()=>{
    const f=await fixture();const id=await deliver(f);configure(f,{probability:0});const url=seedVision(f,1);
    (f.pipeline as any).fetchQuoted=async(msgId:string)=>msgId===id?{senderId:'990001',senderName:'机器人',text:'表情',images:[],replyTo:'700',originVerified:true,chainComplete:true}
      :msgId==='700'?{senderId:'990002',senderName:'用户',text:'用户图',images:[url],replyTo:null,originVerified:true,chainComplete:true}:null;
    setProvider(body=>{assert(allText(body).includes('白色星星'));assert(allText(body).includes('小猫戴着红色围巾'));return answer('两张。');});
    const before=calls();const r=await f.turn('你这句说错了',{replyTo:id});assert.equal(calls()-before,1);assert(r.msg.text.includes('用户图')||r.msg.text.includes('小猫戴着红色围巾'));
  });
  await test('pure receipt helper is exact, sender-bound and nonmutating',async()=>{
    const f=await fixture();const id=await deliver(f);const before=f.db.prepare('SELECT * FROM sticker_deliveries').all();
    const images=stickerCachedImages(f.db,f.session.key,id,f.config.bot.selfIds);assert.equal(images.length,1);assert.equal(images[0]!.description,f.assets[0]!.description);
    assert.deepEqual(stickerCachedImages(f.db,'g:other',id,f.config.bot.selfIds),[]);
    assert.deepEqual(stickerCachedImages(f.db,f.session.key,id,['wrong']),[]);
    assert.deepEqual(stickerCachedImages(f.db,f.session.key,id,f.config.bot.selfIds,'wrong'),[]);
    f.db.prepare("UPDATE sticker_assets SET enabled=0,category='user' WHERE id=?").run(f.assets[0]!.id);
    assert.equal(stickerCachedImages(f.db,f.session.key,id,f.config.bot.selfIds)[0]!.description,f.assets[0]!.description);
    f.db.prepare("UPDATE sticker_assets SET description='' WHERE id=?").run(f.assets[0]!.id);
    assert.equal(stickerCachedImages(f.db,f.session.key,id,f.config.bot.selfIds)[0]!.description,null);
    assert.deepEqual(f.db.prepare('SELECT * FROM sticker_deliveries').all(),before);
    f.db.prepare("UPDATE sticker_uses SET status='uncertain'").run();assert.deepEqual(stickerCachedImages(f.db,f.session.key,id,f.config.bot.selfIds),[]);
  });
});

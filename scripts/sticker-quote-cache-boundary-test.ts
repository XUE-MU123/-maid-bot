// Entirely offline: reusable temporary-cwd, memory DB and deny-by-default transport fixture.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { NormalizedMessage } from '../src/core/types.ts';
import { withStickerPipelineFixture, type StickerPipelineFixture } from './sticker-mode-pipeline-test.ts';

function input(f:StickerPipelineFixture,replyTo:string,images:string[]=[],text='你刚才说错了'):NormalizedMessage {
  return {sessionKey:f.session.key,sessionName:f.session.name,type:'group',targetId:f.session.targetId,senderId:'990002',senderName:'测试者',senderRole:'member',senderTitle:'',
    messageId:'799',text,images,imageFiles:[],atSelf:true,atOthers:[],replyTo,quotedText:null,raw:{},time:0};
}
function quote(senderId:string,images:string[],replyTo?:string,verified=true) {
  return {senderId,senderName:'测试者',text:'准确消息',images,chainComplete:true,originVerified:verified,...(replyTo?{replyTo}:{})};
}
function seedNormalCache(f:StickerPipelineFixture,index:number) {
  const base=(f.config.vision.baseUrl||f.config.llm.baseUrl).replace(/\/+$/,'');
  const endpoint=base.endsWith('/chat/completions')?base:base+'/chat/completions';
  const scope=createHash('sha256').update(JSON.stringify([endpoint,f.config.vision.model,'detailed-v1',null])).digest('hex');
  const asset=f.assets[index]!;
  f.db.prepare('INSERT INTO vision_descriptions(content_hash,scope,description,created_at) VALUES(?,?,?,?)').run(asset.id,scope,asset.description,Date.now());
}
await withStickerPipelineFixture(async h=>{
  await h.test('missing sticker report preserves same-message fallback URL instead of synthetic URL',async()=>{
    const f=await h.fixture(),id=await h.deliver(f),p=f.pipeline as any;
    f.db.prepare("UPDATE sticker_assets SET description='' WHERE id=?").run(f.assets[0]!.id);
    p.fetchQuoted=async()=>quote('990001',['https://boundary.invalid/original.png'],undefined,false);
    const targets=await p.imagesFromQuoteChain(f.session,id);
    assert.equal(targets.length,1);assert.equal(targets[0].url,'https://boundary.invalid/original.png');
    assert.equal(targets[0].stickerCache,undefined);
  });
  await h.test('deleting receipt owner and report during next quote await cannot inject stale target report',async()=>{
    const f=await h.fixture(),id=await h.deliver(f),p=f.pipeline as any;
    const marker=f.assets[0]!.description;
    p.fetchQuoted=async(qid:string)=>{
      if(qid==='777') {f.db.prepare('DELETE FROM sticker_assets WHERE id=?').run(f.assets[0]!.id);f.db.prepare('DELETE FROM messages WHERE id=?').run(h.rows(f)[0].assistant_id);return quote('990002',[]);}
      return quote('990001',['https://boundary.invalid/cached.png'],'777');
    };
    const msg=input(f,id);await p.maybeDescribeImages(msg,f.session,true);
    assert(!msg.text.includes(marker),'deleted report leaked back into user context');
    assert.match(msg.text,/失败|失效/);
  });
  await h.test('deleting owner/report while another current image awaits cannot revive cached quote',async()=>{
    const f=await h.fixture(),id=await h.deliver(f),p=f.pipeline as any;
    seedNormalCache(f,1);
    const owner=h.rows(f)[0].assistant_id,b=f.assets[1]!,fetchBefore=globalThis.fetch;
    let downloaded=0;
    p.fetchQuoted=async()=>quote('990001',['https://boundary.invalid/cached.png']);
    globalThis.fetch=async(url,init)=>{
      assert.equal(String(url),'https://boundary.invalid/current.png','no other transport allowed');
      assert(!init?.method||init.method==='GET');downloaded++;
      await Promise.resolve();
      f.db.prepare('DELETE FROM sticker_assets WHERE id=?').run(f.assets[0]!.id);
      f.db.prepare('DELETE FROM messages WHERE id=?').run(owner);
      return new Response(b.body,{headers:{'content-type':'image/png'}});
    };
    try {
      const msg=input(f,id,['https://boundary.invalid/current.png']);await p.maybeDescribeImages(msg,f.session,true);
      assert.equal(downloaded,1);assert(!msg.text.includes(f.assets[0]!.description));
      assert(msg.text.includes(b.description),'current user image was swallowed');assert.match(msg.text,/失效|失败/);
    }finally{globalThis.fetch=fetchBefore;}
  });
  await h.test('partial cached multimage quote does not swallow other same-message fallback URLs',async()=>{
    const f=await h.fixture(),id=await h.deliver(f),p=f.pipeline as any;
    f.db.prepare('UPDATE sticker_deliveries SET image_index=2,image_count=2 WHERE message_id=?').run(id);
    p.fetchQuoted=async()=>quote('990001',['https://boundary.invalid/ordinary.png','https://boundary.invalid/sticker.png'],undefined,false);
    const targets=await p.imagesFromQuoteChain(f.session,id);
    assert(targets.some((t:any)=>t.stickerCache?.contentHash===f.assets[0]!.id));
    assert(targets.some((t:any)=>t.url==='https://boundary.invalid/ordinary.png'),'uncached picture in exact quoted message was swallowed');
  });
  await h.test('explicit direct quote must not retain stale full WeakMap system facts after deletion',async()=>{
    const f=await h.fixture(),id=await h.deliver(f),p=f.pipeline as any;
    h.configure(f,{probability:0});const owner=h.rows(f)[0].assistant_id;
    p.prepareTextQuote=async()=>{};
    p.fetchQuoted=async(qid:string)=>{
      if(qid==='777'){f.db.prepare('DELETE FROM sticker_assets WHERE id=?').run(f.assets[0]!.id);f.db.prepare('DELETE FROM messages WHERE id=?').run(owner);return quote('990002',[]);}
      return quote('990001',['https://boundary.invalid/cached.png'],'777');
    };
    h.setProvider(body=>{assert(!h.systemText(body).includes(f.assets[0]!.description),'stale pre-await full description remained in system');return h.answer('暂时没有可用资料。');});
    await f.turn('你发的这张图是什么内容？',{replyTo:id});
  });
});

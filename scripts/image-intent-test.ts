// Offline image-intent contract: no real QQ, provider, config or production DB access.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { classifyImageRequest as classify } from '../src/modules/image-intent.ts';
import type { OneBotEvent, Session } from '../src/core/types.ts';

let tests = 0;
const test = async (name: string, run: () => unknown | Promise<unknown>) => { await run(); tests++; console.log('PASS ' + name); };
const existing = ['发个无语表情包给我', '发个表情包看看', '我让你发表情包没让你画', '来个表情包',
  '给我一个生气的表情包', '甩张无语表情包', '丢张表情包', '能给我发个表情包吗', '不要画，给我发个表情包','不要自己画表情包，发个无语表情包','不用你自己画，发个表情包','发个表情包让我看看功能'];
const notActions = ['不要发表情包', '别给别人发表情包', '没叫你自己画表情包', '别给我发表情包', '不要给我发个表情包', '不用再发表情包', '不发表情包',
  '我没让你发表情包', '我不是让你发表情包', '不要随便发表情包', '别主动发表情包', '为什么要发表情包', '发送表情包逻辑是什么', '讨论一下发送表情包的规则',
  '你能发表情包吗', '你可以发表情包吗', '你会不会发表情包', '你会画表情包吗', '你能画表情包吗',
  '怎么制作表情包', '为什么发表情包', '你为什么给我发表情包', '你发表情包吗', '你发表情包不', '“发个表情包”是什么意思', '例如发个表情包', '他说发个表情包', '如果发个表情包会怎样',
  '不要画表情包', '别给我制作表情包', '不需要画个表情包', '没让你画表情包'];
for (const text of existing) await test('图库请求：' + text, () => {
  const value = classify(text); assert.equal(value.existingSticker, true); assert.equal(value.requestExistingSticker, true);
  assert.equal(value.draw, false); assert.equal(value.recentSource, 'none');
});
for (const text of notActions) await test('否定/功能/讨论不授权动作：' + text, () => {
  const value = classify(text); assert.equal(value.existingSticker, false); assert.equal(value.draw, false);
  assert.equal(value.recentSource, 'none');
});
for (const text of ['画一个无语表情包', '帮我制作一张生气表情包', '给我生成一个表情包', '帮我画只猫', '画一张风景图']) {
  await test('明确制作：' + text, () => { const value = classify(text); assert(value.draw); assert(!value.existingSticker); assert.equal(value.recentSource, 'none'); });
}
for (const [text, source] of [['我刚发的图', 'sender'], ['看看我刚发的图', 'sender'],
  ['看看刚才那张图', 'session'], ['上一张图里是什么', 'session'], ['看看上一张', 'session'], ['这张图为什么这么糊', 'session'], ['你刚画的有点问题', 'self']] as const) {
  await test('明确回看范围：' + text, () => assert.equal(classify(text).recentSource, source));
}

const originalCwd = process.cwd(), originalFetch = globalThis.fetch;
process.chdir(mkdtempSync(join(tmpdir(), 'maid-image-intent-')));
const requests: string[] = [];
globalThis.fetch = async input => { requests.push(String(input)); throw Error('Unexpected network'); };
const db = new DatabaseSync(':memory:');
try {
  const { migrate } = await import('../src/core/db.ts'); migrate(db);
  const { DEFAULT_CONFIG } = await import('../src/core/config.ts');
  const { normalize } = await import('../src/onebot/normalize.ts');
  const { registerImage, recentImages, clearAllImageCaches } = await import('../src/modules/imagebook.ts');
  const { Pipeline } = await import('../src/modules/pipeline.ts');
  const config = structuredClone(DEFAULT_CONFIG);
config.bot.globalAutoReply = true;
  config.bot.selfIds = ['999999'];
  Object.assign(config.vision, {useSeparateApi: true, enabled:true,groupAutoDescribe:false,baseUrl:'https://vision.invalid/v1',model:'offline',apiKey:'offline',timeoutMs:1000});
  const quoted = new Map<string, any>();
  const client: any = {getMsg:async(id:string)=>quoted.get(id)??null};
  const pipeline = new Pipeline({config,db,client}); pipeline.setBotNames(['小助']);
  const session: Session = {key:'g:700321',type:'group',targetId:'700321',name:'offline',enabled:true,prompt:'',memoryShared:false,
    atProb:1,keywordProb:1,keywords:'',randomProb:0,proactiveEnabled:false,proactiveMinMinutes:1,proactiveMaxMinutes:2,proactiveMaxRounds:1,createdAt:0,updatedAt:0};
  let seq = 1, vision = 0;
  const url = (id:string) => 'https://image.invalid/' + id;
  const pixels = new Map<string, Buffer>();
  for (const [id,color] of [['A','#ff0000'],['B','#00ff00']]) {
    const canvas=createCanvas(32,32); const ctx=canvas.getContext('2d');ctx.fillStyle=color;ctx.fillRect(0,0,32,32);pixels.set(id,canvas.toBuffer('image/png'));
  }
  globalThis.fetch = async (input, init) => {
    const address=String(input); requests.push(address);
    const id = [...pixels.keys()].find(id=>address===url(id));
    if (id) return new Response(new Uint8Array(pixels.get(id)!),{headers:{'content-type':'image/png'}});
    assert.equal(address, 'https://vision.invalid/v1/chat/completions', 'must never call another endpoint');
    const body=JSON.parse(String(init?.body));
    const data=body.messages[0].content.find((part:any)=>part.type==='image_url').image_url.url;
    const bytes=Buffer.from(data.split(',')[1],'base64');
    const image=[...pixels].find(([,pixel])=>pixel.equals(bytes))?.[0];assert(image); vision++;
    return new Response(JSON.stringify({choices:[{message:{role:'assistant',content:'offline image '+image},finish_reason:'stop'}]}),{headers:{'content-type':'application/json'}});
  };
  const message = (text:string, images:string[]=[], reply='', sender='111111', group='700321') => normalize({
    post_type:'message',message_type:'group',self_id:999999,user_id:Number(sender),group_id:Number(group),message_id:seq++,time:Math.floor(Date.now()/1000),
    sender:{user_id:Number(sender),nickname:'看看刚才那张图'},
    message:[{type:'at',data:{qq:'999999'}},...(reply?[{type:'reply',data:{id:reply}}]:[]),
      {type:'text',data:{text}},...images.map(id=>({type:'image',data:{url:url(id)}}))],
  } as OneBotEvent, config.bot.selfIds)!;
  const describe = async (text:string, images:string[]=[], reply='', sender='111111') => {
    const msg=message(text,images,reply,sender); (pipeline as any).registerImages(msg);
    await (pipeline as any).maybeDescribeImages(msg,session); return msg;
  };
  const seed = (id:string, author='222222', group='g:700321',msgId='seed-'+id) => registerImage(db,{url:url(id),senderId:author,sessionKey:group,msgId});
  seed('B');
  for (const text of [...existing,...notActions,'图片','表情包','看看','看看聊天记录','看看人家','你刚发的消息是什么','你刚做的决定','再看一遍','画一个无语表情包','帮我制作一张表情包']) {
    await test('无当前/引用图不得误识或回溯：'+text,async()=>{
      const before=requests.length,v=vision;const result=await describe(text);
      assert.equal(requests.length,before,'zero image downloads / vision network calls');assert.equal(vision,v);
      assert.equal(result.text,message(text).text,'no false image prompt');
    });
  }
  await test('严格recent作者不匹配，绝不取同群他人图',()=>{
    assert.equal(recentImages(db,{sessionKey:session.key,senderId:'111111',strict:true,limit:1}).length,0);
    assert.equal(recentImages(db,{sessionKey:session.key,strict:true,limit:1}).length,0);
  });
  await test('我刚发的图无本人匹配不取别人',async()=>{
    const before=requests.length;const result=await describe('看看我刚发的图');
    assert.equal(requests.length,before);assert(result.text.includes('你本人'));assert(!result.text.includes('offline image'));
  });
  await test('你刚画的不能借群友图',async()=>{
    const before=requests.length;const result=await describe('你刚画的有点问题');
    assert.equal(requests.length,before);assert(result.text.includes('精确定位'));assert(!result.text.includes('offline image'));
  });
  await test('明确刚才那张图允许同群最近图',async()=>{
    const result=await describe('看看刚才那张图');assert(result.text.includes('offline image B'));
  });
  await test('有本人匹配仅取本人，不取更新的别人图',async()=>{
    clearAllImageCaches(db);seed('A','111111');seed('B','222222');
    const result=await describe('我刚发的图');assert(result.text.includes('offline image A'));assert(!result.text.includes('offline image B'));
  });
  await test('仅他群图片即使同作者也不得回溯',async()=>{
    clearAllImageCaches(db);seed('A','111111','g:654321');
    for (const text of ['我刚发的图','看看刚才那张图']) {
      const before=requests.length;const result=await describe(text);assert.equal(requests.length,before);assert(!result.text.includes('offline image'));
    }
  });
  await test('实际附图不因发图/画图文本跳过，保留识图',async()=>{
    clearAllImageCaches(db);
    for(const text of ['发个表情包看看','画一个无语表情包','我让你发表情包没让你画']) {
      const result=await describe(text,['A']);assert(result.text.includes('offline image A'));
    }
  });
  await test('精确引用链照常识图，发送请求不能跳过实际引用',async()=>{
    clearAllImageCaches(db);
    quoted.set('quote-parent',{group_id:700321,sender:{user_id:999999},message:[{type:'reply',data:{id:'quote-child'}},{type:'text',data:{text:'原回复'}}]});
    quoted.set('quote-child',{group_id:700321,sender:{user_id:222222},message:[{type:'image',data:{url:url('B')}}]});
    const result=await describe('发个表情包看看',[],'quote-parent');assert(result.text.includes('offline image B'));
  });
  await test('明确force再看当前/引用图绕缓存，不凭单独再看回溯',async()=>{
    const before=vision;await describe('再看一遍',[],'quote-child');assert.equal(vision,before+1);
    const current=vision;await describe('再看一遍',['A']);assert.equal(vision,current+1);
    const calls=requests.length;await describe('再看一遍');assert.equal(requests.length,calls);
  });
  await test('已知纯文字引用不被发送请求误报图片失败',async()=>{
    quoted.set('text-only',{group_id:700321,sender:{user_id:222222},message:[{type:'text',data:{text:'看看刚才那张图'}}]});
    const before=requests.length;const result=await describe('发个表情包看看',[],'text-only');
    assert.equal(requests.length,before);assert(!result.text.includes('没有取得可用图片'));
  });
  await test('展开的昵称/引用关键词不成为图片意图',async()=>{
    const msg=message('看看聊天记录');msg.text='[用户:看看刚才那张图] 看看聊天记录\n[引用:看看我刚发的图]';
    const before=requests.length;await (pipeline as any).maybeDescribeImages(msg,session);assert.equal(requests.length,before);
  });
  console.log(`\nimage intent: ${tests}/${tests}; all fetch calls intercepted, zero real network`);
} finally { globalThis.fetch=originalFetch;db.close();process.chdir(originalCwd); }

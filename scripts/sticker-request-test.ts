// Isolated regression for explicit library requests. No real network/model/QQ/production files.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createCanvas } from '@napi-rs/canvas';
import type { Config, NormalizedMessage, Segment } from '../src/core/types.ts';
import type { VisionMediaStore } from '../src/core/vision-media.ts';

const previousCwd = process.cwd(), directory = realpathSync(mkdtempSync(join(tmpdir(), 'sticker-request-test-')));
process.chdir(directory); // Dynamic runtime imports below capture only this temporary cache root.
const savedFetch = globalThis.fetch, databases: DatabaseSync[] = [];
let calls = 0, unexpected = 0, passed = 0;
let provider: (body: any) => string = () => { throw new Error('Synthetic provider not configured'); };
globalThis.fetch = async (input, init) => {
  if (String(input) !== 'https://sticker-request.invalid/v1/chat/completions' || init?.method !== 'POST') {
    unexpected++; throw new Error('Unexpected network denied');
  }
  calls++;
  const body=JSON.parse(String(init.body));
  const lastUser=body.messages.findLastIndex((m:any)=>m.role==='user');
  const searched=body.messages.slice(lastUser+1).some((m:any)=>m.role==='tool'&&String(m.content).includes('\"cards\"'));
  const canSearch=body.tools?.some((t:any)=>t.function?.name==='search_stickers');
  const message:any=canSearch&&!searched ? {role:'assistant',content:null,tool_calls:[{id:'explicit-search',type:'function',function:{name:'search_stickers',arguments:JSON.stringify({query:'无语',emotions:['无语']})}}]} : {role:'assistant',content:provider(body)};
  return new Response(JSON.stringify({ choices: [{ message, finish_reason: message.tool_calls?'tool_calls':'stop' }],
    usage: { prompt_tokens: 40000, completion_tokens: 20 } }), { headers: { 'content-type': 'application/json' } });
};
try {
  const { migrate } = await import('../src/core/db.ts');
  const { DEFAULT_CONFIG } = await import('../src/core/config.ts');
  const { setLevel } = await import('../src/core/logger.ts'); setLevel('error');
  const { configureGalleryMedia, prepareGalleryMedia } = await import('../src/core/gallery-media.ts');
  const { initStickers, syncStickerDescription, getStickerConfig, setStickerConfig, addStickerEmotion,
    updateStickerAssets } = await import('../src/modules/stickers.ts');
  const { initStickerUses, offerStickers, reserveStickers, settleStickers, validReservedStickers } = await import('../src/modules/sticker-send.ts');
  const { classifyImageRequest } = await import('../src/modules/image-intent.ts');
  const { Pipeline } = await import('../src/modules/pipeline.ts');
  const { ensureSession } = await import('../src/modules/session.ts');
  const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  function store(): VisionMediaStore {
    const values = new Map<string, Buffer>();
    return { save: (id: string, bytes: Buffer) => { values.set(id, Buffer.from(bytes)); return true; },
      read: (id: string) => { const body = values.get(id); return body ? { body: Buffer.from(body), mime: 'image/png' } : null; } } as VisionMediaStore;
  }
  async function fixture(labels: string[][] = [['无语'], ['开心'], ['无语', '调侃']]) {
    const db = new DatabaseSync(':memory:'); databases.push(db); migrate(db); initStickers(db); initStickerUses(db);
    configureGalleryMedia(db, { originalStore: store(), thumbnailStore: store(), localLoader: null });
    const images: Array<{ id: string; body: Buffer; labels: string[] }> = [];
    for (const [index, emotions] of labels.entries()) {
      const canvas = createCanvas(16, 12), ctx = canvas.getContext('2d');
      ctx.fillStyle = `rgb(${(index * 31 + 7) % 256},${(index * 47 + 19) % 256},${(index * 11 + 3) % 256})`; ctx.fillRect(0, 0, 16, 12);
      const body = canvas.toBuffer('image/png'), id = hash(body);
      assert(await prepareGalleryMedia(db, id, body));
      syncStickerDescription(db, id, `简述：测试猫${index}\n分类：表情包\n情绪标签：${emotions.join('、')}\n大概内容：本地已有图片。`);
      images.push({ id, body, labels: emotions });
    }
    setStickerConfig(db, { ...getStickerConfig(db), probability: 0, cooldownSeconds: 0, hourlyLimit: 0, repeatSeconds: 0, maxPerReply: 1 });
    return { db, images };
  }
  const usage = (db: DatabaseSync) => db.prepare('SELECT * FROM sticker_uses ORDER BY rowid').all() as Array<{ status: string; asset_id: string; message_id: string }>;
  const selection = (db: DatabaseSync, text: string, random = () => 0.99999, now = Date.now()) => offerStickers(db, 'g:980001', false, random, now, text);
  const imageSegments = (packets: Segment[][]) => packets.flat().filter(segment => segment.type === 'image');
  const visible = (packets: Segment[][]) => packets.flat().filter(segment => segment.type === 'text').map(segment => String(segment.data.text)).join('\n');
  async function test(name: string, fn: () => unknown | Promise<unknown>) { await fn(); passed++; console.log(`PASS ${name}`); }

  await test('exact three reported requests are existing-library intent; draw authorization stays separate', () => {
    for (const text of ['发个无语表情包给我', '发个表情包看看', '我让你发表情包没让你画']) {
      assert.equal(classifyImageRequest(text).existingSticker, true, text);
      assert.equal(classifyImageRequest(text).draw, false, text);
      assert.equal(classifyImageRequest(text).analysis, false, text);
    }
    const draw = classifyImageRequest('画个无语表情包'); assert.equal(draw.draw, true); assert.equal(draw.existingSticker, false);
  });
  await test('explicit requests bypass probability zero and failed 30-percent lottery, ordinary auto does not', async () => {
    const f = await fixture();
    for (const probability of [0, 30]) {
      setStickerConfig(f.db, { ...getStickerConfig(f.db), probability });
      for (const text of ['发个无语表情包给我', '发个表情包看看', '我让你发表情包没让你画']) {
        const offer = selection(f.db, text); assert.equal(offer.explicit, true); assert(offer.ids.size > 0, text);
        assert.match(offer.prompt, /已有|现成/); assert.match(offer.prompt, /不要画|不擅自创作|不得.*draw/);
      }
      assert.equal(selection(f.db, '今天开心').ids.size, 0);
      assert.equal(selection(f.db, '画个无语表情包').explicit, false);
      assert.equal(selection(f.db, '画个无语表情包').ids.size, 0);
    }
  });
  await test('registered emotion filters before >24-candidate random shortlist; custom labels and global sources work', async () => {
    const labels = Array.from({ length: 35 }, (_, index) => index === 31 ? ['无语'] : ['开心']);
    const f = await fixture(labels), target = f.images[31]!;
    const offer = selection(f.db, '发个无语表情包给我', () => 0);
    assert.deepEqual([...offer.ids], [target.id]);
    assert.equal(offerStickers(f.db, 'p:999999', false, () => 0.999, Date.now(), '发个无语表情包').ids.has(target.id), true);
    addStickerEmotion(f.db, '盯着你');
    updateStickerAssets(f.db, { ids: [target.id], emotions: ['盯着你'] }, [{ hash: target.id, description: '简述：猫盯着你', fileName: '' }]);
    const custom = selection(f.db, '给我一个盯着你表情包'); assert.deepEqual([...custom.ids], [target.id]);
    assert.match(custom.prompt, /盯着你/); assert.equal(selection(f.db, '发个无语表情包').ids.size, 0);
  });
  await test('emotion alternatives, negative exclusion and longest custom label avoid accidental intersections', async () => {
    const f=await fixture([['无语'],['难过'],['无语','开心'],['思考中']]);
    const either=selection(f.db,'发个无语或者难过的表情包');assert.equal(either.ids.size,3);
    const negative=selection(f.db,'不要开心的，发个无语表情包');assert.deepEqual([...negative.ids],[f.images[0]!.id]);
    addStickerEmotion(f.db,'思考');addStickerEmotion(f.db,'思考中');
    updateStickerAssets(f.db,{ids:[f.images[3]!.id],emotions:['思考中']},[{hash:f.images[3]!.id,description:'思考中',fileName:''}]);
    assert.deepEqual([...selection(f.db,'发个思考中的表情包').ids],[f.images[3]!.id]);
  });
  await test('missing requested emotion has explicit honest reason and cannot substitute unrelated image or drawing', async () => {
    const f = await fixture([['开心']]), offer = selection(f.db, '发个无语表情包给我');
    assert.equal(offer.explicit, true); assert.equal(offer.ids.size, 0); assert(offer.unavailableReason);
    assert.match(offer.prompt, /没有|暂无|不符合|符合/); assert.match(offer.prompt, /不擅自改画|不得输出draw/);
    const empty = await fixture([]), absent = selection(empty.db, '发个表情包看看'); assert(absent.unavailableReason); assert.equal(absent.ids.size, 0);
  });
  await test('explicit requests still honor master switch, ordinary mode and zero maxPerReply', async () => {
    for (const patch of [{ enabled: false }, { ordinaryEnabled: false }, { maxPerReply: 0 }]) {
      const f = await fixture(); setStickerConfig(f.db, { ...getStickerConfig(f.db), ...patch });
      const offer = selection(f.db, '发个无语表情包'); assert.equal(offer.explicit, true); assert.equal(offer.ids.size, 0); assert(offer.unavailableReason);
    }
  });
  await test('explicit probability-zero reservations honor configured cooldown, hourly limit and same-hash repeat interval', async () => {
    const f = await fixture(), id = f.images[0]!.id;
    const offer = selection(f.db, '发个无语表情包');
    const reserved = await reserveStickers(f.db, 'g:980001', offer, [id], () => true); assert.equal(reserved.length, 1);
    assert(validReservedStickers(f.db, reserved, offer, 'g:980001')); settleStickers(f.db, reserved, 'sent', '21');
    const now = Date.now();
    setStickerConfig(f.db, { ...getStickerConfig(f.db), cooldownSeconds: 1000 });
    assert.equal(selection(f.db, '发个无语表情包', undefined, now).ids.size, 0);
    setStickerConfig(f.db, { ...getStickerConfig(f.db), cooldownSeconds: 0, hourlyLimit: 1 });
    assert.equal(selection(f.db, '发个无语表情包', undefined, now).ids.size, 0);
    setStickerConfig(f.db, { ...getStickerConfig(f.db), hourlyLimit: 0, repeatSeconds: 1000 });
    const repeat = selection(f.db, '发个无语表情包', undefined, now); assert(!repeat.ids.has(id)); assert(repeat.ids.has(f.images[2]!.id));
    setStickerConfig(f.db, { ...getStickerConfig(f.db), repeatSeconds: 0 }); assert(selection(f.db, '发个无语表情包', undefined, now).ids.has(id));
  });

  async function pipelineFixture(text: string, labels?: string[][]) {
    const f = await fixture(labels), config: Config = structuredClone(DEFAULT_CONFIG);
    config.bot.autoFavor = false; config.bot.cooldownMs = 0; config.bot.triggerCooldownMs = 0; config.bot.dedupeWindowMs = 0;
    config.bot.sendIntervalMs = 0; config.bot.splitReply = false; config.bot.selfIds = ['990001'];
    config.vision.enabled = false; config.render.enabled = true; config.render.mermaid = false;
    config.llm = { ...config.llm, mock: false, baseUrl: 'https://sticker-request.invalid/v1', apiKey: 'synthetic-key', model: 'synthetic', fallback: { baseUrl: '', apiKey: '', model: '' } };
    const packets: Segment[][] = [], destination: string[] = [];
    const send = async (target: string, segments: Segment[]) => { destination.push(target); packets.push(segments); return String(100 + packets.length); };
    const client = { getGroupInfo: async () => ({ group_name: '隔离测试群' }), getGroupMemberInfo: async () => ({ role: 'member', nickname: '测试群友' }),
      getGroupMemberList: async () => [], getMsg: async () => null, getStatus: () => ({ selfId: '990001' }), sendGroupMsg: send, sendPrivateMsg: send };
    const pipeline = new Pipeline({ db: f.db, config, client: client as any }); pipeline.setBotNames(['测试柚子']);
    const session = ensureSession(f.db, 'g:980001', 'group', '980001', '隔离测试群', config.defaults);
    const msg: NormalizedMessage = { sessionKey: session.key, type: 'group', targetId: '980001', sessionName: session.name, senderId: '990002', senderName: '隔离群友',
      senderRole: 'member', senderTitle: '', messageId: '42', text, images: [], imageFiles: [], atSelf: true, atOthers: [], replyTo: null, quotedText: null, raw: {}, time: 0 };
    return { ...f, pipeline, config, packets, destination, session, msg, respond: () => (pipeline as any).respond({ session, msg }) as Promise<void> };
  }
  const drawCode = '```draw\n@200x200 #FFFFFF\nC 100,100 60 F #FF0000\n```';
  const renderFiles = () => { try { return readdirSync(join(directory, 'cache')).filter(name => /^draw-|^svg-|^table-/.test(name)); } catch { return []; } };
  await test('real pipeline same original request uses two model calls, zero vision, exact library bytes, concrete receipt and no generated proof', async () => {
    const f = await pipelineFixture('发个无语表情包给我'), id = f.images[0]!.id, before = calls;
    provider = body => { assert.match(body.messages[0].content, /用户明确索要现成表情包时，按指定的角色、情绪和排除条件找/); assert(body.messages.some((m:any)=>m.role==='tool'&&m.content.includes(id))); return `给你这张。[meme=${id}]`; };
    await f.respond(); assert.equal(calls - before, 2); assert.equal(imageSegments(f.packets).length, 1);
    const file = String(imageSegments(f.packets)[0]!.data.file); assert(file.startsWith('base64://')); assert.deepEqual(Buffer.from(file.slice(9), 'base64'), f.images[0]!.body);
    assert.deepEqual(usage(f.db).map(row => [row.asset_id, row.status, row.message_id]), [[id, 'sent', '101']]);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM generated_image_deliveries').get()!.n, 0); assert.doesNotMatch(visible(f.packets), /meme=|```/);
  });
  await test('explicit requests block mistaken render code and made-up drawing claims, without rendering or selecting arbitrary fallback', async () => {
    for (const answer of [`给你画好啦！\n${drawCode}`, '给你\n``` draw\nBG #fff\nR 1,2 3,4 F #000\n```', '给你\n~~~draw\nBG #fff\nR 1,2 3,4 F #000', `我画好了这张。\n<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><circle cx="100" cy="100" r="60"/></svg>`, '[pic=https://evil.invalid/pretend.png]']) {
      const f = await pipelineFixture('发个表情包看看'), files = renderFiles(), before = calls;
      provider = () => answer; await f.respond(); assert.equal(calls - before, 3, 'one bounded correction after a searched candidate was not selected'); assert.equal(imageSegments(f.packets).length, 0);
      assert.deepEqual(renderFiles(), files); assert.equal(usage(f.db).length, 0); assert.doesNotMatch(visible(f.packets), /画好|画好了|```|<svg|C 100|evil\.invalid/);
      assert.match(visible(f.packets), /这张我没挑出来|再点我一次/);
    }
  });
  await test('explicit mistaken drawing plus valid meme ID sends only that existing image with no drawing claim or source code', async () => {
    const f = await pipelineFixture('我让你发表情包没让你画'), id = f.images[0]!.id, files = renderFiles();
    provider = () => `已经给你画好啦！\n${drawCode}\n[meme=${id}]`; await f.respond();
    assert.equal(imageSegments(f.packets).length, 1); assert.deepEqual(Buffer.from(String(imageSegments(f.packets)[0]!.data.file).slice(9), 'base64'), f.images[0]!.body);
    assert.deepEqual(renderFiles(), files); assert.doesNotMatch(visible(f.packets), /画好|```|C 100/);
  });
  await test('explicit request without selected ID does not manufacture or randomly choose a substitute image or claim delivery', async () => {
    const f = await pipelineFixture('发个无语表情包给我'); provider = () => '给你了，表情包已经发好啦。'; await f.respond();
    assert.equal(imageSegments(f.packets).length, 0); assert.equal(usage(f.db).length, 0); assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM generated_image_deliveries').get()!.n, 0);
    assert.match(visible(f.packets), /给你了/, 'no image is sent, and her own sentence is passed through unchanged');
  });
  await test('hot library move after model preparation prevents attachments and replaces model delivery claims honestly', async () => {
    const f = await pipelineFixture('发个无语表情包给我'), id = f.images[0]!.id;
    provider = () => { updateStickerAssets(f.db, { ids: [id], category: 'user' }, [{ hash: id, description: '简述：猫', fileName: '' }]); return `给你了[meme=${id}]`; };
    await f.respond(); assert.equal(imageSegments(f.packets).length, 0); assert.equal(usage(f.db).length, 0);
    assert.match(visible(f.packets), /给你了|这张|找不到|换一张/, 'her own sentence is delivered as-is when the attachment is cancelled');
    const history=f.db.prepare("SELECT content FROM messages WHERE role='assistant' ORDER BY id DESC LIMIT 1").get()!;
    assert.equal(history.content,visible(f.packets));
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM assistant_protocols').get()!.n,0);
  });
  await test('final hot gate cancellation sends honest text and stores exactly that delivered text', async () => {
    const f=await pipelineFixture('发个无语表情包给我'),id=f.images[0]!.id;
    provider=()=>`给你这张[meme=${id}]`;
    const prepare=(f.pipeline as any).stickerPrompt.bind(f.pipeline);
    (f.pipeline as any).stickerPrompt=(ctx:any,proactive:boolean)=>{
      const result=prepare(ctx,proactive), search=ctx.stickerSearch;
      if(search)ctx.stickerSearch=async(args:any)=>{
        const response=await search(args),offers=(f.pipeline as any).stickerOffers,original=offers.get(ctx);
        offers.set(ctx,new Proxy(original,{get(target,key,receiver){
          if(key==='explicit'&&f.db.prepare("SELECT COUNT(*) AS n FROM sticker_uses WHERE status='reserved'").get()!.n){
            updateStickerAssets(f.db,{ids:[id],category:'user'},[{hash:id,description:'猫',fileName:''}]);
          }
          return Reflect.get(target,key,receiver);
        }}));return response;
      };
      return result;
    };
    await f.respond();assert.equal(imageSegments(f.packets).length,0);assert.match(visible(f.packets),/给你这张|找不到|换一张/);
    assert.equal(f.db.prepare("SELECT content FROM messages WHERE role='assistant' ORDER BY id DESC LIMIT 1").get()!.content,visible(f.packets));
    assert.equal(usage(f.db)[0]!.status,'failed');
  });
  await test('model skip remains skip, global hot shutdown stops both text and library image', async () => {
    const skip = await pipelineFixture('发个表情包看看'); provider = () => `[跳过][meme=${skip.images[0]!.id}]`; await skip.respond(); assert.equal(skip.packets.length, 0); assert.equal(usage(skip.db).length, 0);
    const stopped = await pipelineFixture('发个无语表情包给我'); provider = () => { stopped.config.bot.globalAutoReply = false; return `给你[meme=${stopped.images[0]!.id}]`; };
    await stopped.respond(); assert.equal(stopped.packets.length, 0); assert.equal(usage(stopped.db).length, 0);
  });
  await test('explicit mode closed informs model and refuses even a forged output candidate', async () => {
    const f = await pipelineFixture('发个无语表情包给我'); setStickerConfig(f.db, { ...getStickerConfig(f.db), enabled: false });
    provider = body => { assert.match(body.messages[0].content, /已关闭/); return `给你画好了\n${drawCode}\n[meme=${f.images[0]!.id}]`; }; await f.respond();
    assert.equal(imageSegments(f.packets).length, 0); assert.equal(usage(f.db).length, 0); assert.match(visible(f.packets), /我现在不发图了，换个话题吧。|关闭/); assert.doesNotMatch(visible(f.packets), /画好|```/);
  });
  await test('real drawing authorization still renders locally and saves generated proof instead of library use', async () => {
    const f = await pipelineFixture('画个无语表情包'), before = calls; provider = body => { assert.doesNotMatch(body.messages[0].content, /明确索要已有表情包|本轮请求：发送已有表情包/); return `这张给你。\n${drawCode}`; };
    await f.respond(); assert.equal(calls - before, 1); assert.equal(imageSegments(f.packets).length, 1);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM generated_image_deliveries').get()!.n, 1); assert.equal(usage(f.db).length, 0); assert(renderFiles().length > 0);
  });
  assert.equal(unexpected, 0); console.log(`sticker explicit-request tests ${passed}/${passed}; real API/model/QQ/production writes=0`);
} finally {
  globalThis.fetch = savedFetch;
  for (const db of databases.reverse()) db.close();
  process.chdir(previousCwd);
  // Keep the unique temporary directory as local diagnostic evidence; never delete computed paths.
}

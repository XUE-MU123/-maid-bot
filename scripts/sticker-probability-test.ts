// Deterministic complete-pipeline probability contracts, never production traffic.
// Reuses the mode suite's temporary cwd, :memory: SQLite, memory media and mock fetch.
import assert from 'node:assert/strict';
import { withStickerPipelineFixture, type StickerPipelineFixture } from './sticker-mode-pipeline-test.ts';

await withStickerPipelineFixture(async h=>{
  const {fixture,configure,answer,images,prose,rows,systemText,assertDirect,test}=h;
  const ordinary='今天好累，想休息';
  const falseId='f'.repeat(64);
  const won=(body:any)=>/^正常回复时，从下方候选中选 1(?: 至 \d+)? 张贴合语境的表情包。/m.test(systemText(body));
  async function turn(f:StickerPipelineFixture,proactive=false) {
    if(proactive)await f.pipeline.proactive(f.session.key,()=>true);else await f.turn(ordinary);
  }
  async function randomSequence<T>(sequence:number[],run:()=>Promise<T>):Promise<T> {
    const original=Math.random;let draws=0;
    Math.random=()=>{assert(draws<sequence.length,'unexpected extra random draw');return sequence[draws++]!;};
    try {const result=await run();assert.equal(draws,sequence.length,'one admission draw per eligible turn, no fallback lottery');return result;}
    finally {Math.random=original;}
  }
  const noImage=(f:StickerPipelineFixture)=>{assert.equal(images(f).length,0);assert.equal(rows(f).length,0);};
  const oneImage=(f:StickerPipelineFixture)=>{assert.equal(images(f).length,1);assert.equal(rows(f).length,1);assert(rows(f)[0].assistant_id);};

  for(const proactive of [false,true])await test(`50% fixed draws: 20 ${proactive?'proactive':'ordinary'} complete turns produce exactly 10 won and 10 image packets`,async()=>{
    const f=await fixture(),before=h.calls();
    configure(f,{probability:50,repeatSeconds:0,hourlyLimit:0,cooldownSeconds:0,maxPerReply:3});
    const sequence=[0,.99,.49,.5,.1,.8,.9,.2,.7,.3,.4,.6,.51,.48,.05,.95,.75,.25,.01,.999];
    let offered=0,round=0;
    h.setProvider(body=>{
      assertDirect(body);assert.equal(won(body),sequence[round]!<.5);
      if(won(body)) {
        offered++;
        const prompt=systemText(body).split('【表情包：全库直接选择】')[1]!.split('以下是候选图片资料')[0]!;
        assert.match(prompt,/该跳过时，只输出\[跳过\]，不选图。/);
        assert.match(prompt,/从下方候选中选 1 至 3 张/);
        assert.match(prompt,/在回复末尾追加\[meme=完整ID\].*多张分别追加。.*不要只写编号/);
        assert.doesNotMatch(prompt,/不再决定发不发|再次抽签|无需等用户索要|\[meme=none\]/);
      }
      round++;return answer('辛苦啦，先好好休息。'); // Every won turn deliberately omits the marker.
    });
    await randomSequence(sequence,async()=>{
      for(let i=0;i<20;i++) {
        const beforeImages=images(f).length;
        await turn(f,proactive);
        // 命中概率只代表"允许带图"；她没给 ID 就不发图，绝不本地替她补一张。
        assert.equal(images(f).length-beforeImages,0,`turn ${i+1}`);
      }
    });
    assert.equal(offered,10);assert.equal(images(f).length,0);assert.equal(rows(f).length,0);
    assert.equal(h.calls()-before,20);assert.equal(f.packets.length,20);
    assert.equal(f.packets.filter((p:any[])=>p.some(s=>s.type==='image')).length,0);
  });

  for(const proactive of [false,true])for(const [name,text] of [
    ['missing','辛苦啦。'],['forged','辛苦啦。[meme='+falseId+']'],['none','辛苦啦。[meme=none]'],
    ['bare none','[meme=none]'],['bare forged','[meme='+falseId+']'],
  ])await test(`100% ${proactive?'proactive':'ordinary'} ${name}: no image, one provider call, her own words kept`,async()=>{
    const f=await fixture(),before=h.calls();
    h.setProvider(body=>{assertDirect(body);assert(won(body));return answer(text!);});
    await randomSequence([.999],()=>turn(f,proactive));
    assert.equal(h.calls()-before,1);noImage(f);
    assert.doesNotMatch(prose(f),/\[meme|f{64}/);

  });

  for(const proactive of [false,true])for(const probability of [0,50])await test(`${probability}% ${proactive?'proactive':'ordinary'} losing turn cannot send guessed valid library ID`,async()=>{
    const f=await fixture(),before=h.calls();configure(f,{probability});
    h.setProvider(body=>{assertDirect(body);assert(!won(body));assert(!systemText(body).includes(f.assets[0].id));return answer('好好休息。[meme='+f.assets[0].id+']');});
    await randomSequence(probability?[.99]:[],()=>turn(f,proactive));
    assert.equal(h.calls()-before,1);noImage(f);assert.doesNotMatch(prose(f),/\[meme/);
  });

  for(const text of ['[meme=none]','[meme='+falseId+']','这次没有合适的图。[meme=none]'])await test('explicit request preserves no-force behavior: '+text.slice(0,24),async()=>{
    const f=await fixture(),before=h.calls();configure(f,{probability:0});
    h.setProvider(body=>{assertDirect(body);assert(!won(body));return answer(text);});
    await randomSequence([],()=>f.turn('发个无语的表情包'));assert.equal(h.calls()-before,1);noImage(f);
  });

  for(const text of ['[跳过]',''])await test('automatic '+(text?'skip':'empty')+' does not manufacture fallback or receipt',async()=>{
    const f=await fixture(),before=h.calls();h.setProvider(()=>answer(text));
    await turn(f);assert.equal(h.calls()-before,1);noImage(f);if(text)assert.equal(f.packets.length,0);
  });
  await test('forged search tool rejects entire automatic turn, no fallback or sibling side effects',async()=>{
    const f=await fixture(),before=h.calls();h.setProvider(()=>({...h.search(),tool_calls:[...h.search().tool_calls,{id:'bad-clear',type:'function',function:{name:'clear_memory',arguments:'{}'}}]}));
    const anchor=await f.turn(ordinary);assert.equal(h.calls()-before,1);noImage(f);
    assert(f.db.prepare('SELECT id FROM messages WHERE id=?').get(anchor.incomingId));
  });

  for(const kind of ['disabled','ordinary','probability','max','cooldown','hourly','repeat','clear','global','session','guard'] as const)await test('won local fallback respects hot '+kind+' cancellation',async()=>{
    const f=await fixture(),before=h.calls();let guard=true;
    h.setProvider(body=>{
      assert(won(body));
      if(kind==='disabled')configure(f,{enabled:false});
      if(kind==='ordinary')configure(f,{ordinaryEnabled:false});
      if(kind==='probability')configure(f,{probability:0});
      if(kind==='max')configure(f,{maxPerReply:0});
      if(kind==='cooldown'||kind==='hourly'||kind==='repeat') {
        configure(f,kind==='cooldown'?{cooldownSeconds:3600}:kind==='hourly'?{hourlyLimit:1}:{repeatSeconds:3600});
        // Simulate a competing, acknowledged send only in the isolated memory DB.
        for(const asset of f.assets)f.db.prepare("INSERT INTO sticker_uses(id,session_key,asset_id,status,created_at,updated_at) VALUES(?,?,?,'sent',?,?)").run('competing:'+asset.id,f.session.key,asset.id,Date.now(),Date.now());
      }
      if(kind==='clear')h.clearMemory(f.db,f.session.key);
      if(kind==='global')f.config.bot.globalAutoReply=false;
      if(kind==='session')f.db.prepare('UPDATE sessions SET enabled=0 WHERE key=?').run(f.session.key);
      if(kind==='guard')guard=false;
      return answer('辛苦啦。');
    });
    if(kind==='guard')await f.pipeline.proactive(f.session.key,()=>guard);else await turn(f);
    assert.equal(h.calls()-before,1);noImage(f);
    assert.doesNotMatch(prose(f),/给你这张|已经发好|发好了/);
  });

  for(const proactive of [false,true])await test('bare legal automatic ID gets real image and default prose '+proactive,async()=>{
    const f=await fixture(),before=h.calls();h.setProvider(()=>answer('[meme='+f.assets[0].id+']'));
    await turn(f,proactive);assert.equal(h.calls()-before,1);oneImage(f);assert(prose(f).length>0);assert.doesNotMatch(prose(f),/\[meme/);
  });
  await test('unreadable local original cancels fallback without here-is-image claim',async()=>{
    const f=await fixture(),before=h.calls();
    h.setProvider(()=>{f.originalStore.read=()=>null;return answer('[meme=none]');});
    await turn(f);assert.equal(h.calls()-before,1);noImage(f);assert.doesNotMatch(prose(f),/给你这张|已经发好|发好了/);
  });
  for(const claim of ['图里是一只黄色大鸭子。','这张是红色小狗。','我已经画好了紫色机器人。','给你一只红猫。','我画了一只红猫。','送你红色小猫。'])await test('declined with invented picture claim sends no image and keeps her words: '+claim,async()=>{
    const f=await fixture(),before=h.calls();h.setProvider(()=>answer(claim+'[meme=none]'));
    await turn(f);assert.equal(h.calls()-before,1);noImage(f);
    assert(prose(f).includes(claim.trim()),'her own sentence is delivered unchanged when nothing is sent');
    assert.equal(rows(f).length,0);
  });

  await test('confirmed delivery persists true receipt and cached detail',async()=>{
    const f=await fixture(),before=h.calls();
    const picked=f.assets[1]!.id;
    h.setProvider(()=>answer('辛苦啦。[meme='+picked+']'));
    const anchor=await f.turn(ordinary);oneImage(f);assert.equal(h.calls()-before,1);
    assert.doesNotMatch(prose(f),/\[meme/);
    const receipt=rows(f)[0],asset=f.assets.find((a:any)=>a.id===receipt.asset_id);assert(asset);
    assert.equal(receipt.message_id,'901');assert.equal(receipt.image_index,1);
    assert.deepEqual(Buffer.from(String(images(f)[0]!.data.file).slice(9),'base64'),asset.body);
    const use=f.db.prepare("SELECT * FROM sticker_uses WHERE status='sent'").get();assert(use);assert.equal(use.message_id,receipt.message_id);
    assert.equal(h.previousStickerDeliveryAssistant(f.db,f.session.key,anchor.incomingId),undefined);
    configure(f,{probability:0});
    h.setProvider(body=>{assert.match(systemText(body),/已交付表情包按需缓存资料/);assert(systemText(body).includes('小猫戴着红色围巾'));return answer('是戴红围巾的蓝色小猫。');});
    const next=await f.turn('你刚发的图是什么内容？');assert.equal(h.calls()-before,2);
    assert.equal(h.previousStickerDeliveryAssistant(f.db,f.session.key,next.incomingId),receipt.assistant_id);
    assert(h.stickerCachedContext(f.db,f.session.key,{messageId:'901'}).includes('小猫戴着红色围巾'));
    assert.equal(rows(f).length,1);assert.equal(images(f).length,1);
  });
  for(const failure of ['failed','uncertain'] as const)await test('fallback '+failure+' transport never creates proven delivery/cache',async()=>{
    const f=await fixture(),before=h.calls();f.fail(failure);h.setProvider(()=>answer('辛苦啦。'));
    await turn(f);assert.equal(h.calls()-before,1);noImage(f);
    assert.equal(h.stickerCachedContext(f.db,f.session.key,{messageId:'901'}),'');
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM sticker_uses WHERE status='sent'").get()!.n,0);
  });
  await test('reminder planning tool round never gains fallback on final natural prose',async()=>{
    const f=await fixture(),before=h.calls();let round=0;
    h.setProvider(()=>++round===1?{role:'assistant',content:null,tool_calls:[{id:'offline-plan',type:'function',function:{name:'create_reminder',arguments:JSON.stringify({content:'休息',kind:'once'})}}]}:answer('本次提醒没有保存。'));
    await turn(f);assert.equal(h.calls()-before,2);noImage(f);
  });
  await test('summary dedicated delivery never gains required automatic fallback',async()=>{
    const f=await fixture(),before=h.calls();let round=0;
    f.config.bot.masterIds=['990002'];f.config.bot.masterRoles={primaryId:'990002',secondaryId:'',dualEnabled:false};
    h.setProvider(body=>{
      if(++round===1){assert(won(body));return {role:'assistant',content:null,tool_calls:[{id:'offline-summary',type:'function',function:{name:'summarize_group_chat',arguments:JSON.stringify({count:10,output:'text'})}}]};}
      assert(!won(body));return answer('合成总结：今天大家想休息。');
    });
    await f.turn('总结最近10条聊天');assert.equal(h.calls()-before,2);noImage(f);assert.match(prose(f),/合成总结/);
  });
  await test('search mode remains optional after search, with exactly two provider calls and no direct fallback',async()=>{
    const f=await fixture(2,'search'),before=h.calls();let round=0;
    h.setProvider(body=>{assert(!won(body));assert(h.hasSearch(body));assert.doesNotMatch(systemText(body),/全库直接选择/);return ++round===1?h.search():answer('先休息吧。[meme=none]');});
    await turn(f);assert.equal(h.calls()-before,2);noImage(f);
  });
  await test('empty authorized catalogue does not invent fallback',async()=>{
    const f=await fixture(0),before=h.calls();h.setProvider(body=>{assert(!won(body));return answer('辛苦啦。');});
    await turn(f);assert.equal(h.calls()-before,1);noImage(f);
  });
  await test('all frozen candidates explicitly excluded takes precedence over required fallback',async()=>{
    const f=await fixture(),before=h.calls();h.setProvider(()=>answer('知道了。[meme=none]'));
    await f.turn('今天好累，不要无语，不要开心，不要安慰');assert.equal(h.calls()-before,1);noImage(f);
  });
});

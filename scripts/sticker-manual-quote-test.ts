// Human metadata must reach a real receipt-backed quote without network/vision.
import assert from 'node:assert/strict';
import { withStickerPipelineFixture } from './sticker-mode-pipeline-test.ts';
import { stickerCachedImages } from '../src/modules/sticker-delivery.ts';
import { updateStickerAssets, addStickerEmotion, getStickerAsset, syncStickerDescription } from '../src/modules/stickers.ts';

await withStickerPipelineFixture(async h => {
  const {fixture,configure,deliver,test,setProvider,answer,allText,calls}=h;
  await test('human correction reaches quoted sticker and survives stale vision cache sync', async () => {
    const f=await fixture(), messageId=await deliver(f), original=f.assets[0]!;
    addStickerEmotion(f.db,'称赞');
    updateStickerAssets(f.db,{ids:[original.id],emotions:['称赞'],summary:'人工更正：金发角色在漩涡中',description:'图中文字是成气候了，不是生气了。'},
      [{hash:original.id,description:original.description,fileName:'original.png'}]);
    syncStickerDescription(f.db,original.id,original.description);
    const latest=getStickerAsset(f.db,original.id)!;
    assert(latest.description.includes('成气候了'));assert(latest.description.includes('情绪标签：称赞'));
    assert.equal(stickerCachedImages(f.db,f.session.key,messageId,f.config.bot.selfIds)[0]!.description,latest.description);
    configure(f,{selectionMode:'direct',probability:0});
    setProvider(body=>{const text=allText(body);assert(text.includes('成气候了'));assert(text.includes('情绪标签：称赞'));return answer('收到更正。');});
    const before=calls();await f.turn('这张是什么意思',{replyTo:messageId});assert.equal(calls()-before,1);
  });
});

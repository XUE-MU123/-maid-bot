// 离线回归：只用虚构 QQ 和内存生成像素，不访问网络、模型或 OneBot。
// node scripts/avatar-test.ts
import assert from 'node:assert/strict';
import { createCanvas, loadImage, type Image } from '@napi-rs/canvas';
import { loadImageCached, renderDraw, type DrawAssets } from '../src/modules/render/draw.ts';

const originalFetch = globalThis.fetch;
let requests: { url: string; signal: AbortSignal | null | undefined }[] = [];
let respond: (url: string, signal: AbortSignal | null | undefined) => Promise<Response>;
// 所有 fetch 必须在测试替身内完成；任何遗漏的请求都会抛错，不会访问真实网络。
globalThis.fetch = (async (input, init) => {
  const url = String(input);
  requests.push({ url, signal: init?.signal });
  if (!respond) throw new Error('Unexpected offline fetch: ' + url);
  return respond(url, init?.signal);
}) as typeof fetch;

const fixture = createCanvas(100, 100);
const fctx = fixture.getContext('2d');
fctx.fillStyle = '#E91E63'; fctx.fillRect(0, 0, 50, 100);
fctx.fillStyle = '#16A085'; fctx.fillRect(50, 0, 50, 100);
const fixturePng = fixture.toBuffer('image/png');
const fixtureImage = await loadImage(fixturePng);
const blue = createCanvas(100, 100);
const bctx = blue.getContext('2d'); bctx.fillStyle = '#2255DD'; bctx.fillRect(0, 0, 100, 100);
const blueImage = await loadImage(blue.toBuffer('image/png'));
const endpoint = (qq: string): string => `https://q1.qlogo.cn/g?b=qq&nk=${qq}&s=640`;
const code = (qq = '990000000001'): string => `@240x240 #FFFFFF\nAVATAR 120,120 80 ${qq} #000000 4`;
const ok = (): Response => new Response(new Uint8Array(fixturePng), { status: 200, headers: { 'content-type': 'image/png' } });
respond = async () => ok();
let passed = 0;
async function test(name: string, fn: () => Promise<void>): Promise<void> {
  await fn(); passed++; console.log('  ✅ ' + name);
}
async function pixel(png: Buffer, x: number, y: number): Promise<number[]> {
  const image = await loadImage(png);
  const canvas = createCanvas(image.width, image.height);
  const ctx = canvas.getContext('2d'); ctx.drawImage(image, 0, 0);
  return Array.from(ctx.getImageData(x, y, 1, 1).data);
}
async function assertAvatar(png: Buffer): Promise<void> {
  assert.deepEqual(await pixel(png, 90, 120), [233, 30, 99, 255], 'left source pixel, not gray fallback');
  assert.deepEqual(await pixel(png, 150, 120), [22, 160, 133, 255], 'right source pixel, not digits');
  assert.deepEqual(await pixel(png, 50, 50), [255, 255, 255, 255], 'circle clips image corners');
  assert.deepEqual(await pixel(png, 201, 120), [0, 0, 0, 255], 'avatar border remains visible');
}

try {
  await test('image-only 入口传 qq:// 并画出两色真实像素、圆裁剪及描边', async () => {
    const before = requests.length;
    let seen = '';
    const result = await renderDraw(code(), { image: async (src) => { seen = src; return fixtureImage; } });
    assert.equal(seen, 'qq://990000000001'); assert.deepEqual(result.failed, []);
    await assertAvatar(result.png); assert.equal(requests.length, before);
  });
  await test('无注入 loader 使用默认腾讯 endpoint，缓存 QQ 与 URL 别名', async () => {
    const before = requests.length;
    const result = await renderDraw(code('990000000002'));
    await assertAvatar(result.png); assert.equal(requests.length, before + 1);
    assert.equal(requests.at(-1)?.url, endpoint('990000000002'));
    assert.ok(requests.at(-1)?.signal instanceof AbortSignal);
    assert.equal(await loadImageCached(endpoint('990000000002')), await loadImageCached('qq://990000000002'));
    assert.equal(requests.length, before + 1);
  });
  await test('I qq:// 默认入口复用头像 loader，非 AVATAR 也有真实像素', async () => {
    const r = await renderDraw('@240x240 #FFF\nI 120,120 160,160 qq://990000000003 CIRCLE');
    assert.deepEqual(r.failed, []);
    assert.deepEqual(await pixel(r.png, 90, 120), [233, 30, 99, 255]);
    assert.deepEqual(await pixel(r.png, 50, 50), [255, 255, 255, 255]);
  });
  await test('avatar override 优先于 image 和已缓存默认头像，且不污染默认缓存', async () => {
    const before = requests.length;
    const r = await renderDraw(code('990000000002'), {
      avatar: async () => blueImage,
      image: async () => { throw new Error('must not use lower priority loader'); },
    });
    assert.deepEqual(await pixel(r.png, 90, 120), [34, 85, 221, 255]);
    const cached = await renderDraw(code('990000000002'));
    await assertAvatar(cached.png); assert.equal(requests.length, before);
  });
  await test('image override 不被默认全局缓存遮蔽；I qq:// 尊重 avatar override', async () => {
    const r = await renderDraw(code('990000000002'), { image: async () => blueImage });
    assert.deepEqual(await pixel(r.png, 90, 120), [34, 85, 221, 255]);
    const i = await renderDraw('@240x240 #FFF\nI 120,120 160,160 qq://990000000002', { avatar: async () => blueImage });
    assert.deepEqual(await pixel(i.png, 90, 120), [34, 85, 221, 255]);
  });
  await test('HTTP 失败不缓存，下一次相同 QQ 可立即恢复', async () => {
    const before = requests.length;
    respond = async () => new Response('unavailable', { status: 503 });
    const r = await renderDraw(code('990000000004'));
    assert.deepEqual(r.failed, []);
    assert.deepEqual(await pixel(r.png, 70, 120), [203, 213, 225, 255], 'failure paints fallback');
    respond = async () => ok();
    await assertAvatar((await renderDraw(code('990000000004'))).png);
    assert.equal(requests.length, before + 2);
  });
  await test('腾讯 HTTP200 全透明图视作失败占位，不缓存并可立即恢复', async () => {
    const transparent = createCanvas(150, 150).toBuffer('image/png');
    const before = requests.length;
    respond = async () => new Response(new Uint8Array(transparent), { status: 200 });
    const r = await renderDraw(code('990000000015'));
    assert.deepEqual(await pixel(r.png, 70, 120), [203, 213, 225, 255]);
    assert.equal(await loadImageCached(endpoint('990000000015')), null, 'canonical URL also rejects transparent avatar');
    respond = async () => ok();
    await assertAvatar((await renderDraw(code('990000000015'))).png);
    assert.equal(requests.length, before + 3);
  });
  await test('下载异常/非法图像均不缓存失败', async () => {
    for (const [qq, reply] of [
      ['990000000005', async () => { throw new Error('offline'); }],
      ['990000000006', async () => new Response('not an image', { status: 200 })],
    ] as const) {
      respond = reply;
      assert.equal(await loadImageCached(`qq://${qq}`), null);
      respond = async () => ok(); assert.ok(await loadImageCached(`qq://${qq}`));
    }
  });
  await test('null/throw override 维持失败占位，不绕过自定义 loader 偷发网络请求', async () => {
    const before = requests.length;
    for (const assets of [
      { avatar: async () => null },
      { avatar: async () => { throw new Error('override failure'); } },
      { image: async () => { throw new Error('image failure'); } },
    ] satisfies DrawAssets[]) {
      const r = await renderDraw(code('990000000007'), assets);
      assert.deepEqual(r.failed, []);
      assert.deepEqual(await pixel(r.png, 70, 120), [203, 213, 225, 255]);
    }
    assert.equal(requests.length, before);
  });
  await test('相同头像并发仅下载一次，成功图像共享', async () => {
    const before = requests.length;
    respond = async () => { await new Promise((resolve) => setTimeout(resolve, 20)); return ok(); };
    const [a, b] = await Promise.all([loadImageCached('qq://990000000008'), loadImageCached('qq://990000000008')]);
    assert.ok(a); assert.equal(a, b); assert.equal(requests.length, before + 1);
  });
  await test('qq:// 拒绝非QQ/查询注入，不访问网络及注入 loader', async () => {
    const before = requests.length;
    for (const src of ['qq://12', 'qq://990000000009&x=1', 'qq://https://example.invalid']) {
      assert.equal(await loadImageCached(src), null);
      const r = await renderDraw(`@240x240 #FFF\nI 120,120 160,160 ${src}`, {
        image: async () => { throw new Error('must not call injected loader'); },
      });
      assert.equal(r.failed.length, 1);
    }
    assert.equal(requests.length, before);
  });
  await test('远端请求 2s 中止；失败可重试恢复，等待不耗尽 12s 外层预算', async () => {
    const before = requests.length;
    let aborted = false;
    respond = async (_url, signal) => new Promise<Response>((_resolve, reject) => {
      assert.ok(signal);
      signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true });
    });
    const start = Date.now();
    const r = await renderDraw(code('990000000010'));
    const elapsed = Date.now() - start;
    assert.ok(aborted); assert.ok(elapsed >= 1800 && elapsed < 3200, `elapsed=${elapsed}`);
    assert.deepEqual(r.failed, []);
    respond = async () => ok();
    await assertAvatar((await renderDraw(code('990000000010'))).png);
    assert.equal(requests.length, before + 2);
  });
  await test('挂起注入 loader 的多头像共享 3.5s 预算，后续图元仍绘制', async () => {
    let calls = 0;
    const start = Date.now();
    const r = await renderDraw('@240x240 #FFF\n' + [
      'AVATAR 60,60 30 990000000011', 'AVATAR 180,60 30 990000000012',
      'AVATAR 60,180 30 990000000013', 'AVATAR 180,180 30 990000000014',
      'R 120,120 20,20 F #2255DD',
    ].join('\n'), { image: () => { calls++; return new Promise<Image | null>(() => {}); } });
    const elapsed = Date.now() - start;
    assert.ok(elapsed >= 3200 && elapsed < 4300, `elapsed=${elapsed}`); assert.equal(calls, 2);
    assert.deepEqual(await pixel(r.png, 120, 120), [34, 85, 221, 255]);
  });
  console.log(`\n头像离线测试：通过 ${passed}，失败 0（无外网请求）`);
} finally {
  globalThis.fetch = originalFetch;
}

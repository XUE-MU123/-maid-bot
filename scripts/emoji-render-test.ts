// Offline regression: node scripts/emoji-render-test.ts (no network or installed test runner).
import assert from 'node:assert/strict';
import { GlobalFonts, createCanvas, loadImage, type SKRSContext2D } from '@napi-rs/canvas';
import {
  drawMixedText, ensureFonts, font, hasEmoji, measureMixedText, newCanvas, wrapMixedText,
} from '../src/modules/render/kit.ts';
import { renderDraw } from '../src/modules/render/draw.ts';

let passed = 0;
function test(name: string, fn: () => void): void {
  fn();
  passed++;
  console.log(`✅ ${name}`);
}
function coloredPixels(ctx: SKRSContext2D, width: number, height: number): number {
  const pixels = ctx.getImageData(0, 0, width, height).data;
  let count = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] > 100 && Math.max(pixels[i], pixels[i + 1], pixels[i + 2])
      - Math.min(pixels[i], pixels[i + 1], pixels[i + 2]) > 30) count++;
  }
  return count;
}
function pixels(ctx: SKRSContext2D): Buffer {
  return Buffer.from(ctx.getImageData(0, 0, 640, 180).data);
}
const f = font(48, true);
ensureFonts();
test('registered NotoEmoji font is available', () => assert(GlobalFonts.has('NotoEmoji')));

const sequences = ['🤡', '👩‍💻', '👨‍👩‍👧‍👦', '🏳️‍🌈', '🇨🇳', '🇺🇸', '👍🏽', '👩🏿‍🚀', '1️⃣', '#️⃣', '*️⃣', '❤️', '☀️'];
for (const emoji of sequences) {
  test(`complete grapheme and native advance: ${emoji}`, () => {
    const { ctx } = newCanvas(640, 180);
    assert(hasEmoji(emoji));
    ctx.font = 'normal 64px NotoEmoji';
    const expected = ctx.measureText(emoji).width;
    assert(Math.abs(measureMixedText(ctx, emoji, f, 64) - expected) < 0.001);
    assert.deepEqual(wrapMixedText(ctx, `A${emoji}B`, 0, f, 64), ['A', emoji, 'B']);
    drawMixedText(ctx, emoji, 20, 90, f, 64, '#000000');
    const native = newCanvas(640, 180).ctx;
    native.font = 'normal 64px NotoEmoji';
    native.fillText(emoji, 20, 90);
    assert.deepEqual(pixels(ctx), pixels(native), 'complete grapheme must match native shaping');
    assert(pixels(ctx).some(value => value !== 0), 'glyph must not be blank');
    // Modern Noto renders the family silhouette in monochrome by design.
    if (emoji !== '👨‍👩‍👧‍👦') assert(coloredPixels(ctx, 640, 180) > 20, `${emoji} must contain color, not monochrome tofu`);
  });
}

test('plain numbers, Chinese, Latin, punctuation and combining accents are not emoji', () => {
  for (const text of ['1234567890', '中文 AV ffi', '#*0123', 'e\u0301']) assert(!hasEmoji(text));
});

test('ordinary whole-string pixels match direct fillText/strokeText exactly for every alignment', () => {
  for (const align of ['left', 'center', 'right'] as const) {
    for (const stroke of [undefined, '#aa0033']) {
      const a = newCanvas(640, 180).ctx;
      const b = newCanvas(640, 180).ctx;
      for (const ctx of [a, b]) {
        ctx.textBaseline = 'alphabetic';
        ctx.lineWidth = 3;
        ctx.lineJoin = 'round';
      }
      const text = 'AV ffi 0123456789 中文 e\u0301';
      drawMixedText(a, text, 310, 110, f, 48, '#112233', align, stroke);
      b.font = f;
      b.textAlign = align;
      b.fillStyle = '#112233';
      if (stroke !== undefined) { b.strokeStyle = stroke; b.strokeText(text, 310, 110); }
      b.fillText(text, 310, 110);
      assert.deepEqual(pixels(a), pixels(b));
    }
  }
});

test('mixed runs preserve ordinary numeric advance; emoji does not inherit bold', () => {
  const { ctx } = newCanvas(640, 180);
  ctx.font = f;
  const numbers = ctx.measureText('0123456789').width;
  ctx.font = 'normal 48px NotoEmoji';
  const clown = ctx.measureText('🤡').width;
  assert(Math.abs(measureMixedText(ctx, '0123456789🤡', f, 48) - numbers - clown) < 0.001);
  const a = newCanvas(640, 180).ctx;
  const b = newCanvas(640, 180).ctx;
  drawMixedText(a, '🤡', 20, 90, f, 64, '#000000');
  b.font = 'normal 64px NotoEmoji';
  b.fillStyle = '#000000';
  b.fillText('🤡', 20, 90);
  assert.deepEqual(pixels(a), pixels(b));
});

test('mixed fill and outline restore all relevant caller state', () => {
  const { ctx } = newCanvas(640, 180);
  ctx.font = 'italic 19px serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'bottom';
  ctx.fillStyle = '#700321';
  ctx.strokeStyle = '#abcdef';
  ctx.lineWidth = 7;
  ctx.lineJoin = 'bevel';
  const state = () => [ctx.font, ctx.textAlign, ctx.textBaseline, ctx.fillStyle, ctx.strokeStyle, ctx.lineWidth, ctx.lineJoin];
  const before = state();
  for (const text of ['AV 123', '中文🤡👍🏽123']) {
    measureMixedText(ctx, text, f, 48);
    assert.deepEqual(state(), before);
    wrapMixedText(ctx, text, 90, f, 48);
    assert.deepEqual(state(), before);
    drawMixedText(ctx, text, 20, 90, f, 48, '#000000', 'center', '#ff0000');
    assert.deepEqual(state(), before);
  }
});

test('wrapping preserves newlines, blank lines, graphemes and original digits', () => {
  const { ctx } = newCanvas(640, 180);
  const text = '123🤡👩‍💻🇨🇳👍🏽1️⃣e\u0301';
  assert.equal(wrapMixedText(ctx, text, 80, f, 48).join(''), text);
  assert.deepEqual(wrapMixedText(ctx, '\n🤡\n\n123\n', 500, f, 48), ['', '🤡', '', '123', '']);
  assert.deepEqual(wrapMixedText(ctx, 'e\u0301e\u0301', 0, f, 48), ['e\u0301', 'e\u0301']);
});

// Grayscale backgrounds/outlines mean colored pixels can only come from the emoji.
for (const primitive of [
  'T 320,120 "🤡" #000000 96 C',
  'T 320,120 "🤡123" #000000 64 C B #888888',
  'TB 320,120 400 "🤡" #000000 64',
  'TAG 320,120 400,120 "🤡" #eeeeee #000000 64',
  'PROGRESS 320,120 400,100 5,10 #888888 "🤡"',
  'BUBBLE 320,100 400,140 320,220 "🤡" #eeeeee #000000 64',
  'STAMP 320,120 100 "🤡" #000000 0',
  // Original report header, with ordinary Chinese and the clown in the same T line.
  'T 300,45 "🤡 呆呆兽马戏团特供" #000000 22 B',
]) {
  const rendered = await renderDraw(`@640x240 #FFFFFF\n${primitive}`);
  assert.deepEqual(rendered.failed, [], primitive);
  const image = await loadImage(rendered.png);
  const integration = createCanvas(image.width, image.height).getContext('2d');
  integration.drawImage(image, 0, 0);
  assert(coloredPixels(integration, image.width, image.height) > 100, `${primitive}: colored clown, not tofu`);
  console.log(`✅ renderDraw: ${primitive}`);
  passed++;
}

// Last: simulate missing font after initialization, without relying on host font paths or network.
GlobalFonts.removeAll();
test('missing emoji font fails explicitly and restores state; plain text remains usable', () => {
  const { ctx } = newCanvas(640, 180);
  ctx.font = '23px serif';
  ctx.textAlign = 'right';
  ctx.fillStyle = '#700321';
  const before = [ctx.font, ctx.textAlign, ctx.fillStyle];
  assert.throws(() => drawMixedText(ctx, '🤡', 20, 90, f, 48, '#ff0000'), /requires the NotoEmoji/);
  assert.deepEqual([ctx.font, ctx.textAlign, ctx.fillStyle], before);
  assert.throws(() => measureMixedText(ctx, '🤡', f, 48), /requires the NotoEmoji/);
  assert.deepEqual([ctx.font, ctx.textAlign, ctx.fillStyle], before);
  drawMixedText(ctx, '123', 20, 90, f, 48, '#000000');
});
console.log(`\n${passed} offline emoji rendering checks passed`);

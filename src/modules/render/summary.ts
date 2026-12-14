// 群聊总结专用本地画板：不解析 DRAW/HTML，不访问网络，不受普通回复 maxImages 限制。
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { drawMixedText, EMOJI_FONT, font, newCanvas, roundRectPath, wrapText } from './kit.ts';

export interface SummaryPage {
  lines: string[];
  /** 原文切片；所有页面连接严格等于输入，供离线回归验证。 */
  sourceText: string;
  width: number;
  height: number;
}
export interface SummaryRenderInput {
  text: string;
  rangeLabel: string;
  statistics: string;
  /** 仅供本地调用者配置，不能来自模型工具参数。 */
  cacheDir?: string;
}
const WIDTH = 1400;
const MAX_HEIGHT = 4000;
const LINE_HEIGHT = 48;
const BODY_TOP = 320;
const BOTTOM = 110;
const BODY_FONT = font(29);
const LINES_PER_PAGE = Math.floor((MAX_HEIGHT - BODY_TOP - BOTTOM) / LINE_HEIGHT);

/** 对齐 kit.drawMixedText 的 emoji 字体测量，避免成排 emoji 的真实宽度超过普通字体估值。 */
function mixedWidth(ctx: ReturnType<typeof newCanvas>['ctx'], text: string): number {
  const emojis = /\p{Extended_Pictographic}|[\u2600-\u27BF]|[0-9]\uFE0F?\u20E3/gu;
  let width = 0, last = 0;
  for (const match of text.matchAll(emojis)) {
    ctx.font = BODY_FONT; width += ctx.measureText(text.slice(last, match.index)).width;
    ctx.font = `29px ${EMOJI_FONT}`; width += ctx.measureText(match[0]).width;
    last = match.index! + match[0].length;
  }
  ctx.font = BODY_FONT; return width + ctx.measureText(text.slice(last)).width;
}
function fitMixed(ctx: ReturnType<typeof newCanvas>['ctx'], line: string): string[] {
  const width = WIDTH - 176;
  if (mixedWidth(ctx, line) <= width) return [line];
  const out: string[] = []; let current = '';
  // 只切分，不改变任何字符；这里不套“不在行首标点”规则，避免额外超出内容区。
  for (const ch of line) {
    if (current && mixedWidth(ctx, current + ch) > width) { out.push(current); current = ''; }
    current += ch;
  }
  if (current) out.push(current);
  return out.length ? out : [''];
}

/** 只增加视觉软换行；不 trim、不丢换行/空格、不截单行，sourceText 保留精确原文。 */
export function paginateSummary(text: string): SummaryPage[] {
  const { ctx } = newCanvas(WIDTH, 16);
  const lines: Array<{ display: string; source: string }> = [];
  const paragraphs = text.split('\n');
  paragraphs.forEach((paragraph, i) => {
    const wrapped = wrapText(ctx, paragraph, WIDTH - 176, BODY_FONT).flatMap(line => fitMixed(ctx, line));
    wrapped.forEach((display, j) => lines.push({
      display,
      source: display + (j === wrapped.length - 1 && i < paragraphs.length - 1 ? '\n' : ''),
    }));
  });
  const pages: SummaryPage[] = [];
  for (let i = 0; i < lines.length; i += LINES_PER_PAGE) {
    const page = lines.slice(i, i + LINES_PER_PAGE);
    pages.push({ lines: page.map(l => l.display), sourceText: page.map(l => l.source).join(''),
      width: WIDTH, height: Math.min(MAX_HEIGHT, Math.max(640, BODY_TOP + page.length * LINE_HEIGHT + BOTTOM)) });
  }
  return pages;
}

/** 哈希 + 随机后缀 + wx：永不覆盖已存在文件（包括符号链接/私人文件）。只返回路径，不发送 QQ。 */
export async function renderSummary(input: SummaryRenderInput): Promise<string[]> {
  const pages = paginateSummary(input.text);
  const directory = resolve(input.cacheDir ?? join(process.cwd(), 'cache'));
  await mkdir(directory, { recursive: true });
  const digest = createHash('sha256').update(JSON.stringify([input.text, input.rangeLabel, input.statistics])).digest('hex').slice(0, 24);
  const paths: string[] = [];
  for (const [index, page] of pages.entries()) {
    const { canvas, ctx } = newCanvas(page.width, page.height);
    const gradient = ctx.createLinearGradient(0, 0, WIDTH, page.height);
    gradient.addColorStop(0, '#10233f'); gradient.addColorStop(1, '#071325');
    ctx.fillStyle = gradient; ctx.fillRect(0, 0, WIDTH, page.height);
    ctx.fillStyle = '#1b3354'; roundRectPath(ctx, 40, 40, WIDTH - 80, page.height - 80, 28); ctx.fill();
    ctx.fillStyle = '#6ab9ee'; ctx.fillRect(76, 88, 7, 64);
    drawMixedText(ctx, '群聊总结', 108, 120, font(49, true), 49, '#f1f7ff');
    // 框架元数据不交给模型；超长元数据同样不按字符截断。
    let metaY = 188;
    for (const value of [input.rangeLabel, input.statistics]) {
      const metadata = wrapText(ctx, value, WIDTH - 176, font(22));
      if (metadata.length > 1) throw new Error('总结范围说明过长，无法排版，请改用文字总结');
      drawMixedText(ctx, metadata[0], 88, metaY, font(22), 22, '#a9c4e2'); metaY += 38;
    }
    ctx.strokeStyle = '#36516e'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(88, 278); ctx.lineTo(WIDTH - 88, 278); ctx.stroke();
    for (const [lineIndex, line] of page.lines.entries()) {
      drawMixedText(ctx, line, 88, BODY_TOP + lineIndex * LINE_HEIGHT, BODY_FONT, 29, '#e6eef9');
    }
    drawMixedText(ctx, `第 ${index + 1} / ${pages.length} 页 · 仅基于已保存的本群记录`, WIDTH - 88, page.height - 66, font(20), 20, '#8ca9cb', 'right');
    const path = join(directory, `summary-${digest}-${index + 1}-${randomUUID()}.png`);
    await writeFile(path, canvas.toBuffer('image/png'), { flag: 'wx', mode: 0o600 });
    paths.push(path);
  }
  return paths;
}

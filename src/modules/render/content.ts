// 绘图源码只给渲染器，不作为聊天正文或下一轮的半截 assistant 消息。

/** 从 start 行往后找闭合围栏的行号；未闭合返回 -1（调用方按“吃到结尾”处理）。 */
function fenceClose(lines: string[], start: number, len: number): number {
  for (let i = start; i < lines.length; i++) {
    const close = lines[i].match(/^\s*(`{3,})\s*$/);
    if (close && close[1].length >= len) return i;
  }
  return -1;
}

function replaceVisualBlocks(text: string, replace: (kind: string, code: string) => string): string {
  const lines = String(text ?? '').split(/\r?\n/);
  const out: string[] = [];
  let normalFence = 0;
  for (let i = 0; i < lines.length; i++) {
    const fence = lines[i].match(/^\s*(`{3,})(.*)$/);
    if (normalFence) {
      out.push(lines[i]);
      if (fence && fence[1].length >= normalFence && !fence[2].trim()) normalFence = 0;
      continue;
    }
    if (fence && /^(draw|svg|mermaid)\s*$/i.test(fence[2])) {
      const kind = fence[2].trim();
      const code: string[] = [];
      while (++i < lines.length) {
        const close = lines[i].match(/^\s*(`{3,})\s*$/);
        if (close && close[1].length >= fence[1].length) break;
        code.push(lines[i]);
      }
      out.push(replace(kind, code.join('\n')));
    } else if (fence && !fence[2].trim()) {
      // 模型常把绘图指令塞进没写语言标记的裸围栏。这里认内容不认标签，
      // 否则整段源码会被当成“普通代码块”原样发进群，还会写进下一轮上下文。
      const close = fenceClose(lines, i + 1, fence[1].length);
      const body = lines.slice(i + 1, close < 0 ? lines.length : close).join('\n');
      if (looksLikeDrawCode(body)) {
        out.push(replace('draw', body));
        i = close < 0 ? lines.length : close;
        continue;
      }
      out.push(lines[i]);
      if (close >= 0) normalFence = fence[1].length;
    } else {
      out.push(lines[i]);
      if (fence && (fence[2].trim() || fenceClose(lines, i + 1, fence[1].length) >= 0)) normalFence = fence[1].length;
    }
  }
  return out.join('\n');
}
const DRAW_LINE = /^\s*(?:BG\s+(?:#|rgba?\(|[a-z]+\b)|D\s+["“]|(?:R|RR|C|RING|E|REGPOLY|DIAMOND|P|LG|RG|L|AR|Q|B|A|W|HEART|STAR|SPARKLE|CLOUD|T|TB|TAG|PROGRESS|BUBBLE|STAMP|AVATAR|I|RADAR|PIE|BAR|LINECHART|GRID|G)\s+(?:-?\d+(?:\.\d+)?|c[xy](?:[+-]\d+(?:\.\d+)?)?),\s*(?:-?\d|c[xy])|@\d+[xX*×]\d+\b|#[\da-f]{3,8}\s+(?:#[\da-f]{3,8}\s+)?\d+(?:\s+[CBLSRF])?\s*$)/i;

/** 围栏里的内容是不是一整套 draw 指令：首行 @宽x高，其余每行都是图元。 */
export function looksLikeDrawCode(code: string): boolean {
  const body = String(code ?? '').split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !line.startsWith('//') && !line.startsWith('#!'));
  if (!body.length || !/^@\d+[xX*×]\d+\b/.test(body[0]!)) return false;
  return body.every((line) => DRAW_LINE.test(line));
}

/**
 * 把围栏补成渲染器认识的样子：裸围栏里是 draw 指令就补 `draw` 标记，
 * ```draw 后面直接跟首行指令的拆成两行。正文其它部分一律不动。
 */
export function normalizeVisualFences(text: string): string {
  const lines = String(text ?? '').split(/\r?\n/);
  const out: string[] = [];
  let normalFence = 0;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const fence = raw.match(/^\s*(`{3,})(.*)$/);
    if (normalFence) {
      out.push(raw);
      if (fence && fence[1].length >= normalFence && !fence[2].trim()) normalFence = 0;
      continue;
    }
    if (!fence) { out.push(raw); continue; }
    const info = fence[2].trim();
    const inline = /^draw\b\s+(.*)$/i.exec(info);
    if (inline && inline[1]!.trim()) {
      out.push(fence[1] + 'draw', inline[1]!.trim());
      normalFence = fence[1].length;
      continue;
    }
    if (/^(draw|svg|mermaid)$/i.test(info)) {
      out.push(fence[1] + info.toLowerCase());
      normalFence = fence[1].length;
      continue;
    }
    if (info) { out.push(raw); normalFence = fence[1].length; continue; }
    const close = fenceClose(lines, i + 1, fence[1].length);
    const body = lines.slice(i + 1, close < 0 ? lines.length : close).join('\n');
    out.push(looksLikeDrawCode(body) ? fence[1] + 'draw' : raw);
    normalFence = fence[1].length;
  }
  return out.join('\n');
}

/** 正文里写了几个 draw 代码块（含未闭合的、含没写语言标记的）。 */
export function countDrawBlocks(text: string): number {
  const lines = normalizeVisualFences(text).split(/\r?\n/);
  let count = 0;
  let normalFence = 0;
  for (const raw of lines) {
    const fence = raw.match(/^\s*(`{3,})(.*)$/);
    if (normalFence) {
      if (fence && fence[1].length >= normalFence && !fence[2].trim()) normalFence = 0;
      continue;
    }
    if (!fence) continue;
    if (/^draw$/i.test(fence[2].trim())) count++;
    normalFence = fence[1].length;
  }
  return count;
}

/** 完整或未闭合的专用绘图块都必须整块处理，不能仅剥围栏留下源码。 */
export function stripVisualBlocks(text: string): string {
  return replaceVisualBlocks(text, () => '');
}

/** 好感/设置好感是内部控制标签：即便参数非法（QQ 写成「未知」）也绝不能出现在聊天里。 */
const FAVOR_TAG_CLOSED = /[\[［]\s*(?:增加好感|加好感|提升好感|减少好感|扣好感|降低好感|设置好感|好感设为|好感度|好感)(?=[\s\d+\-])[^\[\]［］\n]{0,60}[\]］]/g;
/** 模型截断、方括号没闭合时，按行尾再摘一次。 */
const FAVOR_TAG_OPEN = /[\[［]\s*(?:增加好感|加好感|提升好感|减少好感|扣好感|降低好感|设置好感|好感设为|好感度|好感)(?=[\s\d+\-])[^\[\]［］\n]{0,60}$/gm;

/** 只在绘图代码块摘掉之后再处理，避免误伤 draw 指令里的方括号参数。 */
function stripFavorControlTags(text: string): string {
  return text.replace(FAVOR_TAG_CLOSED, ' ').replace(FAVOR_TAG_OPEN, ' ');
}

/** 拦住模型续写的裸绘图代码；普通说明、普通程序代码块保持原样。 */
export function sanitizeVisibleReply(text: string): string {
  const lines = stripFavorControlTags(stripVisualBlocks(text)).split(/\r?\n/);
  const out: string[] = [];
  let normalFence = 0;
  let drawingTail = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (drawingTail) {
      if (/^\s*```\s*$/.test(line)) drawingTail = false;
      continue;
    }
    if (!normalFence && DRAW_LINE.test(line)) {
      // 截断后的参数/多行文本同样不能漏出；到闭合围栏或本条结束才恢复。
      drawingTail = true;
      continue;
    }
    const fence = line.match(/^\s*(`{3,})(.*)$/);
    if (fence) {
      if (normalFence) {
        if (fence[1].length >= normalFence && !fence[2].trim()) normalFence = 0;
      } else {
        if (!fence[2].trim() && !lines.slice(index + 1).some((next) => {
          const close = next.match(/^\s*(`{3,})\s*$/);
          return close && close[1].length >= fence[1].length;
        })) continue;
        normalFence = fence[1].length;
      }
    }
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** 只取 SVG 的实际文本节点；不解析 DTD/外部实体，也不把属性或元数据当作图中文字。 */
function svgTextLabels(code: string): string[] {
  const labels: string[] = [];
  const stack: { name: string; blocked: boolean }[] = [];
  let text = '';
  let textDepth = 0;
  const finish = () => {
    const label = text.replace(/\s+/g, ' ').trim();
    if (label) labels.push(label.slice(0, 160));
    text = '';
  };
  const append = (value: string, cdata = false) => {
    if (!textDepth || stack.at(-1)?.blocked) return;
    // XML 的五个预定义实体和合法数字字符引用；未知实体不猜测、不递归展开。
    text += cdata ? value : value.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, (entity) => {
      const named: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" };
      if (named[entity] !== undefined) return named[entity];
      if (!entity.startsWith('&#')) return entity;
      const point = entity[2].toLowerCase() === 'x'
        ? Number.parseInt(entity.slice(3, -1), 16) : Number(entity.slice(2, -1));
      return point === 9 || point === 10 || point === 13 || (point >= 0x20 && point <= 0xd7ff)
        || (point >= 0xe000 && point <= 0xfffd) || (point >= 0x10000 && point <= 0x10ffff)
        ? String.fromCodePoint(point) : '';
    });
  };
  // 引号内的 > 不是标签结尾；注释/CDATA/声明必须先于普通标签识别。
  const tokens = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[([\s\S]*?)(?:\]\]>|$)|<!DOCTYPE\b(?:[^>"'\[]|"[^"]*"|'[^']*'|\[[\s\S]*?\])*(?:>|$)|<\?[\s\S]*?(?:\?>|$)|<(?:[^>"']|"[^"]*"|'[^']*')*>|<[^<]*(?=<|$)|[^<]+/gi;
  for (const token of code.matchAll(tokens)) {
    const raw = token[0];
    if (raw.startsWith('<![CDATA[')) {
      append(token[1], true);
      continue;
    }
    if (!raw.startsWith('<')) {
      append(raw);
      continue;
    }
    if (/^<\//.test(raw)) {
      const close = raw.match(/^<\/([\w:.-]+)\s*>$/);
      if (!close || stack.at(-1)?.name !== close[1]) continue;
      const entry = stack.pop()!;
      if ((entry.name === 'text' || entry.name === 'tspan') && !entry.blocked && --textDepth === 0) finish();
      continue;
    }
    if (!raw.endsWith('>')) continue;
    const open = raw.match(/^<([\w:.-]+)(?:\s|\/?>)/);
    if (!open || /\/\s*>$/.test(raw)) continue;
    const name = open[1];
    const blocked = Boolean(stack.at(-1)?.blocked) || /^(?:script|style|title|desc|defs|symbol|clipPath|mask|metadata|foreignObject)$/.test(name);
    stack.push({ name, blocked });
    if ((name === 'text' || name === 'tspan') && !blocked) textDepth++;
  }
  // 兼容旧记录在文本/围栏中途截断；只保留已经出现的文本节点，不补造图意。
  finish();
  return labels;
}

/** 将绘图源码换成图片摘要。已拿到实际发送正文时可直接保留，并附上摘要。 */
export function assistantHistoryText(text: string, maxChars = 2000, deliveredText?: string): string {
  const summaries: string[] = [];
  const prose = replaceVisualBlocks(text, (kind: string, code: string) => {
    // 保留图中文字以便知道画过什么；不保存坐标、图元或不闭合的代码围栏。
    const labels = (kind.toLowerCase() === 'svg'
      ? svgTextLabels(code)
      : [...code.matchAll(/"([^"\n]{1,160})"/g)].map((m) => m[1]))
      .slice(0, 8).join('；').slice(0, 400);
    summaries.push(`【${kind.toLowerCase() === 'draw' ? '绘图' : kind.toUpperCase() + ' 图片'}内容摘要${labels ? '，图中文字：' + labels : ''}】`);
    return '';
  });
  let result = [deliveredText ?? sanitizeVisibleReply(prose), ...summaries].filter(Boolean).join('\n');
  if (!result) result = '【先前回复包含绘图指令，已从对话上下文隔离】';
  // 普通代码也不能被硬截成未闭合代码块，超限时将块整体替换成标记。
  if (result.length > maxChars) result = result.replace(/```[\s\S]*?(?:```|$)/g, '【代码内容略】');
  return result.length > maxChars ? result.slice(0, Math.max(0, maxChars - 1)) + '…' : result;
}

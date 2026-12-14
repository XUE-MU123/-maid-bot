import type { VisionGalleryCategory, VisionGalleryItem } from './types';

export type VisionDescriptionBlock =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'rule' }
  | { kind: 'code'; language: string; text: string };

export const visionCategoryLabels: Record<VisionGalleryCategory, string> = { meme: '表情包', user: '用户图片', generated: '自产图片' };

const knownSection = /^((?:\d+[.)、）]\s*)?(?:发图人(?:的)?可能心情和意图|回答用户问题|原因与修改建议|不足与缺点|大概内容|图片类型|具体细节|表达含义|实际画面|优化方案))(?:(?:[ \t]+[：:]?[ \t]*|[：:][ \t]*)(.*))?$/;

/** Display-only recovery for old, whitespace-flattened descriptions. Never mutates storage. */
function proseBlocks(text: string): VisionDescriptionBlock[] {
  const readable = text
    .replace(/([^\n])[^\S\n]+(#{1,6})(?:[^\S\n]+|(?=\d))/g, '$1\n$2 ')
    .replace(/([^\n])\s+([-*_])\2{2,}(?=\s|$)/g, '$1\n$2$2$2\n')
    .replace(/([^\n])\s+([*•-])\s+(?![*•-](?:\s|$))/g, '$1\n$2 ')
    .replace(/([^\n#])[^\S\n]+(\d+[.)、])[^\S\n]+/g, '$1\n$2 ');
  const blocks: VisionDescriptionBlock[] = [];
  for (const line of readable.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) { blocks.push({ kind: 'paragraph', text: '' }); continue; }
    const heading = /^(#{1,6})(?:\s+|(?=\d))(.+)$/.exec(trimmed);
    const numberedSection = /^\d+[.)、）]/.test(trimmed) ? knownSection.exec(trimmed) : null;
    if (heading || numberedSection) {
      // Historical storage flattened heading/newline/prose into one line. Split only
      // exact recognition-template names. Plain numbered known sections are headings,
      // while ordinary numbered content remains an ordered list.
      const section = heading ? knownSection.exec(heading[2]) : numberedSection;
      blocks.push({ kind: 'heading', level: heading ? heading[1].length : 3, text: section ? section[1] : heading![2] });
      if (section?.[2]) blocks.push({ kind: 'paragraph', text: section[2] });
      continue;
    }
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) { blocks.push({ kind: 'rule' }); continue; }
    const list = /^(?:([-*•])\s+|(\d+)[.)、]\s+)(.+)$/.exec(trimmed);
    const previous = blocks.at(-1);
    if (list) {
      const ordered = !!list[2];
      if (previous?.kind === 'list' && previous.ordered === ordered) previous.items.push(list[3]);
      else blocks.push({ kind: 'list', ordered, items: [list[3]] });
    } else if (previous?.kind === 'paragraph' && previous.text) previous.text += '\n' + trimmed;
    else blocks.push({ kind: 'paragraph', text: trimmed });
  }
  return blocks.filter(block => block.kind !== 'paragraph' || !!block.text);
}

/** Tiny local block formatter, not HTML/markdown execution. Code content stays byte-for-byte. */
export function formatVisionDescription(description: string): VisionDescriptionBlock[] {
  const blocks: VisionDescriptionBlock[] = [];
  // Code is extracted before whitespace recovery, including unclosed fences. In particular,
  // markdown-looking content, indentation and CRLF inside a fence must not be rewritten.
  const fence = /(^|[\r\n \t])(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/gm;
  let cursor = 0, match: RegExpExecArray | null;
  while ((match = fence.exec(description))) {
    const start = match.index + match[1].length;
    blocks.push(...proseBlocks(description.slice(cursor, start).replace(/\r\n?/g, '\n')));
    const contentStart = fence.lastIndex;
    const closing = new RegExp('^[ \\t]*' + match[2][0] + '{' + match[2].length + ',}[ \\t]*(?:\\r?\\n|$)', 'gm');
    closing.lastIndex = contentStart;
    const end = closing.exec(description);
    const contentEnd = end ? end.index : description.length;
    blocks.push({ kind: 'code', language: match[3].trim(), text: description.slice(contentStart, contentEnd) });
    cursor = end ? closing.lastIndex : description.length;
    fence.lastIndex = cursor;
    if (!end) break;
  }
  blocks.push(...proseBlocks(description.slice(cursor).replace(/\r\n?/g, '\n')));
  return blocks;
}

function concise(text: string): string {
  return text.replace(/<[^>]*>/g, '').replace(/[*_`]+/g, '').replace(/\s+/g, ' ').trim();
}
export function visionSummary(item: Pick<VisionGalleryItem, 'summary' | 'description'>): string {
  if (item.summary?.trim()) return concise(item.summary).slice(0, 80);
  const blocks = formatVisionDescription(item.description || '');
  // Prefer the visual-content section to preambles and OCR/classification sections.
  const visual = blocks.findIndex(block => block.kind === 'heading' && /大概内容|图片内容|画面内容|实际画面|主要内容|图像内容/.test(block.text));
  const nextHeading = blocks.findIndex((block, index) => index > visual && block.kind === 'heading');
  const section = visual < 0 ? [] : blocks.slice(visual + 1, nextHeading < 0 ? blocks.length : nextHeading);
  const candidates = [...section, ...blocks].flatMap(block => block.kind === 'paragraph' ? block.text.split('\n') : block.kind === 'list' ? block.items : []);
  const text = candidates.map(concise).find(value => value && !/^(?:以下|下面|接下来|这是|这是一份|为你|根据).*(?:分析|描述|解读|识别|识图|说明)[：:。]?$/.test(value));
  const heading = blocks.find(block => block.kind === 'heading');
  const sentence = (text || (heading?.kind === 'heading' ? concise(heading.text) : '')).split(/[。！？\n]/)[0];
  return sentence ? sentence.slice(0, 40) : '已保存识图描述';
}

export function visionCategory(item: Pick<VisionGalleryItem, 'category' | 'categoryBasis' | 'description' | 'fileName'>): { category: VisionGalleryCategory; basis: string } {
  if (item.category === 'meme' || item.category === 'user' || item.category === 'generated')
    return { category: item.category, basis: item.categoryBasis?.trim() || '保存记录提供的分类' };
  // Legacy text can explicitly label meme/user, but only API provenance can prove generated.
  // Generic keywords, filenames and a description claiming bot authorship are not evidence.
  const marker = /(?:^|\n|\s)(?:图片分类|图片类别|分类|category)\s*[:：]\s*[【\[]?(表情包|用户图片|meme|user)(?=[】\]\s，,。;；]|$)/i.exec(item.description || '');
  if (marker) return { category: /^(?:表情包|meme)$/i.test(marker[1]) ? 'meme' : 'user', basis: '旧记录兼容：描述中的明确分类标记；未核实作者' };
  return { category: 'user', basis: '旧记录待分类，暂归用户图片；不代表已确认作者' };
}

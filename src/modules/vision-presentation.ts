// Pure, text-only presentation of stored vision descriptions. No IO or inference.
export type VisionGalleryCategory = 'meme' | 'user' | 'generated';
export interface VisionPresentation {
  summary: string;
  category: 'meme' | 'user';
  categoryBasis: string;
}

/** Remove Markdown decoration, not HTML: callers must render the result as text. */
function plain(value: string): string {
  return value.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`+[^`\n]*`+/g, '') // Inline code is never a source for a card summary.
    .replace(/[*_~]/g, '')
    .replace(/^\s*(?:#{1,6}\s*|>\s*|[-+]\s+)+/u, '')
    .replace(/^\s*(?:\d+|[一二三四五六七八九十]+)\s*[.、)）]\s*/u, '')
    .replace(/\s+/g, ' ').trim();
}

function proseLines(description: string): string[] {
  const result: string[] = [];
  let fence = '';
  for (const line of description.replace(/\r\n?/g, '\n').split('\n')) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = '';
      continue;
    }
    if (fence || /^(?: {4,}|\t+)\S/.test(line)) continue;
    // Some legacy descriptions collapse Markdown sections onto one line.
    // Split only prose, after the fence gate; never mine headings from code.
    const sections=line.replace(/`+[^`\n]*`+/g, '').replace(/\s+(?=#{1,6}\s*)/gu, '\n');
    for(const section of sections.split('\n')) {
      const cleaned = plain(section);
      // A free-form Markdown title is not visual content. Structured section
      // headings remain available for their inline text or following paragraph.
      if (/^\s*#{1,6}\s*/u.test(section) && !firstSection.test(cleaned) && !otherSection.test(cleaned)
        && !/^(?:简述|分类|粗分类)\s*[:：]/u.test(cleaned)) {
        result.push('\u0000heading'); // Keep a boundary; never borrow its subsequent analysis.
        continue;
      }
      if (cleaned) result.push(cleaned);
    }
  }
  return result;
}

const firstSection = /^(?:大概内容|实际画面|画面详细描述|画面概述|图片概述|主要内容|画面内容|内容概述|详细描述)\s*[:：]?\s*/u;
const otherSection = /^(?:图片类型|具体细节|表达含义|发图人(?:的)?(?:可能)?心情|发图人的可能心情和意图|发图心情|心情和意图|原绘画要求核对|要求核对|总结|结论|综合评价|整体评价|回答用户问题|不足与缺点|原因与修改建议|优化方案|分类|粗分类|生成代码|绘图代码|源代码|代码)(?:\s+|\s*[:：]|$)/u;
const introduction = /^(?:(?:好的|当然|可以)[，,。！!：:]|(?:以下|下面|这是(?:一份)?(?:对|关于)).*(?:分析|描述|五部分|五个部分)|(?:图片|图像|识图)(?:分析|描述)(?:结果|如下|报告)?\s*[:：]?$|(?:根据|按照|按要求|对这?张?图片的?).*(?:分析|描述|检查)|我(?:将|会|来).*(?:分析|描述))/u;

function shortSummary(value: string): string {
  const cleaned = value.replace(firstSection, '')
    .replace(/^(?:\d+\s*[.、)）]\s*)?主体与外观特征\s*[:：]?\s*/u, '')
    .replace(/^(?:主体(?:及数量)?|画面主体|主体数量|主体与数量|主体与外观|数量与造型)\s*[:：]\s*/u, '')
    // Mechanical boilerplate removal only: retain the actual noun phrase, do not
    // infer a new title or rewrite the stored full description.
    .replace(/^(?:(?:画面整体设计为|画面主体为)\s*(?:一张|一幅)?|这是一张|画面是一张)\s*/u, '')
    .replace(/[，,；;]\s*(?:具体)?(?:画面|图片)?(?:内容)?描述如下\s*[:：]?\s*$/u, '').trim();
  // Select a meaningful first sentence/clause rather than slicing the full description.
  const sentence = cleaned.split(/(?<=[。！？!?])\s*|[\n]/u)[0]?.trim() ?? '';
  const characters = Array.from(sentence);
  if (characters.length <= 48) return sentence;
  const clause = sentence.split(/[，,；;：:]/u).find(part => part.trim().length > 0)?.trim() ?? '';
  if (clause && Array.from(clause).length <= 48) return clause;
  return characters.slice(0, 47).join('') + '…';
}

/** Explicit classification markers only; words in narrative/code are not evidence. */
export function parseVisionPresentation(description: string): VisionPresentation {
  const lines = proseLines(description);
  let category: 'meme' | 'user' = 'user';
  let categoryBasis = '未见明确分类标记，旧记录暂归用户图片（待分类）';
  let inTypeSection = false;
  for (const line of lines) {
    // Support new header and the old second section, including “粗分类：表情包（…）”.
    const typeLine = line.replace(/^图片类型\s*[:：]?\s*/u, '').replace(/^[-+]\s+/u, '');
    const marker = /^(?:分类|粗分类)\s*[:：]\s*[「『“"‘']?(表情包|用户图片)(?=$|[\s」』”"’'（(，,。；;：:])/u.exec(typeLine)
      ?? (/^图片类型\s*[:：]/u.test(line) || inTypeSection
        ? /^[「『“"‘']?(表情包|用户图片)(?=$|[\s」』”"’'（(，,。；;：:])/u.exec(typeLine) : null);
    if (marker) {
      category = marker[1] === '表情包' ? 'meme' : 'user';
      categoryBasis = `识图描述明确分类：${marker[1]}`;
      break;
    }
    if (/^图片类型\s*[:：]?\s*$/u.test(line)) inTypeSection = true;
    else if (firstSection.test(line) || otherSection.test(line)) inTypeSection = false;
  }

  const explicit = lines.find(line => /^简述\s*[:：]/u.test(line));
  const first = lines.findIndex(line => firstSection.test(line));
  let summary = explicit ? shortSummary(explicit.replace(/^简述\s*[:：]\s*/u, '')) : '';
  if (!summary && first >= 0) {
    const section = lines[first]!.replace(firstSection, '');
    summary = shortSummary(section);
    if (!summary) {
      for (const next of lines.slice(first + 1)) {
        if (next==='\u0000heading' || otherSection.test(next)) break;
        const sentence=next.split(/(?<=[。！？!?])\s*/u)[0] ?? '';
        if (introduction.test(sentence)) continue;
        summary=shortSummary(sentence);
        if (summary) break;
      }
    }
  }
  if (!summary && first < 0) {
    // Legacy unstructured prose only. Never turn type/mood/code sections into a summary.
    for (const line of lines) {
      if (otherSection.test(line)) break;
      if (line==='\u0000heading') continue;
      const sentence=line.split(/(?<=[。！？!?])\s*/u)[0] ?? '';
      if (/^(?:简述\s*[:：]?|图片分析|图像分析|识图结果|分析结果|五部分分析|详细分析)\s*[:：]?$/u.test(sentence) || introduction.test(sentence)) continue;
      summary = shortSummary(sentence);
      if (summary) break;
    }
  }
  return { summary: summary || '暂无可用画面简述', category, categoryBasis };
}

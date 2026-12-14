// Pure authoritative sticker-report metadata projection. Body and fenced examples are not rewritten.
export type StickerMetadataKey = 'summary' | 'category' | 'emotions';

/** Remove an explicit appended usage/tag clause, but preserve verbatim text quoted from the image. */
export function visualStickerSummary(summary: string): string {
  const closing: Record<string,string> = { '“':'”', '‘':'’', '「':'」', '『':'』', '《':'》', '"':'"', '`':'`' };
  const quotes: string[] = [];
  const suffix = /^(?:用于|可用于|适合(?:于|用来|在|表达)?|可以用来|用来|常用于|可用作(?=群聊|聊天|回复|表情包)|(?:使用场景|适用场景|使用情境|适用情境|用途|情绪标签|情绪大类|情绪|标签)\s*[:：])/u;
  let afterSeparator = false;
  for (let i = 0; i < summary.length; i++) {
    const char = summary[i]!;
    if (char === quotes.at(-1)) { quotes.pop(); afterSeparator = false; continue; }
    if (Object.hasOwn(closing, char)) { quotes.push(closing[char]!); afterSeparator = false; continue; }
    if (quotes.length) continue;
    if (afterSeparator && /[用可适常使情标]/u.test(char) && suffix.test(summary.slice(i))) {
      const visual = summary.slice(0,i).trim().replace(/[，,；;]+$/u,'').trimEnd();
      if (visual) return visual;
    }
    if (/[，,。；;！!？?\r\n]/u.test(char)) afterSeparator = true;
    else if (!/\s/u.test(char)) afterSeparator = false;
  }
  return summary.trim();
}
export function stickerReportLines(description:string):Array<{line:string;key?:StickerMetadataKey;value?:string}> {
  let fence='';
  return description.replace(/\r\n?/g,'\n').split('\n').map(line=>{
    const marker=/^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if(marker){if(!fence)fence=marker;else if(marker[0]===fence[0] && marker.length>=fence.length)fence='';return {line};}
    if(fence || /^(?: {4,}|\t+)\S/.test(line))return {line};
    const match=/^\s*(?:(?:#{1,6}\s*)|(?:[-+]\s+)|(?:\d+[.、)）]\s*))?(?:\*\*)?(简述|分类|粗分类|情绪(?:标签|大类)?)(?:\*\*)?\s*[:：]\s*(.*)$/.exec(line);
    if(!match)return {line};
    return {line,key:match[1]==='简述'?'summary':/分类$/.test(match[1]!)?'category':'emotions',value:match[2]!.replace(/^\*\*\s*/, '')};
  });
}
export function projectStickerReport(description:string,summary:string,category:'meme'|'user',emotions:string[]):string {
  // No fabricated vision report for an imported image that has never been described.
  if(!description.trim())return description;
  const body=stickerReportLines(description).filter(line=>!line.key).map(line=>line.line).join('\n');
  return `简述：${summary}\n分类：${category==='meme'?'表情包':'用户图片'}\n情绪标签：${emotions.join('、')}`+(body ? '\n'+body : '');
}

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { VisionDescription } from '../src/components/VisionDescription';
import { formatVisionDescription, visionCategory, visionSummary } from '../src/lib/vision-presentation';

describe('frontend-only vision presentation', () => {
  it('recovers flattened headings, lists and rules without changing source', () => {
    const source = '### 1. 图片内容 * 一只猫 * 蓝色背景 --- ### 2. 图片文字 * 你好';
    const before = source;
    expect(formatVisionDescription(source)).toEqual([
      { kind: 'heading', level: 3, text: '1. 图片内容' },
      { kind: 'list', ordered: false, items: ['一只猫', '蓝色背景'] },
      { kind: 'rule' }, { kind: 'heading', level: 3, text: '2. 图片文字' },
      { kind: 'list', ordered: false, items: ['你好'] },
    ]);
    expect(source).toBe(before);
    expect(formatVisionDescription('### 1. 标题 * 第一项 --- ###2.第二节 * 第二项')).toEqual([
      { kind: 'heading', level: 3, text: '1. 标题' }, { kind: 'list', ordered: false, items: ['第一项'] },
      { kind: 'rule' }, { kind: 'heading', level: 3, text: '2.第二节' }, { kind: 'list', ordered: false, items: ['第二项'] },
    ]);
  });
  it('splits only known flattened recognition headings from following body prose', () => {
    const names = ['大概内容', '图片类型', '具体细节', '表达含义', '发图人的可能心情和意图', '发图人可能心情和意图', '实际画面', '回答用户问题', '不足与缺点', '原因与修改建议', '优化方案'];
    for (const [index, name] of names.entries()) {
      const title = `${index + 1}. ${name}`;
      for (const source of [`### ${title} 这是正文。仍应为普通段落。`, `${title}\n这是正文。仍应为普通段落。`, `${title} 这是正文。仍应为普通段落。`]) expect(formatVisionDescription(source)).toEqual([
        { kind: 'heading', level: 3, text: title }, { kind: 'paragraph', text: '这是正文。仍应为普通段落。' },
      ]);
    }
    const source = '###1.大概内容 画面整体设计为一张横版手绘插画。画面主体分为两大部分。 ### 2. 图片类型 - 粗分类：插画 ###3.具体细节： 两侧有猫咪。';
    expect(formatVisionDescription(source)).toEqual([
      { kind: 'heading', level: 3, text: '1.大概内容' }, { kind: 'paragraph', text: '画面整体设计为一张横版手绘插画。画面主体分为两大部分。' },
      { kind: 'heading', level: 3, text: '2. 图片类型' }, { kind: 'list', ordered: false, items: ['粗分类：插画'] },
      { kind: 'heading', level: 3, text: '3.具体细节' }, { kind: 'paragraph', text: '两侧有猫咪。' },
    ]);
    expect(formatVisionDescription('### 1. 不是模板标题 长文字仍是自定义标题')).toEqual([{ kind: 'heading', level: 3, text: '1. 不是模板标题 长文字仍是自定义标题' }]);
    expect(formatVisionDescription('### 图片类型学 这个标题不应被拆开')).toEqual([{ kind: 'heading', level: 3, text: '图片类型学 这个标题不应被拆开' }]);
    expect(source).toContain('###1.大概内容 画面');
  });
  it('handles paragraphs, ordered lists, headings and blank input', () => {
    expect(formatVisionDescription('# 标题\n\n第一段\n第二行\n\n新段落\n1. 第一项\n2. 第二项')).toEqual([
      { kind: 'heading', level: 1, text: '标题' }, { kind: 'paragraph', text: '第一段\n第二行' },
      { kind: 'paragraph', text: '新段落' }, { kind: 'list', ordered: true, items: ['第一项', '第二项'] },
    ]);
    expect(formatVisionDescription('')).toEqual([]);
    expect(formatVisionDescription('甲 *强调* 与 **加粗**')).toEqual([{ kind: 'paragraph', text: '甲 *强调* 与 **加粗**' }]);
  });
  it('preserves fence newlines, indentation, CRLF and markdown-like code exactly', () => {
    const code = 'function demo() {\r\n  const x = "### 标题 * 条目 ---";\r\n\treturn x;\r\n}\r\n';
    const blocks = formatVisionDescription('### 示例\n```ts\n' + code + '```\n后文');
    expect(blocks).toEqual([{ kind: 'heading', level: 3, text: '示例' }, { kind: 'code', language: 'ts', text: code }, { kind: 'paragraph', text: '后文' }]);
    expect(formatVisionDescription('~~~txt\n  未闭合\n')).toEqual([{ kind: 'code', language: 'txt', text: '  未闭合\n' }]);
    expect(formatVisionDescription('```md\n``` shorter is content\n````\n')).toEqual([{ kind: 'code', language: 'md', text: '``` shorter is content\n' }]);
  });
  it('renders HTML, scripts, markdown links and code as safe inert text', () => {
    const html = renderToStaticMarkup(createElement(VisionDescription, { description: '### <script>alert(1)</script>\n* <img src=x onerror=alert(1)>\n\n[jump](javascript:alert(1))\n```html\n  <script>evil()</script>\n```' }));
    expect(html).toContain('&lt;script&gt;'); expect(html).toContain('&lt;img');
    expect(html).toContain('<pre'); expect(html).toContain('<code>  &lt;script&gt;evil()&lt;/script&gt;\n</code>');
    expect(html).not.toMatch(/<(?:script|img|a)[ >]/); expect(html).toContain('复制代码');
  });
  it('prefers API summaries/categories while legacy fields fall back without inventing authorship', () => {
    expect(visionSummary({ summary: ' API短描述 ', description: '旧描述' })).toBe('API短描述');
    expect(visionSummary({ description: '### 1. 图片内容 * 一只猫趴在桌上。后续描述 --- ### 2. 文字 * 喵' })).toBe('一只猫趴在桌上');
    expect(visionSummary({ description: '' })).toBe('已保存识图描述');
    expect(visionSummary({ description: '<img src=x onerror="evil()">猫咪照片' })).toBe('猫咪照片');
    expect(visionSummary({ description: '以下是详细分析：\n### 1. 大概内容\n一只猫趴在桌上。' })).toBe('一只猫趴在桌上');
    expect(visionSummary({ description: '前言不应作为摘要\n### 图片文字\n招牌写着欢迎\n### 实际画面\n* 两只猫蹲在门口。' })).toBe('两只猫蹲在门口');
    expect(visionSummary({ description: '以下是图片描述：\n\n一只猫躺在草地上。' })).toBe('一只猫躺在草地上');
    expect(visionCategory({ category: 'generated', categoryBasis: '机器人绘图记录', description: '表情包', fileName: 'x' })).toEqual({ category: 'generated', basis: '机器人绘图记录' });
    expect(visionCategory({ description: '分类：表情包', fileName: 'x' }).category).toBe('meme');
    expect(visionCategory({ description: 'category: meme', fileName: 'x' }).category).toBe('meme');
    expect(visionCategory({ description: '图片类别：用户图片', fileName: 'x' }).category).toBe('user');
    for (const description of ['猫猫表情包', 'AI风格绘画', '普通图片包含meme文字', '机器人自产图片', '分类：自产图片', 'category: generated']) {
      expect(visionCategory({ description, fileName: 'generated-123.png' }).category).toBe('user');
      expect(visionCategory({ description, fileName: 'generated-123.png' }).basis).toContain('旧记录待分类');
    }
    expect(visionCategory({ description: '', fileName: '' }).basis).toContain('不代表已确认作者');
  });
});

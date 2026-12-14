import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MEME_FIELDS, emptyMeme, memeValidation, MemeWiki } from '../src/pages/MemeWiki';

describe('local-only meme wiki', () => {
  it('uses all eight upstream string fields, not submission credentials', () => {
    expect(Object.keys(emptyMeme()).sort()).toEqual(MEME_FIELDS.map(([key]) => key).sort());
    expect(Object.values(emptyMeme()).every(value => typeof value === 'string')).toBe(true);
    expect(memeValidation(emptyMeme())).toContain('标题');
    expect(memeValidation({ ...emptyMeme(), title: '   ' })).toContain('标题');
    expect(memeValidation({ ...emptyMeme(), title: '本地梗' })).toBe('');
  });
  it('initial output is honest about unloaded state and explains privacy and licensing', () => {
    const html = renderToStaticMarkup(createElement(MemeWiki, { notify: vi.fn() }));
    expect(html).toContain('尚未取得词库列表'); expect(html).not.toContain('0 条本地词条');
    expect(html).toContain('查询命中的信息仍会随上下文发送');
    expect(html).toContain('不上传本地词条或聊天内容'); expect(html).toContain('MIT');
    expect(html).toContain('检查上游更新'); expect(html).not.toContain('上传词条</button>');
  });
});

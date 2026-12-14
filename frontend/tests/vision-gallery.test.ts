import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { VisionGallery, visionGalleryQuery, visionImageUrl, visionThumbnailUrl, visionTimestamp } from '../src/pages/VisionGallery';
import { GalleryImageCache } from '../src/lib/vision-gallery-cache';

const id = 'a'.repeat(64);
const imagePath = `/api/vision-gallery/${id}/image`;
const thumbnailPath = `/api/vision-gallery/${id}/thumbnail`;
describe('vision gallery ready-page read-only contract', () => {
  it('accepts exact same-origin thumbnail and original paths without allowing cross-purpose fallback', () => {
    expect(visionImageUrl({ id, imageUrl: imagePath })).toBe(imagePath);
    expect(visionThumbnailUrl({ id, thumbnailUrl: thumbnailPath })).toBe(thumbnailPath);
    expect(visionThumbnailUrl({ id, thumbnailUrl: imagePath })).toBeNull();
    expect(visionImageUrl({ id, imageUrl: thumbnailPath })).toBeNull();
    for (const [path, validate] of [
      [imagePath, (url: unknown, itemId = id) => visionImageUrl({ id: itemId, imageUrl: url as string | null })],
      [thumbnailPath, (url: unknown, itemId = id) => visionThumbnailUrl({ id: itemId, thumbnailUrl: url as string | null })],
    ] as const) {
      for (const url of [undefined, null, '', 'https://upstream.invalid/image?token=secret', '//upstream.invalid/x', 'data:image/png;base64,AA', 'blob:http://panel.invalid/private', 'javascript:alert(1)', 'http://127.0.0.1:3210' + path, path + '?url=secret', path + '?status=1', path + '#fragment', path.replace(/\/(image|thumbnail)$/, '/other'), path.replace(id, 'b'.repeat(64)), path + '/../image', path.replace(id, '%61')]) expect(validate(url)).toBeNull();
      for (const invalid of ['x'.repeat(64), 'a'.repeat(63), '../x', 'a'.repeat(65), '']) expect(validate(path, invalid)).toBeNull();
    }
  });
  it('encodes filters and fixes ordinary list pages at 40 without scanner/upstream arguments', () => {
    const url = new URL(visionGalleryQuery('  文件 & 猫?  ', 'group:1 & 2', 3, 'oldest', 'meme'), 'http://panel.invalid');
    expect(url.pathname).toBe('/api/vision-gallery');
    expect(Object.fromEntries(url.searchParams)).toEqual({ q: '文件 & 猫?', session: 'group:1 & 2', page: '3', pageSize: '40', sort: 'oldest', category: 'meme' });
    expect(new URL(visionGalleryQuery('', '', 1, 'newest', 'meme'), url).searchParams.get('q')).toBe('');
    for (const category of ['meme', 'user', 'generated'] as const) expect(new URL(visionGalleryQuery('', '', 1, 'newest', category), url).searchParams.get('category')).toBe(category);
  });
  it('labels Beijing timestamps and missing values honestly', () => {
    expect(visionTimestamp(Date.parse('2026-11-11T00:00:00Z'))).toBe('2026/11/11 08:00:00');
    for (const value of [0, -1, NaN, Infinity, 1e30]) expect(visionTimestamp(value)).toBe('未记录');
  });
  it('initial render has no invented totals, scanner progress, speculative pages or unsupported toggles', () => {
    const html = renderToStaticMarkup(createElement(VisionGallery));
    expect(html).toContain('尚未取得识图图片列表'); expect(html).not.toContain('已成功识图 0 张');
    for (const text of ['正在检查原图', '正在补齐', 'vision-gallery-notice', '只展示识图成功', '原图可能过期', '旧描述可能较短', '显示不可用图片', '识图分类筛选', 'role="switch"', '含隐藏项']) expect(html).not.toContain(text);
    expect(html).toContain('40'); expect(html).toContain('不自动轮询');
    expect(html).not.toContain('重新识图</button>'); expect(html).not.toContain('识图图片分页');
  });
  it('inactive render has no requests-in-progress promise or detail portal', () => {
    const html = renderToStaticMarkup(createElement(VisionGallery, { active: false }));
    expect(html).toContain('aria-busy="false"');
    expect(html).not.toContain('role="dialog"'); expect(html).not.toContain('<img');
  });
  it('renders exactly two ordered accessible tabs with user selected and one labelled panel', () => {
    const html = renderToStaticMarkup(createElement(VisionGallery));
    expect(html).toContain('role="tablist" aria-label="图片分类"');
    const tabs = [...html.matchAll(/<button[^>]*role="tab"[^>]*>[^<]*<\/button>/g)].map(match => match[0]);
    expect(tabs).toHaveLength(2);
    for (const [index, category, label] of [[0, 'user', '用户图片'], [1, 'generated', '自产图片']] as const) {
      expect(tabs[index]).toContain('id="vision-tab-' + category + '"');
      expect(tabs[index]).toContain('aria-selected="' + (index === 0 ? 'true' : 'false') + '"');
      expect(tabs[index]).toContain('aria-controls="vision-gallery-panel"');
      expect(tabs[index]).toContain('tabindex="' + (index === 0 ? '0' : '-1') + '"');
      expect(tabs[index]).toContain('>' + label + '</button>');
    }
    expect(html).toContain('role="tabpanel" aria-labelledby="vision-tab-user"');
  });
  it('thumbnail cache accepts only its endpoint and enforces the explicit 1 MiB small-image limit', async () => {
    const bytes = new Uint8Array(1024 * 1024 + 1); bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
    let requests = 0, created = 0;
    const cache = new GalleryImageCache({
      kind: 'thumbnail', maxImageBytes: 1024 * 1024,
      fetch: async () => { requests++; return new Response(bytes, { headers: { 'Content-Type': 'image/png' } }); },
      createObjectURL: () => { created++; return 'blob:must-not-create'; }, revokeObjectURL: () => {},
    });
    expect((await cache.load(id, imagePath))?.state).toBe('failed'); expect(requests).toBe(0);
    expect((await cache.load(id, thumbnailPath))?.state).toBe('limited');
    expect(requests).toBe(1); expect(created).toBe(0); expect(cache.byteSize).toBe(0); cache.clear();
  });
  it('hard caps private Blob ownership at 64 MiB even if given a larger budget', async () => {
    const bytes = new Uint8Array(8 * 1024 * 1024); bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
    const live = new Map<string, number>(), revoked: string[] = []; let sequence = 0, peak = 0;
    const cache = new GalleryImageCache({
      kind: 'original', maxBytes: 128 * 1024 * 1024,
      fetch: async () => new Response(bytes, { headers: { 'Content-Type': 'image/png' } }),
      createObjectURL: blob => { const url = 'blob:mock-' + ++sequence; live.set(url, blob.size); peak = Math.max(peak, [...live.values()].reduce((a, b) => a + b, 0)); return url; },
      revokeObjectURL: url => { revoked.push(url); live.delete(url); },
    });
    for (let index = 1; index <= 9; index++) {
      const key = index.toString(16).padStart(64, '0');
      expect((await cache.load(key, `/api/vision-gallery/${key}/image`))?.state).toBe('ready');
      expect(cache.byteSize).toBeLessThanOrEqual(64 * 1024 * 1024);
    }
    expect(sequence).toBe(9); expect(revoked).toHaveLength(1); expect(peak).toBe(64 * 1024 * 1024);
    cache.clear(); expect(cache.byteSize).toBe(0); expect(live.size).toBe(0); expect(revoked).toHaveLength(9);
  });
});

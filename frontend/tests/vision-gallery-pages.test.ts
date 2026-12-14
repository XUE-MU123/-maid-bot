import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { assertGallerySnapshot, createVisibleScan, fillVisiblePage, galleryTabKey, GALLERY_TABS, VisibleScanCache, type ProbeResult } from '../src/lib/vision-gallery-pages';
import { decodeGalleryImage, VisionGallery } from '../src/pages/VisionGallery';
import { GalleryImageCache } from '../src/lib/vision-gallery-cache';

function fixture(count: number, bad = 0) {
  const scan = createVisibleScan<number, number>();
  const list = vi.fn(async (page: number) => ({ items: Array.from({ length: count }, (_, n) => n + 1).slice((page - 1) * 40, page * 40), exhausted: page * 40 >= count, metadata: count }));
  const probe = vi.fn(async (item: number): Promise<ProbeResult> => item <= bad ? 'bad' : 'visible');
  const options = { list, probe, valid: () => true };
  return { scan, list, probe, options };
}
describe('decoded-visible pagination', () => {
  it('does not fabricate a page or pager for empty and all-bad candidates', async () => {
    for (const [count, bad] of [[0, 0], [81, 81]]) {
      const { scan, options } = fixture(count, bad);
      expect(await fillVisiblePage(scan, options)).toBeUndefined();
      expect(scan.pages).toEqual([]); expect(scan.exhausted).toBe(true);
    }
  });
  it('scans past 25 leading bad originals to obtain 40 successes, with at most3 overscan', async () => {
    const { scan, options, list, probe } = fixture(100, 25);
    const first = await fillVisiblePage(scan, options);
    expect(first?.items).toEqual(Array.from({ length: 40 }, (_, index) => index + 26));
    expect(first).toMatchObject({ number: 1, exhausted: false, limited: false });
    expect(list.mock.calls.map(args => args[0])).toEqual([1, 2]);
    expect(probe.mock.calls.length).toBeGreaterThanOrEqual(65);
    expect(probe.mock.calls.length).toBeLessThanOrEqual(68);
    const second = await fillVisiblePage(scan, options);
    expect(second?.items).toEqual(Array.from({ length: 35 }, (_, index) => index + 66));
    expect(second).toMatchObject({ number: 2, exhausted: true });
    expect(new Set(scan.pages.flatMap(page => page.items)).size).toBe(75);
    expect(probe).toHaveBeenCalledTimes(100);
    const before = [list.mock.calls.length, probe.mock.calls.length];
    expect(scan.pages[0]).toBe(first); // Back-navigation reads retained pages, never calls fill.
    expect([list.mock.calls.length, probe.mock.calls.length]).toEqual(before);
  });
  it('checks browser decode, not fetched bytes, and preserves order under four async lanes', async () => {
    const { scan, options } = fixture(90);
    let active = 0, maximum = 0;
    const probe = vi.fn(async (item: number): Promise<ProbeResult> => {
      active++; maximum = Math.max(maximum, active);
      await Promise.resolve(); active--;
      return item % 3 === 0 ? 'bad' : 'visible'; // e.g. bytes valid but browser decode rejected.
    });
    const page = await fillVisiblePage(scan, { ...options, probe });
    expect(page?.items).toEqual(Array.from({ length: 60 }, (_, n) => n + 1).filter(n => n % 3 !== 0));
    expect(maximum).toBe(4);
  });
  it('never scans/downloads the full library to fill an ordinary page', async () => {
    const { scan, options, list, probe } = fixture(10000);
    expect((await fillVisiblePage(scan, options))?.items).toHaveLength(40);
    expect(list).toHaveBeenCalledTimes(1); expect(probe).toHaveBeenCalledTimes(40);
    expect(scan.candidates).toHaveLength(0);
  });
  it('turns a subsequent all-bad tail into terminal previous page rather than an empty new page', async () => {
    const { scan, options } = fixture(80);
    const first = await fillVisiblePage(scan, { ...options, probe: async n => n <= 40 ? 'visible' : 'bad' });
    expect(first?.exhausted).toBe(false);
    expect(await fillVisiblePage(scan, { ...options, probe: async () => 'bad' })).toBeUndefined();
    expect(scan.pages).toHaveLength(1); expect(first?.exhausted).toBe(true);
  });
  it('halts at local capacity, does not mark the original bad or sweep subsequent pages', async () => {
    const { scan, options, list } = fixture(1000);
    const probe = vi.fn(async (n: number): Promise<ProbeResult> => n === 5 ? 'limited' : 'visible');
    const page = await fillVisiblePage(scan, { ...options, probe });
    expect(page).toMatchObject({ number: 1, items: [1, 2, 3, 4], limited: true, exhausted: false });
    expect(scan.candidates[0]).toEqual({ item: 5, result: 'limited' });
    expect(list).toHaveBeenCalledTimes(1); expect(probe).toHaveBeenCalledTimes(8);
    expect(await fillVisiblePage(scan, { ...options, probe })).toBeUndefined();
    expect(scan.pages).toHaveLength(1); expect(scan.pages[0].limited).toBe(true);
    expect(probe).toHaveBeenCalledTimes(8);
  });
  it('keeps the prior page and back navigation if capacity fails before any next-page image', async () => {
    const { scan, options } = fixture(100);
    const first = await fillVisiblePage(scan, options);
    expect(await fillVisiblePage(scan, { ...options, probe: async () => 'limited' })).toBeUndefined();
    expect(scan.pages).toEqual([first]); expect(first?.limited).toBe(true);
    expect(first?.items).toHaveLength(40); expect(scan.nextVisiblePage).toBe(2);
    expect(scan.candidates[0].item).toBe(41);
  });
  it('deduplicates candidate overlaps by image ID without duplicate visible indices or byte probes', async () => {
    const scan = createVisibleScan<number, number>();
    const list = vi.fn(async (page: number) => ({
      items: Array.from({ length: 40 }, (_, index) => index + (page === 1 ? 1 : 40)),
      exhausted: page === 2, metadata: 80,
    }));
    const probe = vi.fn(async (): Promise<ProbeResult> => 'visible');
    const options = { list, probe, valid: () => true, key: (item: number) => String(item) };
    const first = await fillVisiblePage(scan, options), second = await fillVisiblePage(scan, options);
    expect(first?.items).toEqual(Array.from({ length: 40 }, (_, index) => index + 1));
    expect(second?.items).toEqual(Array.from({ length: 39 }, (_, index) => index + 41));
    expect(second?.exhausted).toBe(true); expect(probe).toHaveBeenCalledTimes(79);
    expect(new Set(scan.pages.flatMap(page => page.items)).size).toBe(79);
  });
  it('bounds the scan dedup ledger at10000 unique candidates and asks for refresh rather than forgetting IDs', async () => {
    const { scan, options } = fixture(20_000);
    for (let n = 0; n < 10_000; n++) scan.seen.add(`old-${n}`);
    await expect(fillVisiblePage(scan, { ...options, key: String })).rejects.toThrow('扫描上限');
    expect(scan.seen.size).toBe(10_000); expect(scan.nextCandidatePage).toBe(1);
  });
  it('detects total or stable snapshot changes before mixing candidate generations', () => {
    expect(() => assertGallerySnapshot(undefined, { total: 90, snapshot: 'a' })).not.toThrow();
    expect(() => assertGallerySnapshot({ total: 90 }, { total: 90 })).not.toThrow();
    expect(() => assertGallerySnapshot({ total: 90, snapshot: 'a' }, { total: 90, snapshot: 'a' })).not.toThrow();
    expect(() => assertGallerySnapshot({ total: 90 }, { total: 89 })).toThrow('图片列表已变化');
    expect(() => assertGallerySnapshot({ total: 90, snapshot: 'a' }, { total: 90, snapshot: 'b' })).toThrow('图片列表已变化');
  });
  it('rejects old generation results before mutating ordered candidates', async () => {
    const { scan, options } = fixture(100);
    let valid = true;
    const promise = fillVisiblePage(scan, { ...options, valid: () => valid });
    valid = false;
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(scan.nextCandidatePage).toBe(1); expect(scan.pages).toEqual([]);
  });
  it('keeps filter/category/sort scans independent, globally bounds12 visible pages and resets refresh', async () => {
    const cache = new VisibleScanCache<number, number>();
    const a = cache.get('meme:q:session:newest'), b = cache.get('generated:q:session:oldest');
    expect(a).not.toBe(b); a.nextCandidatePage = 3;
    expect(cache.get('meme:q:session:newest').nextCandidatePage).toBe(3);
    expect(b.nextCandidatePage).toBe(1);
    for (let number = 1; number <= 13; number++) a.pages.push({ number, items: [number], exhausted: false, limited: false });
    a.nextVisiblePage = 14; cache.trim(a);
    expect(a.pages).toHaveLength(12); expect(a.pages[0].number).toBe(2);
    expect(a.nextVisiblePage).toBe(14); expect(a.nextCandidatePage).toBe(3);
    cache.clear(); expect(cache.get('meme:q:session:newest').nextCandidatePage).toBe(1);
  });
});
describe('browser decode gate', () => {
  it('waits for actual decode, rejects decode failure, and ignores completion after abort', async () => {
    let element: { onload: (() => void) | null; onerror: (() => void) | null; naturalWidth: number; src: string; decode: () => Promise<void>; removeAttribute: () => void };
    let rejectDecode: (reason: Error) => void = () => {};
    class FakeImage {
      onload = null; onerror = null; naturalWidth = 640; src = '';
      decode = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectDecode = reject; }));
      removeAttribute = vi.fn();
      constructor() { element = this; }
    }
    vi.stubGlobal('Image', FakeImage);
    try {
      const controller = new AbortController();
      const first = decodeGalleryImage('blob:decode-failure', controller.signal);
      let settled = false; void first.then(() => { settled = true; });
      element!.onload?.(); await Promise.resolve(); expect(settled).toBe(false);
      rejectDecode(new Error('invalid image body')); expect(await first).toBe(false);
      const second = decodeGalleryImage('blob:old-generation', controller.signal);
      element!.onload?.(); controller.abort(); expect(await second).toBe(false);
      expect(element!.removeAttribute).toHaveBeenCalledWith('src');
    } finally { vi.unstubAllGlobals(); }
  });
});
describe('local capacity is not a broken original', () => {
  it('keeps pinned originals and does not persist capacity or oversize as image failures', async () => {
    const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
    let serial = 0;
    const revoke = vi.fn();
    const request = vi.fn<typeof fetch>(async () => new Response(png, { headers: { 'Content-Type': 'image/png' } }));
    const cache = new GalleryImageCache({ maxBytes: png.length, fetch: request, createObjectURL: () => `blob:${++serial}`, revokeObjectURL: revoke });
    const id = (n: number) => n.toString(16).padStart(64, '0');
    const path = (n: number) => `/api/vision-gallery/${id(n)}/image`;
    await cache.load(id(1), path(1)); cache.setPinned([id(1), id(2)]);
    expect(await cache.load(id(2), path(2))).toMatchObject({ state: 'limited' });
    expect(cache.peek(id(2))).toBeUndefined(); expect(cache.peek(id(1))?.state).toBe('ready');
    expect(cache.byteSize).toBe(png.length); expect(revoke).not.toHaveBeenCalled();
    request.mockResolvedValueOnce(new Response(png, { headers: { 'Content-Type': 'image/png', 'Content-Length': String(9 * 1024 * 1024) } }));
    expect(await cache.load(id(3), path(3))).toMatchObject({ state: 'limited' });
    expect(cache.peek(id(3))).toBeUndefined(); cache.clear(); expect(revoke).toHaveBeenCalledTimes(1);
  });
});
describe('gallery category tabs', () => {
  it('offers exactly two semantic tabs, defaulting to user, with no meme tab', () => {
    expect(GALLERY_TABS.map(tab => tab.value)).toEqual(['user', 'generated']);
    const html = renderToStaticMarkup(createElement(VisionGallery));
    expect(html.match(/role="tab"/g)).toHaveLength(2);
    expect(html).toContain('role="tablist"');
    expect(html).toContain('role="tab" aria-selected="true" aria-controls="vision-gallery-panel" tabindex="0">用户图片');
    expect(html).not.toContain('>表情包</button>');
    expect(html.indexOf('>用户图片</button>')).toBeLessThan(html.indexOf('>自产图片</button>'));
    expect(html).not.toContain('显示不可用'); expect(html).not.toContain('识图分类筛选');
    expect(html).not.toContain('识图图片分页'); expect(html).not.toContain('共 0');
  });
  it('supports arrow wrap, Home/End, and native Enter/Space/click buttons', () => {
    expect(galleryTabKey(0, 'ArrowLeft')).toBe(1); expect(galleryTabKey(1, 'ArrowRight')).toBe(0);
    expect(galleryTabKey(1, 'Home')).toBe(0); expect(galleryTabKey(0, 'End')).toBe(1);
    expect(galleryTabKey(1, 'Enter')).toBeUndefined(); expect(galleryTabKey(1, ' ')).toBeUndefined();
  });
});

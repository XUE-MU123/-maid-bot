import { afterEach, describe, expect, it, vi } from 'vitest';
import { GalleryImageCache, GalleryPageCache } from '../src/lib/vision-gallery-cache';

const id = (n: number) => n.toString(16).padStart(64, '0');
const path = (n: number) => `/api/vision-gallery/${id(n)}/image`;
const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);
const response = () => new Response(png, { headers: { 'Content-Type': 'image/png' } });
function fixture(options: ConstructorParameters<typeof GalleryImageCache>[0] = {}) {
  let serial = 0;
  const request = vi.fn<typeof fetch>(async () => response());
  const create = vi.fn(() => `blob:fixture-${++serial}`), revoke = vi.fn();
  const cache = new GalleryImageCache({ fetch: request, createObjectURL: create, revokeObjectURL: revoke, ...options });
  return { cache, request, create, revoke };
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('component-only gallery page LRU', () => {
  it('touches visited entries and evicts the least recent at 12 pages', () => {
    const cache = new GalleryPageCache<number>();
    for (let n = 1; n <= 12; n++) cache.set(String(n), n);
    expect(cache.get('1')).toBe(1); cache.set('13', 13);
    expect(cache.size).toBe(12); expect(cache.get('2')).toBeUndefined(); expect(cache.get('1')).toBe(1);
    cache.clear(); expect(cache.size).toBe(0);
  });
  it('rejects page capacities beyond the hard maximum', () => {
    for (const capacity of [0, -1, 13, Infinity]) expect(() => new GalleryPageCache(capacity)).toThrow();
  });
});

describe('bounded protected gallery image bytes', () => {
  it('isolates thumbnail/original keys, pins, failures and retries even for the same ID', async () => {
    const { cache, request, revoke } = fixture();
    const thumbnail = path(1).replace('/image', '/thumbnail');
    const thumb = await cache.load(id(1), thumbnail, 'thumbnail');
    const original = await cache.load(id(1), path(1));
    expect(thumb?.state).toBe('ready'); expect(original?.state).toBe('ready');
    expect(cache.peek(id(1), 'thumbnail')).toBe(thumb); expect(cache.peek(id(1))).toBe(original);
    expect(cache.size).toBe(2); expect(request).toHaveBeenCalledTimes(2);
    if (thumb?.state !== 'ready') throw new Error('fixture');
    cache.markFailed(id(1), thumb.url, 'bad thumbnail', 'thumbnail');
    expect(cache.peek(id(1))).toBe(original); expect(revoke).toHaveBeenCalledWith(thumb.url);
    await cache.retry(id(1), thumbnail, 'thumbnail');
    expect(request).toHaveBeenCalledTimes(3); expect(cache.peek(id(1))).toBe(original); cache.clear();
  });
  it('requires an exact thumbnail path and streams at most 1 MiB regardless of configured 8 MiB', async () => {
    const { cache, request, create } = fixture({ kind: 'thumbnail', maxImageBytes: 8 * 1024 * 1024 });
    const thumb = path(1).replace('/image', '/thumbnail');
    for (const invalid of [path(1), thumb + '?status=1', thumb + '#x', 'https://panel.invalid' + thumb, path(2).replace('/image', '/thumbnail')]) expect((await cache.load(id(1), invalid))?.state).toBe('failed');
    expect(request).not.toHaveBeenCalled();
    const cancel = vi.fn(); let sent = 0;
    request.mockResolvedValueOnce(new Response(new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(512 * 1024)); sent++; }, cancel }), { headers: { 'Content-Type': 'image/png' } }));
    expect(await cache.load(id(1), thumb)).toMatchObject({ state: 'limited', reason: expect.stringContaining('1 MiB') });
    expect(cancel).toHaveBeenCalledTimes(1); expect(sent).toBeLessThanOrEqual(4); expect(create).not.toHaveBeenCalled(); cache.clear();
  });
  it('advances any free lane without waiting for the first hanging request', async () => {
    const { cache, request } = fixture({ kind: 'thumbnail' });
    request.mockImplementationOnce(() => new Promise(() => {}));
    const pending = Array.from({ length: 12 }, (_, n) => cache.load(id(n + 1), path(n + 1).replace('/image', '/thumbnail')));
    expect((await pending[11])?.state).toBe('ready'); expect(request).toHaveBeenCalledTimes(12);
    expect(cache.peek(id(1))).toBeUndefined(); cache.abortPending(); expect(await pending[0]).toBeUndefined(); cache.clear();
  });
  it('deduplicates pending and cached bytes, with exact same-origin credentials and no HTTP cache changes', async () => {
    const { cache, request, create } = fixture();
    const one = cache.load(id(1), path(1)), two = cache.load(id(1), path(1));
    expect(one).toBe(two);
    const image = await one; expect(image).toMatchObject({ state: 'ready', bytes: png.length });
    expect(await cache.load(id(1), path(1))).toBe(image);
    expect(request).toHaveBeenCalledTimes(1); expect(create).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(path(1), { credentials: 'same-origin', redirect: 'error', signal: expect.any(AbortSignal) });
    cache.clear();
  });
  it('rejects arbitrary URLs without fetch and enforces response origin', async () => {
    const { cache, request } = fixture();
    for (const url of ['https://evil.invalid/image', path(1) + '?url=secret', path(2), 'data:image/png,123'])
      expect((await cache.load(id(1), url))?.state).toBe('failed');
    expect(request).not.toHaveBeenCalled();
    vi.stubGlobal('location', { origin: 'http://panel.invalid' });
    const upstream = response(); Object.defineProperty(upstream, 'url', { value: 'https://evil.invalid/image' });
    request.mockResolvedValueOnce(upstream);
    expect(await cache.load(id(1), path(1))).toMatchObject({ state: 'failed', reason: '原图响应来源不合法' });
    cache.clear();
  });
  it('evicts byte/count LRU entries, revokes once, and touches revisits', async () => {
    const { cache, revoke } = fixture({ maxImages: 2, maxBytes: png.length * 2 });
    await cache.load(id(1), path(1)); await cache.load(id(2), path(2)); cache.get(id(1));
    await cache.load(id(3), path(3));
    expect(cache.peek(id(2))).toBeUndefined(); expect(cache.peek(id(1))?.state).toBe('ready');
    expect(cache.size).toBe(2); expect(cache.byteSize).toBe(24); expect(revoke.mock.calls).toEqual([['blob:fixture-2']]);
    cache.clear(); expect(cache.byteSize).toBe(0); expect(cache.size).toBe(0); expect(revoke).toHaveBeenCalledTimes(3);
    cache.clear(); expect(revoke).toHaveBeenCalledTimes(3);
  });
  it('does not revoke pinned originals or persist capacity limits as broken images', async () => {
    const { cache, request, revoke } = fixture({ maxBytes: png.length, maxImages: 3 });
    await cache.load(id(1), path(1)); cache.setPinned([id(1), id(2)]);
    expect(await cache.load(id(2), path(2))).toMatchObject({ state: 'limited', reason: expect.stringContaining('缓存已满') });
    expect(cache.peek(id(1))?.state).toBe('ready'); expect(revoke).not.toHaveBeenCalled();
    expect(cache.peek(id(2))).toBeUndefined(); expect(request).toHaveBeenCalledTimes(2); expect(cache.byteSize).toBe(png.length);
    // The visible scanner halts at this candidate; it does not call load again.
    // Releasing pins permits a later explicit retry, without a sticky bad-original marker.
    cache.setPinned([]); expect((await cache.load(id(2), path(2)))?.state).toBe('ready');
    expect(request).toHaveBeenCalledTimes(3); expect(cache.byteSize).toBe(png.length);
    cache.clear();
  });
  it('keeps image entry count bounded even if every entry is pinned', async () => {
    const { cache } = fixture({ maxImages: 1 });
    cache.setPinned([id(1), id(2)]); await cache.load(id(1), path(1));
    expect((await cache.load(id(2), path(2)))?.state).toBe('limited');
    expect(cache.peek(id(2))).toBeUndefined(); expect(cache.size).toBe(1); cache.clear();
  });
  it('retains failures and rejects stale decode callbacks after refresh', async () => {
    const { cache, request, revoke } = fixture();
    const old = await cache.load(id(1), path(1)); if (old?.state !== 'ready') throw new Error('fixture');
    expect(cache.markFailed(id(1), old.url, 'decode failed')).toBe(true);
    expect(await cache.load(id(1), path(1))).toMatchObject({ state: 'failed', reason: 'decode failed' });
    expect(request).toHaveBeenCalledTimes(1); expect(revoke).toHaveBeenCalledTimes(1);
    cache.clear(); const fresh = await cache.load(id(1), path(1));
    expect(cache.markFailed(id(1), old.url, 'stale')).toBe(false); expect(cache.peek(id(1))).toBe(fresh);
    cache.clear();
  });
  it('rejects MIME/magic mismatches including SVG, HTML and disguised data', async () => {
    const { cache, request, create } = fixture();
    for (const [index, type] of ['image/svg+xml', 'text/html', 'application/octet-stream', 'image/jpeg', 'image/webp', 'image/gif'].entries()) {
      request.mockResolvedValueOnce(new Response(png, { headers: { 'Content-Type': type } }));
      expect((await cache.load(id(index + 1), path(index + 1)))?.state).toBe('failed');
    }
    request.mockResolvedValueOnce(new Response('<html>not png</html>', { headers: { 'Content-Type': 'image/png' } }));
    expect((await cache.load(id(10), path(10)))?.state).toBe('failed');
    expect(create).not.toHaveBeenCalled(); cache.clear();
  });
  it('accepts only the four sane MIME and matching signatures', async () => {
    const { cache, request } = fixture();
    const fixtures: [string, number[]][] = [
      ['image/jpeg', [255, 216, 255, 224]], ['image/gif', [71, 73, 70, 56, 57, 97]],
      ['image/webp', [82, 73, 70, 70, 0, 0, 0, 0, 87, 69, 66, 80]],
    ];
    for (const [index, [type, bytes]] of fixtures.entries()) {
      request.mockResolvedValueOnce(new Response(Uint8Array.from(bytes), { headers: { 'Content-Type': type } }));
      expect((await cache.load(id(index + 1), path(index + 1)))?.state).toBe('ready');
    }
    cache.clear();
  });
  it('checks Content-Length early and bounds streaming bytes without a length', async () => {
    const { cache, request, create } = fixture({ maxImageBytes: 16 });
    const earlyCancel = vi.fn();
    request.mockResolvedValueOnce(new Response(new ReadableStream({ cancel: earlyCancel }), { headers: { 'Content-Type': 'image/png', 'Content-Length': '100' } }));
    expect((await cache.load(id(1), path(1)))?.state).toBe('limited'); expect(earlyCancel).toHaveBeenCalledTimes(1);
    const cancel = vi.fn(); let chunks = 0;
    request.mockResolvedValueOnce(new Response(new ReadableStream({ pull(controller) { controller.enqueue(png); chunks++; }, cancel }), { headers: { 'Content-Type': 'image/png' } }));
    expect((await cache.load(id(2), path(2)))?.state).toBe('limited');
    expect(cache.peek(id(1))).toBeUndefined(); expect(cache.peek(id(2))).toBeUndefined();
    expect(cancel).toHaveBeenCalledTimes(1); expect(chunks).toBeLessThanOrEqual(3); expect(create).not.toHaveBeenCalled(); expect(cache.byteSize).toBe(0);
    cache.clear();
  });
  it('starts only four lanes, times out with fake clock, and cancels all timers', async () => {
    vi.useFakeTimers();
    const { cache, request } = fixture();
    const signals: AbortSignal[] = [];
    request.mockImplementation((_url, options) => { signals.push(options!.signal!); return new Promise(() => {}); });
    const promises = Array.from({ length: 8 }, (_, index) => cache.load(id(index + 1), path(index + 1)));
    expect(request).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(request).toHaveBeenCalledTimes(8); expect(signals.slice(0, 4).every(signal => signal.aborted)).toBe(true);
    expect((await promises[0])?.state).toBe('failed');
    cache.clear(); expect(await promises[7]).toBeUndefined(); expect(vi.getTimerCount()).toBe(0);
  });
  it('aborts queued and streaming requests but retains completed bytes across view changes', async () => {
    const { cache, request, revoke } = fixture();
    await cache.load(id(1), path(1));
    const cancel = vi.fn();
    request.mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) { controller.enqueue(png); }, cancel }), { headers: { 'Content-Type': 'image/png' } }));
    const stalled = cache.load(id(2), path(2));
    await new Promise(resolve => setTimeout(resolve, 0));
    cache.abortPending(); expect(await stalled).toBeUndefined();
    expect(cancel).toHaveBeenCalledTimes(1); expect(cache.peek(id(1))?.state).toBe('ready'); expect(revoke).not.toHaveBeenCalled();
    cache.clear();
  });
  it('clear is reusable under StrictMode and late old fetches/timeouts cannot delete fresh entries', async () => {
    vi.useFakeTimers();
    const { cache, request, create } = fixture();
    let release!: (response: Response) => void;
    request.mockImplementationOnce(() => new Promise(done => { release = done; }));
    const stale = cache.load(id(1), path(1)); cache.clear(); expect(await stale).toBeUndefined();
    const fresh = await cache.load(id(1), path(1)); release(response());
    await vi.advanceTimersByTimeAsync(31_000);
    expect(cache.peek(id(1))).toBe(fresh); expect(create).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
    cache.clear();
  });
  it('401 clears/revokes/aborts immediately without caching a normal image failure', async () => {
    const expired = vi.fn(); const { cache, request, revoke } = fixture({ onAuthExpired: expired });
    await cache.load(id(1), path(1));
    request.mockResolvedValueOnce(new Response('not even JSON', { status: 401 }));
    expect(await cache.load(id(2), path(2))).toBeUndefined();
    expect(expired).toHaveBeenCalledTimes(1); expect(revoke).toHaveBeenCalledWith('blob:fixture-1');
    expect(cache.size).toBe(0); expect(cache.byteSize).toBe(0); cache.clear();
  });
});

import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A deterministic hook host executes the real page/effects without DOM or browser.
// UI children remain React elements; transport is real GalleryImageCache + mocked fetch.
const host = vi.hoisted(() => ({ slots: [] as any[], cursor: 0, effects: [] as (() => void)[], dirty: false }));
vi.mock('react', async importOriginal => {
  const real = await importOriginal<typeof import('react')>();
  return { ...real,
    useState(initial: any) {
      const index = host.cursor++;
      if (!(index in host.slots)) host.slots[index] = typeof initial === 'function' ? initial() : initial;
      return [host.slots[index], (next: any) => {
        const value = typeof next === 'function' ? next(host.slots[index]) : next;
        if (!Object.is(value, host.slots[index])) { host.slots[index] = value; host.dirty = true; }
      }];
    },
    useRef(initial: any) {
      const index = host.cursor++;
      return host.slots[index] ??= { current: initial };
    },
    useEffect(effect: () => void | (() => void), deps: unknown[]) {
      const index = host.cursor++, old = host.slots[index];
      if (old && deps.length === old.deps.length && deps.every((value, n) => Object.is(value, old.deps[n]))) return;
      const slot = { deps, cleanup: old?.cleanup }; host.slots[index] = slot;
      host.effects.push(() => { slot.cleanup?.(); slot.cleanup = effect(); });
    },
  };
});
import { VisionGallery } from '../src/pages/VisionGallery';

const id = (n: number) => n.toString(16).padStart(64, '0');
const item = (n: number) => ({ id: id(n), description: `描述${n}`, fileName: `图片${n}.png`, imageUrl: `/api/vision-gallery/${id(n)}/image`, thumbnailUrl: `/api/vision-gallery/${id(n)}/thumbnail` });
const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
function nodes(tree: any): any[] {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!tree || typeof tree !== 'object') return [];
  return [tree, ...nodes(tree.props?.children), ...nodes(tree.props?.action)];
}
let active = true, tree: ReactElement;
function render() {
  for (let n = 0; n < 30; n++) {
    host.cursor = 0; host.dirty = false; tree = VisionGallery({ active });
    host.effects.splice(0).forEach(run => run());
    if (!host.dirty) return tree;
  }
  throw new Error('Unexpected render loop');
}
async function settle(ms = 0) { await vi.advanceTimersByTimeAsync(ms); render(); }
const all = () => nodes(tree);
const entries = () => all().filter(n => n.props?.className === 'vision-gallery-entry');
const click = (label: string) => {
  const text = (value: any): string => Array.isArray(value) ? value.map(text).join('') : typeof value === 'string' ? value : value?.props ? text(value.props.children) : '';
  const element = all().find(n => n.props?.onClick && (n.props?.['aria-label'] === label || text(n.props?.children) === label));
  if (!element) throw new Error(`Missing button ${label}`);
  element.props.onClick({ currentTarget: null }); render();
};
let request: ReturnType<typeof vi.fn<typeof fetch>>, revoke: ReturnType<typeof vi.fn>;
const requested = (part: string) => request.mock.calls.filter(([url]) => String(url).includes(part));
beforeEach(() => {
  vi.useFakeTimers(); host.slots = []; host.effects = []; host.cursor = 0; host.dirty = false; active = true;
  const events = new EventTarget();
  vi.stubGlobal('window', { addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events), dispatchEvent: events.dispatchEvent.bind(events), requestAnimationFrame: (fn: () => void) => fn() });
  let serial = 0; revoke = vi.fn();
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test-${++serial}`);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(revoke);
  request = vi.fn<typeof fetch>(async url => {
    const path = String(url);
    if (!path.includes('?')) return new Response(png, { headers: { 'Content-Type': 'image/png' } });
    const page = Number(new URL(path, 'http://local').searchParams.get('page'));
    return Response.json({ ok: true, items: Array.from({ length: page === 1 ? 40 : 3 }, (_, n) => item((page - 1) * 40 + n + 1)), total: 43, totalRecognized: 60, page, pageSize: 40, sessions: [] });
  });
  vi.stubGlobal('fetch', request);
});
afterEach(() => {
  for (const slot of host.slots) slot?.cleanup?.();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
});

describe('ready gallery page lifecycle, no browser/decode gate', () => {
  it('renders all 40 cards while first thumbnail hangs, lets later lanes finish, pages normally and reuses visited pages', async () => {
    const base = request.getMockImplementation()!;
    request.mockImplementation((url, options) => String(url).endsWith(`/${id(1)}/thumbnail`) ? new Promise(() => {}) : base(url, options));
    render(); await settle(180);
    expect(entries()).toHaveLength(40); expect(requested('/image')).toHaveLength(0);
    expect(all().filter(n => n.type === 'img')).toHaveLength(39);
    expect(all().some(n => n.props?.className?.includes('vision-image-loading'))).toBe(true);
    click('查看识图详情 图片1.png'); await settle();
    expect(requested('/image')).toHaveLength(1);
    expect(all().some(n => n.type === 'img' && n.props.alt === '识图原图')).toBe(true);
    click('关闭详情');
    click('下一页'); await settle(180);
    expect(entries()).toHaveLength(3); expect(requested('/api/vision-gallery?')).toHaveLength(2);
    click('上一页'); await settle(); expect(entries()).toHaveLength(40);
    expect(requested('/api/vision-gallery?')).toHaveLength(2);
    expect(requested(`/${id(2)}/thumbnail`)).toHaveLength(1);
  });
  it.each([3, 0])('accepts a server-clamped last page after total shrinks to %i without duplicate list requests', async total => {
    render(); await settle(180); expect(entries()).toHaveLength(40);
    request.mockResolvedValueOnce(Response.json({ ok: true, items: Array.from({ length: total }, (_, n) => item(n + 1)), total, totalRecognized: 60, page: 1, pageSize: 40, sessions: [] }));
    click('下一页'); await settle(180); await settle();
    expect(entries()).toHaveLength(total); expect(requested('/api/vision-gallery?')).toHaveLength(2);
    expect(all().some(n => typeof n.props?.message === 'string' && n.props.message.includes('读取识图图片失败'))).toBe(false);
    active = false; render(); active = true; render(); await settle(1000);
    expect(entries()).toHaveLength(total); expect(requested('/api/vision-gallery?')).toHaveLength(2);
  });
  it.each([3, 0, 1.5])('rejects an invalid server page %i rather than navigating forward or to a non-last lower page', async responsePage => {
    render(); await settle(180);
    request.mockResolvedValueOnce(Response.json({ ok: true, items: [], total: 120, totalRecognized: 120, page: responsePage, pageSize: 40, sessions: [] }));
    click('下一页'); await settle(180);
    expect(all().some(n => typeof n.props?.message === 'string' && n.props.message.includes('图片列表响应异常'))).toBe(true);
    expect(requested('/api/vision-gallery?')).toHaveLength(2);
  });
  it('opens original on user action despite stalled thumbnails, and inactive aborts only unfinished work/returns without list or completed-image requests', async () => {
    render(); await settle(180);
    const count = request.mock.calls.length;
    click('查看识图详情 图片1.png'); await settle();
    expect(requested('/image')).toHaveLength(1);
    expect(all().some(n => n.props?.open === true && n.props?.title === '识图图片详情')).toBe(true);
    active = false; render(); await settle(60_000);
    expect(request.mock.calls.length).toBe(count + 1); expect(revoke).not.toHaveBeenCalled();
    expect(all().some(n => n.props?.open === true)).toBe(false);
    active = true; render(); await settle();
    expect(request.mock.calls.length).toBe(count + 1); expect(entries()).toHaveLength(40);
    // Auth/logout boundary clears every retained object URL, even while hidden.
    active = false; render(); window.dispatchEvent(new Event('maid-auth-expired')); render();
    expect(revoke).toHaveBeenCalledTimes(41); expect(entries()).toHaveLength(0);
    active = true; render(); await settle(60_000); expect(request.mock.calls.length).toBe(count + 1);
  });
  it('initial inactive mount does not clear or download, and hide aborts pending then resumes unfinished thumbnails only', async () => {
    active = false; render(); await settle(1000); expect(request).not.toHaveBeenCalled();
    const base = request.getMockImplementation()!; let stalled = true; const signals: AbortSignal[] = [];
    request.mockImplementation((url, options) => {
      if (String(url).endsWith(`/${id(1)}/thumbnail`) && stalled) { signals.push(options!.signal!); return new Promise(() => {}); }
      return base(url, options);
    });
    active = true; render(); await settle(180); expect(entries()).toHaveLength(40);
    active = false; render(); expect(signals[0].aborted).toBe(true);
    const count = request.mock.calls.length; await settle(60_000); expect(request.mock.calls.length).toBe(count);
    stalled = false; active = true; render(); await settle();
    expect(requested('/api/vision-gallery?')).toHaveLength(1); expect(requested(`/${id(1)}/thumbnail`)).toHaveLength(2);
    expect(requested(`/${id(2)}/thumbnail`)).toHaveLength(1); expect(all().filter(n => n.type === 'img')).toHaveLength(40);
  });
  it('keeps a bad thumbnail card in place, retries only on explicit click and clears local ownership on refresh', async () => {
    const base = request.getMockImplementation()!; let bad = true;
    request.mockImplementation((url, options) => String(url).endsWith(`/${id(2)}/thumbnail`) && bad ? Promise.resolve(new Response('bad', { status: 500 })) : base(url, options));
    render(); await settle(180);
    expect(entries()).toHaveLength(40); expect(all().some(n => n.props?.['aria-label'] === '重试缩略图 图片2.png')).toBe(true);
    await settle(60_000); expect(requested(`/${id(2)}/thumbnail`)).toHaveLength(1); expect(requested('/api/vision-gallery?')).toHaveLength(1);
    bad = false; click('重试缩略图 图片2.png'); await settle();
    expect(requested(`/${id(2)}/thumbnail`)).toHaveLength(2); expect(all().filter(n => n.type === 'img')).toHaveLength(40);
    click('刷新图片'); expect(revoke).toHaveBeenCalledTimes(40); await settle(180);
    expect(requested('/api/vision-gallery?')).toHaveLength(2); expect(entries()).toHaveLength(40);
  });
  it('revokes completed ownership and aborts pending work on AuthGate/logout unmount', async () => {
    render(); await settle(180); expect(revoke).not.toHaveBeenCalled();
    for (const slot of host.slots) if (slot?.cleanup) { slot.cleanup(); slot.cleanup = undefined; }
    expect(revoke).toHaveBeenCalledTimes(40);
    const count = request.mock.calls.length; await vi.advanceTimersByTimeAsync(60_000); expect(request.mock.calls.length).toBe(count);
  });
  it('aborts original transport when detail closes without removing grid cards', async () => {
    const base = request.getMockImplementation()!; let originalSignal: AbortSignal | null | undefined;
    request.mockImplementation((url, options) => {
      if (String(url).endsWith('/image')) { originalSignal = options!.signal; return new Promise(() => {}); }
      return base(url, options);
    });
    render(); await settle(180); click('查看识图详情 图片1.png');
    expect(all().some(n => n.props?.children === '原图加载中…')).toBe(true);
    click('关闭详情'); expect(originalSignal?.aborted).toBe(true); expect(entries()).toHaveLength(40);
    const count = request.mock.calls.length; await settle(60_000); expect(request.mock.calls.length).toBe(count);
  });
  it.each(['', '<html>login</html>'])('processes list HTTP 401 before parsing %j and stops future work', async body => {
    const expired = vi.fn(); window.addEventListener('maid-auth-expired', expired);
    request.mockResolvedValueOnce(new Response(body, { status: 401 })); render(); await settle(180);
    expect(expired).toHaveBeenCalledTimes(1); expect(entries()).toHaveLength(0);
    active = false; render(); active = true; render(); await settle(5000); expect(request).toHaveBeenCalledTimes(1);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/lib/api';
import { addStickerEmotion, DEFAULT_STICKER_CONFIG, importStickerFiles, normalizeStickerConfig, stickerEmotionList, STICKER_EMOTIONS, stickerMediaUrl, stickerQuery, stickerReportPreview, updateStickers, validateStickerConfig, validateStickerText } from '../src/lib/stickers';
import { GalleryImageCache } from '../src/lib/vision-gallery-cache';
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const id = 'a'.repeat(64), png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
describe('independent sticker contract', () => {
  it('validates only legal nonempty bounded Unicode text', () => {
    expect(validateStickerText('猫'.repeat(300), '😀'.repeat(16000))).toBe('');
    for (const [summary, description] of [['', 'body'], ['x'.repeat(301), 'body'], ['line\nbreak', 'body'], ['valid', ' '], ['valid', 'x'.repeat(16001)], ['valid', '\u0000']]) expect(validateStickerText(summary, description)).not.toBe('');
    expect(validateStickerText('😀'.repeat(300), '段落\n\t描述')).toBe('');
  });
  it('replaces stale and duplicate metadata outside fences without altering detail body', () => {
    const report = '简述：旧\n分类：用户图片\n情绪：难过\n情绪标签：难过\n粗分类：旧\n情绪大类：旧\n正文\n```text\n情绪标签：代码中的原文\n```\n~~~\n分类：保留\n~~~';
    const preview = stickerReportPreview(report, '新', 'meme', ['开心', '安慰']);
    expect(preview).toBe('简述：新\n分类：表情包\n情绪标签：开心、安慰\n正文\n```text\n情绪标签：代码中的原文\n```\n~~~\n分类：保留\n~~~');
    expect(stickerReportPreview('正文', '新', 'user', [])).toBe('简述：新\n分类：用户图片\n情绪标签：其他\n正文');
    expect(stickerReportPreview('', '新', 'meme', ['开心'])).toBe('');
    expect(stickerReportPreview('## **分类**：用户图片\r\n1. 情绪：旧\r\n+ 简述：旧\r\n    分类：代码', '新', 'meme', ['开心'])).toBe('简述：新\n分类：表情包\n情绪标签：开心\n    分类：代码');
  });
  it('publishes canonical server items instead of assuming outgoing text is canonical', async () => {
    const events = new EventTarget(), changed = vi.fn(); events.addEventListener('maid-stickers-changed', changed); vi.stubGlobal('window', events);
    const item = { id, summary: '规范简述', description: '简述：规范简述\n分类：表情包\n情绪标签：开心\n正文', emotions: ['开心'], enabled: true, category: 'meme' };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ ok: true, updated: 1, items: [item] })));
    expect((await updateStickers([id], { summary: ' 规范简述 ' })).items).toEqual([item]);
    expect((changed.mock.calls[0][0] as CustomEvent).detail.items).toEqual([item]);
  });
  it('keeps exact approved defaults, multitag vocabulary and no business clamp', () => {
    expect(DEFAULT_STICKER_CONFIG).toEqual({ enabled: true, ordinaryEnabled: true, proactiveEnabled: false, selectionMode: 'search', probability: 20, collectReplyProbability: 0, cooldownSeconds: 180, hourlyLimit: 6, repeatSeconds: 1800, maxPerReply: 1 });
    expect(STICKER_EMOTIONS).toEqual(['开心', '难过', '愤怒', '惊讶', '无语', '害羞', '安慰', '调侃', '其他']);
    for (const values of [{ probability: 0, cooldownSeconds: 0, hourlyLimit: 0, repeatSeconds: 0, maxPerReply: 0 }, { probability: 100, cooldownSeconds: 1e25, hourlyLimit: Number.MAX_SAFE_INTEGER, repeatSeconds: 0.25, maxPerReply: 100000 }]) expect(validateStickerConfig({ ...DEFAULT_STICKER_CONFIG, ...values })).toBe('');
    for (const patch of [{ probability: 100.1 }, { collectReplyProbability: 101 }, { collectReplyProbability: NaN }, { probability: -1 }, { maxPerReply: 0.5 }, { hourlyLimit: Number.MAX_SAFE_INTEGER + 1 }, { cooldownSeconds: Infinity }, { repeatSeconds: NaN }]) expect(validateStickerConfig({ ...DEFAULT_STICKER_CONFIG, ...patch })).not.toBe('');
  });
  it('defaults only missing API modes to search and requires a legal enum in outgoing drafts', () => {
    const { selectionMode: _mode, ...legacy } = DEFAULT_STICKER_CONFIG;
    expect(normalizeStickerConfig(legacy)).toEqual(DEFAULT_STICKER_CONFIG);
    expect(legacy).not.toHaveProperty('selectionMode');
    expect(normalizeStickerConfig({ ...legacy, selectionMode: undefined })).toEqual(DEFAULT_STICKER_CONFIG);
    for (const selectionMode of ['search', 'direct'] as const) {
      const config = { ...DEFAULT_STICKER_CONFIG, selectionMode, probability: 99.5, cooldownSeconds: 0.25, hourlyLimit: 0 };
      expect(normalizeStickerConfig(config)).toEqual(config);
      expect(validateStickerConfig(config)).toBe('');
    }
    for (const selectionMode of [undefined, null, '', 'random', 'SEARCH', ' direct ', true, 1]) {
      const draft = { ...DEFAULT_STICKER_CONFIG, selectionMode } as unknown as typeof DEFAULT_STICKER_CONFIG;
      expect(validateStickerConfig(draft)).not.toBe('');
      if (selectionMode !== undefined) expect(validateStickerConfig(normalizeStickerConfig(draft))).not.toBe('');
    }
  });
  it('allows only exact own-purpose hash endpoints and encoded emotion filters', () => {
    const imageUrl = `/api/stickers/${id}/image`, thumbnailUrl = `/api/stickers/${id}/thumbnail`;
    expect(stickerMediaUrl({ id, imageUrl }, 'image')).toBe(imageUrl);
    expect(stickerMediaUrl({ id, thumbnailUrl }, 'thumbnail')).toBe(thumbnailUrl);
    for (const bad of [imageUrl, thumbnailUrl + '?x=1', thumbnailUrl + '#x', 'https://evil.test/x', 'data:image/png;base64,AA', `/api/vision-gallery/${id}/thumbnail`]) expect(stickerMediaUrl({ id, thumbnailUrl: bad }, 'thumbnail')).toBeNull();
    expect(Object.fromEntries(new URL(stickerQuery(' 猫 & 狗 ', '开心', 2), 'http://local').searchParams)).toEqual({ q: '猫 & 狗', emotion: '开心', page: '2', pageSize: '40' });
  });
  it('adds a controlled namespace without weakening the original gallery whitelist', async () => {
    const request = vi.fn<typeof fetch>(async () => new Response(png, { headers: { 'Content-Type': 'image/png' } }));
    const options = { kind: 'thumbnail' as const, fetch: request, createObjectURL: () => 'blob:owned', revokeObjectURL: vi.fn() };
    const gallery = new GalleryImageCache(options), sticker = new GalleryImageCache({ ...options, namespace: 'stickers' });
    expect((await gallery.load(id, `/api/stickers/${id}/thumbnail`))?.state).toBe('failed');
    expect((await sticker.load(id, `/api/vision-gallery/${id}/thumbnail`))?.state).toBe('failed'); expect(request).not.toHaveBeenCalled();
    expect((await sticker.load(id, `/api/stickers/${id}/thumbnail`))?.state).toBe('ready'); sticker.clear(); expect(options.revokeObjectURL).toHaveBeenCalledWith('blob:owned');
  });
  it.each(['', '<html>login</html>'])('handles protected JSON 401 before parsing %j', async body => {
    const events = new EventTarget(), expired = vi.fn(); events.addEventListener('maid-auth-expired', expired); vi.stubGlobal('window', events);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status: 401 })));
    await expect(api('/api/stickers/state')).rejects.toThrow('登录已过期'); expect(expired).toHaveBeenCalledTimes(1);
  });
  it('ignores even an HTML 401 returned after its request was aborted', async () => {
    const events = new EventTarget(), expired = vi.fn(); events.addEventListener('maid-auth-expired', expired); vi.stubGlobal('window', events);
    let resolve!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(done => { resolve = done; })));
    const controller = new AbortController(), pending = api('/api/stickers?q=old', { signal: controller.signal }); controller.abort(); resolve(new Response('<html>old auth</html>', { status: 401 }));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' }); expect(expired).not.toHaveBeenCalled();
  });
  it('sends unchanged gallery IDs and multitag updates then explicitly invalidates both views', async () => {
    const events = new EventTarget(), changed = vi.fn(); events.addEventListener('maid-stickers-changed', changed); vi.stubGlobal('window', events);
    const request = vi.fn().mockResolvedValue(Response.json({ ok: true, updated: 2 })); vi.stubGlobal('fetch', request);
    await updateStickers(['old-gallery-id', id], { emotions: ['开心', '调侃'], enabled: false, category: 'meme' });
    expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({ ids: ['old-gallery-id', id], emotions: ['开心', '调侃'], enabled: false, category: 'meme' }); expect(changed).toHaveBeenCalledTimes(1);
    expect((changed.mock.calls[0][0] as CustomEvent).detail).toEqual({ ids: ['old-gallery-id', id], patch: { emotions: ['开心', '调侃'], enabled: false, category: 'meme' } });
  });
  it('reads dynamic registry with defaults only as fallback and normalizes idempotent additions', async () => {
    expect(stickerEmotionList(['开心', '困困', '困困'])).toEqual(['开心', '困困']);
    expect(stickerEmotionList(undefined)).toEqual(STICKER_EMOTIONS);
    const request = vi.fn().mockResolvedValue(Response.json({ ok: true, emotions: ['开心', 'é'], added: false })); vi.stubGlobal('fetch', request);
    expect(await addStickerEmotion(' e\u0301 ')).toEqual({ ok: true, emotions: ['开心', 'é'], added: false });
    expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({ name: 'é' });
  });
  it('reads and uploads one file at a time, preserves per-file success/duplicate/failure and skips oversized inputs', async () => {
    const events = new EventTarget(); vi.stubGlobal('window', events);
    const order: string[] = [];
    vi.stubGlobal('FileReader', class {
      result = ''; onload?: () => void; onerror?: () => void; onabort?: () => void;
      readAsDataURL(file: File) { order.push('read:' + file.name); this.result = 'data:image/png;base64,AQID'; this.onload?.(); }
      abort() { this.onabort?.(); }
    });
    let sequence = 0; const bodies: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url, options) => { const body = JSON.parse(options.body); bodies.push(body); order.push('send:' + body.fileName); sequence++; if (sequence === 3) return Response.json({ error: 'MOCK bad' }, { status: 400 }); return Response.json({ ok: true, item: {}, duplicate: sequence === 2 }); }));
    const files = ['first.png', 'duplicate.png', 'failed.png'].map(name => ({ name, type: 'image/png', size: 3 } as File)); files.push({ name: 'oversize.png', type: 'image/png', size: 8 * 1024 * 1024 + 1 } as File);
    const statuses: Record<string, string> = {};
    await importStickerFiles(files, ['开心', '安慰'], true, new AbortController().signal, (_index, result) => { statuses[result.fileName] = result.status; });
    expect(order).toEqual(['read:first.png', 'send:first.png', 'read:duplicate.png', 'send:duplicate.png', 'read:failed.png', 'send:failed.png']);
    expect(statuses).toEqual({ 'first.png': '成功', 'duplicate.png': '重复', 'failed.png': '失败', 'oversize.png': '失败' });
    expect(bodies.every(body => body.data === 'AQID' && body.analyze === true && body.emotions.join() === '开心,安慰')).toBe(true);
  });
});

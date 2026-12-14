// Gallery caches belong to one open component, never browser storage or HTTP caches.
export class GalleryPageCache<T> {
  private readonly pages = new Map<string, T>();
  constructor(private readonly capacity = 12) {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 12) throw new Error('Invalid gallery page capacity');
  }
  get size() { return this.pages.size; }
  get(key: string): T | undefined {
    const value = this.pages.get(key);
    if (value !== undefined) { this.pages.delete(key); this.pages.set(key, value); }
    return value;
  }
  set(key: string, value: T) {
    this.pages.delete(key); this.pages.set(key, value);
    while (this.pages.size > this.capacity) this.pages.delete(this.pages.keys().next().value!);
  }
  clear() { this.pages.clear(); }
}

export type GalleryImageKind = 'thumbnail' | 'original';
const imageKey = (id: string, kind: GalleryImageKind) => `${kind}:${id}`;

export type GalleryImage =
  | { state: 'ready'; url: string; bytes: number }
  | { state: 'failed'; reason: string }
  | { state: 'limited'; reason: string };

type ImageTask = {
  id: string; path: string; kind: GalleryImageKind; generation: number; controller: AbortController;
  promise: Promise<GalleryImage | undefined>; resolve: (image: GalleryImage | undefined) => void;
  timer?: ReturnType<typeof setTimeout>; started: boolean;
};
type CacheOptions = {
  namespace?: 'vision-gallery' | 'stickers';
  kind?: GalleryImageKind;
  maxBytes?: number; maxImages?: number; maxImageBytes?: number; concurrency?: number; timeoutMs?: number;
  fetch?: typeof fetch; createObjectURL?: (blob: Blob) => string; revokeObjectURL?: (url: string) => void;
  onAuthExpired?: () => void;
};
const MiB = 1024 * 1024;
const failure = (reason: string): GalleryImage => ({ state: 'failed', reason });
const abortError = () => new DOMException('Aborted', 'AbortError');

function matchesMagic(mime: string, bytes: Uint8Array): boolean {
  const starts = (...values: number[]) => values.every((value, index) => bytes[index] === value);
  if (mime === 'image/png') return starts(137, 80, 78, 71, 13, 10, 26, 10);
  if (mime === 'image/jpeg') return starts(255, 216, 255);
  if (mime === 'image/gif') return starts(71, 73, 70, 56) && [55, 57].includes(bytes[4]) && bytes[5] === 97;
  return mime === 'image/webp' && starts(82, 73, 70, 70) && bytes[8] === 87 && bytes[9] === 69 && bytes[10] === 66 && bytes[11] === 80;
}

/** Bounded protected-image bytes, with at most four requests and no persistent disposed flag.
 * clear() is reusable for refresh and React StrictMode's setup/cleanup/setup cycle.
 */
export class GalleryImageCache {
  private readonly entries = new Map<string, GalleryImage>();
  private readonly pending = new Map<string, ImageTask>();
  private pinned = new Set<string>();
  private generation = 0;
  private bytes = 0;
  private readonly maxBytes: number;
  private readonly maxImages: number;
  private readonly maxImageBytes: number;
  private readonly kind: GalleryImageKind;
  private readonly namespace: 'vision-gallery' | 'stickers';
  private readonly concurrency: number;
  private readonly timeoutMs: number;
  private readonly request: typeof fetch;
  private readonly createUrl: (blob: Blob) => string;
  private readonly revokeUrl: (url: string) => void;
  private readonly onAuthExpired?: () => void;
  constructor(options: CacheOptions = {}) {
    this.kind = options.kind ?? 'original';
    this.namespace = options.namespace ?? 'vision-gallery';
    if (!['vision-gallery', 'stickers'].includes(this.namespace)) throw new Error('Invalid gallery namespace');
    this.maxBytes = Math.min(64 * MiB, options.maxBytes ?? 64 * MiB);
    this.maxImages = Math.min(160, options.maxImages ?? 160);
    this.maxImageBytes = Math.min(8 * MiB, options.maxImageBytes ?? 8 * MiB);
    this.concurrency = Math.min(4, options.concurrency ?? 4);
    this.timeoutMs = options.timeoutMs ?? 30_000;
    if (![this.maxBytes, this.maxImages, this.maxImageBytes, this.concurrency, this.timeoutMs].every(value => Number.isSafeInteger(value) && value > 0)) throw new Error('Invalid gallery image limits');
    this.request = options.fetch ?? ((...args) => fetch(...args));
    this.createUrl = options.createObjectURL ?? (blob => URL.createObjectURL(blob));
    this.revokeUrl = options.revokeObjectURL ?? (url => URL.revokeObjectURL(url));
    this.onAuthExpired = options.onAuthExpired;
  }
  get size() { return this.entries.size; }
  get byteSize() { return this.bytes; }
  peek(id: string, kind = this.kind) { return this.entries.get(imageKey(id, kind)); }
  get(id: string, kind = this.kind) {
    id = imageKey(id, kind);
    const image = this.entries.get(id);
    if (image) { this.entries.delete(id); this.entries.set(id, image); }
    return image;
  }
  setPinned(ids: Iterable<string>, kind = this.kind) {
    const values = [...ids];
    this.pinned = new Set(values.map(id => imageKey(id, kind)));
    for (const id of values) this.get(id, kind);
  }
  private remove(id: string) {
    const image = this.entries.get(id);
    if (image?.state === 'ready') { this.bytes -= image.bytes; this.revokeUrl(image.url); }
    this.entries.delete(id);
  }
  private makeRoom(bytes: number, count = 1) {
    for (const id of this.entries.keys()) {
      if (this.bytes + bytes <= this.maxBytes && this.entries.size + count <= this.maxImages) break;
      if (!this.pinned.has(id)) this.remove(id);
    }
    return this.bytes + bytes <= this.maxBytes && this.entries.size + count <= this.maxImages;
  }
  /** Decode errors are retained too, but only for the exact still-current Blob URL. */
  markFailed(id: string, url: string, reason: string, kind = this.kind) {
    id = imageKey(id, kind);
    const image = this.entries.get(id);
    if (image?.state !== 'ready' || image.url !== url) return false;
    this.remove(id); this.entries.set(id, failure(reason)); return true;
  }
  setFailureReason(id: string, reason: string, kind = this.kind) {
    id = imageKey(id, kind);
    if (this.entries.get(id)?.state === 'failed') this.entries.set(id, failure(reason));
  }
  /** Explicit retry only; a failed card never enters an automatic retry loop. */
  retry(id: string, path: string, kind = this.kind) {
    this.remove(imageKey(id, kind));
    return this.load(id, path, kind);
  }
  load(id: string, path: string, kind = this.kind): Promise<GalleryImage | undefined> {
    const endpoint = kind === 'thumbnail' ? 'thumbnail' : 'image';
    if (!/^[a-f0-9]{64}$/i.test(id) || path !== `/api/${this.namespace}/${id}/${endpoint}`) return Promise.resolve(failure('未记录可验证的图片来源'));
    const cached = this.get(id, kind);
    id = imageKey(id, kind);
    if (cached) return Promise.resolve(cached);
    const existing = this.pending.get(id);
    if (existing) return existing.promise;
    let resolve!: ImageTask['resolve'];
    const promise = new Promise<GalleryImage | undefined>(done => { resolve = done; });
    const task: ImageTask = { id, path, kind, promise, resolve, generation: this.generation, controller: new AbortController(), started: false };
    this.pending.set(id, task); this.drain();
    return promise;
  }
  private current(task: ImageTask) {
    return task.generation === this.generation && this.pending.get(task.id) === task && !task.controller.signal.aborted;
  }
  private finish(task: ImageTask, image?: GalleryImage) {
    if (this.pending.get(task.id) !== task) return;
    clearTimeout(task.timer); this.pending.delete(task.id);
    task.resolve(image); this.drain();
  }
  private drain() {
    let active = [...this.pending.values()].filter(task => task.started).length;
    for (const task of this.pending.values()) {
      if (active >= this.concurrency) break;
      if (task.started) continue;
      task.started = true; active++;
      task.timer = setTimeout(() => {
        if (!this.current(task)) return;
        const image = failure(`${task.kind === 'thumbnail' ? '缩略图' : '原图'}加载超时`);
        if (this.makeRoom(0)) this.entries.set(task.id, image);
        // Remove this exact task first: a late fetch/finally cannot delete its replacement.
        task.controller.abort(); this.finish(task, image);
      }, this.timeoutMs);
      void this.download(task).then(image => {
        if (!this.current(task)) return;
        this.finish(task, image);
      }).catch(() => { if (this.current(task)) this.finish(task); });
    }
  }
  private async download(task: ImageTask): Promise<GalleryImage | undefined> {
    let image: GalleryImage;
    const limit = Math.min(this.maxImageBytes, (task.kind === 'thumbnail' ? 1 : 8) * MiB);
    const limitMessage = `图片超过单图缓存上限（${task.kind === 'thumbnail' ? 1 : 8} MiB）`;
    const label = task.kind === 'thumbnail' ? '缩略图' : '原图';
    try {
      const response = await this.request(task.path, { credentials: 'same-origin', redirect: 'error', signal: task.controller.signal });
      if (!this.current(task)) { void response.body?.cancel().catch(() => {}); return; }
      if (response.status === 401) {
        // Authentication failures are never cached as ordinary broken pictures.
        void response.body?.cancel().catch(() => {});
        this.clear(); this.onAuthExpired?.(); return;
      }
      if (!response.ok) { void response.body?.cancel().catch(() => {}); throw new Error(`${label}加载失败，未取得具体原因`); }
      if (response.url) {
        const actual = new URL(response.url);
        if (typeof location === 'undefined' || actual.origin !== location.origin || actual.pathname !== task.path || actual.search || actual.hash) {
          void response.body?.cancel().catch(() => {}); throw new Error(`${label}响应来源不合法`);
        }
      }
      const mime = (response.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
      if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mime)) {
        void response.body?.cancel().catch(() => {}); throw new Error(`${label}格式不受支持`);
      }
      const declared = Number(response.headers.get('Content-Length'));
      if (Number.isFinite(declared) && declared > limit) {
        void response.body?.cancel().catch(() => {}); throw new Error(limitMessage);
      }
      if (!response.body) throw new Error(`${label}响应没有图片内容`);
      const reader = response.body.getReader();
      const cancelReader = () => { void reader.cancel().catch(() => {}); };
      task.controller.signal.addEventListener('abort', cancelReader, { once: true });
      const chunks: Uint8Array<ArrayBuffer>[] = [];
      let size = 0;
      try {
        while (true) {
          const chunk = await reader.read();
          if (!this.current(task)) throw abortError();
          if (chunk.done) break;
          size += chunk.value.byteLength;
          if (size > limit) { cancelReader(); throw new Error(limitMessage); }
          // Own the buffer; never retain an arbitrarily large stream backing buffer.
          chunks.push(new Uint8Array(chunk.value));
        }
      } finally { task.controller.signal.removeEventListener('abort', cancelReader); reader.releaseLock(); }
      if (!this.current(task)) return;
      const header = new Uint8Array(Math.min(size, 12));
      let offset = 0;
      for (const chunk of chunks) { const count = Math.min(chunk.length, header.length - offset); header.set(chunk.subarray(0, count), offset); offset += count; if (offset === header.length) break; }
      if (!size || !matchesMagic(mime, header)) throw new Error(`${label}内容与图片格式不符`);
      if (!this.makeRoom(size)) throw new Error('浏览器临时图片缓存已满，请刷新或减少当前图数');
      const url = this.createUrl(new Blob(chunks, { type: mime }));
      image = { state: 'ready', url, bytes: size }; this.bytes += size;
    } catch (cause) {
      if (!this.current(task)) return;
      const reason = cause instanceof Error ? cause.message : `${label}加载失败，未取得具体原因`;
      image = /缓存已满|单图缓存上限/.test(reason) ? { state: 'limited', reason } : failure(reason);
    }
    if (!this.current(task)) { if (image.state === 'ready') this.revokeUrl(image.url); return; }
    // Local capacity limits are returned to the card; they never remove list entries.
    if (image.state !== 'limited' && (image.state === 'ready' || this.makeRoom(0))) this.entries.set(task.id, image);
    return image;
  }
  abortPending() {
    const tasks = [...this.pending.values()]; this.pending.clear();
    for (const task of tasks) { clearTimeout(task.timer); task.controller.abort(); task.resolve(undefined); }
  }
  clear() {
    this.generation++; this.abortPending();
    for (const id of this.entries.keys()) this.remove(id);
    this.pinned.clear();
  }
}

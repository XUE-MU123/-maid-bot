// Pure ordered visible pagination. Only decoded successes occupy a visible index.
export const VISIBLE_PAGE_SIZE = 40;
export const GALLERY_TABS = [
  { value: 'user', label: '用户图片' },
  { value: 'generated', label: '自产图片' },
] as const;
export type ProbeResult = 'visible' | 'bad' | 'limited';
export type VisiblePage<T> = { number: number; items: T[]; exhausted: boolean; limited: boolean };
type Candidate<T> = { item: T; result?: ProbeResult };
export type VisibleScan<T, M> = {
  nextCandidatePage: number; candidates: Candidate<T>[]; exhausted: boolean;
  pages: VisiblePage<T>[]; draft: T[]; metadata?: M; nextVisiblePage: number; seen: Set<string>;
};
export function createVisibleScan<T, M>(): VisibleScan<T, M> {
  return { nextCandidatePage: 1, candidates: [], exhausted: false, pages: [], draft: [], nextVisiblePage: 1, seen: new Set() };
}
export function galleryTabKey(current: number, key: string): number | undefined {
  if (key === 'ArrowRight') return (current + 1) % GALLERY_TABS.length;
  if (key === 'ArrowLeft') return (current + GALLERY_TABS.length - 1) % GALLERY_TABS.length;
  if (key === 'Home') return 0;
  if (key === 'End') return GALLERY_TABS.length - 1;
}
export function assertGallerySnapshot(previous: { total: number; snapshot?: string } | undefined, next: { total: number; snapshot?: string }) {
  if (previous && (previous.total !== next.total || (previous.snapshot !== undefined && next.snapshot !== undefined && previous.snapshot !== next.snapshot))) {
    throw new Error('图片列表已变化，请刷新图片后重试');
  }
}
export async function fillVisiblePage<T, M>(scan: VisibleScan<T, M>, options: {
  list: (page: number) => Promise<{ items: T[]; exhausted: boolean; metadata: M }>;
  probe: (item: T) => Promise<ProbeResult>;
  valid: () => boolean;
  pin?: (items: T[]) => void;
  key?: (item: T) => string;
}): Promise<VisiblePage<T> | undefined> {
  const check = () => { if (!options.valid()) throw new DOMException('Aborted', 'AbortError'); };
  let limited = false;
  while (scan.draft.length < VISIBLE_PAGE_SIZE) {
    check();
    if (!scan.candidates.length) {
      if (scan.exhausted) break;
      const result = await options.list(scan.nextCandidatePage); check();
      const additions = new Set<string>();
      const items = result.items.filter(item => {
        if (!options.key) return true;
        const key = options.key(item);
        if (scan.seen.has(key) || additions.has(key)) return false;
        additions.add(key); return true;
      });
      // A bounded dedup ledger prevents shifted/overlapping candidate offsets from
      // duplicating visible indices. Stop rather than forget IDs and silently repeat.
      if (scan.seen.size + additions.size > 10_000) throw new Error('已达到本次图片扫描上限，请刷新图片或缩小筛选范围');
      for (const key of additions) scan.seen.add(key);
      scan.metadata = result.metadata; scan.nextCandidatePage++;
      scan.exhausted = result.exhausted;
      scan.candidates = items.map(item => ({ item }));
      // An empty response is terminal even if an inconsistent server advertises more.
      if (!result.items.length) { scan.exhausted = true; break; }
      if (!scan.candidates.length) continue;
    }
    const first = scan.candidates[0];
    if (first.result === undefined) {
      // Four lanes, preserving list order. At most three decoded candidates beyond the page.
      const batch = scan.candidates.slice(0, 4);
      options.pin?.([...scan.draft, ...batch.map(candidate => candidate.item)]);
      const results = await Promise.all(batch.map(candidate => candidate.result ?? options.probe(candidate.item)));
      check(); batch.forEach((candidate, index) => { candidate.result = results[index]; });
    }
    if (first.result === 'limited') { limited = true; break; }
    scan.candidates.shift();
    if (first.result === 'visible') scan.draft.push(first.item);
  }
  check();
  const exhausted = scan.exhausted && !scan.candidates.length;
  if (!scan.draft.length) {
    const previous = scan.pages.at(-1);
    if (!limited || previous) {
      if (previous) { previous.exhausted = exhausted; previous.limited = limited; }
      return undefined;
    }
  }
  const page = { number: scan.nextVisiblePage++, items: scan.draft, exhausted, limited };
  scan.draft = []; scan.pages.push(page);
  return page;
}

/** Global 12-visible-page metadata LRU, with a single <=40-candidate window per filter.
 * Whole old filters are discarded together. Within the active filter, dropping the oldest
 * page advances the back boundary without resetting the forward cursor (no skipped indices).
 */
export class VisibleScanCache<T, M> {
  private scans = new Map<string, VisibleScan<T, M>>();
  get(key: string) {
    let scan = this.scans.get(key);
    if (!scan) scan = createVisibleScan<T, M>();
    this.scans.delete(key); this.scans.set(key, scan);
    while (this.scans.size > 12) this.scans.delete(this.scans.keys().next().value!);
    return scan;
  }
  trim(current: VisibleScan<T, M>) {
    let count = [...this.scans.values()].reduce((total, scan) => total + scan.pages.length, 0);
    for (const [key, scan] of this.scans) {
      if (count <= 12) break;
      if (scan === current) continue;
      count -= scan.pages.length; this.scans.delete(key);
    }
    while (count > 12) { current.pages.shift(); count--; }
  }
  values() { return this.scans.values(); }
  clear() { this.scans.clear(); }
}

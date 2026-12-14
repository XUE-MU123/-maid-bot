import { useEffect, useRef, useState } from 'react';
import { Badge, BaseButton, Card, EmptyState, ErrorNotice, Icon, Input, Modal, Select } from '../components/ui';
import { clearAuthToken, errorMessage } from '../lib/api';
import { GalleryImageCache, GalleryPageCache, type GalleryImage } from '../lib/vision-gallery-cache';
import { galleryTabKey, GALLERY_TABS } from '../lib/vision-gallery-pages';
import type { VisionGalleryCategory, VisionGalleryData, VisionGalleryItem, VisionGallerySort } from '../lib/types';
import { visionCategory, visionCategoryLabels, visionSummary } from '../lib/vision-presentation';
import { VisionDescription } from '../components/VisionDescription';
import { STICKERS_CHANGED, updateStickers } from '../lib/stickers';

const PAGE_SIZE = 40;
// No fallback to source URLs or originals for missing/malformed thumbnails.
export function visionImageUrl(item: Pick<VisionGalleryItem, 'id' | 'imageUrl'>): string | null {
  if (!/^[a-f0-9]{64}$/i.test(item.id)) return null;
  const path = `/api/vision-gallery/${item.id}/image`;
  return item.imageUrl === path ? path : null;
}
export function visionThumbnailUrl(item: Pick<VisionGalleryItem, 'id' | 'thumbnailUrl'>): string | null {
  if (!/^[a-f0-9]{64}$/i.test(item.id)) return null;
  const path = `/api/vision-gallery/${item.id}/thumbnail`;
  return item.thumbnailUrl === path ? path : null;
}
export function visionTimestamp(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '未记录';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '未记录';
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(date);
}
export function visionGalleryQuery(query: string, session: string, page: number, sort: VisionGallerySort, category: VisionGalleryCategory | '' = ''): string {
  return `/api/vision-gallery?${new URLSearchParams({ q: query.trim(), session, page: String(page), pageSize: String(PAGE_SIZE), sort, category })}`;
}

/** Legacy helper for historical scanner units only. The gallery never calls it. */
export function decodeGalleryImage(url: string, signal: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    const image = new Image(); let settled = false;
    const finish = (success: boolean) => {
      if (settled) return; settled = true; clearTimeout(timer);
      signal.removeEventListener('abort', abort); image.onload = null; image.onerror = null;
      if (!success) image.removeAttribute('src'); resolve(success);
    };
    const abort = () => finish(false);
    const timer = setTimeout(() => finish(false), 30_000);
    image.onload = () => {
      if (!image.naturalWidth) { finish(false); return; }
      if (typeof image.decode === 'function') void image.decode().then(() => finish(true), () => finish(false));
      else finish(true);
    };
    image.onerror = () => finish(false);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort(); else image.src = url;
  });
}

/** List metadata and navigation never wait for image transport or decoding. */
export function VisionGallery({ active = true }: { active?: boolean }) {
  const tabButtons = useRef<(HTMLButtonElement | null)[]>([]);
  const [query, setQuery] = useState(''), [session, setSession] = useState('');
  const [category, setCategory] = useState<VisionGalleryCategory>('user');
  const [checked, setChecked] = useState<string[]>([]), [moving, setMoving] = useState(false), [moveError, setMoveError] = useState('');
  const moveController = useRef<AbortController | undefined>(undefined);
  const [sort, setSort] = useState<VisionGallerySort>('newest'), [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0), [data, setData] = useState<VisionGalleryData>();
  const [loading, setLoading] = useState(true), [error, setError] = useState('');
  const [selected, setSelected] = useState<VisionGalleryItem>();
  const [thumbStates, setThumbStates] = useState<Record<string, GalleryImage | undefined>>({});
  const [originalState, setOriginalState] = useState<GalleryImage>();
  const [detailRevision, setDetailRevision] = useState(0);
  const detailTrigger = useRef<HTMLButtonElement | null>(null);
  const pages = useRef(new GalleryPageCache<VisionGalleryData>());
  const caches = useRef<{ thumbnails: GalleryImageCache; originals: GalleryImageCache } | null>(null);
  const authExpired = () => { clearAuthToken(); window.dispatchEvent(new Event('maid-auth-expired')); };
  if (!caches.current) caches.current = {
    thumbnails: new GalleryImageCache({ kind: 'thumbnail', maxBytes: 56 * 1024 * 1024, onAuthExpired: authExpired }),
    // Independent queue: stalled thumbnails cannot block a user-opened original.
    originals: new GalleryImageCache({ maxImages: 1, maxBytes: 8 * 1024 * 1024, concurrency: 1, onAuthExpired: authExpired }),
  };
  const { thumbnails, originals } = caches.current;
  const controllerRef = useRef<AbortController | undefined>(undefined);
  const [dataView, setDataView] = useState('');
  const viewKey = visionGalleryQuery(query, session, page, sort, category);
  const currentView = useRef(viewKey); currentView.current = viewKey;
  const activeRef = useRef(active); activeRef.current = active;
  const selectedId = useRef(selected?.id); selectedId.current = selected?.id;
  const generation = useRef(0);
  const authenticated = useRef(true);
  const abortPending = () => {
    controllerRef.current?.abort(); controllerRef.current = undefined;
    thumbnails.abortPending(); originals.abortPending();
  };
  const clearCaches = () => {
    generation.current++; abortPending(); pages.current.clear(); thumbnails.clear(); originals.clear();
  };
  // Component lifetime only. Inactive must not run this cleanup or revoke completed Blobs.
  useEffect(() => {
    const expired = () => {
      authenticated.current = false; moveController.current?.abort(); clearCaches(); setSelected(undefined); setChecked([]);
      setData(undefined); setDataView(''); setThumbStates({}); setOriginalState(undefined); setLoading(false);
    };
    const changed = () => { if (authenticated.current) refresh(); };
    window.addEventListener('maid-auth-expired', expired);
    window.addEventListener(STICKERS_CHANGED, changed);
    return () => { window.removeEventListener('maid-auth-expired', expired); window.removeEventListener(STICKERS_CHANGED, changed); moveController.current?.abort(); clearCaches(); };
  }, []);
  useEffect(() => {
    if (!active) { abortPending(); setSelected(undefined); setOriginalState(undefined); }
  }, [active]);

  useEffect(() => {
    if (!active || !authenticated.current) return;
    const controller = new AbortController(); controllerRef.current = controller;
    const epoch = generation.current;
    const valid = () => !controller.signal.aborted && generation.current === epoch && currentView.current === viewKey;
    setError(''); setSelected(undefined); setChecked([]);
    const install = (result: VisionGalleryData) => {
      if (!valid()) return;
      thumbnails.setPinned(result.items.map(item => item.id));
      // Publish all cards immediately; each transport lane publishes independently.
      setData(result); setDataView(viewKey); setLoading(false);
      setThumbStates(Object.fromEntries(result.items.map(item => [item.id, thumbnails.get(item.id)])));
      for (const item of result.items) {
        const path = visionThumbnailUrl(item);
        if (!path) { setThumbStates(value => ({ ...value, [item.id]: { state: 'failed', reason: '未记录可验证的缩略图来源' } })); continue; }
        void thumbnails.load(item.id, path).then(image => {
          if (valid() && image) setThumbStates(value => ({ ...value, [item.id]: image }));
        });
      }
    };
    const cached = pages.current.get(viewKey);
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (cached) install(cached);
    else {
      setDataView(''); setLoading(true); setThumbStates({});
      timer = setTimeout(() => {
        void (async () => {
          const response = await fetch(viewKey, { credentials: 'same-origin', redirect: 'error', signal: controller.signal });
          if (!valid()) { void response.body?.cancel().catch(() => {}); return; }
          // HTTP auth precedes JSON parsing, even for HTML/empty 401 responses.
          if (response.status === 401) { void response.body?.cancel().catch(() => {}); authExpired(); return; }
          let result: VisionGalleryData & { error?: string };
          try { result = await response.json() as VisionGalleryData & { error?: string }; }
          catch { throw new Error('面板响应异常，请刷新页面或检查登录状态'); }
          if (!valid()) return;
          if (!response.ok) throw new Error(result.error || `请求失败（${response.status}）`);
          if (result.ok !== true || !Array.isArray(result.items) || !Array.isArray(result.sessions) || !Number.isSafeInteger(result.total) || result.total < 0 || !Number.isSafeInteger(result.page) || result.page < 1 || result.page !== Math.min(page, Math.max(1, Math.ceil(result.total / PAGE_SIZE))) || result.pageSize !== PAGE_SIZE || result.items.length > PAGE_SIZE) throw new Error('图片列表响应异常');
          if (result.page !== page) {
            // The library shrank: retain the server's last page at its real key.
            // The next effect installs it directly, without another list request.
            pages.current.set(visionGalleryQuery(query, session, result.page, sort, category), result);
            setPage(result.page); return;
          }
          pages.current.set(viewKey, result); install(result);
        })().catch(cause => { if (valid()) { setError(errorMessage(cause)); setLoading(false); } });
      }, 180);
    }
    return () => { clearTimeout(timer); controller.abort(); if (controllerRef.current === controller) controllerRef.current = undefined; thumbnails.abortPending(); };
  }, [active, viewKey, revision]);

  useEffect(() => {
    if (!active || !selected || !authenticated.current) return;
    let valid = true;
    const path = visionImageUrl(selected);
    setOriginalState(undefined); originals.setPinned([selected.id]);
    if (!path) setOriginalState({ state: 'failed', reason: '未记录可验证的原图来源' });
    else {
      const request = detailRevision ? originals.retry(selected.id, path) : originals.load(selected.id, path);
      void request.then(image => { if (valid && image) setOriginalState(image); });
    }
    return () => { valid = false; originals.abortPending(); };
  }, [active, selected, detailRevision]);

  function closeDetail() {
    setSelected(undefined); setOriginalState(undefined);
    window.requestAnimationFrame(() => { if (detailTrigger.current?.isConnected) detailTrigger.current.focus(); });
  }
  function refresh() {
    clearCaches(); setSelected(undefined); setData(undefined); setDataView(''); setThumbStates({});
    setOriginalState(undefined); setLoading(true); setPage(1); setRevision(value => value + 1);
  }
  async function moveToStickers(ids: string[]) {
    if (moving || !ids.length || !authenticated.current) return;
    const controller = new AbortController(); moveController.current = controller; setMoving(true); setMoveError('');
    try { await updateStickers(ids, { category: 'meme' }, controller.signal); }
    catch (cause) { if (!controller.signal.aborted && authenticated.current) setMoveError(errorMessage(cause)); }
    finally { if (authenticated.current) setMoving(false); if (moveController.current === controller) moveController.current = undefined; }
  }
  function retryThumbnail(item: VisionGalleryItem) {
    if (!active || !authenticated.current) return;
    const path = visionThumbnailUrl(item); if (!path) return;
    const epoch = generation.current, view = viewKey, controller = controllerRef.current;
    setThumbStates(value => ({ ...value, [item.id]: undefined }));
    void thumbnails.retry(item.id, path).then(image => {
      if (image && activeRef.current && authenticated.current && controller && !controller.signal.aborted && controllerRef.current === controller && epoch === generation.current && currentView.current === view) setThumbStates(value => ({ ...value, [item.id]: image }));
    });
  }
  const ready = dataView === viewKey;
  const items = ready ? data?.items || [] : [];
  const image = (item: VisionGalleryItem, thumbnail = false) => {
    const epoch = generation.current, controller = controllerRef.current;
    const state = thumbnail ? thumbStates[item.id] : originalState;
    if (state?.state === 'ready') return <img src={state.url} alt={thumbnail ? '' : '识图原图'} loading="eager" decoding="async" referrerPolicy="no-referrer" onError={() => {
      if (!activeRef.current || !authenticated.current || epoch !== generation.current || currentView.current !== viewKey || (thumbnail ? !controller || controller.signal.aborted || controllerRef.current !== controller : selectedId.current !== item.id)) return;
      const cache = thumbnail ? thumbnails : originals;
      const reason = thumbnail ? '缩略图无法解码' : '原图无法解码';
      if (!cache.markFailed(item.id, state.url, reason)) return;
      const failed: GalleryImage = { state: 'failed', reason };
      if (thumbnail) setThumbStates(value => ({ ...value, [item.id]: failed })); else setOriginalState(failed);
    }}/>;
    return state ? <span className="vision-image-unavailable vision-image-error" role="status">{state.reason}</span>
      : <span className="vision-image-unavailable vision-image-loading" role="status">{thumbnail ? '缩略图加载中…' : '原图加载中…'}</span>;
  };
  const selectedCategory = selected ? visionCategory(selected) : null;
  const selectedUrl = selected ? visionImageUrl(selected) : null;
  const localImport = !!selected && selected.occurrences === 0 && !selected.sessionKey;

  return <div className="page-stack vision-gallery-page">
    <Card title="识图图片" description="查看已成功识图的图片与保存描述；刷新会清空本地缓存并返回第 1 页" action={<BaseButton size="small" title="清空本地图片缓存并返回第 1 页" onClick={refresh}><Icon name="refresh" size={14} className={loading ? 'animate-spin' : undefined}/>刷新图片</BaseButton>}>
      <div className="vision-gallery-filters">
        <label className="ui-field"><span>搜索图片</span><Input type="search" aria-label="搜索识图图片" placeholder="搜索描述、文件名、会话或发送者" value={query} onChange={event => { setQuery(event.target.value); setPage(1); }}/></label>
        <label className="ui-field"><span>会话筛选</span><Select aria-label="识图会话筛选" value={session} onChange={event => { setSession(event.target.value); setPage(1); }}><option value="">全部会话</option>{session && !data?.sessions.some(item => item.key === session) && <option value={session}>{session}</option>}{data?.sessions.map(item => <option key={item.key} value={item.key}>{item.name || item.key} · {item.key}</option>)}</Select></label>
        <label className="ui-field"><span>识图时间排序</span><Select aria-label="识图时间排序" value={sort} onChange={event => { setSort(event.target.value as VisionGallerySort); setPage(1); }}><option value="newest">最新识图在前</option><option value="oldest">最早识图在前</option></Select></label>
      </div>
      <div className="vision-gallery-summary" aria-live="polite">{data ? <Badge tone="success">已成功识图 {data.totalRecognized} 张</Badge> : <span>尚未取得识图图片列表</span>}<span>每页最多 {PAGE_SIZE} 张可显示图片 · 手动刷新，不自动轮询</span>{ready && !error && <span>本页 {items.length} 张</span>}</div>
      <div className="vision-gallery-tabs" role="tablist" aria-label="图片分类">{GALLERY_TABS.map((tab, index) => <button key={tab.value} ref={button => { tabButtons.current[index] = button; }} id={`vision-tab-${tab.value}`} type="button" role="tab" aria-selected={category === tab.value} aria-controls="vision-gallery-panel" tabIndex={category === tab.value ? 0 : -1} onClick={() => { setCategory(tab.value); setPage(1); }} onKeyDown={event => { const next = galleryTabKey(index, event.key); if (next !== undefined) { event.preventDefault(); setCategory(GALLERY_TABS[next].value); setPage(1); tabButtons.current[next]?.focus(); } }}>{tab.label}</button>)}</div>
      <div className="vision-gallery-transfer"><label><input type="checkbox" aria-label="全选本页识图图片" checked={!!items.length && checked.length === items.length} onChange={event => setChecked(event.target.checked ? items.map(item => item.id) : [])}/>全选本页</label><span>已选 {checked.length} 张</span><BaseButton disabled={!checked.length} busy={moving} onClick={() => void moveToStickers(checked)}>移至表情包</BaseButton></div>
      {moveError && <ErrorNotice message={`移动失败：${moveError}`}/>}
      {error && <ErrorNotice message={`读取识图图片失败：${error}`} onRetry={refresh}/>}
      <div id="vision-gallery-panel" role="tabpanel" aria-labelledby={`vision-tab-${category}`} aria-busy={active && loading}>
        {loading && <div className="empty-state" role="status">正在读取图片列表…</div>}
        {ready && !error && (items.length ? <ul className="vision-gallery-grid" aria-label="成功识图图片">{items.map(item => <li key={item.id} style={{ display: 'flex', flexDirection: 'column' }}>
          <label className="vision-gallery-select"><input type="checkbox" aria-label={`选择识图图片 ${item.fileName || item.id}`} checked={checked.includes(item.id)} onChange={event => setChecked(value => event.target.checked ? [...value, item.id] : value.filter(id => id !== item.id))}/>选择</label>
          <button type="button" className="vision-gallery-entry" style={{ height: 'auto', flex: 1 }} onClick={event => { detailTrigger.current = event.currentTarget; setDetailRevision(0); setOriginalState(undefined); setSelected(item); }} aria-label={`查看识图详情 ${item.fileName || item.id}`}>
            <span className="vision-gallery-thumbnail">{image(item, true)}</span><span className="vision-gallery-copy"><strong className="vision-gallery-card-summary" title={visionSummary(item)}>{visionSummary(item)}</strong><span className="vision-gallery-category" data-category={visionCategory(item).category} title={visionCategory(item).basis}>{visionCategoryLabels[visionCategory(item).category]}</span></span>
          </button>
          {thumbStates[item.id] && thumbStates[item.id]?.state !== 'ready' && <BaseButton size="small" aria-label={`重试缩略图 ${item.fileName || item.id}`} onClick={() => retryThumbnail(item)}>重试缩略图</BaseButton>}
        </li>)}</ul> : <EmptyState>没有可显示的图片，请调整搜索、会话或分类筛选。</EmptyState>)}
      </div>
      {ready && !error && items.length > 0 && <nav className="vision-gallery-pagination" aria-label="识图图片分页"><span>第 {page} / {Math.max(1, Math.ceil(data!.total / PAGE_SIZE))} 页 · 本页 {items.length} 张 · 共 {data!.total} 张可显示图片</span><div><BaseButton size="small" disabled={page <= 1} onClick={() => setPage(value => value - 1)}><Icon name="left" size={14}/>上一页</BaseButton><BaseButton size="small" disabled={page * PAGE_SIZE >= data!.total} onClick={() => setPage(value => value + 1)}>下一页<Icon name="right" size={14}/></BaseButton></div></nav>}
    </Card>
    <Modal open={active && !!selected} onClose={closeDetail} title="识图图片详情" description="已保存的成功识图描述；来源为最近出现记录，非识图当时作者。" wide className="vision-gallery-modal">
      {selected && <><div className="vision-gallery-original">{image(selected)}{originalState && originalState.state !== 'ready' && <BaseButton size="small" onClick={() => setDetailRevision(value => value + 1)}>重试原图</BaseButton>}</div><section className="vision-gallery-full-description"><h3>{visionSummary(selected)}</h3><p className="vision-gallery-category-detail">{selectedCategory && <><span className="vision-gallery-category" data-category={selectedCategory.category}>{visionCategoryLabels[selectedCategory.category]}</span><span>{selectedCategory.basis}</span></>}</p><h4 className="vision-description-label">完整识图描述</h4><VisionDescription description={selected.description}/></section><section><h3>{localImport ? '本地导入' : '最近出现来源'}</h3><p className="muted vision-gallery-source-note">{localImport ? '本地导入图片，尚无聊天来源记录。' : '以下是该图片最近一次出现的记录，不代表识图当时的发送者或图片作者。'}</p><dl className="vision-gallery-details">
        <div><dt>会话</dt><dd>{selected.sessionName || '未记录名称'}<small>{selected.sessionKey || '未记录会话标识'}</small></dd></div>
        <div><dt>发送者</dt><dd>{selected.senderName || '未记录名称'}<small>账号：{selected.senderId || '未记录'}</small></dd></div>
        <div><dt>消息 ID</dt><dd>{selected.msgId || '未记录'}</dd></div><div><dt>最近出现时间（北京时间）</dt><dd>{visionTimestamp(selected.lastSeen)}</dd></div>
        <div><dt>记录出现次数</dt><dd>{selected.occurrences}</dd></div><div><dt>识图时间（北京时间）</dt><dd>{visionTimestamp(selected.describedAt)}</dd></div><div><dt>最近记录文件名</dt><dd>{selected.fileName || '未记录'}</dd></div><div><dt>图片记录 ID</dt><dd>{selected.id}</dd></div>
      </dl></section><div className="modal-actions"><BaseButton busy={moving} onClick={() => void moveToStickers([selected.id])}>移至表情包</BaseButton>{selectedUrl && <a className="ui-button ui-button-secondary" href={selectedUrl} download={selected.fileName || `vision-${selected.id}`}><Icon name="download" size={15}/>下载原图</a>}<BaseButton onClick={closeDetail}>关闭详情</BaseButton></div></>}
    </Modal>
  </div>;
}

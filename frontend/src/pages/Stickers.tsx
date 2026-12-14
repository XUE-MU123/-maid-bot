import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Badge, BaseButton, Card, EmptyState, ErrorNotice, Input, Modal, Select } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { GalleryImageCache, GalleryPageCache, type GalleryImage } from '../lib/vision-gallery-cache';
import { addStickerEmotion, DEFAULT_STICKER_CONFIG, importStickerFiles, normalizeStickerConfig, stickerEmotionList, STICKERS_CHANGED, stickerMediaUrl, stickerQuery, stickerReportPreview, updateStickers, validateStickerConfig, validateStickerText, type StickerPatch, type ImportResult, type StickerConfig, type StickerItem, type StickerList, type StickerState, type StickersChangedDetail } from '../lib/stickers';
import type { Notify } from '../lib/types';

function EmotionPicker({ value, onChange, label, emotions }: { value: string[]; onChange: (value: string[]) => void; label: string; emotions: string[] }) {
  return <fieldset className="sticker-emotions"><legend>{label}</legend>{emotions.map(emotion => <label key={emotion}><input type="checkbox" checked={value.includes(emotion)} onChange={event => onChange(event.target.checked ? [...value, emotion] : value.filter(item => item !== emotion))}/>{emotion}</label>)}</fieldset>;
}
function EmotionCreator({ busy, onAdd }: { busy: boolean; onAdd: (name: string) => Promise<boolean> }) {
  const [name, setName] = useState('');
  return <div className="sticker-emotion-create"><label className="ui-field"><span>新增自定义情绪</span><Input aria-label="新增自定义情绪" placeholder="24 字内单标签，不含分隔符或换行" value={name} disabled={busy} onChange={event => setName(event.target.value)}/></label><BaseButton busy={busy} disabled={!name.trim()} onClick={async () => { if (await onAdd(name.trim())) setName(''); }}>添加情绪</BaseButton></div>;
}
const numericFields = [
  ['probability', '发送概率（%）', '0–100，可填写小数'], ['collectReplyProbability', '偷到后原群回发概率（%）', '仅群聊随机触发且首次收录时判定回发。0 = 只收录；@、引用等定向请求不回发。'], ['cooldownSeconds', '冷却时间（秒）', '0 = 无冷却'],
  ['hourlyLimit', '每小时上限', '0 = 不限次数'], ['repeatSeconds', '避重时间（秒）', '0 = 不避重'], ['maxPerReply', '每次回复最多张数', '0 = 不发；数量为安全整数'],
] as const;

export function Stickers({ active = true, notify }: { active?: boolean; notify: Notify }) {
  const [tab, setTab] = useState<'gallery' | 'settings' | 'import'>('gallery');
  const tabButtons = useRef<Partial<Record<typeof tab, HTMLButtonElement | null>>>({});
  const tabScroll = useRef({ gallery: 0, settings: 0, import: 0 });
  function changeTab(next: typeof tab) { if (next !== tab) { tabScroll.current[tab] = window.scrollY; setTab(next); } }
  useLayoutEffect(() => { if (active) window.scrollTo({ top: tabScroll.current[tab], behavior: 'instant' }); }, [tab]);
  const [editSummary, setEditSummary] = useState(''), [editDescription, setEditDescription] = useState(''), [editError, setEditError] = useState('');
  const editBaseline = useRef({ summary: '', description: '' }), editSession = useRef(0);
  const [q, setQ] = useState(''), [emotion, setEmotion] = useState(''), [page, setPage] = useState(1), [revision, setRevision] = useState(0);
  const [data, setData] = useState<StickerList>(), [dataKey, setDataKey] = useState(''), [loading, setLoading] = useState(true), [error, setError] = useState('');
  const [config, setConfig] = useState<StickerConfig>({ ...DEFAULT_STICKER_CONFIG }), [stateReady, setStateReady] = useState(false), [configBusy, setConfigBusy] = useState(false), [configError, setConfigError] = useState('');
  const [checked, setChecked] = useState<string[]>([]), [selected, setSelected] = useState<StickerItem>(), [editEmotions, setEditEmotions] = useState<string[]>([]), [editEnabled, setEditEnabled] = useState(true), [mutating, setMutating] = useState(false);
  const [emotions, setEmotions] = useState<string[]>(() => stickerEmotionList(undefined)), [emotionBusy, setEmotionBusy] = useState(false);
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');
  const running = active && visible;
  const [thumbs, setThumbs] = useState<Record<string, GalleryImage | undefined>>({}), [original, setOriginal] = useState<GalleryImage>();
  const [detailRetry, setDetailRetry] = useState(0), [importEmotions, setImportEmotions] = useState<string[]>([]), [analyze, setAnalyze] = useState(false), [results, setResults] = useState<ImportResult[]>([]), [importing, setImporting] = useState(false);
  const pages = useRef(new GalleryPageCache<StickerList>()), epoch = useRef(0), authenticated = useRef(true), activeRef = useRef(active); activeRef.current = running;
  const trigger = useRef<HTMLButtonElement | null>(null), controllers = useRef(new Set<AbortController>()), listController = useRef<AbortController | undefined>(undefined);
  const caches = useRef<{ thumbnails: GalleryImageCache; originals: GalleryImageCache } | null>(null);
  if (!caches.current) {
    const onAuthExpired = () => window.dispatchEvent(new Event('maid-auth-expired'));
    caches.current = { thumbnails: new GalleryImageCache({ namespace: 'stickers', kind: 'thumbnail', maxBytes: 56 * 1024 * 1024, onAuthExpired }), originals: new GalleryImageCache({ namespace: 'stickers', concurrency: 1, maxImages: 1, maxBytes: 8 * 1024 * 1024, onAuthExpired }) };
  }
  const { thumbnails, originals } = caches.current;
  const key = stickerQuery(q, emotion, page), currentKey = useRef(key); currentKey.current = key;
  const selectedId = useRef(selected?.id); selectedId.current = selected?.id;
  function clearImages() { epoch.current++; listController.current?.abort(); pages.current.clear(); thumbnails.clear(); originals.clear(); }
  const listRef = useRef<HTMLUListElement>(null), dataRef = useRef(data); dataRef.current = data;
  const position = useRef<{ id?: string; top: number; scroll: number } | undefined>(undefined);
  const detailPosition = useRef<typeof position.current>(undefined);
  const revalidate = useRef(false);
  function capturePosition() {
    const cards = Array.from(listRef.current?.querySelectorAll<HTMLElement>('[data-sticker-id]') ?? []);
    const card = cards.find(card => card.getBoundingClientRect().bottom > 0);
    return { id: card?.dataset.stickerId, top: card?.getBoundingClientRect().top ?? 0, scroll: window.scrollY };
  }
  function restorePosition(saved: typeof position.current) {
    if (!saved || !activeRef.current) return;
    const card = saved.id ? listRef.current?.querySelector<HTMLElement>(`[data-sticker-id="${saved.id}"]`) : undefined;
    window.scrollTo({ top: card ? window.scrollY + card.getBoundingClientRect().top - saved.top : saved.scroll, behavior: 'instant' });
  }
  useLayoutEffect(() => { if (position.current) { restorePosition(position.current); position.current = undefined; } }, [data]);
  function invalidate() { pages.current.clear(); revalidate.current = true; setRevision(value => value + 1); }
  useEffect(() => { const changed = () => setVisible(document.visibilityState !== 'hidden'); document.addEventListener('visibilitychange', changed); return () => document.removeEventListener('visibilitychange', changed); }, []);
  useEffect(() => {
    const expired = () => { authenticated.current = false; clearImages(); for (const controller of controllers.current) controller.abort(); setData(undefined); setDataKey(''); setThumbs({}); setOriginal(undefined); setSelected(undefined); setResults([]); setLoading(false); };
    const changed = (event: Event) => {
      if (!authenticated.current) return;
      const detail = (event as CustomEvent<StickersChangedDetail>).detail;
      if (detail?.ids?.length && detail.patch) {
        const { ids, patch, items: canonical } = detail;
        const apply = (item: StickerItem) => canonical ? canonical.find(value => value.id === item.id) ?? item : ids.includes(item.id) ? { ...item, ...patch } : item;
        // Apply metadata in place before revalidation: no card or original is discarded.
        setData(value => value && ({ ...value, items: value.items.map(apply).filter(item => item.category === 'meme') }));
        if (patch.category === 'user') {
          if (selectedId.current && ids.includes(selectedId.current)) closeDetail();
        } else setSelected(value => value ? apply(value) : value);
      }
      invalidate();
    };
    window.addEventListener('maid-auth-expired', expired); window.addEventListener(STICKERS_CHANGED, changed);
    return () => { window.removeEventListener('maid-auth-expired', expired); window.removeEventListener(STICKERS_CHANGED, changed); clearImages(); for (const controller of controllers.current) controller.abort(); };
  }, []);
  const lastPosition = useRef<typeof position.current>(undefined), wasActive = useRef(active);
  useEffect(() => { const remember = () => { if (activeRef.current) lastPosition.current = capturePosition(); }; window.addEventListener('scroll', remember, { passive: true }); return () => window.removeEventListener('scroll', remember); }, []);
  useLayoutEffect(() => { if (active && !wasActive.current) restorePosition(lastPosition.current); wasActive.current = active; }, [active]);
  useEffect(() => { if (!running) { listController.current?.abort(); thumbnails.abortPending(); originals.abortPending(); if (!active) { setSelected(undefined); setOriginal(undefined); } } }, [running, active]);
  useEffect(() => {
    if (!running || stateReady || !authenticated.current) return;
    const controller = new AbortController(); controllers.current.add(controller);
    void api<StickerState>('/api/stickers/state', { signal: controller.signal }).then(result => {
      if (controller.signal.aborted || !authenticated.current) return;
      const loaded = normalizeStickerConfig(result.config);
      if (result.ok !== true || validateStickerConfig(loaded)) throw new Error('表情包配置响应异常');
      setConfig(loaded); setEmotions(stickerEmotionList(result.emotions)); setStateReady(true); setConfigError('');
    }).catch(cause => { if (!controller.signal.aborted && authenticated.current) setConfigError(errorMessage(cause)); });
    return () => { controller.abort(); controllers.current.delete(controller); };
  }, [running, stateReady, revision]);
  useEffect(() => {
    if (!running || !authenticated.current) return;
    const controller = new AbortController(); listController.current = controller; const generation = epoch.current;
    const valid = () => !controller.signal.aborted && authenticated.current && epoch.current === generation && currentKey.current === key;
    setError('');
    const keeping = currentKey.current === dataKey && !!dataRef.current;
    if (!keeping) { setChecked([]); setSelected(undefined); }
    const install = (result: StickerList, targetKey = key) => {
      if (!valid()) return;
      if (keeping) position.current = capturePosition();
      setSelected(value => value ? result.items.find(item => item.id === value.id) ?? value : value);
      setData(result); setDataKey(targetKey); setLoading(false); setChecked(value => value.filter(id => result.items.some(item => item.id === id))); thumbnails.setPinned(result.items.map(item => item.id));
      setThumbs(Object.fromEntries(result.items.map(item => [item.id, thumbnails.get(item.id)])));
      for (const item of result.items) {
        const path = stickerMediaUrl(item, 'thumbnail');
        if (!path) { setThumbs(value => ({ ...value, [item.id]: { state: 'failed', reason: '未记录可验证的缩略图来源' } })); continue; }
        void thumbnails.load(item.id, path).then(image => { if (valid() && image) setThumbs(value => ({ ...value, [item.id]: image })); });
      }
    };
    const cached = pages.current.get(key); let timer: ReturnType<typeof setTimeout> | undefined;
    if (cached && !revalidate.current) install(cached); else {
      setLoading(!keeping); if (!keeping) { setDataKey(''); setThumbs({}); }
      timer = setTimeout(() => { void api<StickerList>(key, { signal: controller.signal }).then(result => {
        if (!valid()) return;
        if (result.ok !== true || !Array.isArray(result.items) || result.items.length > 40 || !Number.isSafeInteger(result.total) || result.total < 0 || result.pageSize !== 40 || result.page !== Math.min(page, Math.max(1, Math.ceil(result.total / 40)))) throw new Error('表情包列表响应异常');
        if (result.page !== page) { const target = stickerQuery(q, emotion, result.page); pages.current.set(target, result); revalidate.current = false; install(result, target); setPage(result.page); return; }
        pages.current.set(key, result); revalidate.current = false; install(result);
      }).catch(cause => { if (valid()) { setError(errorMessage(cause)); setLoading(false); } }); }, 180);
    }
    return () => { clearTimeout(timer); controller.abort(); thumbnails.abortPending(); };
  }, [running, key, revision]);
  useEffect(() => {
    if (!running || !selected || !authenticated.current) return;
    let valid = true; const generation = epoch.current, path = stickerMediaUrl(selected, 'image'); setOriginal(undefined); originals.setPinned([selected.id]);
    if (!path) setOriginal({ state: 'failed', reason: '未记录可验证的原图来源' });
    else void (detailRetry ? originals.retry(selected.id, path) : originals.load(selected.id, path)).then(image => { if (valid && authenticated.current && generation === epoch.current && image) setOriginal(image); });
    return () => { valid = false; originals.abortPending(); };
  }, [running, selected?.id, selected?.imageUrl, detailRetry]);
  function closeDetail() { editSession.current++; setSelected(undefined); setOriginal(undefined); window.requestAnimationFrame(() => { trigger.current?.isConnected && trigger.current.focus({ preventScroll: true }); restorePosition(detailPosition.current); }); }
  async function mutate(ids: string[], patch: StickerPatch) {
    if (mutating || !ids.length || !authenticated.current) return;
    setMutating(true); const controller = new AbortController(); controllers.current.add(controller);
    try { const result = await updateStickers(ids, patch, controller.signal); if (!controller.signal.aborted && authenticated.current) { notify(`已更新 ${result.updated} 张图片`); return result; } }
    catch (cause) { if (!controller.signal.aborted && authenticated.current) notify(errorMessage(cause), 'error'); }
    finally { controllers.current.delete(controller); if (authenticated.current) setMutating(false); }
  }
  async function saveDetail() {
    if (!selected) return;
    const patch: StickerPatch = { emotions: editEmotions, enabled: editEnabled };
    if (editSummary !== editBaseline.current.summary) patch.summary = editSummary;
    if (editDescription !== editBaseline.current.description) patch.description = editDescription;
    // Unchanged legacy reports are not manual text overrides.
    const invalid = (patch.summary !== undefined || patch.description !== undefined) ? validateStickerText(patch.summary ?? '未修改', patch.description ?? '未修改') : '';
    if (invalid) { setEditError(invalid); return; }
    setEditError('');
    const id = selected.id, session = editSession.current, submitted = { summary: editSummary, description: editDescription, emotions: editEmotions, enabled: editEnabled };
    const result = await mutate([id], patch);
    if (!result || selectedId.current !== id || editSession.current !== session) return;
    const saved = result.items?.find(item => item.id === id);
    if (saved) {
      editBaseline.current = { summary: saved.summary, description: saved.description };
      setEditSummary(value => value === submitted.summary ? saved.summary : value);
      setEditDescription(value => value === submitted.description ? saved.description : value);
      setEditEmotions(value => value === submitted.emotions ? [...saved.emotions] : value);
      setEditEnabled(value => value === submitted.enabled ? saved.enabled : value);
    } else editBaseline.current = { summary: submitted.summary, description: submitted.description };
  }
  async function addEmotion(name: string) {
    if (emotionBusy || !authenticated.current || !activeRef.current) return false;
    const controller = new AbortController(); controllers.current.add(controller); setEmotionBusy(true);
    try { const result = await addStickerEmotion(name, controller.signal);
      if (controller.signal.aborted || !authenticated.current) return false;
      setEmotions(result.emotions); notify(result.added ? '已添加情绪，识图将同步使用新标签' : '该情绪已存在'); return true;
    } catch (cause) { if (!controller.signal.aborted && authenticated.current) notify(errorMessage(cause), 'error'); return false; }
    finally { controllers.current.delete(controller); if (authenticated.current) setEmotionBusy(false); }
  }
  async function saveConfig() {
    const invalid = validateStickerConfig(config); if (invalid) { setConfigError(invalid); return; }
    const controller = new AbortController(); controllers.current.add(controller); setConfigBusy(true); setConfigError('');
    try { const result = await api<StickerState>('/api/stickers/config', { method: 'POST', body: config, signal: controller.signal });
      if (controller.signal.aborted || !authenticated.current) return;
      const saved = normalizeStickerConfig(result.config);
      if (result.ok !== true || validateStickerConfig(saved)) throw new Error('配置保存响应异常');
      setConfig(saved); notify('表情包配置已保存');
    } catch (cause) { if (!controller.signal.aborted && authenticated.current) setConfigError(errorMessage(cause)); }
    finally { controllers.current.delete(controller); if (authenticated.current) setConfigBusy(false); }
  }
  async function importFiles(files: File[]) {
    if (importing || !files.length || !authenticated.current) return;
    const controller = new AbortController(); controllers.current.add(controller); setImporting(true); setResults(files.map(file => ({ fileName: file.name, status: '等待' })));
    try { await importStickerFiles(files, importEmotions, analyze, controller.signal, (index, result) => setResults(value => value.map((old, n) => n === index ? result : old))); }
    finally { controllers.current.delete(controller); if (authenticated.current) setImporting(false); }
  }
  function image(item: StickerItem, thumbnail: boolean) {
    const state = thumbnail ? thumbs[item.id] : original, generation = epoch.current, view = key;
    if (state?.state === 'ready') return <img src={state.url} alt={thumbnail ? '' : '表情包原图'} referrerPolicy="no-referrer" decoding="async" onError={() => {
      if (!authenticated.current || !activeRef.current || epoch.current !== generation || currentKey.current !== view || (!thumbnail && selectedId.current !== item.id)) return;
      const cache = thumbnail ? thumbnails : originals, reason = '图片无法解码';
      if (cache.markFailed(item.id, state.url, reason)) { if (thumbnail) setThumbs(value => ({ ...value, [item.id]: { state: 'failed', reason } })); else setOriginal({ state: 'failed', reason }); }
    }}/>;
    return <span className="vision-image-unavailable" role="status">{state ? state.reason : thumbnail ? '缩略图加载中…' : '原图加载中…'}</span>;
  }
  function retryThumb(item: StickerItem) {
    const path = stickerMediaUrl(item, 'thumbnail'); if (!path || !active || !authenticated.current) return;
    const generation = epoch.current, view = key, controller = listController.current; setThumbs(value => ({ ...value, [item.id]: undefined }));
    void thumbnails.retry(item.id, path).then(result => { if (result && authenticated.current && activeRef.current && generation === epoch.current && currentKey.current === view && controller === listController.current && !controller?.signal.aborted) setThumbs(value => ({ ...value, [item.id]: result })); });
  }
  const ready = dataKey === key, items = ready ? data?.items ?? [] : [];
  return <div className="page-stack stickers-page">
    <div role="tablist" aria-label="表情包功能" className="sticker-tabs">{([['gallery', '图库'], ['settings', '发送设置'], ['import', '批量导入']] as const).map(([value, label]) => <button type="button" role="tab" id={`sticker-tab-${value}`} aria-selected={tab === value} aria-controls={`sticker-panel-${value}`} tabIndex={tab === value ? 0 : -1} key={value} ref={button => { tabButtons.current[value] = button; }} onClick={() => changeTab(value)} onKeyDown={event => { const tabs = ['gallery', 'settings', 'import'] as const; const index = tabs.indexOf(value); const next = event.key === 'ArrowRight' ? tabs[(index + 1) % 3] : event.key === 'ArrowLeft' ? tabs[(index + 2) % 3] : event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs[2] : undefined; if (next) { event.preventDefault(); changeTab(next); tabButtons.current[next]?.focus(); } }}>{label}</button>)}</div>
    <section role="tabpanel" id="sticker-panel-settings" aria-labelledby="sticker-tab-settings" hidden={tab !== 'settings'}>
    <Card title="表情包发送设置" description="全局图库，各群聊与私聊共享；仅在此独立保存，不影响主设置。">
      {configError && <ErrorNotice message={configError} onRetry={() => setRevision(value => value + 1)}/>}
      <div className="sticker-config-flags">{([['enabled', '启用表情包'], ['ordinaryEnabled', '普通回复允许表情包'], ['proactiveEnabled', '主动消息允许表情包']] as const).map(([field, label]) => <label key={field}><input type="checkbox" disabled={!stateReady || configBusy} checked={config[field]} onChange={event => setConfig(value => ({ ...value, [field]: event.target.checked }))}/>{label}</label>)}</div>
      <label className="ui-field"><span>表情包选择模式</span><Select aria-label="表情包选择模式" aria-describedby="sticker-selection-mode-hint" disabled={!stateReady || configBusy} value={config.selectionMode} onChange={event => { const mode = event.target.value; if (mode === 'search' || mode === 'direct') setConfig(value => ({ ...value, selectionMode: mode })); }}><option value="search">搜索后选择（现有模式）</option><option value="direct">全库直接选择（单次回复）</option></Select><small id="sticker-selection-mode-hint" className="muted">搜索后选择：先搜索少量图卡再回复。全库直接选择：将本轮全部允许发送表情的简述和情绪交给 AI 一次选图，不随机截取；普通/主动回复概率抽中时由 AI 挑图，漏选由本地兜底，不增加模型请求；图库大时会增加输入 token。</small></label>
      <div className="sticker-config-grid">{numericFields.map(([field, label, hint]) => <label className="ui-field" key={field}><span>{label}</span><Input aria-label={label} aria-describedby={field === 'probability' ? 'sticker-probability-hint' : undefined} type="number" min="0" max={field === 'probability' || field === 'collectReplyProbability' ? 100 : undefined} step={field === 'hourlyLimit' || field === 'maxPerReply' ? 1 : 'any'} disabled={!stateReady || configBusy} value={Number.isNaN(config[field]) ? '' : config[field] ?? 0} onChange={event => setConfig(value => ({ ...value, [field]: event.target.value === '' ? NaN : Number(event.target.value) }))}/><small id={field === 'probability' ? 'sticker-probability-hint' : undefined} className="muted">{field === 'probability' ? `${hint}；${config.selectionMode === 'direct' ? '决定回复是否带图；50%长期约一半，仍受冷却/额度/可用图限制' : '决定 AI 获得选图机会的概率，不保证实际发送'}` : hint}</small></label>)}</div>
      <BaseButton variant="primary" busy={configBusy} disabled={!stateReady || configBusy} onClick={() => void saveConfig()}>保存表情包配置</BaseButton>
    </Card>
    </section>
    <section role="tabpanel" id="sticker-panel-import" aria-labelledby="sticker-tab-import" hidden={tab !== 'import'}>
    <Card title="批量本地导入" description="仅上传本地 PNG / JPEG / GIF / WebP；每文件最多 8 MiB，串行处理，不会一次读取全部文件。">
      <EmotionPicker emotions={emotions} label="导入情绪（可多选）" value={importEmotions} onChange={setImportEmotions}/><EmotionCreator busy={emotionBusy} onAdd={async name => { const ok = await addEmotion(name); if (ok) setImportEmotions(value => [...new Set([...value, name.trim().normalize('NFC')])]); return ok; }}/>
      <label className="sticker-ai"><input type="checkbox" checked={analyze} disabled={importing} onChange={event => setAnalyze(event.target.checked)}/>使用 AI 识别情绪和描述（会调用视觉模型，可能产生费用；不勾选则使用手选情绪）</label>
      <label className="ui-field"><span>选择本地图片（可多选）</span><input aria-label="选择本地图片" type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple disabled={importing} onChange={event => { const files = Array.from(event.target.files ?? []); event.target.value = ''; void importFiles(files); }}/></label>
      {results.length > 0 && <ul className="sticker-import-results" aria-label="逐文件导入结果" aria-live="polite">{results.map((result, index) => <li key={index}><span>{result.fileName}</span><strong>{result.status}</strong>{result.message && <span>{result.message}</span>}</li>)}</ul>}
    </Card>
    </section>
    <section role="tabpanel" id="sticker-panel-gallery" aria-labelledby="sticker-tab-gallery" hidden={tab !== 'gallery'}>
    <Card title="表情包图库" description="每页 40 张；手动刷新。移出后可在“识图图片 → 用户图片”找到。" action={<BaseButton onClick={invalidate}>刷新表情包</BaseButton>}>
      <div className="sticker-filters"><label className="ui-field"><span>搜索表情包</span><Input type="search" aria-label="搜索表情包" value={q} onChange={event => { setQ(event.target.value); setPage(1); }}/></label><label className="ui-field"><span>情绪筛选</span><Select aria-label="表情包情绪筛选" value={emotion} onChange={event => { setEmotion(event.target.value); setPage(1); }}><option value="">全部情绪</option>{emotions.map(value => <option key={value}>{value}</option>)}</Select></label></div>
      {error && <ErrorNotice message={error} onRetry={invalidate}/>}
      <div className="sticker-bulk"><label><input type="checkbox" aria-label="全选本页表情包" checked={!!items.length && checked.length === items.length} onChange={event => setChecked(event.target.checked ? items.map(item => item.id) : [])}/>全选本页</label><span>已选 {checked.length} 张</span><BaseButton disabled={!checked.length} busy={mutating} onClick={() => void mutate(checked, { category: 'user' })}>移至用户图片</BaseButton><BaseButton disabled={!checked.length} busy={mutating} onClick={() => void mutate(checked, { enabled: true })}>允许 AI 使用选中图片</BaseButton><BaseButton disabled={!checked.length} busy={mutating} onClick={() => void mutate(checked, { enabled: false })}>禁止 AI 使用选中图片</BaseButton></div>
      {loading && <div className="empty-state" role="status">正在读取表情包…</div>}
      {ready && (items.length ? <ul ref={listRef} className="vision-gallery-grid" aria-label="表情包图片">{items.map(item => <li key={item.id} data-sticker-id={item.id}>
        <label className="sticker-select"><input type="checkbox" aria-label={`选择表情包 ${item.fileName}`} checked={checked.includes(item.id)} onChange={event => setChecked(value => event.target.checked ? [...value, item.id] : value.filter(id => id !== item.id))}/>选择</label>
        <button className="vision-gallery-entry sticker-entry" type="button" aria-label={`编辑表情包 ${item.fileName}`} onClick={event => { detailPosition.current = capturePosition(); trigger.current = event.currentTarget; editSession.current++; setSelected(item); setEditSummary(item.summary); setEditDescription(item.description); editBaseline.current = { summary: item.summary, description: item.description }; setEditError(''); setEditEmotions([...item.emotions]); setEditEnabled(item.enabled); setDetailRetry(0); }}><span className="vision-gallery-thumbnail">{image(item, true)}</span><span className="vision-gallery-copy"><strong className="vision-gallery-card-summary">{item.summary || item.fileName}</strong><span>{item.emotions.join(' · ') || '未标注情绪'}</span><Badge tone={item.enabled ? 'success' : 'neutral'}>{item.enabled ? '允许 AI 使用' : '禁止 AI 使用'}</Badge></span></button>
        {thumbs[item.id] && thumbs[item.id]?.state !== 'ready' && <BaseButton size="small" onClick={() => retryThumb(item)}>重试缩略图</BaseButton>}
      </li>)}</ul> : <EmptyState>没有匹配的表情包。</EmptyState>)}
      {ready && !!items.length && <nav className="vision-gallery-pagination" aria-label="表情包分页"><span>第 {page} / {Math.max(1, Math.ceil(data!.total / 40))} 页 · 共 {data!.total} 张</span><div><BaseButton disabled={page <= 1} onClick={() => setPage(value => value - 1)}>上一页</BaseButton><BaseButton disabled={page * 40 >= data!.total} onClick={() => setPage(value => value + 1)}>下一页</BaseButton></div></nav>}
    </Card>
    </section>
    <Modal open={active && !!selected} onClose={closeDetail} title="编辑表情包" description="编辑简述、详细描述、人工情绪与 AI 使用许可；保存后生效，不会重新识图。" wide className="stickers-modal">
      {selected && <><div className="vision-gallery-original">{image(selected, false)}{original && original.state !== 'ready' && <BaseButton onClick={() => setDetailRetry(value => value + 1)}>重试原图</BaseButton>}</div><label className="ui-field"><span>简述</span><Input aria-label="简述" value={editSummary} onChange={event => setEditSummary(event.target.value)}/><small className="muted">{Array.from(editSummary).length} / 300 字符</small></label><label className="ui-field"><span>详细描述</span><textarea className="sticker-description-input" aria-label="详细描述" rows={8} value={editDescription} onChange={event => setEditDescription(event.target.value)}/><small className="muted">{Array.from(editDescription).length} / 16000 字符</small></label>{editError && <p role="alert">{editError}</p>}<h3>报告预览</h3><pre aria-label="报告预览" className="sticker-description">{stickerReportPreview(editDescription, editSummary, selected.category, editEmotions)}</pre><EmotionPicker emotions={emotions} label="人工情绪（可多选）" value={editEmotions} onChange={setEditEmotions}/><EmotionCreator busy={emotionBusy} onAdd={async name => { const ok = await addEmotion(name); if (ok) setEditEmotions(value => [...new Set([...value, name.trim().normalize('NFC')])]); return ok; }}/><label><input type="checkbox" checked={editEnabled} onChange={event => setEditEnabled(event.target.checked)}/>允许 AI 使用此表情包</label><div className="modal-actions"><BaseButton busy={mutating} onClick={() => void mutate([selected.id], { category: 'user' })}>移至用户图片</BaseButton><BaseButton variant="primary" busy={mutating} onClick={() => void saveDetail()}>保存表情包编辑</BaseButton><BaseButton onClick={closeDetail}>关闭详情</BaseButton></div></>}
    </Modal>
  </div>;
}

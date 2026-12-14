import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Badge, BaseButton, Card, EmptyState, ErrorNotice, Icon, Input, Modal, Textarea, Toggle } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import type { MemeConfig, MemeEntry, MemeState, MemeSync, Notify } from '../lib/types';
import '../styles/memewiki.css';

export const MEME_FIELDS = [
  ['title', '标题（必填）'], ['slug', '拼音 / 英文名'], ['tags', '标签（逗号分隔）'], ['aliases', '别名（逗号分隔）'],
  ['summary', '释义'], ['usage', '用法 / 怎么接'], ['origin', '出处'], ['other', '其他 / 演化 / 备注'],
] as const;
export const emptyMeme = (): MemeEntry => ({ title: '', slug: '', tags: '', aliases: '', summary: '', usage: '', origin: '', other: '' });
export function memeValidation(entry: MemeEntry): string { return entry.title.trim() ? '' : '请填写词条标题。'; }
const PAGE_SIZE = 20;
const syncLabel = { idle: '尚未同步', running: '同步进行中', done: '同步完成', error: '同步失败' };
type Directory = { ok: true; total: number; items: MemeEntry[] };
type Version = { ok: true; current: string; latest: string; hasUpdate: boolean; repository: string };

export function MemeWiki({ notify, active = true }: { notify: Notify; active?: boolean }) {
  const id = useId();
  const [state, setState] = useState<MemeState>();
  const [config, setConfig] = useState<MemeConfig>();
  const savedConfig = useRef<MemeConfig | undefined>(undefined);
  const [configBusy, setConfigBusy] = useState(false), configLock = useRef(false);
  const [configError, setConfigError] = useState('');
  const [stateError, setStateError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const stateSequence = useRef(0);
  const [directory, setDirectory] = useState<Directory>();
  const [listError, setListError] = useState(''), [listLoading, setListLoading] = useState(false);
  const [query, setQuery] = useState(''), [page, setPage] = useState(1), [listRevision, setListRevision] = useState(0);
  const [sync, setSync] = useState<MemeSync>();
  const syncLock = useRef(false), pollLock = useRef(false);
  const [syncBusy, setSyncBusy] = useState(false), [syncError, setSyncError] = useState('');
  const [version, setVersion] = useState<Version>(), [versionBusy, setVersionBusy] = useState(false), [versionError, setVersionError] = useState('');
  const versionLock = useRef(false);
  const [selected, setSelected] = useState<MemeEntry>(), [detailLoading, setDetailLoading] = useState(''), [detailError, setDetailError] = useState('');
  const detailLock = useRef(false);
  const [draft, setDraft] = useState<MemeEntry>();
  const [original, setOriginal] = useState<MemeEntry>();
  const [editorOpen, setEditorOpen] = useState(false), [discardOpen, setDiscardOpen] = useState(false);
  const [saveBusy, setSaveBusy] = useState(false), saveLock = useRef(false), [saveError, setSaveError] = useState('');
  const [deleteOpen, setDeleteOpen] = useState(false), [deleteBusy, setDeleteBusy] = useState(false), deleteLock = useRef(false), [deleteError, setDeleteError] = useState('');

  const loadState = useCallback(async () => {
    const sequence = ++stateSequence.current;
    setRefreshing(true);
    try {
      const result = await api<MemeState>('/api/memewiki/state');
      if (sequence !== stateSequence.current) return;
      setState(result); setStateError('');
      // State refreshes after CRUD/sync must never replace drafts or successful writes.
      if (!savedConfig.current && !configLock.current) { savedConfig.current = result.config; setConfig(result.config); }
      setSync(previous => previous && previous.status !== 'idle' && result.sync.status === 'idle' ? previous : result.sync);
    } catch (cause) { if (sequence === stateSequence.current) setStateError(errorMessage(cause)); }
    finally { if (sequence === stateSequence.current) setRefreshing(false); }
  }, []);
  useEffect(() => { void loadState(); return () => { stateSequence.current++; }; }, [loadState]);
  const refreshData = useCallback(() => { setListRevision(value => value + 1); void loadState(); }, [loadState]);

  useEffect(() => {
    if (!state?.available) return;
    const controller = new AbortController();
    setListLoading(true); setListError('');
    const timer = window.setTimeout(() => {
      void api<Directory>(`/api/memewiki/list?q=${encodeURIComponent(query.trim())}&offset=${(page - 1) * PAGE_SIZE}&limit=${PAGE_SIZE}`, { signal: controller.signal })
        .then(result => {
          if (controller.signal.aborted) return;
          const pages = Math.max(1, Math.ceil(result.total / PAGE_SIZE));
          if (page > pages) { setPage(pages); return; }
          setDirectory(result);
        })
        .catch(cause => { if (!controller.signal.aborted) setListError(errorMessage(cause)); })
        .finally(() => { if (!controller.signal.aborted) setListLoading(false); });
    }, 180);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [state?.available, query, page, listRevision]);

  async function saveConfig() {
    if (!config || configLock.current) return;
    configLock.current = true; setConfigBusy(true); setConfigError('');
    try {
      const result = await api<{ ok: true; config: MemeConfig }>('/api/memewiki/config', { method: 'POST', body: config });
      savedConfig.current = result.config; setConfig(result.config); notify('梗百科行为设置已保存');
    } catch (cause) { setConfigError(`保存失败：${errorMessage(cause)}（草稿已保留）`); }
    finally { configLock.current = false; setConfigBusy(false); }
  }
  // Poll exclusively while running. A failed status read is visible and retried, not a fake completion.
  useEffect(() => {
    if (sync?.status !== 'running') return;
    let disposed = false;
    const timer = window.setInterval(() => {
      if (pollLock.current) return;
      pollLock.current = true;
      void api<{ ok: true; sync: MemeSync }>('/api/memewiki/sync').then(result => {
        if (disposed) return;
        setSync(result.sync); setSyncError('');
        if (result.sync.status === 'done') refreshData();
      }).catch(cause => { if (!disposed) setSyncError(`读取同步进度失败：${errorMessage(cause)}`); }).finally(() => { pollLock.current = false; });
    }, 1500);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [sync?.status, refreshData]);
  async function startSync() {
    if (syncLock.current || sync?.status === 'running') return;
    syncLock.current = true; setSyncBusy(true); setSyncError('');
    try {
      const result = await api<{ ok: true; sync: MemeSync }>('/api/memewiki/sync', { method: 'POST', body: {} });
      setSync(result.sync); if (result.sync.status === 'done') refreshData();
    } catch (cause) { setSyncError(`启动同步失败：${errorMessage(cause)}`); }
    finally { syncLock.current = false; setSyncBusy(false); }
  }
  async function checkVersion() {
    if (versionLock.current) return;
    versionLock.current = true; setVersionBusy(true); setVersionError('');
    try { setVersion(await api<Version>('/api/memewiki/check-update', { method: 'POST', body: {} })); }
    catch (cause) { setVersionError(`检查更新失败：${errorMessage(cause)}`); }
    finally { versionLock.current = false; setVersionBusy(false); }
  }
  async function view(entry: MemeEntry) {
    if (detailLock.current) return;
    detailLock.current = true; setDetailLoading(entry.title); setDetailError('');
    try { const result = await api<{ ok: true; item: MemeEntry }>(`/api/memewiki/get?title=${encodeURIComponent(entry.title)}`); setSelected(result.item); }
    catch (cause) { setDetailError(`读取详情失败：${errorMessage(cause)}`); }
    finally { detailLock.current = false; setDetailLoading(''); }
  }
  function edit(entry?: MemeEntry) { setDraft(entry ? { ...entry } : emptyMeme()); setOriginal(entry ? { ...entry } : undefined); setSaveError(''); setEditorOpen(true); }
  const dirty = !!draft && MEME_FIELDS.some(([key]) => draft[key] !== (original?.[key] ?? ''));
  function closeEditor() { if (saveLock.current) return; if (dirty) setDiscardOpen(true); else setEditorOpen(false); }
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  async function save() {
    if (!draft || saveLock.current) return;
    const validation = memeValidation(draft); if (validation) { setSaveError(validation); return; }
    saveLock.current = true; setSaveBusy(true); setSaveError('');
    try {
      const entry = { ...draft, title: draft.title.trim() };
      await api('/api/memewiki/save', { method: 'POST', body: { ...entry, ...(original ? { oldTitle: original.title } : {}) } });
      setEditorOpen(false); setDraft(undefined); setOriginal(undefined); setSelected(undefined); refreshData(); notify('本地词条已保存');
    } catch (cause) { setSaveError(`保存失败：${errorMessage(cause)}（草稿已保留）`); }
    finally { saveLock.current = false; setSaveBusy(false); }
  }
  async function remove() {
    if (!selected || deleteLock.current) return;
    deleteLock.current = true; setDeleteBusy(true); setDeleteError('');
    try {
      await api('/api/memewiki/delete', { method: 'POST', body: { title: selected.title, ...(selected.revision !== undefined ? { revision: selected.revision } : {}) } });
      setDeleteOpen(false); setSelected(undefined); refreshData(); notify('本地词条已删除');
    } catch (cause) { setDeleteError(`删除失败：${errorMessage(cause)}`); }
    finally { deleteLock.current = false; setDeleteBusy(false); }
  }
  const pages = Math.max(1, Math.ceil((directory?.total ?? 0) / PAGE_SIZE));
  const configDirty = !!config && JSON.stringify(config) !== JSON.stringify(savedConfig.current);
  return <div className="page-stack memewiki-page">
    <Card title="本地词库与玩梗" description="离线查词 · 命中才注入 · 手动同步" action={<Badge tone={state?.available ? 'primary' : 'warning'}>{state ? state.available ? `${state.total} 条本地词条` : '词库不可用' : '正在读取'}</Badge>}>
      {stateError && <ErrorNotice message={`状态读取失败：${stateError}`} onRetry={() => { void loadState(); }}/ >}
      {state && !state.available && <ErrorNotice message="本地词库缺失或不可用，请联系管理员恢复词库文件；这不是空词库。"/>}
      {!config ? <EmptyState>正在读取行为设置…</EmptyState> : <>
        <fieldset className="meme-config" disabled={configBusy}>
          <div className="meme-switch-row"><Toggle label="启用梗百科" checked={config.enabled} onChange={enabled => setConfig({ ...config, enabled })}/><p>控制自动预查与模型本地查词工具；关闭后仍可管理词库，不会抹去模型原本知道的梗。</p></div>
          <div className="meme-switch-row"><Toggle label="自动思考梗（预查）" checked={config.autoPrefetch} onChange={autoPrefetch => setConfig({ ...config, autoPrefetch })}/><p>仅在启用梗百科时生效。关闭预查不影响模型主动使用本地查词工具。</p></div>
          <div className="meme-switch-row"><Toggle label="手动接管玩梗尺度" checked={config.trollEnabled} onChange={trollEnabled => setConfig({ ...config, trollEnabled })}/><p>独立保存此偏好；只有查梗命中时参与语气指导，不是全局随机回复概率。关闭时由模型自行判断。</p></div>
          <div className="meme-slider"><label htmlFor={`${id}-level`}>串子程度 <output htmlFor={`${id}-level`}>{config.trollLevel} / 100</output></label><input id={`${id}-level`} type="range" min="0" max="100" step="5" value={config.trollLevel} aria-describedby={`${id}-scale`} onChange={event => setConfig({ ...config, trollLevel: Number(event.target.value) })}/><p id={`${id}-scale`}>0–20 尊重克制 · 25–45 偏低 · 50–70 跟随社区 · 75–100 放开玩梗。仅手动接管开启时生效。</p></div>
        </fieldset>
        {configError && <ErrorNotice message={configError}/>}
        <div className="meme-actions"><span className="muted">{configDirty ? '有未保存的行为设置' : '行为设置已与本地保存一致'}</span><BaseButton variant="primary" busy={configBusy} disabled={!configDirty} onClick={() => { void saveConfig(); }}><Icon name="save" size={15}/>保存行为设置</BaseButton></div>
      </>}
    </Card>
    <Card title="词条库" description={state?.builtAt ? `词库构建时间：${state.builtAt}` : '本地增删改查，与启用开关独立'} action={<div className="meme-buttons"><BaseButton size="small" busy={refreshing} onClick={refreshData}><Icon name="refresh" size={14}/>刷新词库</BaseButton><BaseButton size="small" variant="primary" disabled={!state?.available} onClick={() => edit()}>新建词条</BaseButton></div>}>
      <div className="meme-search"><Input type="search" aria-label="搜索梗词条" value={query} placeholder="搜索标题、标签、释义或别名" disabled={!state?.available} onChange={event => { setQuery(event.target.value); setPage(1); }}/><span className="muted">{directory && state?.available ? `匹配 ${directory.total} 条 · 本地共 ${state.total} 条` : '尚未取得词库列表'}</span></div>
      {listError && <ErrorNotice message={`读取词条失败：${listError}`} onRetry={() => setListRevision(value => value + 1)}/>}
      {detailError && <ErrorNotice message={detailError}/>}
      {listLoading && <p role="status" className="meme-loading">正在读取词条…</p>}
      {state?.available && directory && !listLoading && !listError && (!directory.items.length ? <EmptyState>{query.trim() ? '没有匹配的词条。' : '本地词库中还没有词条，可新建或手动同步。'}</EmptyState> : <ul className="meme-list" aria-label="本地梗词条">{directory.items.map(item => <li key={item.title}><button type="button" className="meme-entry" disabled={!!detailLoading} onClick={() => { void view(item); }} aria-label={`查看词条 ${item.title}`}><span className="meme-entry-heading"><strong>{item.title}</strong><Icon name="right" size={15}/></span>{item.tags && <span className="meme-tags">{item.tags}</span>}<span className="meme-excerpt">{item.summary || item.usage || '暂无释义，点击查看详情'}</span></button></li>)}</ul>)}
      {state?.available && directory && <nav className="meme-pagination" aria-label="梗词条分页"><span>第 {page} / {pages} 页 · 每页 {PAGE_SIZE} 条</span><div className="meme-buttons"><BaseButton size="small" disabled={page <= 1 || listLoading} onClick={() => setPage(value => value - 1)}>上一页</BaseButton><BaseButton size="small" disabled={page >= pages || listLoading} onClick={() => setPage(value => value + 1)}>下一页</BaseButton></div></nav>}
    </Card>
    <Card title="手动下载同步" description="只补充公开站点的新词条，不覆盖已有词条与本地修改。">
      <p className="meme-copy">仅点击后由服务器向 cnmeme.wiki 发起公开 GET / 读取请求；不上传本地词条或聊天内容，不调用模型。首次同步可能需要数分钟。</p>
      <div className="meme-actions"><Badge tone={sync?.status === 'error' ? 'danger' : sync?.status === 'running' ? 'warning' : 'neutral'}>{sync ? syncLabel[sync.status] : '状态未取得'}</Badge><BaseButton busy={syncBusy} disabled={!state?.available || sync?.status === 'running'} onClick={() => { void startSync(); }}><Icon name="download" size={15}/>下载同步新词条</BaseButton></div>
      {sync && sync.status !== 'idle' && <div className="meme-sync" aria-live="polite"><p>{sync.status === 'done' ? `已新增 ${sync.added} 条 · 同步后共 ${sync.total} 条` : sync.status === 'running' ? '正在下载公开词条，页面会自动更新进度。' : '同步未完成，请查看错误后重试。'}</p>{sync.startedAt && <p className="muted">开始：{sync.startedAt}</p>}{sync.finishedAt && <p className="muted">结束：{sync.finishedAt}</p>}{sync.output.length > 0 && <pre aria-label="同步输出">{sync.output.join('\n')}</pre>}{sync.error && <ErrorNotice message={sync.error}/>}</div>}
      {syncError && <ErrorNotice message={syncError}/>}
    </Card>
    <Card title="关于与来源" action={<Badge>上游 v{state?.upstreamVersion || '0.1.20'}</Badge>}>
      <div className="meme-about"><p>本地查询与编辑不会上传数据；查询命中的信息仍会随上下文发送给已配置的模型服务。查不到时不会联网兜底。</p><p>基于 thawline / dsh-memewiki 0.1.20（代码 MIT）；灵感来自 in1t1a1 的 astrbot_plugin_memewiki。词库源自 cnmeme.wiki，数据版权归原项目及站点，不属于代码的 MIT 授权范围。</p><p>本集成仅保留本地词库能力及显式只读下载 / 版本检查，不提供上传、反馈、凭证、审核或教梗引导。</p><p><a href="https://github.com/thawline/dsh-memewiki" target="_blank" rel="noopener noreferrer">上游代码与 MIT 许可 <Icon name="external" size={12}/></a><a href="https://cnmeme.wiki" target="_blank" rel="noopener noreferrer">词库来源 <Icon name="external" size={12}/></a></p></div>
      <div className="meme-actions"><span className="muted">仅点击时读取 GitHub 公开版本信息，不自动安装。</span><BaseButton busy={versionBusy} onClick={() => { void checkVersion(); }}>检查上游更新</BaseButton></div>
      {version && <p className="meme-version" role="status">{version.hasUpdate ? `发现新版本 ${version.latest}（当前 ${version.current}），请由管理员核对上游仓库后手动升级。` : `当前 ${version.current}，上游最新 ${version.latest}，暂无更新。`}</p>}{versionError && <ErrorNotice message={versionError}/>}
    </Card>
    <Modal open={active && !!selected && !editorOpen && !deleteOpen} onClose={() => setSelected(undefined)} title={selected?.title || '词条详情'} description="本地词条详情 · 内容按纯文本显示" wide className="meme-modal">
      {selected && <dl className="meme-details">{MEME_FIELDS.map(([key, label]) => <div key={key}><dt>{label.replace('（必填）', '')}</dt><dd>{selected[key] || '—'}</dd></div>)}</dl>}
      <div className="modal-actions"><BaseButton variant="danger" onClick={() => { setDeleteError(''); setDeleteOpen(true); }}>删除词条</BaseButton><BaseButton variant="primary" onClick={() => edit(selected)}>编辑词条</BaseButton></div>
    </Modal>
    <Modal open={active && editorOpen} onClose={closeEditor} title={original ? '编辑本地词条' : '新建本地词条'} description="修改只保存在本地；标题可改名，重名将报错，不会覆盖。" wide className="meme-modal">
      <form noValidate onSubmit={event => { event.preventDefault(); void save(); }}><fieldset className="meme-form" disabled={saveBusy}>{draft && MEME_FIELDS.map(([key, label]) => <div className={`ui-field ${['summary', 'usage', 'origin', 'other'].includes(key) ? 'meme-wide' : ''}`} key={key}><label htmlFor={`${id}-${key}`}>{label}</label>{['summary', 'usage', 'origin', 'other'].includes(key) ? <Textarea id={`${id}-${key}`} value={draft[key]} onChange={event => setDraft({ ...draft, [key]: event.target.value })}/> : <Input id={`${id}-${key}`} required={key === 'title'} value={draft[key]} onChange={event => setDraft({ ...draft, [key]: event.target.value })}/>}</div>)}</fieldset>{saveError && <ErrorNotice message={saveError}/>}<div className="modal-actions"><BaseButton disabled={saveBusy} onClick={closeEditor}>取消</BaseButton><BaseButton variant="primary" type="submit" busy={saveBusy}>保存本地词条</BaseButton></div></form>
    </Modal>
    <Modal open={active && discardOpen} onClose={() => setDiscardOpen(false)} title="放弃未保存的词条？" description="关闭会丢弃当前编辑草稿；也可以返回继续编辑。" className="meme-modal"><div className="modal-actions"><BaseButton onClick={() => setDiscardOpen(false)}>继续编辑</BaseButton><BaseButton variant="danger" onClick={() => { setDiscardOpen(false); setEditorOpen(false); setDraft(undefined); }}>放弃草稿</BaseButton></div></Modal>
    <Modal open={active && deleteOpen} onClose={() => { if (!deleteLock.current) setDeleteOpen(false); }} title="删除本地词条" description={`确定删除「${selected?.title || ''}」？此操作不可撤销，之后下载同步可能再次补入站点同名词条。`} className="meme-modal">{deleteError && <ErrorNotice message={deleteError}/>}<div className="modal-actions"><BaseButton disabled={deleteBusy} onClick={() => setDeleteOpen(false)}>取消</BaseButton><BaseButton variant="danger" busy={deleteBusy} onClick={() => { void remove(); }}>确认删除</BaseButton></div></Modal>
  </div>;
}

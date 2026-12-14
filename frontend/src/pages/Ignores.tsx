import { useEffect, useId, useRef, useState } from 'react';
import { Avatar, Badge, BaseButton, Card, EmptyState, ErrorNotice, Icon, Input, Modal, Select, Textarea } from '../components/ui';
import { usePolling } from '../hooks/usePolling';
import { api, errorMessage } from '../lib/api';
import type { IgnoreItem, IgnoresData, Notify, SessionsData } from '../lib/types';

const itemKey = (item: IgnoreItem) => JSON.stringify([item.sessionKey, item.qq]);
const sourceLabel = (item: IgnoreItem) => item.actorKind === 'bot' ? 'AI自主添加' : item.actorKind === 'panel' ? '控制台添加' : '旧记录未保存来源';
const reasonLabel = (item: IgnoreItem) => item.reason?.trim() ? item.reason : '旧记录未保存理由';
const DURATIONS = ['5分钟', '10分钟', '30分钟', '1小时', '3小时', '6小时', '12小时', '24小时', '永久'];
const EMPTY_DRAFT = { sessionKey: '', qq: '', duration: '', reason: '' };
const PAGE_SIZE = 20;

export function Ignores({ notify }: { notify: Notify }) {
  const [selected, setSelected] = useState<IgnoreItem | null>(null);
  const [adding, setAdding] = useState(false);
  const [releaseSessionKey, setReleaseSessionKey] = useState('');
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [busy, setBusy] = useState(false);
  // A synchronous lock also covers repeated submit events before React re-renders.
  const submitting = useRef(false);
  const [actionError, setActionError] = useState('');
  const [addError, setAddError] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [expanded, setExpanded] = useState<string | null>(null);
  const detailId = useId();
  const formId = useId();
  const { data, error, loading, refresh, setData } = usePolling<IgnoresData>('/api/ignores', 5000, !busy);
  const { data: sessionsData, error: sessionsError, loading: sessionsLoading, refresh: refreshSessions } = usePolling<SessionsData>('/api/sessions', 5000, (adding || selected?.sessionKey === 'shared') && !busy);
  const groups = (sessionsData?.sessions || []).filter(session => session.type === 'group');
  const chosenGroup = groups.find(session => session.key === draft.sessionKey);
  const sharedRelease = selected?.sessionKey === 'shared';
  const releaseGroups = sharedRelease ? groups.filter(session => session.memoryShared && selected.scopeSessionKeys?.includes(session.key)) : [];
  const releaseGroup = releaseGroups.find(session => session.key === releaseSessionKey);
  // Optional server options may restrict, but can never expand, the supported whitelist.
  const durations = data?.durationOptions ? DURATIONS.filter(value => data.durationOptions!.includes(value)) : DURATIONS;
  const query = search.trim().toLowerCase();
  const ignores = (data?.ignores || []).filter(item => !query || [item.qq, item.nickname, item.sessionName, item.sessionKey, reasonLabel(item), sourceLabel(item)].some(value => value?.toLowerCase().includes(query)));
  const pages = Math.max(1, Math.ceil(ignores.length / PAGE_SIZE));
  const currentPage = Math.min(page, pages);
  const visible = ignores.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);
  useEffect(() => { setPage(previous => Math.min(previous, pages)); }, [pages]);

  async function add() {
    if (submitting.current) return;
    const qq = draft.qq.trim(), reason = draft.reason.trim();
    if (!chosenGroup || sessionsError || sessionsLoading) { setAddError('请选择已加载的有效群聊。'); return; }
    if (!/^\d{4,12}$/.test(qq)) { setAddError('请填写 4–12 位纯数字 QQ。'); return; }
    if (!durations.includes(draft.duration)) { setAddError('请选择不理时长。'); return; }
    if (!reason || Array.from(reason).length > 120) { setAddError('请填写不理理由，最多 120 字。'); return; }
    submitting.current = true;
    setBusy(true); setAddError('');
    try {
      const result = await api<{ scopeWarning?: string }>('/api/ignores', { method: 'POST', body: { action: 'add', sessionKey: chosenGroup.key, expectedStateKey: chosenGroup.memoryShared ? 'shared' : chosenGroup.key, qq, duration: draft.duration, reason } });
      notify(result.scopeWarning ? `已添加不理记录；${result.scopeWarning}` : '已添加不理记录');
      setAdding(false); setDraft(EMPTY_DRAFT); setSearch(''); setPage(1); refresh();
    } catch (cause) {
      const message = `添加失败：${errorMessage(cause)}`;
      setAddError(message); notify(message, 'error'); refreshSessions();
    } finally { submitting.current = false; setBusy(false); }
  }

  async function release() {
    if (!selected || submitting.current) return;
    if (sharedRelease && (!releaseGroup || sessionsError || sessionsLoading)) { setActionError('请选择此共享作用域内的有效群聊，不能直接解除未知共享范围。'); return; }
    submitting.current = true;
    setBusy(true); setActionError('');
    try {
      await api('/api/ignores', { method: 'POST', body: { sessionKey: sharedRelease ? releaseGroup!.key : selected.sessionKey, qq: selected.qq, action: 'release', ...(sharedRelease ? { stateKey: 'shared' } : {}) } });
      setData(previous => previous && ({ ...previous, ignores: previous.ignores.filter(item => itemKey(item) !== itemKey(selected)) }));
      notify(`已解除，${selected.nickname || selected.qq} 又可以找她说话了`);
      setSelected(null); refresh();
    } catch (cause) {
      const message = `解除失败：${errorMessage(cause)}`;
      setActionError(message); notify(message, 'error');
    } finally { submitting.current = false; setBusy(false); }
  }

  return <div className="page-stack">
    <Card className="ignores-panel" title="不理名单" action={<div className="ignore-actions"><BaseButton size="small" busy={loading} disabled={busy} onClick={refresh}><Icon name="refresh" size={15}/>刷新</BaseButton><BaseButton size="small" variant="primary" disabled={busy} onClick={() => { setAddError(''); setAdding(true); }}>添加不理</BaseButton></div>}>
      <div className="directory-toolbar"><Input aria-label="搜索不理名单" placeholder="搜索成员、群名、理由或来源" value={search} onChange={event => { setSearch(event.target.value); setPage(1); }}/><span className="muted text-xs">共 {data?.ignores.length ?? 0} 条{query ? ` · 匹配 ${ignores.length} 条` : ''}</span></div>
      {error && <ErrorNotice message={`读取不理名单失败：${error}`} onRetry={refresh}/>}
      {!data && loading ? <EmptyState>正在读取不理名单…</EmptyState> : !ignores.length ? <EmptyState>{query ? `没有匹配「${search.trim()}」的记录。` : '不理名单是空的，所有成员都可以正常互动。'}</EmptyState> :
        <ul className="ignore-list" aria-label="不理成员列表">{visible.map((item, index) => {
          const key = itemKey(item), name = item.nickname || `QQ ${item.qq}`, open = expanded === key;
          const id = `${detailId}-${index}`;
          return <li className="ignore-row" key={key}>
            <div className="ignore-summary"><button type="button" className="ignore-member" aria-label={`查看${name}的详情`} aria-expanded={open} aria-controls={id} onClick={() => setExpanded(open ? null : key)}><Avatar src={item.avatar} name={name}/><span className="ignore-member-copy"><span className="ignore-name" title={name}>{name}</span><span className="ignore-subline"><Badge tone={item.remainText === '永久' ? 'danger' : 'warning'}>{item.remainText || '—'}</Badge><span className="ignore-session" title={item.sessionName || item.sessionKey}>{item.sessionName || item.sessionKey}</span></span></span><Icon name={open ? 'down' : 'right'} size={14}/></button><BaseButton size="small" className="ignore-release" disabled={busy} aria-label={`解除${name}的不理`} onClick={() => { setActionError(''); setReleaseSessionKey(''); setSelected(item); }}>解除</BaseButton></div>
            <div className="ignore-context"><Badge tone={item.actorKind === 'panel' ? 'primary' : 'neutral'}>{sourceLabel(item)}</Badge><p className="ignore-reason"><span className="muted">理由：</span>{reasonLabel(item)}</p>{item.scopeWarning && <p className="ignore-scope-note">{item.scopeWarning}</p>}</div>
            <div id={id} className="ignore-details" hidden={!open}><dl><div><dt>成员</dt><dd>{name}</dd></div><div><dt>QQ</dt><dd>{item.qq}</dd></div><div><dt>所在会话</dt><dd>{item.sessionName || item.sessionKey}{item.sessionName && item.sessionName !== item.sessionKey && <small>{item.sessionKey}</small>}</dd></div><div><dt>累计次数</dt><dd>AI累计不理{item.times ?? 0}次</dd></div><div><dt>剩余时长</dt><dd>{item.remainText || '—'}</dd></div><div><dt>解除时间</dt><dd>{item.untilText || '—'}</dd></div></dl></div>
          </li>;
        })}</ul>}
      <nav className="directory-pagination" aria-label="不理名单分页"><span>共 {ignores.length} 条 · 第 {currentPage} / {pages} 页</span><div><BaseButton size="small" aria-label="不理名单上一页" disabled={currentPage <= 1} onClick={() => setPage(currentPage - 1)}><Icon name="left" size={14}/>上一页</BaseButton><BaseButton size="small" aria-label="不理名单下一页" disabled={currentPage >= pages} onClick={() => setPage(currentPage + 1)}>下一页<Icon name="right" size={14}/></BaseButton></div></nav>
    </Card>
    <Modal open={adding} onClose={() => { if (!submitting.current) setAdding(false); }} title="添加不理" description="选择已有群聊，为指定 QQ 添加不理记录。老大和机器人自身由服务端保护。" className="ignore-add-modal">
      <form noValidate onSubmit={event => { event.preventDefault(); void add(); }}>
        <fieldset disabled={busy} className="ignore-add-fields">
          <div className="ui-field"><label htmlFor={`${formId}-group`}>群聊（必选）</label><Select id={`${formId}-group`} required value={draft.sessionKey} onChange={event => setDraft(previous => ({ ...previous, sessionKey: event.target.value }))}><option value="">{sessionsLoading && !sessionsData ? '正在读取群聊…' : '请选择已有群聊'}</option>{groups.map(session => <option key={session.key} value={session.key}>{session.name || session.key} · {session.targetId}</option>)}</Select></div>
          {sessionsError && <ErrorNotice message={`读取群聊失败：${sessionsError}`} onRetry={refreshSessions}/>}
          {!sessionsLoading && !sessionsError && !groups.length && <p className="hint-box">暂无可选群聊，请先在会话中添加群聊。</p>}
          {chosenGroup && <p className={`hint-box ignore-scope${chosenGroup.memoryShared ? ' is-shared' : ''}`} role="status">{chosenGroup.memoryShared ? '此群已启用记忆互通：该操作可能影响所有开启记忆互通的会话，不仅限于当前选择的群，请确认影响范围。' : '此群使用独立记忆：该操作针对所选群聊，不会作为全局不理添加。'}</p>}
          <div className="ui-field"><label htmlFor={`${formId}-qq`}>成员 QQ（必填）</label><Input id={`${formId}-qq`} inputMode="numeric" autoComplete="off" required minLength={4} maxLength={12} pattern="[0-9]{4,12}" placeholder="4–12 位纯数字 QQ" value={draft.qq} onChange={event => setDraft(previous => ({ ...previous, qq: event.target.value }))}/></div>
          <div className="ui-field"><label htmlFor={`${formId}-duration`}>不理时长（必选）</label><Select id={`${formId}-duration`} required value={draft.duration} onChange={event => setDraft(previous => ({ ...previous, duration: event.target.value }))}><option value="">请选择时长</option>{durations.map(duration => <option key={duration} value={duration}>{duration}</option>)}</Select></div>
          <div className="ui-field"><label htmlFor={`${formId}-reason`}>不理理由（必填）</label><Textarea id={`${formId}-reason`} required placeholder="填写真实理由，最多 120 字" value={draft.reason} onChange={event => { const reason = Array.from(event.target.value).slice(0, 120).join(''); setDraft(previous => ({ ...previous, reason })); }} aria-describedby={`${formId}-count`}/><p id={`${formId}-count`}>{Array.from(draft.reason).length} / 120 字</p></div>
        </fieldset>
        {addError && <ErrorNotice message={addError}/>}
        <div className="modal-actions"><BaseButton disabled={busy} onClick={() => setAdding(false)}>取消</BaseButton><BaseButton type="submit" variant="primary" busy={busy} disabled={sessionsLoading || !!sessionsError || !groups.length}>确认添加</BaseButton></div>
      </form>
    </Modal>
    <Modal open={selected !== null} onClose={() => { if (!submitting.current) setSelected(null); }} title="解除不理" description={`确定解除「${selected?.nickname || selected?.qq || ''}」在「${selected?.sessionName || selected?.sessionKey || ''}」的不理状态吗？解除后机器人将恢复回应该成员。`}>
      {sharedRelease && <div className="ignore-add-fields">
        <p className="hint-box ignore-scope is-shared">{selected?.scopeWarning || '这是共享作用域（不是单一群）。解除可能影响所有开启记忆互通的会话，不仅限于当前选择的群，请选择并确认真实群聊。'}</p>
        <div className="ui-field"><label htmlFor={`${formId}-release-group`}>确认共享作用域内的群聊（必选）</label><Select id={`${formId}-release-group`} required disabled={busy || sessionsLoading || !!sessionsError} value={releaseSessionKey} onChange={event => setReleaseSessionKey(event.target.value)}><option value="">请选择对应共享群聊</option>{releaseGroups.map(session => <option key={session.key} value={session.key}>{session.name || session.key} · {session.targetId}</option>)}</Select></div>
        {sessionsError && <ErrorNotice message={`读取群聊失败：${sessionsError}`} onRetry={refreshSessions}/>}
        {!sessionsLoading && !sessionsError && !releaseGroups.length && <ErrorNotice message="此共享记录没有对应的有效群聊，无法解除。请先核对会话配置。"/>}
      </div>}
      {actionError && <ErrorNotice message={actionError}/>}
      <div className="modal-actions"><BaseButton disabled={busy} onClick={() => setSelected(null)}>取消</BaseButton><BaseButton variant="primary" busy={busy} disabled={sharedRelease && (!releaseGroup || sessionsLoading || !!sessionsError)} onClick={() => { void release(); }}>确认解除</BaseButton></div>
    </Modal>
  </div>;
}

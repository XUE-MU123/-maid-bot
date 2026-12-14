import '../styles/feature-dashboard.css';
import { useEffect, useId, useRef, useState } from 'react';
import { Badge, BaseButton, Card, EmptyState, ErrorNotice, Icon, Input, Modal, Select, Textarea } from '../components/ui';
import { usePolling } from '../hooks/usePolling';
import { api, errorMessage } from '../lib/api';
import type { Notify, ReminderDraft, ReminderRun, ReminderStatus, ReminderTask, RemindersData, SessionsData } from '../lib/types';

export const REMINDER_STATUSES: Record<ReminderStatus, string> = { active: '运行中', paused: '已暂停', completed: '已完成', cancelled: '已取消', missed: '已错过', failed: '失败', uncertain: '结果不明确' };
const RUN_STATUSES = { sent: '已发送', missed: '已错过', failed: '失败', uncertain: '结果不明确', sending: '发送中' };
const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const PAGE_SIZE = 20;
export const emptyReminder = (): ReminderDraft => ({ sessionKey: '', mode: 'text', content: '', kind: 'once', runAt: '', time: '', weekdays: [] });
export function reminderBeijingInput(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value) ? '' : new Date(value + 8 * 3600_000).toISOString().slice(0, 19);
}
function beijingEpoch(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) return NaN;
  const normalized = value.length === 16 ? `${value}:00` : value;
  const epoch = Date.parse(`${normalized}+08:00`);
  return Number.isFinite(epoch) && reminderBeijingInput(epoch) === normalized ? epoch : NaN;
}
export function reminderDraft(task: ReminderTask): ReminderDraft {
  return { sessionKey: task.sessionKey, mode: task.mode ?? 'text', content: task.content, kind: task.kind, runAt: task.runAt ?? '', time: task.time ?? '', weekdays: [...task.weekdays], ...(task.intervalSeconds != null ? { intervalSeconds: task.intervalSeconds } : {}), ...(task.maxRuns != null ? { maxRuns: task.maxRuns } : {}), ...(task.endAt != null ? { endAt: reminderBeijingInput(task.endAt) } : {}) };
}
export function reminderPayload(draft: ReminderDraft) {
  return { sessionKey: draft.sessionKey, mode: draft.mode ?? 'text', content: draft.content, kind: draft.kind,
    ...(draft.kind === 'once' ? { runAt: draft.runAt } : draft.kind === 'interval' ? { intervalSeconds: draft.intervalSeconds } : { time: draft.time, ...(draft.kind === 'weekly' ? { weekdays: [...draft.weekdays].sort((a, b) => a - b) } : {}) }),
    ...(draft.maxRuns !== undefined ? { maxRuns: draft.maxRuns } : {}), ...(draft.endAt ? { endAt: draft.endAt } : {}), ...(draft.durationDays !== undefined ? { durationDays: draft.durationDays } : {}) };
}
export function reminderValidation(draft: ReminderDraft, sessionKeys: string[], now = Date.now()): string {
  if (!draft.sessionKey || !sessionKeys.includes(draft.sessionKey)) return '请选择已有的真实会话，不可手填目标。';
  if (draft.mode !== 'text' && draft.mode !== 'ai') return '请选择有效的任务模式。';
  const contentLabel = draft.mode === 'ai' ? '任务指令' : '提醒正文';
  if (!draft.content.trim()) return `请填写${contentLabel}。`;
  if (Array.from(draft.content).length > 2000) return `${contentLabel}最多 2000 字（按 Unicode 码点计数）。`;
  if (!['once', 'daily', 'weekly', 'interval'].includes(draft.kind)) return '请选择有效的计划类型。';
  if (draft.kind === 'once') {
    const epoch = beijingEpoch(draft.runAt);
    if (!Number.isFinite(epoch)) return '日期或时间无效，请填写完整的北京时间日期和时间。';
    if (epoch <= now) return '单次提醒必须选择未来的北京时间；已错过任务请复制新建。';
  } else if (draft.kind === 'interval') {
    if (!Number.isSafeInteger(draft.intervalSeconds) || draft.intervalSeconds! < 60 || draft.intervalSeconds! > 366 * 86400) return '固定间隔须为 60 至 31622400 秒的安全整数（最多 366 天）。';
  } else {
    if (!/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(draft.time)) return '请填写有效的北京时间（HH:mm 或 HH:mm:ss）。';
    if (draft.kind === 'weekly' && (!draft.weekdays.length || draft.weekdays.some(day => !Number.isInteger(day) || day < 1 || day > 7) || new Set(draft.weekdays).size !== draft.weekdays.length)) return '每周计划请至少选择一个星期，且不可重复。';
  }
  if (draft.maxRuns !== undefined && (!Number.isSafeInteger(draft.maxRuns) || draft.maxRuns < 1 || draft.maxRuns > 1_000_000)) return '执行次数须为 1 至 1000000 的整数。';
  if (draft.endAt && draft.durationDays !== undefined) return '截止时间与持续天数只能二选一。';
  if (draft.endAt && (!Number.isFinite(beijingEpoch(draft.endAt)) || beijingEpoch(draft.endAt) <= now)) return '截止时间须为有效且未来的北京时间。';
  if (draft.durationDays !== undefined && (!Number.isSafeInteger(draft.durationDays) || draft.durationDays < 1 || draft.durationDays > 3660)) return '持续天数须为 1 至 3660 的整数，每天按 86400 秒计算。';
  return '';
}
export function reminderTimestamp(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(value);
}
export function reminderSchedule(task: Pick<ReminderTask, 'kind' | 'runAt' | 'time' | 'weekdays' | 'intervalSeconds'>): string {
  if (task.kind === 'interval') {
    const seconds = task.intervalSeconds;
    if (seconds == null) return '固定间隔 —';
    // Only use exact integer units; 90 seconds must never become “1 minute”.
    return `每隔 ${seconds % 3600 === 0 ? `${seconds / 3600} 小时` : seconds % 60 === 0 ? `${seconds / 60} 分钟` : `${seconds} 秒`}`;
  }
  if (task.kind === 'once') return `单次 ${(task.runAt ?? '—').replace('T', ' ')}`;
  return `${task.kind === 'daily' ? '每天' : `每周 ${task.weekdays.map(day => WEEKDAYS[day - 1] ?? '?').join('、')}`} ${task.time ?? '—'}`;
}
export function reminderEditable(task: ReminderTask) { return task.status === 'active' || task.status === 'paused'; }
function tone(status: ReminderStatus) { return status === 'active' || status === 'completed' ? 'success' : status === 'failed' ? 'danger' : status === 'paused' || status === 'uncertain' || status === 'missed' ? 'warning' : 'neutral'; }

export function Reminders({ notify, active = true }: { notify: Notify; active?: boolean }) {
  const id = useId();
  const [query, setQuery] = useState(''), [status, setStatus] = useState(''), [page, setPage] = useState(1);
  const path = `/api/reminders?status=${encodeURIComponent(status)}&query=${encodeURIComponent(query.trim())}&page=${page}&pageSize=${PAGE_SIZE}`;
  const list = usePolling<RemindersData>(path, 10_000, active);
  const sessions = usePolling<SessionsData>('/api/sessions', 30_000, active);
  const [draft, setDraft] = useState<ReminderDraft>(), [original, setOriginal] = useState<ReminderTask>();
  const [saveError, setSaveError] = useState(''), [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false), writeLock = useRef(false);
  const editorRef = useRef<HTMLFormElement>(null);
  const editorOpen = !!draft;
  useEffect(() => { if (editorOpen) editorRef.current?.scrollIntoView({ block: 'start', behavior: 'instant' }); }, [editorOpen]);
  const [discardOpen, setDiscardOpen] = useState(false), [cancelTask, setCancelTask] = useState<ReminderTask>();
  const [selected, setSelected] = useState<ReminderTask>();
  const runs = usePolling<{ runs: ReminderRun[] }>(`/api/reminders/${encodeURIComponent(selected?.id ?? '')}/runs`, 10_000, active && !!selected);
  const [runsTaskId, setRunsTaskId] = useState('');
  useEffect(() => { if (selected) setRunsTaskId(selected.id); }, [selected]);
  const baseline = original ? reminderDraft(original) : emptyReminder();
  const dirty = !!draft && JSON.stringify(draft) !== JSON.stringify(baseline);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn); return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  useEffect(() => {
    if (!list.data || list.loading || list.error) return;
    const pages = Math.max(1, Math.ceil(list.data.total / PAGE_SIZE));
    if (page > pages) setPage(pages);
  }, [list.data, list.loading, list.error, page]);
  function openEditor(task?: ReminderTask, copy = false) {
    if (writeLock.current || draft) return;
    setDraft(task ? reminderDraft(task) : emptyReminder()); setOriginal(copy ? undefined : task); setSaveError('');
  }
  function closeEditor() { if (writeLock.current) return; if (dirty) setDiscardOpen(true); else { setDraft(undefined); setOriginal(undefined); } }
  function refresh() { list.refresh(); sessions.refresh(); }
  async function save() {
    if (!draft || writeLock.current) return;
    if (!sessions.data || sessions.error) { setSaveError('无法核实会话，请重试读取会话；草稿已保留。'); return; }
    const error = reminderValidation(draft, sessions.data.sessions.map(session => session.key));
    if (error) { setSaveError(error); return; }
    writeLock.current = true; setBusy(true); setSaveError('');
    try {
      await api<{ task: ReminderTask }>(original ? `/api/reminders/${encodeURIComponent(original.id)}` : '/api/reminders', { method: original ? 'PUT' : 'POST', body: { ...reminderPayload(draft), ...(original ? { expectedRevision: original.revision } : {}) } });
      setDraft(undefined); setOriginal(undefined); list.refresh(); notify(original ? '定时任务已更新' : '定时任务已创建');
    } catch (cause) { setSaveError(`保存失败：${errorMessage(cause)}。草稿已保留；如版本冲突，请先保留正文并重新打开最新任务，不会自动覆盖。`); list.refresh(); }
    finally { writeLock.current = false; setBusy(false); }
  }
  async function action(task: ReminderTask, operation: 'pause' | 'resume' | 'cancel') {
    if (writeLock.current || (operation === 'resume' ? task.status !== 'paused' : !reminderEditable(task))) return;
    writeLock.current = true; setBusy(true); setActionError('');
    try {
      await api<{ task: ReminderTask }>(`/api/reminders/${encodeURIComponent(task.id)}/${operation}`, { method: 'POST', body: { expectedRevision: task.revision } });
      setCancelTask(undefined); list.refresh(); notify(operation === 'pause' ? '任务已暂停' : operation === 'resume' ? '任务已恢复' : '任务已取消，记录仍保留');
    } catch (cause) { setActionError(`操作失败：${errorMessage(cause)}。如版本冲突，请刷新后重新核对任务。`); list.refresh(); }
    finally { writeLock.current = false; setBusy(false); }
  }
  const pages = Math.max(1, Math.ceil((list.data?.total ?? 0) / PAGE_SIZE));
  const patch = (value: Partial<ReminderDraft>) => setDraft(current => current ? { ...current, ...value } : current);
  return <div className="page-stack feature-page reminders-page">
    <details className="reminder-guide">
      <summary><Icon name="clock" size={16}/>北京时间 · 任务执行说明</summary>
      <p>所有任务按北京时间（Asia/Shanghai）执行。普通提醒到点直接发送已保存的正文，不由模型判断。</p>
      <p>AI 任务在执行时调用模型，可用于写作、问候或已接入的只读工具，送达时间受生成耗时影响。聊天创建会回复确认，在面板创建时需手动保存。</p>
      <p>任务不会重叠执行。单次过期后标为已错过，循环任务跳至下一次。全局或会话停用时会阻止执行。发送结果不明确时不会自动重发。</p>
      <p>已终止的任务无法恢复，可以复制新建，执行次数从零开始。</p>
    </details>
    <Card className="feature-panel reminder-panel" title="任务列表"
      description={list.data ? `共 ${list.data.total} 条任务` : '尚未取得任务列表'}
      action={<div className="feature-actions">
        <BaseButton size="small" busy={list.loading} onClick={refresh}><Icon name="refresh" size={15}/>刷新任务</BaseButton>
        <BaseButton size="small" variant="primary" disabled={!!draft || busy} onClick={() => openEditor()}>新建任务</BaseButton>
      </div>}>
      <div className="directory-toolbar feature-filterbar"><Input type="search" aria-label="搜索定时任务" placeholder="搜索正文、会话或创建者" value={query} onChange={event => { setQuery(event.target.value); setPage(1); }}/><Select aria-label="任务状态筛选" value={status} onChange={event => { setStatus(event.target.value); setPage(1); }}><option value="">全部状态</option>{Object.entries(REMINDER_STATUSES).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</Select></div>
      {list.error && <ErrorNotice message={`任务读取失败：${list.error}；已显示的记录可能过期，草稿不受影响。`} onRetry={list.refresh}/>}
      {actionError && !cancelTask && <ErrorNotice message={actionError}/>}
      {list.loading && <p role="status" className="muted text-xs">正在读取任务…</p>}
      {!list.data ? !list.loading && !list.error && <EmptyState>尚未取得任务列表。</EmptyState> : <>
        {!list.data.tasks.length ? <EmptyState>{query || status ? '没有匹配的任务。' : '还没有定时任务，可选择已有会话新建。'}</EmptyState> : <ul className="reminder-list" aria-label="定时任务列表">{list.data.tasks.map(task => <li className="reminder-item" key={task.id}>
          <div className="reminder-heading"><strong className="reminder-content">{task.content}</strong><div className="toolbar"><Badge tone={task.mode === 'ai' ? 'primary' : 'neutral'}>{task.mode === 'ai' ? 'AI任务' : '普通提醒'}</Badge><Badge tone={tone(task.status)}>{REMINDER_STATUSES[task.status]}</Badge></div></div>
          <dl className="reminder-meta"><div><dt>会话</dt><dd>{task.sessionName || task.sessionKey} <span className="muted">{task.type === 'group' ? '群聊' : '私聊'} · {task.targetId}</span></dd></div><div><dt>创建者</dt><dd>{task.creatorKind === 'panel' ? '面板' : '聊天'}{task.creatorQq ? (task.creatorName ? ` · ${task.creatorName}（${task.creatorQq}）` : ` · QQ ${task.creatorQq}`) : ''}</dd></div><div><dt>北京时间计划</dt><dd>{reminderSchedule(task)}</dd></div><div><dt>下次执行</dt><dd>{reminderTimestamp(task.nextRunAt)}</dd></div><div><dt>最近执行</dt><dd>{reminderTimestamp(task.lastRunAt)}</dd></div><div><dt>执行次数</dt><dd>已执行 {task.runCount ?? 0} 次{task.maxRuns != null ? ` / 最多 ${task.maxRuns} 次 · 剩余 ${Math.max(0, task.maxRuns - (task.runCount ?? 0))} 次` : ' · 不限次数'}</dd></div><div><dt>截止时间</dt><dd>{task.endAt != null ? reminderTimestamp(task.endAt) : '未设置'}</dd></div><div><dt>最近结果</dt><dd className="reminder-content">{task.lastResult || '暂无执行结果'}</dd></div></dl>
          <div className="reminder-actions"><BaseButton size="small" onClick={() => { runs.setData(undefined); setRunsTaskId(''); setSelected(task); runs.refresh(); }}>执行记录</BaseButton><BaseButton size="small" disabled={!!draft || busy} onClick={() => openEditor(task, true)}>复制新建</BaseButton>{reminderEditable(task) && <><BaseButton size="small" disabled={!!draft || busy || list.loading || !!list.error} onClick={() => openEditor(task)}>编辑任务</BaseButton><BaseButton size="small" disabled={busy || list.loading || !!list.error} onClick={() => { void action(task, task.status === 'paused' ? 'resume' : 'pause'); }}>{task.status === 'paused' ? '恢复任务' : '暂停任务'}</BaseButton><BaseButton size="small" variant="danger" disabled={busy || list.loading || !!list.error} onClick={() => { setActionError(''); setCancelTask({ ...task }); }}>取消任务</BaseButton></>}</div>
        </li>)}</ul>}
        <nav className="directory-pagination" aria-label="定时任务分页"><span>第 {page} / {pages} 页 · 每页 {PAGE_SIZE} 条</span><div><BaseButton size="small" disabled={page <= 1 || list.loading} onClick={() => setPage(value => value - 1)}>上一页</BaseButton><BaseButton size="small" disabled={page >= pages || list.loading} onClick={() => setPage(value => value + 1)}>下一页</BaseButton></div></nav>
      </>}
    </Card>
    {draft && <Card title={original ? '编辑定时任务' : '新建定时任务'} description={original ? `版本 ${original.revision} · 保存使用 revision 乐观锁，后台刷新不会替换此草稿` : '必须选择已有真实会话；不会默认选择停用会话'} className="feature-panel reminder-editor">
      <form ref={editorRef} noValidate onSubmit={event => { event.preventDefault(); void save(); }}><fieldset disabled={busy} className="form-grid reminder-fields">
        <div className="ui-field field-wide"><label htmlFor={`${id}-session`}>目标会话（必选）</label><Select id={`${id}-session`} value={draft.sessionKey} onChange={event => patch({ sessionKey: event.target.value })}><option value="">请选择已有会话</option>{draft.sessionKey && !sessions.data?.sessions.some(session => session.key === draft.sessionKey) && <option value={draft.sessionKey}>原会话暂不可用 · {draft.sessionKey}</option>}{sessions.data?.sessions.map(session => <option key={session.key} value={session.key}>{session.name || session.nickname || session.key} · {session.key}{!session.enabled ? '（会话已停用，阻止执行）' : ''}</option>)}</Select></div>
        <div className="ui-field field-wide"><label htmlFor={`${id}-mode`}>任务模式</label><Select id={`${id}-mode`} value={draft.mode} onChange={event => patch({ mode: event.target.value as ReminderDraft['mode'] })}><option value="text">普通提醒 · 到点发送保存正文</option><option value="ai">AI任务 · 到点重新执行指令</option></Select><p>{draft.mode === 'ai' ? '保存的是任务指令，不是成品。到点按当时资料执行，可写作、问候或使用已有只读工具；未接入能力会如实失败。' : '到点直接发送下方纯文本，不调用 AI。'}</p></div>
        <div className="ui-field field-wide"><label htmlFor={`${id}-content`}>{draft.mode === 'ai' ? '任务指令' : '提醒正文（纯文本）'}</label><Textarea id={`${id}-content`} aria-describedby={`${id}-content-hint`} value={draft.content} onChange={event => patch({ content: event.target.value })}/><p id={`${id}-content-hint`}>最多 2000 字 · 已输入 {Array.from(draft.content).length} 字（Unicode 码点）</p></div>
        <div className="ui-field"><label htmlFor={`${id}-kind`}>计划类型</label><Select id={`${id}-kind`} value={draft.kind} onChange={event => patch({ kind: event.target.value as ReminderDraft['kind'] })}><option value="once">单次</option><option value="daily">每天</option><option value="weekly">每周</option><option value="interval">固定间隔</option></Select></div>
        {draft.kind === 'interval' ? <div className="ui-field"><label htmlFor={`${id}-interval`}>固定间隔（秒）</label><Input id={`${id}-interval`} type="number" min="60" max={366 * 86400} step="1" value={draft.intervalSeconds ?? ''} onChange={event => patch({ intervalSeconds: event.target.value === '' ? undefined : Number(event.target.value) })}/><p>60–31622400 秒，精确秒数；60 秒 = 1 分钟，3600 秒 = 1 小时。保存后按锚点排期，不重叠。</p></div> : draft.kind === 'once' ? <div className="ui-field"><label htmlFor={`${id}-runAt`}>北京时间日期时间</label><Input id={`${id}-runAt`} type="datetime-local" step="1" value={draft.runAt} onChange={event => patch({ runAt: event.target.value })}/></div> : <div className="ui-field"><label htmlFor={`${id}-time`}>北京时间时分秒</label><Input id={`${id}-time`} type="time" step="1" value={draft.time} onChange={event => patch({ time: event.target.value })}/></div>}
        {draft.kind === 'weekly' && <div className="ui-field field-wide"><label>每周执行日期（ISO 1–7）</label><div className="reminder-weekdays" role="group" aria-label="每周执行日期">{WEEKDAYS.map((label, index) => <label key={label}><input type="checkbox" checked={draft.weekdays.includes(index + 1)} onChange={event => patch({ weekdays: event.target.checked ? [...draft.weekdays, index + 1].sort((a, b) => a - b) : draft.weekdays.filter(day => day !== index + 1) })}/>{label}</label>)}</div></div>}
        <div className="ui-field"><label htmlFor={`${id}-maxRuns`}>执行次数上限（可选）</label><Input id={`${id}-maxRuns`} type="number" min="1" max="1000000" step="1" value={draft.maxRuns ?? ''} onChange={event => patch({ maxRuns: event.target.value === '' ? undefined : Number(event.target.value) })}/><p>{original ? `累计已执行 ${original.runCount ?? 0} 次；编辑不会重置次数。` : '新任务从零计数；复制不继承原执行次数。'}</p></div>
        <div className="ui-field"><label htmlFor={`${id}-endAt`}>截止时间（北京时间，可选）</label><Input id={`${id}-endAt`} type="datetime-local" step="1" disabled={draft.durationDays !== undefined} value={draft.endAt ?? ''} onChange={event => patch({ endAt: event.target.value || undefined })}/><p>与持续天数二选一；清空后可填写持续天数。</p></div>
        <div className="ui-field"><label htmlFor={`${id}-duration`}>持续天数（可选）</label><Input id={`${id}-duration`} type="number" min="1" max="3660" step="1" disabled={!!draft.endAt} value={draft.durationDays ?? ''} onChange={event => patch({ durationDays: event.target.value === '' ? undefined : Number(event.target.value) })}/><p>1–3660 整天，每天精确 86400 秒；保存时由服务端转换为截止时间，非日历日期取整。</p></div>
        <p className="hint-box field-wide">次数与时间限制可同时设置，先到先停；限制都留空则循环任务持续重复。次数按实际启动计数（失败也计，错过不计），不重叠、错过不补积压；AI执行有耗时，并非整秒送达。{original ? '编辑不重置已执行次数；已达上限不能借编辑恢复。' : ''}</p>
      </fieldset>{sessions.error && <ErrorNotice message={`会话读取失败：${sessions.error}；草稿已保留。`} onRetry={sessions.refresh}/>}<p className="hint-box mt-3">所有输入均为北京时间 Asia/Shanghai，无本地时区换算。停用的会话仍可选择，但不会执行；请到会话页启用后再核对下次执行时间。</p>{saveError && <ErrorNotice message={saveError}/>}
      <div className="modal-actions"><BaseButton disabled={busy} onClick={closeEditor}>关闭草稿</BaseButton><BaseButton type="submit" variant="primary" busy={busy} disabled={!sessions.data || !!sessions.error}>保存任务</BaseButton></div></form>
    </Card>}
    <Modal className="feature-dialog" open={active && discardOpen} onClose={() => setDiscardOpen(false)} title="放弃未保存的任务？" description="关闭会丢弃草稿，切换页面不会丢失。"><div className="modal-actions"><BaseButton onClick={() => setDiscardOpen(false)}>继续编辑</BaseButton><BaseButton variant="danger" onClick={() => { setDraft(undefined); setOriginal(undefined); setDiscardOpen(false); setSaveError(''); }}>放弃草稿</BaseButton></div></Modal>
    <Modal className="feature-dialog" open={active && !!cancelTask} onClose={() => { if (!writeLock.current) setCancelTask(undefined); }} title="取消定时任务" description="取消后不会再执行，任务与执行记录保留，不能恢复。请核对正文与会话。">
      {cancelTask && <div className="hint-box reminder-content">{cancelTask.sessionName || cancelTask.sessionKey}<br/>{cancelTask.content}<br/>{reminderSchedule(cancelTask)}</div>}{actionError && <ErrorNotice message={actionError}/>}<div className="modal-actions"><BaseButton disabled={busy} onClick={() => setCancelTask(undefined)}>返回</BaseButton><BaseButton variant="danger" busy={busy} onClick={() => { if (cancelTask) void action(cancelTask, 'cancel'); }}>确认取消任务</BaseButton></div>
    </Modal>
    <Modal className="feature-dialog reminder-runs" open={active && !!selected} onClose={() => setSelected(undefined)} title="任务执行记录" description="Asia/Shanghai · 结果不明确不会自动重发；不提供立即执行或删除。" wide>
      {selected && <><div className="hint-box reminder-content">{selected.content}<br/>{selected.sessionName || selected.sessionKey} · {reminderSchedule(selected)}</div>{runs.error && <ErrorNotice message={`执行记录读取失败：${runs.error}`} onRetry={runs.refresh}/>}<BaseButton size="small" busy={runs.loading} onClick={runs.refresh}>刷新执行记录</BaseButton>{runs.loading && <p role="status" className="muted text-xs">正在读取执行记录…</p>}{!runs.loading && !runs.error && runsTaskId === selected.id && runs.data && (!runs.data.runs.length ? <EmptyState>暂无执行记录。</EmptyState> : <ul className="reminder-list">{runs.data.runs.map(run => <li className="reminder-item" key={run.id}><Badge>{run.status === 'sending' && (run.phase === 'generating' || run.phase === 'executing') ? 'AI执行中' : RUN_STATUSES[run.status]}</Badge><dl className="reminder-meta"><div><dt>计划时间</dt><dd>{reminderTimestamp(run.scheduledAt)}</dd></div><div><dt>开始时间</dt><dd>{reminderTimestamp(run.startedAt)}</dd></div><div><dt>完成时间</dt><dd>{reminderTimestamp(run.finishedAt)}</dd></div><div><dt>消息 ID</dt><dd>{run.messageId ?? '—'}</dd></div><div><dt>原因 / 结果</dt><dd className="reminder-content">{run.reason || '—'}</dd></div>{run.resultText !== undefined && <div><dt>执行产出</dt><dd className="reminder-content">{run.resultText || '—'}</dd></div>}<div><dt>记录 ID</dt><dd>{run.id}</dd></div></dl></li>)}</ul>)}</>}
    </Modal>
  </div>;
}

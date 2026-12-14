import '../styles/log-inspector.css';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLogTail } from '../hooks/useLogTail';
import { LogEntry } from '../components/LogEntry';
import { Badge, BaseButton, Card, EmptyState, ErrorNotice, Icon, Input, Select } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { createLogBuffer, filterLogRows, LOG_LEVELS, LOG_LEVEL_LABELS, reconcileLogBatch } from '../lib/logs';
import type { LogsData } from '../lib/types';

function LogViewToggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (value: boolean) => void }) {
  return <label className={`log-filter log-view-toggle${checked ? ' selected' : ''}`}>
    <input type="checkbox" checked={checked} onChange={event => onChange(event.target.checked)}/>{label}
  </label>;
}

export function Logs({ onlyErrors = false }: { onlyErrors?: boolean }) {
  const [options, setOptions] = useState(false);
  const [limit, setLimit] = useState('200');
  const [search, setSearch] = useState('');
  const [wrap, setWrap] = useState(true);
  const [follow, setFollow] = useState(true);
  const [showModelDiagnostics, setShowModelDiagnostics] = useState(false);
  const [selected, setSelected] = useState(() => new Set<string>(onlyErrors ? ['ERROR'] : ['DEBUG', 'INFO', 'SUCCESS', 'WARN', 'ERROR']));
  const [buffer, setBuffer] = useState(createLogBuffer);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  // The cursor lives in a ref: advancing it must not restart the polling effect.
  const bufferRef = useRef(buffer);
  const generationRef = useRef(0);
  const inFlightRef = useRef<Promise<void>>(Promise.resolve());
  const refresh = () => setRevision(current => current + 1);

  useEffect(() => {
    const generation = ++generationRef.current;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const current = () => generationRef.current === generation && !controller.signal.aborted;
    const publish = (next: typeof buffer) => { bufferRef.current = next; setBuffer(next); };
    // Limit changes and manual refresh are explicit reset-and-reread operations.
    publish(createLogBuffer(bufferRef.current.nextId));
    setError('');
    setLoading(true);

    async function load() {
      // Even a reset waits for the aborted fetch to settle before starting another.
      // This also makes StrictMode's setup/cleanup/setup safe against overlapping requests.
      const previous = inFlightRef.current;
      let release!: () => void;
      inFlightRef.current = new Promise<void>(resolve => { release = resolve; });
      await previous;
      try {
        if (!current()) return;
        setLoading(true);
        let reread: boolean;
        do {
          const offset = bufferRef.current.offset;
          const batch = await api<LogsData>(`/api/logs?limit=${limit}&tailOff=${offset}`, { signal: controller.signal });
          if (!current()) return;
          const result = reconcileLogBatch(bufferRef.current, batch);
          publish(result.buffer);
          reread = result.reread;
          // Rotation discards the ambiguous response and rereads with tailOff=0.
        } while (reread && current());
        setError('');
      } catch (cause) {
        // Keep the last good cursor and rows on failures; retry from that cursor.
        if (current()) setError(errorMessage(cause));
      } finally {
        release();
        if (current()) {
          setLoading(false);
          // Schedule only after completion: slow servers never accumulate polling requests.
          timer = setTimeout(() => { void load(); }, 3000);
        }
      }
    }

    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [limit, revision]);

  const liveRows = useMemo(() => filterLogRows(buffer.rows, selected, search, showModelDiagnostics), [buffer.rows, selected, search, showModelDiagnostics]);
  const viewKey = `${limit}|${revision}|${search}|${[...selected].join(',')}|${showModelDiagnostics}`;
  const [held, setHeld] = useState<{ key: string; rows: typeof liveRows } | null>(null);
  const rows = held?.key === viewKey ? held.rows : liveRows;
  const toggle = (level: string) => setSelected(current => {
    const next = new Set(current);
    if (next.has(level)) next.delete(level); else next.add(level);
    return next;
  });
  const layoutRevision = useMemo(() => ({ rows, wrap }), [rows, wrap]);
  const tail = useLogTail(layoutRevision, follow, () => setHeld(previous => previous?.key === viewKey ? previous : { key: viewKey, rows }));
  const onLogScroll = () => {
    const following = tail.onScroll();
    if (!tail.ref.current) return;
    if (following) setHeld(null);
    else setHeld(previous => previous?.key === viewKey ? previous : { key: viewKey, rows: liveRows });
  };
  const changeFollow = (value: boolean) => {
    setFollow(value);
    setHeld(value ? null : { key: viewKey, rows });
    if (value) tail.jumpEnd();
  };
  const jumpEnd = () => { setHeld(null); setFollow(true); tail.jumpEnd(); };
  const isFollowing = follow && held?.key !== viewKey;

  return <div className="page-stack logs-page">
    <Card className="log-panel">
      <div className="log-header">
        <div className="log-tools">
          <Input aria-label="搜索日志" type="search" placeholder="搜索消息、模块或级别" value={search} onChange={event => setSearch(event.target.value)}/>
          <BaseButton size="small" aria-expanded={options} aria-controls="log-options" onClick={() => setOptions(value => !value)}>
            <Icon name="settings" size={15}/>选项
          </BaseButton>
          <BaseButton size="icon" aria-label="刷新日志" title="刷新日志" onClick={refresh} busy={loading}><Icon name="refresh" size={16}/></BaseButton>
        </div>
        <div className="log-filters" role="group" aria-label="日志级别">
          {LOG_LEVELS.map(level => <button key={level} type="button" className={`log-filter level-${level} ${selected.has(level) ? 'selected' : ''}`} aria-pressed={selected.has(level)} onClick={() => toggle(level)}>
            <span className={`log-level level-${level}`}>{level === 'SUCCESS' ? '回复 / 成功' : LOG_LEVEL_LABELS[level]}</span>
          </button>)}
          <BaseButton size="small" variant="ghost" onClick={() => setSelected(new Set(LOG_LEVELS))}>全部</BaseButton>
        </div>
        <div id="log-options" hidden={!options}>
          <div className="log-view-options" role="group" aria-label="日志显示选项">
            <Select aria-label="日志数量" value={limit} onChange={event => setLimit(event.target.value)}>
              {[100, 200, 500, 1000].map(count => <option key={count} value={count}>{count} 行</option>)}
            </Select>
            <LogViewToggle label="跟随最新" checked={follow} onChange={changeFollow}/>
            <LogViewToggle label="自动换行" checked={wrap} onChange={setWrap}/>
            <LogViewToggle label="显示模型调用诊断" checked={showModelDiagnostics} onChange={setShowModelDiagnostics}/>
          </div>
          <p className="log-file">{buffer.file || 'logs/bot.log'} · 缓存 {buffer.rows.length}/1200</p>
        </div>
      </div>
      {error && <ErrorNotice message={`读取日志失败：${error}`} onRetry={refresh}/>}
      <div ref={tail.ref} className={`log-scroll ${wrap ? '' : 'log-nowrap'}`} role="region" aria-label="完整运行日志" tabIndex={0} style={{ overflowAnchor: 'none' }} onScroll={onLogScroll}>
        <div className="log-columns"><span>时间</span><span>级别</span><span>模块</span><span>消息</span></div>
        {rows.length ? rows.map(row => <LogEntry row={row} key={row.id}/>) : <EmptyState>{loading ? '正在读取日志…' : '没有匹配的日志。'}</EmptyState>}
      </div>
      <div className="log-status"><Badge tone={error ? 'danger' : isFollowing ? 'success' : 'neutral'}>{error ? '连接异常' : isFollowing ? '跟随中' : '浏览历史'}</Badge>
        <span>{rows.length} 条可见日志</span>
        <BaseButton size="small" variant="ghost" onClick={jumpEnd}><Icon name="arrow" size={14}/>跳到最新</BaseButton></div>
    </Card>
  </div>;
}

import { useMemo, useRef, useState } from 'react';
import { aggregateLogRows, parseLogLine } from '../lib/logs';
import { useLogTail } from '../hooks/useLogTail';
import { LogEntry } from '../components/LogEntry';
import { api, errorMessage } from '../lib/api';
import { usePolling } from '../hooks/usePolling';
import { Avatar, Badge, BaseButton, Card, ErrorNotice, Icon, StatCard } from '../components/ui';
import type { Config, ModelTest, Notify, Overview, Tab, ConfigResult } from '../lib/types';

import { MessageTrend } from '../components/MessageTrend';
import '../styles/dashboard.css';

interface ExtraList { groups?: unknown[]; friends?: unknown[]; note?: string }
interface LogsResponse { lines: string[] }
const fmtNum = (n: unknown) => Number(n || 0).toLocaleString('zh-CN');
function fmtDuration(sec: number) { const s = Math.max(0, Math.floor(sec || 0)); const d = Math.floor(s / 86400); const h = Math.floor((s % 86400) / 3600); const m = Math.floor((s % 3600) / 60); return d ? `${d} 天 ${h} 小时` : h ? `${h} 小时 ${m} 分` : m ? `${m} 分 ${s % 60} 秒` : `${s} 秒`; }

const replyDate = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hourCycle:'h23' });

interface Props {
  notify: Notify;
  onTab: (tab: Tab) => void;
  onGroup: (key: string) => void;
  onErrors: () => void;
  onReply: (enabled: boolean) => void;
  overview: ReturnType<typeof usePolling<Overview>>;
}
export function Dashboard({ notify, onTab, onGroup, onErrors, onReply, overview }: Props) {
  const [replyBusy, setReplyBusy] = useState(false);
  const replyActionLock = useRef(false);
  const config = usePolling<Config>('/api/config', 5000, !replyBusy);
  const extras = usePolling<ExtraList>('/api/groups', 10000);
  const friends = usePolling<ExtraList>('/api/friends', 10000);
  const logs = usePolling<LogsResponse>('/api/logs?limit=18', 3000);
  // 轮询是18行尾窗替换：上翻时冻结快照，避免新日志把正在读的旧行挤掉。
  const [heldLogs, setHeldLogs] = useState<string[] | null>(null);
  const visibleLogs = heldLogs ?? logs.data?.lines;
  const visibleRows = useMemo(() => visibleLogs && aggregateLogRows(visibleLogs.map((line, i) => parseLogLine(line, `${line}:${i}`))), [visibleLogs]);
  const logTail = useLogTail(visibleRows, true, () => setHeldLogs(previous => previous ?? logs.data?.lines ?? []));
  const onLogScroll = () => {
    const following = logTail.onScroll();
    if (!logTail.ref.current) return;
    if (following) setHeldLogs(null);
    else setHeldLogs(previous => previous ?? logs.data?.lines ?? []);
  };
  const jumpLatestLog = () => { setHeldLogs(null); logTail.jumpEnd(); };
  const [llmBusy, setLlmBusy] = useState(false);

  const [test, setTest] = useState<{ result: ModelTest; connection: string; time: string }>();
  const current = config.error ? undefined : config.data;
  const enabled = current?.bot.globalAutoReply;
  const model = current?.llm?.model;
  const local = current?.llm && (current.llm.mock || !current.llm.apiKey);
  const connection = JSON.stringify(current?.llm);
  const result = test?.connection === connection ? test?.result : undefined;
  const modelStatus = !current?.llm ? '等待配置' : local ? '本地模拟' : !result ? '尚未测试'
    : !result.ok ? '测试失败' : result.usedFallback ? '主接口失败，备用可用' : '测试通过';
  const d = overview.error ? undefined : overview.data;
  const activity = d?.activity;
  const today = activity?.today;
  const attempts = today ? today.replies + today.failed : 0;
  const masterStatus = d?.masterStatus;
  const masterModeText = masterStatus ? { none:'无老大', single:'单老大', dual:'双老大' }[masterStatus.mode] : '未知';
  const online = d?.status.onebotConnected;
  const connectionText = !d ? overview.error ? '连接状态未知' : '正在连接' : online ? 'OneBot 在线' : 'OneBot 离线';
  function refresh() { overview.refresh(); config.refresh(); extras.refresh(); friends.refresh(); logs.refresh(); }
  async function testLLM() {
    if (!current?.llm || llmBusy) return;
    setLlmBusy(true);
    setTest(undefined);
    try {
      const response = await api<ModelTest>('/api/llm/test', { method:'POST' });
      setTest({result: response, connection, time: replyDate.format(new Date())});
    } catch (e) {
      setTest({result: {ok: false, model, ms: 0, error: errorMessage(e)}, connection, time: replyDate.format(new Date())});
    }
    finally { setLlmBusy(false); }
  }
  async function changeReply() {
    if (replyActionLock.current || enabled == null) return;
    replyActionLock.current = true;
    setReplyBusy(true);
    try {
      // Set an explicit target, so another browser cannot inadvertently reverse the requested action.
      const result = await api<ConfigResult>('/api/config', { method:'POST', body:{ bot:{ globalAutoReply: !enabled } } });
      config.setData(result.config);
      onReply(result.config.bot.globalAutoReply);
      notify(result.config.bot.globalAutoReply ? '全局自动回复已开启' : '全局自动回复已暂停');
    } catch (cause) { notify('操作失败：' + errorMessage(cause), 'error'); }
    finally { replyActionLock.current = false; setReplyBusy(false); config.refresh(); }
  }
  return <div className="page-stack overview-page">
    {overview.error && <ErrorNotice message={`总览读取失败：${overview.error}`} onRetry={overview.refresh}/>}
    {config.error && <ErrorNotice message={`回复配置读取失败：${config.error}`} onRetry={config.refresh}/>}
    <Card className="health-card">
      <div className="health-section bot-health">
        <span className="brand-mark" aria-hidden="true">柚</span>
        <div><div className="health-title"><b>柚子</b><Badge tone={!d ? 'warning' : online ? 'success' : 'danger'}><Icon name={online ? 'wifi' : 'power'} size={13}/>{connectionText}</Badge></div>
          <p>{d ? `已运行 ${fmtDuration(d.uptimeSec)}` : '等待运行状态'}</p></div>
      </div>
      <div className="health-section model-health">
        <div><p>当前模型 · {modelStatus}</p>
          <b title={model}>{model || '—'}</b></div>
        <BaseButton size="small" busy={llmBusy} disabled={!current?.llm} aria-label="测试模型连通性" onClick={() => void testLLM()}><Icon name="activity" size={15}/>测试</BaseButton>
      </div>
      <div className="health-section reply-health">
        <div><p>全局自动回复</p><b className={enabled ? 'reply-on' : ''}>{enabled == null ? '未知' : enabled ? '已开启' : '已暂停'}</b></div>
        <BaseButton size="small" variant="primary" busy={replyBusy} disabled={enabled == null} onClick={() => void changeReply()}>{enabled ? '暂停回复' : '开启回复'}</BaseButton>
      </div>
    </Card>
    {result && <div className="hint-box test-report" role="status">
      <div>{test?.time} · {!result.ok ? '连通失败' : result.usedFallback ? '备用接口已连通' : local ? '模拟测试通过' : '模型已连通'}
        {result.model && <> · <b>{result.model}</b></>}{result.ms > 0 && <> · {result.ms} ms</>}
        <p>{result.reply || result.error}</p>
        {result.details && <details><summary>查看诊断</summary>{result.details}</details>}
      </div>
      <BaseButton aria-label="收起测试结果" variant="ghost" size="icon" onClick={() => setTest(undefined)}><Icon name="close"/></BaseButton>
    </div>}
    {d && !online && <ErrorNotice message={d.status.lastError || 'OneBot 已断开，正在等待重新连接'} onRetry={refresh}/>}
    {d && !activity && <p className="hint-box">暂时无法获取今日统计，仍可查看累计数据。</p>}
    <div className="kpi-grid">
      <StatCard label="今日收到" value={today ? fmtNum(today.incoming) : '—'} hint={d ? `累计记录 ${fmtNum(d.stats.messages)} 条` : '群聊与私聊'} icon="message" tone="blue"/>
      <StatCard label="今日回复" value={today ? fmtNum(today.replies) : '—'} hint={today && attempts ? `成功率 ${(today.replies / attempts * 100).toFixed(1)}%` : '暂无回复结果'} icon="check" tone="success"/>
      <StatCard label="今日 Token" value={today ? fmtNum(today.prompt + today.completion) : '—'} hint={today ? `输入 ${fmtNum(today.prompt)} · 输出 ${fmtNum(today.completion)}` : '输入与输出'} icon="zap" tone="warning"/>
      <button className="error-shortcut" type="button" onClick={onErrors} aria-label="查看错误日志">
        <StatCard label="今日回复失败" value={today ? fmtNum(today.failed) : '—'} hint="查看错误日志 →" icon="help" tone={today?.failed ? 'warning' : 'primary'}/>
      </button>
    </div>
    <div className="overview-grid">
      {activity?.hours?.length === 24 && activity.days?.length === 7
        ? <MessageTrend hours={activity.hours} days={activity.days}/>
        : <Card className="message-trend" title="消息趋势"><div className="trend-empty">{overview.loading ? '正在统计…' : '暂无趋势数据'}</div></Card>}
      <Card className="active-groups" title="今日活跃群聊" action={<BaseButton size="small" variant="ghost" onClick={() => onTab('sessions')}>全部会话<Icon name="arrow" size={14}/></BaseButton>}>
        {activity?.groups.length ? <ol>{activity.groups.map((group, i) => <li key={group.key}>
          <button type="button" onClick={() => onGroup(group.key)}>
            <span className="rank-number">{i+1}</span>
            <span className="rank-info"><b title={group.name}>{group.name}</b><i style={{width: (group.incoming / activity.groups[0].incoming * 100)+'%'}}/></span>
            <span>{fmtNum(group.incoming)} 条</span>
          </button>
        </li>)}</ol> : <div className="trend-empty"><Icon name="users" size={25}/>{activity ? '今天还没有收到群消息' : '暂无统计'}</div>}
        <div className="latest-reply">最近回复 <span>{activity?.lastReplyAt ? replyDate.format(activity.lastReplyAt) : '—'}</span></div>
      </Card>
    </div>
    <div className="overview-grid overview-lower">
    <Card className="recent-events" title="最近运行日志" action={<BaseButton size="small" onClick={() => onTab('logs')}>查看完整日志 <Icon name="arrow" size={14}/></BaseButton>}>
      {logs.error && <ErrorNotice message={`最近日志读取失败：${logs.error}`} onRetry={logs.refresh}/>}
      <div ref={logTail.ref} onScroll={onLogScroll} className="log-scroll compact" aria-label="最近运行日志" tabIndex={0} style={{ overflowAnchor: 'none' }}>{visibleRows?.length ? visibleRows.map(row => <LogEntry row={row} key={row.id}/>) : <div className="empty-state">{logs.loading ? '正在读取日志…' : '还没有日志。'}</div>}</div>
      <div className="log-status"><span>{heldLogs ? '正在查看旧日志 · 已暂停跟随' : '默认显示最新 · 上翻暂停跟随'}</span><BaseButton size="small" variant="ghost" onClick={jumpLatestLog}>回到最新 <Icon name="arrow" size={14}/></BaseButton></div>
    </Card>

      <div className="dashboard-connection-stack">
        <Card className="connection-card" title="连接概况" action={<BaseButton size="small" variant="ghost" onClick={refresh} aria-label="刷新连接概况"><Icon name="refresh" size={14}/>刷新</BaseButton>}>
          <dl className="overview-data">
            <div><dt>登录账号</dt><dd>{d?.status.selfId || '—'}</dd></div>
            <div><dt>累计重连</dt><dd>{d ? fmtNum(d.status.reconnects) : '—'}</dd></div>
            <div><dt>已加入群</dt><dd>{extras.error || extras.data?.note ? '—' : extras.data?.groups?.length ?? '—'}</dd></div>
            <div><dt>好友数</dt><dd>{friends.error || friends.data?.note ? '—' : friends.data?.friends?.length ?? '—'}</dd></div>
            <div><dt>会话数</dt><dd>{d ? fmtNum(d.stats.sessions) : '—'}</dd></div>
            <div><dt>好感人数</dt><dd>{d ? fmtNum(d.favorCount) : '—'}</dd></div>
          </dl>
          {extras.error && <ErrorNotice message="群列表读取失败" onRetry={extras.refresh}/>}
          {friends.error && <ErrorNotice message="好友列表读取失败" onRetry={friends.refresh}/>}
          <p className="usage-total">累计 Token <b>{d ? fmtNum(d.usage.totalPrompt + d.usage.totalCompletion) : '—'}</b></p>
          {online && d?.status.lastError && <p className="connection-error has-error">最近错误：{d.status.lastError}</p>}
        </Card>
      <Card className="master-status-card" title="老大身份" action={<Badge tone={masterStatus?.mode === 'none' || !masterStatus ? 'neutral' : 'primary'}>{masterModeText}</Badge>}>
        {!masterStatus ? <p className="master-status-empty">{overview.loading ? '正在读取老大身份…' : '老大身份未知，等待服务端提供状态。'}</p> : masterStatus.mode === 'none' ? <p className="master-status-empty">无老大、无主人</p> : <div className="master-status-list">
          {([{ role: 'primary', person: masterStatus.primary, label: masterStatus.mode === 'dual' ? '第一老大' : '老大' }, ...(masterStatus.mode === 'dual' ? [{ role: 'secondary', person: masterStatus.secondary, label: '二老大' }] : [])]).map(({ role, person, label }) => <div className={`master-status-member master-status-${role}`} key={role}>
            <Avatar src={person?.avatar ?? ''} name={person?.nickname || person?.qq || label}/>
            <div className="master-status-identity"><span className="master-status-label">{label}</span><strong title={person?.nickname || person?.qq || '身份读取中'}>{person?.nickname || (person ? `QQ ${person.qq}` : '身份读取中')}</strong><span className="master-status-qq">QQ {person?.qq || '—'}</span></div>
          </div>)}
        </div>}
      </Card>
      </div>

    </div>
    <details className="activity-notes">
      <summary>统计口径 · 北京时间 {activity ? ' · ' + replyDate.format(activity.asOf) + ' 更新' : ''}</summary>
      今日数据从北京时间零点起算。趋势按整点或自然日汇总，当前时段尚未结束。收到与回复按保留的可见对话记录统计，含主动发言。成功率为可见回复数除以可见回复与明确失败记录之和，不计主动跳过。清理对话会影响这些统计。Token 来自已记录的模型用量。
    </details>
  </div>;
}

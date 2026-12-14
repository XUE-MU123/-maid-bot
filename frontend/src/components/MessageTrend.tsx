import { useId, useState } from 'react';
import type { ActivityBucket } from '../../../src/server/panel-activity';
import { Card, Icon } from './ui';

const hourly = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', hourCycle: 'h23', minute: '2-digit' });
const daily = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric' });
const chartHeight = 154;
const chartWidth = 720;

function tickSize(max: number) {
  const unit = 10 ** Math.floor(Math.log10(Math.max(1, max / 4)));
  return unit * ([1, 2, 2.5, 5, 10].find(n => Number.isInteger(n * unit) && n * unit * 4 >= max) ?? 10);
}
export function MessageTrend({ hours, days }: { hours: ActivityBucket[]; days: ActivityBucket[] }) {
  const [week, setWeek] = useState(false);
  const [cursor, setCursor] = useState<number>();
  const fillId = useId();
  const rows = week ? days : hours;
  const ticks = tickSize(Math.max(0, ...rows.flatMap(r => [r.incoming, r.replies])));
  const label = (start: number) => (week ? daily : hourly).format(start);
  const x = (i: number) => i / (rows.length - 1);
  const y = (n: number) => 1 - n / (ticks * 4);
  const line = (key: 'incoming' | 'replies') => rows.map((r, i) =>
    `${i ? 'L' : 'M'}${x(i) * chartWidth} ${y(r[key]) * chartHeight}`).join(' ');
  function pointAt(event: React.PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    setCursor(Math.round(ratio * (rows.length - 1)));
  }
  // Preserve both end labels at every width. Phones use a sparser set of ticks.
  const labelPositions = week ? [0, 1, 2, 3, 4, 5, 6] : [0, 4, 8, 12, 16, 20, 23];
  const current = cursor !== undefined ? rows[cursor] : undefined;
  const latest = current ?? rows.at(-1);
  return <Card className="message-trend" title="消息趋势" action={
    <div className="chart-tabs" role="group" aria-label="统计周期">{['24 小时', '7 天'].map((text, i) =>
      <button key={text} type="button" aria-pressed={week === !!i} onClick={() => { setWeek(!!i); setCursor(undefined); }}>{text}</button>)}</div>
  }>
    <div className="chart-legend">
      <span><i/>收到消息</span><span><i/>机器人回复</span><small>北京时间</small>
    </div>
    {!rows.some(r => r.incoming || r.replies) ? <div className="trend-empty"><Icon name="activity" size={26}/>这段时间还没有对话记录</div> :
      <div className="trend-plot"
        onPointerDown={pointAt}
        onPointerMove={pointAt}
        onPointerCancel={() => setCursor(undefined)}
        onPointerLeave={event => { if (event.pointerType === 'mouse') setCursor(undefined); }}>
        {[0,1,2,3,4].map(n => <div key={n} className="chart-gridline" style={{bottom: n * 25 + '%'}}><span>{(n * ticks).toLocaleString()}</span></div>)}
        <svg viewBox={`0 0 ${chartWidth} ${chartHeight}`} preserveAspectRatio="none" aria-hidden="true">
          <defs><linearGradient id={fillId} x1="0" x2="0" y1="0" y2="1"><stop stopColor="var(--primary)" stopOpacity=".19"/><stop offset="100%" stopColor="var(--primary)" stopOpacity=".01"/></linearGradient></defs>
          <path d={line('incoming') + ` L${chartWidth} ${chartHeight} L0 ${chartHeight} Z`} fill={`url(#${fillId})`}/>
          <path d={line('incoming')} stroke="var(--primary)" strokeWidth="2.4" strokeLinejoin="round" fill="none" vectorEffect="non-scaling-stroke"/>
          <path d={line('replies')} stroke="var(--coral)" strokeWidth="2.4" strokeLinejoin="round" fill="none" vectorEffect="non-scaling-stroke"/>
        </svg>
        {labelPositions.map(i => <span className="chart-label" key={i} style={{left:x(i)*100+'%'}}>{label(rows[i].start)}</span>)}
        <input aria-label="查看时段消息数" type="range" min={0} max={rows.length-1} value={cursor ?? rows.length-1}
          aria-valuetext={latest && `${label(latest.start)} 收到 ${latest.incoming} 条，回复 ${latest.replies} 条`}
          onFocus={() => setCursor(old => old ?? rows.length - 1)} onBlur={() => setCursor(undefined)}
          onKeyDown={event => { if (event.key === 'Escape') setCursor(undefined); }}
          onChange={event => setCursor(Number(event.target.value))} />
        {cursor !== undefined && current && <div className="chart-cursor" style={{left: x(cursor)*100+'%'}}>
          <i style={{top:y(current.incoming)*100+'%'}}/><i style={{top:y(current.replies)*100+'%'}}/>
          <div className={x(cursor) >= .5 ? 'align-left' : ''}>
            <b>{daily.format(current.start)}{week ? '' : ' ' + hourly.format(current.start)}</b>
            <span>收到消息 <strong>{current.incoming.toLocaleString()}</strong></span>
            <span>机器人回复 <strong>{current.replies.toLocaleString()}</strong></span>
          </div>
        </div>}
      </div>}
  </Card>;
}

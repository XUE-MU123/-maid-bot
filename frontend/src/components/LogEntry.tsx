import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { groupRoleForReply, isDeliveredLogReply, latestVisionItems, logEventKind, logImageUrl, logDetailText, visionItemLabel, type LogImage, type LogRow, type LogSource } from '../lib/logs';
import { Modal } from './ui';

function LogPicture({ image, expanded = false, onOpen }: { image: LogImage; expanded?: boolean; onOpen?: () => void }) {
  const [failed, setFailed] = useState(false);
  const src = logImageUrl(image.id);
  if (!src || failed) return <span className="log-image-unavailable" role="img" aria-label="图片不可用">图片不可用</span>;
  const picture = <img src={src} alt={expanded ? '日志图片原图' : '日志图片缩略图'} loading="lazy" onError={() => setFailed(true)}/>;
  return expanded ? picture : <button type="button" className="log-thumbnail" aria-label="放大日志图片" onClick={onOpen}>{picture}</button>;
}
function Pictures({ images, onOpen }: { images?: LogImage[]; onOpen: (image: LogImage) => void }) {
  return images?.length ? <div className="log-images">{images.map((image, i) => <LogPicture key={`${image.id}:${i}`} image={image} onOpen={() => onOpen(image)}/>)}</div> : null;
}
function Source({ source, label, depth = 0, children, onOpen }: { source: LogSource; label: string; depth?: number; children?: ReactNode; onOpen: (image: LogImage) => void }) {
  return <blockquote className={`log-source ${depth ? 'log-quoted' : ''}`}><div className="log-section-label">{label} · {source.senderName || '未知成员'}（{source.senderId || 'QQ 未知'}）</div>
    {source.quoted && depth < 2 && <Source source={source.quoted} label="引用消息" depth={depth + 1} onOpen={onOpen}/>}
    <div className="log-message">{source.text || (source.images?.length ? '' : source.messageId ? '（引用文本未知）' : '（原消息无文本）')}</div>
    <Pictures images={source.images} onOpen={onOpen}/>{children}</blockquote>;
}
const sameSource = (a: LogSource, b: LogSource) => !!a.messageId && a.messageId === b.messageId && a.senderId === b.senderId;

/** Exact-context lifecycle records share one compact message card. Text is never interpreted as HTML. */
export function LogEntry({ row }: { row: LogRow }) {
  const [enlarged, setEnlarged] = useState<LogImage | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsId = useId();
  const drawer = useRef<HTMLDialogElement>(null);
  const detailsTrigger = useRef<HTMLButtonElement>(null);
  const imageTrigger = useRef<HTMLElement | null>(null);
  const openImage = (image: LogImage) => { imageTrigger.current = document.activeElement as HTMLElement | null; setEnlarged(image); };
  const closeImage = () => { setEnlarged(null); requestAnimationFrame(() => imageTrigger.current?.focus()); };
  useLayoutEffect(() => {
    if (!detailsOpen || !drawer.current) return;
    // The close button must be visible before the dialog takes keyboard focus.
    drawer.current.showModal();
    drawer.current.scrollTop = 0;
    drawer.current.querySelector('button')?.focus({ preventScroll: true });
  }, [detailsOpen]);
  if (row.hidden) return null;
  const nodes = row.nodes ?? [row];
  const visionItems = latestVisionItems(nodes);
  const event = row.event;
  const context = event?.context;
  // Async source enrichment re-emits a reply with unchanged body/attachments: replace its view,
  // retain every original record in details/search. Different actual replies still remain visible.
  const replyVersions = new Map<string, LogRow>();
  for (const node of nodes) if (isDeliveredLogReply(node) && node.event) {
    replyVersions.set(JSON.stringify([node.event.context?.taskId ?? null, node.event.reply ?? node.message, node.event.replyImages ?? []]), node);
  }
  const replies = [...replyVersions.values()];
  // Only received.source or explicit incoming can describe the trigger. Never fill from another person.
  const received = nodes.filter(node => node.event && logEventKind(node.event) === 'received').at(-1);
  const explicitIncoming = received?.event?.source ?? nodes.filter(node => node.event?.incoming).at(-1)?.event?.incoming;
  const exactOperationalSource = nodes.filter(node => node.event && ['action', 'skip'].includes(logEventKind(node.event)) && node.event.source &&
    node.event.source.messageId === node.event.context?.messageId && node.event.source.senderId === node.event.context?.senderId).at(-1)?.event?.source;
  const incoming = explicitIncoming ?? exactOperationalSource;
  const source = incoming ?? event?.source;
  const systemProactive = !!context && !context.senderId && !context.messageId && context.senderName === '系统调度任务';
  const differentTrigger = !!(source && context && !systemProactive && (source.messageId !== context.messageId || source.senderId !== context.senderId));
  const triggers = nodes.filter(node => node.event && logEventKind(node.event) === 'trigger');
  const operations = nodes.filter(node => ['tool', 'action'].includes(node.event?.kind ?? ''));
  const actions = nodes.filter(node => node.event?.kind === 'action');
  const actionText = (node: LogRow) => /^好感评估[：:]\+0（无变动，已完成打分）$/.test(node.message) ? '好感无变化' : node.message;
  const statuses = nodes.filter(node => node.event && (['skip', 'error'].includes(logEventKind(node.event)) || (node.level === 'ERROR' && node.event.kind !== 'reply')));
  const processing = nodes.some(node => node.event && logEventKind(node.event) === 'processing');
  const lifecycle = !!incoming || triggers.length > 0 || processing || actions.length > 0 || visionItems.length > 0 || !!exactOperationalSource;
  const contents = <>
    {triggers.length > 0 && <div className="log-trigger-strip">{triggers.map(node => <span key={node.id}>{node.message.replace(/^触发[：:]\s*/, '触发 · ')}</span>)}</div>}
    {processing && <div className="log-processing" role="status">{row.level === 'ERROR' ? '处理异常' : replies.length ? '已回复' : statuses.length ? '已结束' : '处理中…'}</div>}
    {visionItems.length > 0 && <div className="log-vision-items" aria-label="逐图识图结果">{visionItems.map(item => <section className={`log-vision-item log-vision-${item.status}`} key={item.key} data-vision-key={item.key} data-vision-status={item.status}>
      <div className="log-vision-status" role="status">{visionItemLabel(item)}</div>
      <Source source={item.source} label={`图片${item.index}来源`} onOpen={openImage}/>
      {item.status === 'success' && <div className="log-vision-description"><div className="log-section-label">识别内容</div><div className="log-message">{item.description || '此条旧日志未保存识别内容'}</div></div>}
      {item.status !== 'success' && item.reason && <div className="log-vision-reason log-message">{item.status === 'failed' ? '失败原因' : '重试原因'}：{item.reason}</div>}
    </section>)}</div>}
    {replies.map(node => {
      const groupRole = groupRoleForReply(node, nodes);
      return <div className="log-reply-section" key={node.id}>
        {node.event?.source && incoming && !sameSource(node.event.source, incoming) && <Source source={node.event.source} label="实际回复原消息（与当前触发不同）" onOpen={openImage}/>}
        <div className="log-reply-body"><div className="log-section-label">实际回复</div><div className="log-message">{node.event?.reply ?? node.message}</div><Pictures images={node.event?.replyImages} onOpen={openImage}/>{groupRole && <div className="log-group-role">{groupRole}</div>}</div>
      </div>;
    })}
    {actions.length > 0 && <div className="log-actions">{actions.map(node => <div key={node.id} className={`log-message log-action ${node.level === 'ERROR' ? 'log-fault' : ''}`}>{actionText(node)}</div>)}</div>}
    {statuses.map(node => <div key={node.id} className={`log-message log-outcome ${node.level === 'ERROR' ? 'log-fault' : ''}`}>{node.message}</div>)}
  </>;
  return <div className={`log-row log-severity-${row.level}`} data-level={row.level} data-kind={event?.kind} data-log-id={row.id}>
    <span className="log-time">{row.time || '—'}</span><span className={`log-level level-${row.level}`}>{row.label}</span><span className="log-module" title={row.module}>{row.module ? `[${row.module}]` : ''}</span>
    <div className="log-content">
      {context && <div className="log-context"><span>{context.type === 'group' ? '群聊' : '私聊'} · {context.sessionName || '未命名会话'}（{context.targetId}）</span>{systemProactive ? <span>系统主动发言</span> : (!source || differentTrigger) && <span>触发人：{context.senderName || '未知成员'}（{context.senderId || 'QQ 未知'}）</span>}</div>}
      {source ? <Source source={source} label={incoming ? '原消息' : event?.kind === 'reply' ? '回复原消息' : '对应消息'} onOpen={openImage}>{lifecycle && contents}</Source> : null}
      {!lifecycle && !replies.length && !statuses.length && <div className="log-message">{row.message}</div>}
      {!lifecycle && contents}
      {lifecycle && !source && <div className="log-incoming-unknown"><div className="log-section-label">原消息文本未知 · 不推测来源</div>{contents}</div>}
      <button ref={detailsTrigger} type="button" className="log-details-toggle" aria-expanded={detailsOpen} aria-controls={detailsId} aria-haspopup="dialog"
        onClick={event => {
          event.currentTarget.dispatchEvent(new CustomEvent('log-details-toggle', { bubbles: true }));
          setDetailsOpen(true);
        }}>{operations.length ? `详情 · ${operations.length}` : '详情'}</button>
      <dialog className="ui-modal log-drawer" ref={drawer} aria-label="日志详情"
        onClick={event => {
          if (event.target === event.currentTarget && event.clientX < event.currentTarget.getBoundingClientRect().left) drawer.current?.close();
        }}
        onClose={() => {
          setDetailsOpen(false);
          detailsTrigger.current?.focus({ preventScroll: true });
        }}>
        <div className="log-details" id={detailsId} hidden={!detailsOpen}>
          <div className="modal-header"><div><h2>日志详情</h2><p className="muted text-xs">{row.time} · {row.label} · {row.module}</p></div>
            <button type="button" className="ui-button ui-button-icon ui-button-ghost" aria-label="关闭日志详情" onClick={() => drawer.current?.close()}>×</button>
          </div>
          {detailsOpen && <div className="log-message log-detail-message">{row.message}</div>}
          {context && <p className="log-detail-session">{context.sessionName || '未命名会话'} · {context.senderName || '未知成员'}</p>}
        {differentTrigger && <p className="log-trigger">当前触发人：{context?.senderName || '未知成员'}（{context?.senderId}，与{event?.kind === 'reply' ? '回复原消息' : '对应消息'}不同）</p>}
        {operations.map(node => <div className={`log-message ${node.level === 'ERROR' ? 'log-fault' : ''}`} key={node.id}>{node.message}</div>)}
        {nodes.map(node => {
          const detail = logDetailText(node);
          return detail && <div key={node.id} className="log-message log-event-details">{detail}</div>;
        })}
        {context && <dl className="log-identifiers"><dt>会话标识</dt><dd>{context.sessionKey}</dd><dt>会话对象 ID</dt><dd>{context.targetId}</dd><dt>触发人 ID</dt><dd>{context.senderId}</dd><dt>触发消息 ID</dt><dd>{context.messageId}</dd>{context.taskId !== undefined && <><dt>任务 ID</dt><dd>{context.taskId}</dd></>}</dl>}
        {source && <dl className="log-identifiers"><dt>原消息 ID</dt><dd>{source.messageId}</dd><dt>原消息发送人 ID</dt><dd>{source.senderId}</dd></dl>}
        <details className="log-raw"><summary>原始日志 · {nodes.length} 条</summary>{nodes.map(node => <pre key={node.id}>{node.raw}</pre>)}</details>
        </div>
      </dialog>
    </div>
    <Modal open={!!enlarged} onClose={closeImage} title="日志图片" description="原始图片 · 仅来自日志图片 API" wide className="log-lightbox">{enlarged && <LogPicture key={enlarged.id} image={enlarged} expanded/>}</Modal>
  </div>;
}

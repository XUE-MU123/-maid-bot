import { Avatar, BaseButton, Icon } from './ui';
import type { LearningObject, LearningSource } from '../lib/types';

export function learningObjectName(item: LearningObject): string {
  return item.name || (item.key.startsWith('qq:') ? 'QQ 昵称暂未获取' : item.key.startsWith('g:') ? '群名暂未获取' : '公共备忘');
}

export function LearningDirectory({ items, onOpen }: { items: LearningObject[]; onOpen: (item: LearningObject) => void }) {
  return <ul className="grid gap-2 sm:grid-cols-2">{items.map(item => {
    const id = /^(qq|g|p):(\d+)$/.exec(item.key);
    const number = id?.[2];
    const face = number ? id[1] === 'g' ? `https://p.qlogo.cn/gh/${number}/${number}/100/` : `https://q1.qlogo.cn/g?b=qq&nk=${number}&s=100` : undefined;
    const name = learningObjectName(item);
    return <li key={item.key} className="min-w-0"><button type="button" className="ui-card flex w-full items-center gap-3 text-left hover:bg-accent" onClick={() => onOpen(item)}>
      <Avatar src={face} name={name}/>
      <span className="min-w-0 flex-1"><strong className="block truncate" title={name}>{name}</strong>{number && <small className="muted block">{id[1] === 'g' ? '群号' : 'QQ'} {number}</small>}</span>
      <span className="muted shrink-0 text-xs">{item.count} 条</span><Icon name="right" size={15}/>
    </button></li>;
  })}</ul>;
}

export function LearningPages({ page, total, size = 20, onPage }: { page: number; total: number; size?: number; onPage: (page: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / size));
  if (pages === 1 && page === 1) return null;
  return <div className="directory-pagination"><span>第 {page} / {pages} 页</span><div><BaseButton size="small" disabled={page <= 1} onClick={() => onPage(page - 1)}>上一页</BaseButton><BaseButton size="small" disabled={page >= pages} onClick={() => onPage(page + 1)}>下一页</BaseButton></div></div>;
}

const timestamp = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium', timeZone: 'Asia/Shanghai' });
export function LearningSources({ sources, manual, messageId }: { sources?: LearningSource[]; manual: boolean; messageId?: string }) {
  if (!sources?.length) return <p className="muted text-xs">{manual ? '后台手动添加' : messageId ? `消息 ${messageId} · 原话暂不可用` : '旧记录未保存原话'}</p>;
  return <details className="mt-2 text-xs"><summary className="muted cursor-pointer">查看原话（{sources.length} 条）</summary><ul className="grid gap-2 mt-2">{sources.map(source => <li key={source.messageId} className="rounded-lg bg-background p-3">
    <div className="muted break-words">{source.sessionKey.startsWith('g:') ? (source.sessionName ? `${source.sessionName}（${source.sessionKey.slice(2)}）` : `群 ${source.sessionKey.slice(2)}`) : (source.sessionName ? `${source.sessionName}（私聊）` : '私聊')} · {source.senderName ? `${source.senderName}（${source.senderId}）` : `QQ ${source.senderId}`} · {timestamp.format(source.time)} · 消息 {source.messageId}</div>
    <blockquote className="mt-1 whitespace-pre-wrap wrap-anywhere">{source.text}</blockquote>
  </li>)}</ul></details>;
}

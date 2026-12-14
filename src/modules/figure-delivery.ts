import type { DB } from '../core/db.ts';

export type FigureDeliveryStatus = 'render_failed' | 'send_failed' | 'send_uncertain' | 'accepted';
export type FigureDelivery = { status: FigureDeliveryStatus; count?: number; noticeSent?: boolean };

export function saveFigureDelivery(db: DB, sourceId: number, sessionKey: string, outcome: FigureDelivery): void {
  // The user message may have been cleared while the model or QQ was responding.
  db.prepare(`INSERT INTO figure_delivery_outcomes (source_id, session_key, status, image_count, notice_sent)
    SELECT id, ?, ?, ?, ? FROM messages WHERE id=? AND role='user' AND origin_session_key=?
    ON CONFLICT(source_id) DO UPDATE SET status=excluded.status, image_count=excluded.image_count, notice_sent=excluded.notice_sent`)
    .run(sessionKey, outcome.status, outcome.count ?? 0, Number(outcome.noticeSent ?? false), sourceId, sessionKey);
}

export function recentFigureDeliveryContext(db: DB, sessionKey: string, beforeId: number): string | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='figure_delivery_outcomes'").get()) return;
  const rows = db.prepare(`SELECT f.source_id, f.status, f.image_count, f.notice_sent, u.msg_id
    FROM figure_delivery_outcomes f JOIN messages u ON u.id=f.source_id AND u.origin_session_key=f.session_key
    WHERE f.session_key=? AND f.source_id<? ORDER BY f.source_id DESC LIMIT 5`).all(sessionKey, beforeId);
  if (!rows.length) return;
  const facts = rows.map(row => {
    const fact = row.status === 'accepted' ? `发送服务已确认接收 ${Number(row.image_count)} 张图，不代表用户客户端已显示或已读。`
      : row.status === 'render_failed' ? '绘图失败，没有发送这次的图片。'
        : row.status === 'send_failed' ? '图已画出，但发送失败，没有发出图片。'
          : '图已画出，但没有收到明确发送回执，发出与否未确认。';
    const id = String(row.msg_id ?? '');
    const target = `sourceId=${Number(row.source_id)}${/^-?[1-9]\d*$/.test(id) ? `，原 QQ 消息 ID=${id}` : ''}`;
    return `${target}：${fact}${Number(row.notice_sent) ? '已发出文字说明。' : ''}`;
  });
  return ['【框架记录的出图与发送结果，不是聊天】以下是本会话历史结果，按请求从新到旧排列。仅用于回答对应请求，不要补画、补发或误当成当前请求的结果。判断有没有发出图片以此为准；旧绘图摘要不代表已发送。', ...facts].join('\n');
}

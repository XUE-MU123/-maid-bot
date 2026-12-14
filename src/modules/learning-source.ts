import type { DB } from '../core/db.ts';

export interface LearningSource {
  messageId: string;
  senderId: string;
  sessionKey: string;
  text: string;
  time: number;
}

export type LearningMessage = {
  msg_id: string; sender_id: string; content: string; created_at: number;
};

export function sourceSnapshot(sessionKey: string, row: LearningMessage): LearningSource {
  return { sessionKey, messageId: row.msg_id, senderId: row.sender_id, text: row.content, time: row.created_at };
}

export function findLearningSource(db: DB, sessionKey: string, messageId: string, senderId: string): LearningSource[] {
  if (!/^[gp]:\d+$/.test(sessionKey) || !messageId || !senderId) return [];
  const rows = db.prepare(`SELECT msg_id, sender_id, content, created_at FROM messages
    WHERE origin_session_key = ? AND msg_id = ? AND sender_id = ? AND role = 'user' AND chat_visible = 1
    LIMIT 2`).all(sessionKey, messageId, senderId) as LearningMessage[];
  return rows.length === 1 ? [sourceSnapshot(sessionKey, rows[0])] : [];
}

export function readLearningSources(value: unknown): LearningSource[] {
  try {
    const data = JSON.parse(String(value ?? '[]'));
    return Array.isArray(data) ? data : [];
  } catch { return []; }
}

// 仅日志用消息快照：正文/引用/不透明图片ID，不写聊天DB或模型上下文。
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { resolve, join } from 'node:path';
import type { LogSource } from '../core/logger.ts';

export class LogSources {
  private root: string;
  private memory = new Map<string, LogSource | null>();
  private writes = 0;
  private conflicts = new Set<string>();
  private prune(): void {
    if (++this.writes % 100 !== 1) return;
    try {
      const files = readdirSync(this.root).filter(name => /^[a-f0-9]{64}\.json$/.test(name))
        .map(name => { const stat = statSync(join(this.root, name)); return { name, at: stat.mtimeMs, size: stat.size }; }).sort((a, b) => b.at - a.at);
      let bytes = 0;
      for (const [index, item] of files.entries()) {
        bytes += item.size;
        if (index < 5000 && bytes <= 64 * 1024 * 1024 && Date.now() - item.at < 14 * 86400_000) continue;
        const target = resolve(this.root, item.name);
        if (target.startsWith(resolve(this.root) + '/') && /^[a-f0-9]{64}\.json$/.test(item.name)) unlinkSync(target);
      }
    } catch { /* 缓存清理失败不影响聊天。 */ }
  }
  constructor(root = resolve('cache/log-messages')) { this.root = root; }
  private key(sessionKey: string, messageId: string): string {
    return createHash('sha256').update(JSON.stringify([sessionKey, messageId])).digest('hex');
  }
  get(sessionKey: string, messageId: string): LogSource | null {
    if (!messageId) return null;
    const key = this.key(sessionKey, messageId);
    if (this.memory.has(key)) return this.memory.get(key) ?? null;
    let result: LogSource | null = null;
    try {
      const path = join(this.root, key + '.json');
      if (statSync(path).size > 256 * 1024) return null;
      const data = JSON.parse(readFileSync(path, 'utf8'));
      if (data.sessionKey === sessionKey && data.conflict === true) this.conflicts.add(key);
      if (data.sessionKey === sessionKey && data.source?.messageId === messageId && typeof data.source.text === 'string'
        && typeof data.source.senderId === 'string' && typeof data.source.senderName === 'string') result = data.source;
    } catch { /* 缺快照不猜，不影响消息业务。 */ }
    if (this.memory.size >= 2000) this.memory.delete(this.memory.keys().next().value!);
    this.memory.set(key, result); return result;
  }
  put(sessionKey: string, source: LogSource): void {
    if (!source.messageId) return;
    try {
      const key = this.key(sessionKey, source.messageId);
      const existing = this.get(sessionKey, source.messageId);
      // 同会话同编号出现不同作者时不能择最后一人来假造引用。
      const conflict = this.conflicts.has(key) || !!(existing && existing.senderId && source.senderId && existing.senderId !== source.senderId);
      if (conflict) this.conflicts.add(key);
      const value = conflict ? null : source;
      if (!existsSync(this.root)) mkdirSync(this.root, { recursive: true, mode: 0o700 });
      const serialized = JSON.stringify({ sessionKey, source: value, ...(conflict ? { conflict: true } : {}) });
      // 过大只在当前进程日志事件中保留完整正文，磁盘快照不做隐形正文截断。
      if (Buffer.byteLength(serialized) <= 256 * 1024) writeFileSync(join(this.root, key + '.json'), serialized, { mode: 0o600 });
      this.prune();
      if (this.memory.size >= 2000) this.memory.delete(this.memory.keys().next().value!);
      this.memory.set(key, value);
    } catch { /* 日志快照失败不能阻止真实回复。 */ }
  }
}

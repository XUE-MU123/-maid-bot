import { api } from './api';
export const STICKER_EMOTIONS = ['开心', '难过', '愤怒', '惊讶', '无语', '害羞', '安慰', '调侃', '其他'] as const;
export const STICKERS_CHANGED = 'maid-stickers-changed';
export interface StickerConfig {
  enabled: boolean; ordinaryEnabled: boolean; proactiveEnabled: boolean; selectionMode: 'search' | 'direct';
  probability: number; collectReplyProbability?: number; cooldownSeconds: number; hourlyLimit: number; repeatSeconds: number; maxPerReply: number;
}
export const DEFAULT_STICKER_CONFIG: StickerConfig = { enabled: true, ordinaryEnabled: true, proactiveEnabled: false, selectionMode: 'search', probability: 20, collectReplyProbability: 0, cooldownSeconds: 180, hourlyLimit: 6, repeatSeconds: 1800, maxPerReply: 1 };
export interface StickerItem {
  id: string; summary: string; description: string; emotions: string[]; enabled: boolean; category: 'meme' | 'user'; fileName: string;
  createdAt: number; updatedAt: number; revision: number; thumbnailUrl: string; imageUrl: string;
}
export interface StickerList { ok: true; items: StickerItem[]; total: number; page: number; pageSize: number }
export interface StickerState { ok: true; config: Omit<StickerConfig, 'selectionMode'> & { selectionMode?: StickerConfig['selectionMode'] }; emotions: string[] }
/** Only old API responses may omit the mode; outgoing drafts must contain a valid enum. */
export function normalizeStickerConfig(config: StickerState['config']): StickerConfig {
  return { ...config, collectReplyProbability: config.collectReplyProbability ?? 0, selectionMode: config.selectionMode === undefined ? 'search' : config.selectionMode };
}
export function validateStickerConfig(config: StickerConfig): string {
  if (config.selectionMode !== 'search' && config.selectionMode !== 'direct') return '请选择有效的表情包选择模式';
  if (['enabled', 'ordinaryEnabled', 'proactiveEnabled'].some(key => typeof config[key as keyof StickerConfig] !== 'boolean')) return '开关必须为布尔值';
  if ([config.probability, config.collectReplyProbability ?? 0].some(n => !Number.isFinite(n) || n < 0 || n > 100)) return '概率必须为 0 到 100';
  if (['hourlyLimit', 'maxPerReply'].some(key => !Number.isSafeInteger(config[key as 'hourlyLimit']) || config[key as 'hourlyLimit'] < 0)) return '数量必须为非负安全整数';
  if (['cooldownSeconds', 'repeatSeconds'].some(key => !Number.isFinite(config[key as 'cooldownSeconds']) || config[key as 'cooldownSeconds'] < 0)) return '时间必须为有限非负数';
  return '';
}
export function stickerMediaUrl(item: { id: string; imageUrl?: string | null; thumbnailUrl?: string | null }, kind: 'image' | 'thumbnail'): string | null {
  if (!/^[a-f0-9]{64}$/i.test(item.id)) return null;
  const path = `/api/stickers/${item.id}/${kind}`;
  return item[kind === 'image' ? 'imageUrl' : 'thumbnailUrl'] === path ? path : null;
}
export function stickerQuery(q: string, emotion: string, page: number) { return `/api/stickers?${new URLSearchParams({ q: q.trim(), emotion, page: String(page), pageSize: '40' })}`; }
export type StickerPatch = { category?: 'meme' | 'user'; emotions?: string[]; enabled?: boolean; summary?: string; description?: string };
export interface StickersChangedDetail { ids: string[]; patch: StickerPatch; items?: StickerItem[] }
export function validateStickerText(summary: string, description: string): string {
  if (!summary.trim() || Array.from(summary.trim()).length > 300 || /[\u0000-\u001f\u007f]/.test(summary)) return '简述须为 1–300 字符，不能包含换行或控制字符';
  if (!description.trim() || Array.from(description.trim()).length > 16000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(description)) return '详细描述须为 1–16000 字符，不能包含非法控制字符';
  return '';
}
/** Replace report metadata only outside Markdown fences; retain the detailed body verbatim. */
export function stickerReportPreview(description: string, summary: string, category: StickerItem['category'], emotions: string[]): string {
  if (!description.trim()) return description;
  let fence = '';
  const body = description.replace(/\r\n?/g, '\n').split('\n').filter(line => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = '';
      return true;
    }
    if (fence || /^(?: {4,}|\t+)\S/.test(line)) return true;
    return !/^\s*(?:(?:#{1,6}\s*)|(?:[-+]\s+)|(?:\d+[.、)）]\s*))?(?:\*\*)?(简述|分类|粗分类|情绪(?:标签|大类)?)(?:\*\*)?\s*[:：]/.test(line);
  }).join('\n');
  // Server normalises an empty selection to 其他; the preview must show what will be saved.
  const labels = emotions.length ? emotions : ['其他'];
  return `简述：${summary}\n分类：${category === 'meme' ? '表情包' : '用户图片'}\n情绪标签：${labels.join('、')}${body ? `\n${body}` : ''}`;
}
export function stickerEmotionList(value: unknown): string[] {
  return Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string' && item.trim()) ? [...new Set(value as string[])] : [...STICKER_EMOTIONS];
}
export async function addStickerEmotion(name: string, signal?: AbortSignal) {
  name = name.trim().normalize('NFC');
  const result = await api<{ ok: true; emotions: string[]; added: boolean }>('/api/stickers/emotions', { method: 'POST', body: { name }, signal });
  if (result.ok !== true || typeof result.added !== 'boolean' || !Array.isArray(result.emotions) || !result.emotions.includes(name)) throw new Error('情绪新增响应异常');
  return { ...result, emotions: stickerEmotionList(result.emotions) };
}
export async function updateStickers(ids: string[], patch: StickerPatch, signal?: AbortSignal) {
  const result = await api<{ ok: true; updated: number; items?: StickerItem[] }>('/api/stickers/update', { method: 'POST', body: { ids, ...patch }, signal });
  if (result.ok !== true || !Number.isSafeInteger(result.updated) || result.updated < 0 || (result.items !== undefined && (!Array.isArray(result.items) || result.items.some(item => !item || typeof item.id !== 'string' || typeof item.summary !== 'string' || typeof item.description !== 'string' || !Array.isArray(item.emotions) || typeof item.enabled !== 'boolean' || !['meme', 'user'].includes(item.category))))) throw new Error('更新响应异常');
  if (!signal?.aborted) window.dispatchEvent(new CustomEvent<StickersChangedDetail>(STICKERS_CHANGED, { detail: { ids: [...ids], patch, ...(result.items ? { items: result.items } : {}) } })); return result;
}
export interface ImportResult { fileName: string; status: '等待' | '上传中' | '成功' | '重复' | '失败'; message?: string }
export function readStickerFile(file: File, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const abort = () => { reader.abort(); reject(new DOMException('Aborted', 'AbortError')); };
    const done = () => signal.removeEventListener('abort', abort);
    reader.onerror = () => { done(); reject(new Error('读取文件失败')); };
    reader.onabort = done;
    reader.onload = () => { done(); const value = String(reader.result); resolve(value.slice(value.indexOf(',') + 1)); };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort(); else reader.readAsDataURL(file);
  });
}
/** Read and send exactly one local file at a time. No array of base64 strings. */
export async function importStickerFiles(files: File[], emotions: string[], analyze: boolean, signal: AbortSignal, publish: (index: number, result: ImportResult) => void) {
  for (let index = 0; index < files.length && !signal.aborted; index++) {
    const file = files[index];
    const result = (status: ImportResult['status'], message?: string) => { if (!signal.aborted) publish(index, { fileName: file.name, status, message }); };
    try {
      if (!file.size || file.size > 8 * 1024 * 1024) throw new Error('单文件须为非空图片且不超过 8 MiB');
      if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.type)) throw new Error('仅支持 PNG、JPEG、GIF、WebP 图片');
      result('上传中');
      const data = await readStickerFile(file, signal);
      if (signal.aborted) break;
      const response = await api<{ ok: true; item: StickerItem; duplicate: boolean; analyzed?: boolean; warning?: string }>('/api/stickers/import', { method: 'POST', body: { fileName: file.name, data, emotions, analyze }, signal });
      if (response.ok !== true || typeof response.duplicate !== 'boolean') throw new Error('导入响应异常');
      result(response.duplicate ? '重复' : '成功', response.warning);
      if (!signal.aborted) window.dispatchEvent(new Event(STICKERS_CHANGED));
    } catch (cause) {
      if (signal.aborted) break;
      result('失败', cause instanceof Error ? cause.message : '上传失败');
    }
  }
}

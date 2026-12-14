import type { PanelActivity } from '../../../src/server/panel-activity';
import type { Config, Session, FavorState, StoredMessage } from '../../../src/core/types';
export type { Config, StoredMessage, VisionConfig } from '../../../src/core/types';
export type Tab = 'overview' | 'sessions' | 'memories' | 'favors' | 'ignores' | 'memewiki' | 'vision-gallery' | 'stickers' | 'reminders' | 'settings' | 'logs';
export interface LearningObject { key: string; count: number; name?: string }
export interface LearningSource { messageId: string; senderId: string; senderName?: string; sessionKey: string; sessionName?: string; text: string; time: number }
export type MemoryScope = 'profile' | 'session' | 'episodic';
export type MemoryCategory = 'profile' | 'preference' | 'promise' | 'rule' | 'event' | 'fact';
export interface MemoryPoint {
  sources?: LearningSource[];
  id: number;
  scope: MemoryScope;
  sessionKey: string;
  originSessionKey: string;
  targetQq: string;
  targetName: string;
  category: MemoryCategory;
  content: string;
  keywords: string;
  importance: number;
  pinned: boolean;
  sourceMsgId: string;
  sourceSenderId: string;
  creatorKind: 'bot' | 'master' | 'panel' | 'digest';
  hitCount: number;
  lastHitAt: number;
  createdAt: number;
  updatedAt: number;
}
export interface MemoriesData {
  groups?: LearningObject[];
  ok: true;
  items: MemoryPoint[];
  total: number;
  page: number;
  pageSize: number;
  stats: {
    total: number;
    profileCount: number;
    sessionCount: number;
    episodicCount: number;
    pinnedCount: number;
  };
}
export interface GroupSlangItem {
  sources?: LearningSource[];
  id: number;
  sessionKey: string;
  sessionName?: string;
  term: string;
  meaning: string;
  usage: string;
  status: 'active' | 'disabled';
  source: 'auto' | 'panel';
  createdAt: number;
  updatedAt: number;
}
export interface GroupSlangData {
  groups?: LearningObject[];
  ok: true;
  items: GroupSlangItem[];
  total: number;
  stats: {
    total: number;
    activeCount: number;
    disabledCount: number;
    groupCount: number;
  };
}
export type VisionGallerySort = 'newest' | 'oldest';
export type VisionGalleryCategory = 'meme' | 'user' | 'generated';
export interface VisionGalleryItem {
  id: string; description: string; describedAt: number; fileName: string;
  // Optional for legacy API responses and fixtures; frontend supplies display-only fallbacks.
  summary?: string; category?: VisionGalleryCategory; categoryBasis?: string;
  // These fields describe the most recent occurrence, not authorship at recognition time.
  sessionKey: string; sessionName: string; senderId: string; senderName: string; msgId: string;
  lastSeen: number; occurrences: number; imageUrl: string | null; thumbnailUrl?: string | null; unavailableReason?: string;
}
export interface VisionGalleryData {
  ok: true; items: VisionGalleryItem[]; total: number; totalRecognized: number;
  page: number; pageSize: number; sessions: Array<{ key: string; name: string }>;
  snapshot?: string;
}
export type ReminderMode = 'text' | 'ai';
export type ReminderKind = 'once' | 'daily' | 'weekly' | 'interval';
export type ReminderStatus = 'active' | 'paused' | 'completed' | 'cancelled' | 'missed' | 'failed' | 'uncertain';
export interface ReminderTask {
  id: string; sessionKey: string; sessionName: string; type: string; targetId: string; content: string;
  mode?: ReminderMode; kind: ReminderKind; runAt?: string; time?: string; weekdays: number[]; status: ReminderStatus;
  // Optional only for older API responses; missing values mean text / no limit / zero runs.
  intervalSeconds?: number | null; anchorAt?: number | null; runCount?: number; maxRuns?: number | null; endAt?: number | null; ownerQq?: string;
  nextRunAt: number | null; lastRunAt: number | null; lastResult: string;
  creatorKind: 'panel' | 'chat'; creatorQq: string | null; creatorName?: string; createdAt: number; updatedAt: number; revision: number;
}
export interface ReminderRun {
  id: string; taskId: string; scheduledAt: number; startedAt: number | null; finishedAt: number | null;
  status: 'sent' | 'missed' | 'failed' | 'uncertain' | 'sending'; messageId: string | null; reason: string;
  resultText?: string; phase?: 'generating' | 'executing' | 'sending' | 'finished';
}
export interface RemindersData { tasks: ReminderTask[]; total: number; page: number; pageSize: number }
export interface ReminderDraft {
  sessionKey: string; mode: ReminderMode; content: string; kind: ReminderKind; runAt: string; time: string; weekdays: number[];
  intervalSeconds?: number; maxRuns?: number; endAt?: string; durationDays?: number;
}
export interface MemeEntry { title: string; slug: string; tags: string; usage: string; origin: string; other: string; summary: string; aliases: string; revision?: string | number }
export interface MemeConfig { enabled: boolean; autoPrefetch: boolean; trollEnabled: boolean; trollLevel: number }
export interface MemeSync { status: 'idle' | 'running' | 'done' | 'error'; startedAt: string; finishedAt: string; added: number; total: number; output: string[]; error: string }
export interface MemeState { ok: true; config: MemeConfig; total: number; builtAt: string; upstreamVersion: string; sync: MemeSync; available: boolean }
export interface Overview {
  activity?: PanelActivity | null;
  status: { onebotConnected: boolean; selfId: string; reconnects: number; lastError: string };
  stats: { messages: number; sessions: number };
  usage: { totalPrompt: number; totalCompletion: number };
  favorCount: number; uptimeSec: number; version: string;
  masterStatus?: {
    mode: 'none' | 'single' | 'dual';
    primary: { qq: string; nickname: string; avatar: string } | null;
    secondary: { qq: string; nickname: string; avatar: string } | null;
  };
}
export interface PanelSession extends Session { avatar: string; nickname: string }
export interface SessionsData { sessions: PanelSession[]; counts: Record<string, number> }
export interface PanelFavor extends FavorState { avatar: string; nickname: string }
export interface IgnoreItem { qq: string; nickname: string; avatar: string; sessionKey: string; sessionName: string; remainText: string; untilText: string; times: number; reason?: string; actorKind?: 'bot' | 'panel' | ''; scopeWarning?: string; scopeSessionKeys?: string[] }
export interface IgnoresData { ignores: IgnoreItem[]; durationOptions?: string[] }
export interface LogsData { lines: string[]; fileSize: number; nextOffset?: number; file: string | null }
export interface ConfigResult { config: Config; note?: string; notes?: string[]; changed?: string[] }
export interface ModelTest { ok: boolean; usedFallback?: boolean; model?: string; ms: number; reply?: string; error?: string; details?: string }
export type Notify = (message: string, kind?: 'success' | 'error') => void;

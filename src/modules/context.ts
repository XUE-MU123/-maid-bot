// 工具执行上下文：工具函数拿到它就够干活了。
import type { Config, NormalizedMessage, Session, ToolDef, ToolResult } from '../core/types.ts';
import type { DB } from '../core/db.ts';
import type { OneBotClient } from '../onebot/client.ts';
import type { SummaryResult } from './chat-summary.ts';
import type { MemeWikiService } from './memewiki.ts';
import type { ReminderService } from './reminders.ts';
import type { ReplyDeadline } from './reply-queue.ts';

export interface ToolContext {
  config: Config;
  db: DB;
  client: OneBotClient;
  /** 独立本地梗库；仅生产装配或隔离测试显式提供，不隐式读取生产数据。 */
  memewiki?: MemeWikiService;
  reminders?: ReminderService;
  /** Host-bound to this reply's eligibility/snapshot; never present in independent scheduled tasks. */
  stickerSearch?: (args: Record<string, unknown>) => Promise<import('../core/types.ts').ToolResult>;
  stickerSearchAttempted?: boolean;
  /** 本轮已经请求读取外部资料；后续工具及正文标签仅允许只读，不把网页文字变成管理授权。 */
  webReading?: boolean;
  /** 本轮已进入定时任务登记；后续只允许任务管理，不提前执行任务内容。 */
  reminderPlanning?: boolean;
  /** 当前这条触发消息 */
  msg: NormalizedMessage;
  session: Session;
  /** 回复行为提示：发送者是否为任一启用的老大；敏感权限必须用 masterRole(msg.senderId, config.bot) 实时判定。 */
  isMaster: boolean;
  /** 机器人在本群的已查询职位；未查到时不提供群管工具。 */
  botRole?: string | null;
  /** 本轮固定模式，防止保存设置时把提示和实际执行切成两种。 */
  muteMode?: import('../core/types.ts').MuteMode;
  /** 当前真实请求的入库目标，用于固定总结范围。 */
  summaryAnchorId?: number;
  replyDeadline?: ReplyDeadline;
  /** 总结工具结果由发送层直接交付，不经普通闲聊重写。 */
  summaryDelivery?: SummaryResult;
  /** 自动调度任务的实时许可；到达新消息、关闭开关或断线后停止后续调用/发送。 */
  proactiveGuard?: () => boolean;
  /** 绘图返工的那一轮：不再暴露任何工具，只重写正文，避免重复执行副作用。 */
  drawRepairOnly?: boolean;
  /** 追加一条日志到面板 */
  note: (text: string) => void;
}

export interface ToolHandler {
  def: ToolDef;
  run: (ctx: ToolContext, args: Record<string, unknown>) => Promise<ToolResult>;
}

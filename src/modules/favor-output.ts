// 本轮输出契约：与聊天目标绑定，不修改历史正文/私有协议，不另发补评请求。
import { isMasterQq } from '../core/config.ts';
import type { Config, LLMMessage, NormalizedMessage } from '../core/types.ts';

export function favorOutputContract(config: Config, msg?: NormalizedMessage, proactive = false): string {
  if (!config.bot.autoFavor || !msg || proactive || !/^\d{1,15}$/.test(msg.senderId) || isMasterQq(msg.senderId, config.bot)) return '';
  const qq = msg.senderId;
  return [
    '【本轮最终输出约定】',
    `当前真实说话人 QQ=${qq}。本轮如果输出普通回复，必须在所有正文、绘图代码和动作标签之后，最后输出一个针对 ${qq} 的好感标签。`,
    `按当前这条消息的真实感受选择增加0–5分或减少1–5分，标签数字必须是一个整数。例如轻微好感：[增加好感 ${qq} 1]；轻微反感：[减少好感 ${qq} 1]。只能选一个，不得复制其他历史QQ。`,
    `普通闲聊没有好感变化时也必须明确输出 [增加好感 ${qq} 0]；缺标签不代表零分。不要为了满足格式编造正负感受。`,
    '若同时选择不理/理会或其他动作，动作标签写在好感标签前；历史回复省略标签不是本轮可以省略的示范。',
    '工具调用回合尚未结束时不用提前写评分；拿到工具结果后的最终普通回复仍遵守本约定。',
    '仅对本轮最终普通聊天回复评分，尚未产生普通回复时不提前评分；群聊总结专用工具交付不追加普通闲聊评分。',
  ].join('\n');
}

/** 每次调用仅在系统规则尾部加本轮契约；不在tool链内插入消息、不改真实user目标。 */
export function withFavorOutputContract(messages: readonly LLMMessage[], contract: string): LLMMessage[] {
  if (!contract) return [...messages];
  const index = messages.findIndex(message => message.role === 'system');
  if (index < 0) return [...messages];
  return messages.map((message, i) => i === index ? { ...message, content: message.content + '\n\n' + contract } : message);
}

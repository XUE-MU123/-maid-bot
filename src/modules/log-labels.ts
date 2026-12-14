// 工具中文名称只用于日志展示，不参与模型 schema 或权限执行。
const TOOL_LABELS: Record<string, string> = {
  read_url: '读取链接内容', search_meme_wiki: '查询本地梗百科', search_stickers: '搜索已有表情包',
  create_reminder: '创建定时提醒', list_reminders: '查看定时任务', manage_reminder: '管理定时任务',
  ban_member: '禁言群成员', unban_member: '解除成员禁言', set_whole_ban: '设置全员禁言',
  recall_message: '撤回消息', get_muted_list: '查询禁言名单', set_favor: '设置好感度',
  add_favor: '调整好感度', clear_memory: '清空聊天记忆', search_history: '搜索聊天记录',
  summarize_group_chat: '总结群聊', get_member_info: '查询群成员资料', list_ignore: '查询不理名单', favor_rank: '查询好感排行榜',
  remember_fact: '记入长期记忆小本本', search_memories: '查阅长期记忆小本本', forget_fact: '删除长期记忆点',
};
export function toolLogLabel(name: string): string {
  return `${TOOL_LABELS[name] || '未知工具'}（${name}）`;
}

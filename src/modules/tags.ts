// 标签协议：模型在回复正文里写 [禁言 123 60] 这类中文标签，这里负责解析、执行、并把标签从正文里摘干净。
// 设计原则：不认识的方括号原样保留（比如 [图片] [at:123]），宁可多留字，不可误删用户的文本。
import { makeLogger } from '../core/logger.ts';
import { DEFAULT_BAN_SEC, MAX_BAN_SEC, hasAdmin, humanError, muteModeFor, protectedTarget, protectedRecall } from './tools.ts';
import type { ToolContext } from './context.ts';
import { normalizeIgnoreReason, parseIgnoreDuration, type IgnoreDuration } from './ignore.ts';

const log = makeLogger('tags');

export interface TagAction {
  kind: 'ban' | 'unban' | 'whole_ban' | 'whole_unban' | 'recall';
  userId?: string;
  seconds?: number;
  enable?: boolean;
  msgId?: string;
}

export type MuteTone = '轻快' | '温柔' | '认真';

export interface RememberTag {
  targetQq?: string;
  scope?: 'profile' | 'session' | 'episodic';
  category?: string;
  importance?: number;
  keywords?: string;
  content: string;
}

export interface ForgetTag {
  id?: number;
  keyword?: string;
}

export interface ParsedTags {
  muteTone?: MuteTone;
  /** 摘掉标签后的干净正文 */
  text: string;
  actions: TagAction[];
  /** 对当前说话人打分；null 表示没打分 */
  favorDelta: number | null;
  favorReason: string;
  /** [设置好感 QQ 30] */
  favorSet: { qq: string; score: number } | null;
  /** [增加好感 QQ 3] / [减少好感 QQ 2] */
  favorAdd: { qq: string; delta: number } | null;
  mentions: string[];
  /** 正文中用单字符占位，保留 @ 的原位且不会被长文切段截断。 */
  markedText: string;
  mentionMarkers: Map<string, string>;
  replyTo: string | null;
  images: string[];
  /** [不理 QQ 时长 理由] 三项均合法才执行；理由为时长后的整段文字。 */
  ignore: string | null;
  ignoreDuration: IgnoreDuration | null;
  ignoreReason: string | null;
  /** 识别到但不可执行的不理标签内容；标签仍从正文剥离。 */
  ignoreInvalid?: string | null;
  /** [理会 QQ] 解除 */
  unignore: string | null;
  /** [记住 ...] 顺手记长期记忆标签 */
  memories: RememberTag[];
  /** [忘掉 ...] 顺手删长期记忆标签 */
  forgets: ForgetTag[];
}

const clampInt = (n: number, min: number, max: number): number => Math.min(max, Math.max(min, Math.round(n)));
/** 单条好感标签的粗夹取范围，真正的每日上限与档位由 favor 模块负责 */
const TAG_FAVOR_MIN = -100;
const TAG_FAVOR_MAX = 100;

/** 全角数字/符号转半角，顺便把全角空格压成普通空格，方便模型乱写 */
function toHalfWidth(s: string): string {
  return s
    .replace(/[\uFF10-\uFF19]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/＋/g, '+')
    .replace(/[－−]/g, '-')
    .replace(/[＝]/g, '=')
    .replace(/[\u3000\u00A0\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const isQq = (s: string): boolean => /^\d{1,15}$/.test(s);

/** 单条标签的实际含义；null 表示不认识，保留原文 */
function interpretTag(rawContent: string): {
  action?: TagAction;
  muteTone?: MuteTone;
  invalidMuteTone?: true;
  favorDelta?: { delta: number; reason: string };
  favorSet?: { qq: string; score: number };
  favorAdd?: { qq: string; delta: number };
  mention?: string;
  replyTo?: string;
  image?: string;
  ignore?: string;
  ignoreDuration?: IgnoreDuration;
  ignoreReason?: string;
  ignoreInvalid?: string;
  unignore?: string;
  remember?: RememberTag;
  forget?: ForgetTag;
  /** 好感类控制标签但参数不合法（例如 QQ 写成「未知」）：只从正文摘掉，不执行 */
  dropped?: string;
} | null {
  const s = toHalfWidth(rawContent);
  if (!s) return null;

  // 语气仅选模板，不接收可伪造结果的任意文本。
  if (/^禁言语气\s*[=＝:：]/.test(s)) {
    const tone = /^禁言语气\s*[=＝:：]\s*(轻快|温柔|认真)$/.exec(s)?.[1] as MuteTone | undefined;
    return tone ? { muteTone: tone } : { invalidMuteTone: true };
  }

  // 群管类
  const ban = /^禁言\s*(\d{1,15})(?:\s+(\d{1,10}))?$/.exec(s);
  if (ban) {
    const sec = ban[2] ? Number(ban[2]) : DEFAULT_BAN_SEC;
    return { action: { kind: 'ban', userId: ban[1], seconds: clampInt(sec, 0, MAX_BAN_SEC) } };
  }
  const unban = /^(?:解禁|解除禁言)\s*(\d{1,15})$/.exec(s);
  if (unban) return { action: { kind: 'unban', userId: unban[1] } };
  // 不想理某人 / 重新理会
  const ignore = /^(?:不理|无视|忽略)\s*(\d{1,15})\s+(永久|\d+\s*(?:分钟|小时))(?:\s+([\s\S]*))?$/.exec(s);
  if (ignore) {
    const duration = parseIgnoreDuration(ignore[2]);
    if (!duration) return { ignoreInvalid: '时长无效' };
    const reason = normalizeIgnoreReason(ignore[3]);
    if (!reason) return { ignoreInvalid: '理由缺失或无效（请填写1至120字的具体理由）' };
    return { ignore: ignore[1], ignoreDuration: duration, ignoreReason: reason };
  }
  // 旧无时长标签和不完整/非法参数仍是控制标签，不执行也不泄漏到群正文。
  if (/^(?:不理|无视|忽略)(?:$|\s|\d)/.test(s)) return { ignoreInvalid: s };
  const unignore = /^(?:理会|恢复理会|重新理会|解除不理)\s*(\d{1,15})$/.exec(s);
  if (unignore) return { unignore: unignore[1] };

  const recall = /^(?:撤回|删除消息)\s*(\d{1,20})$/.exec(s);
  if (recall) return { action: { kind: 'recall', msgId: recall[1] } };
  if (/^(?:全员禁言|全体禁言|开启全员禁言)$/.test(s)) return { action: { kind: 'whole_ban', enable: true } };
  if (/^(?:全员解禁|全体解禁|解除全员禁言)$/.test(s)) return { action: { kind: 'whole_unban', enable: false } };

  // 消息增强
  const mention = /^atUin\s*=\s*(\d{1,15})$/i.exec(s);
  if (mention) return { mention: mention[1] };
  const reply = /^(?:引用|reply)\s*=\s*(\d{1,20})$/i.exec(s);
  if (reply) return { replyTo: reply[1] };
  const pic = /^(?:pic|img|图片?)\s*=\s*(\S+)$/i.exec(s);
  if (pic) return { image: pic[1] };

  // 好感度：给自己打分（分和理由之间用空格隔开）
  const grade = /^好感\s*([+-]?)\s*(\d{1,3})(?:\s+(.+))?$/.exec(s);
  if (grade) {
    const sign = grade[1] === '-' ? -1 : 1;
    const delta = clampInt(sign * Number(grade[2]), TAG_FAVOR_MIN, TAG_FAVOR_MAX);
    return { favorDelta: { delta, reason: (grade[3] ?? '').slice(0, 60) } };
  }
  // 好感度：指定某人
  const add = /^(?:增加好感|加好感|提升好感)\s*(\d{1,15})\s*([+-]?\d{1,3})$/.exec(s);
  if (add) return { favorAdd: { qq: add[1], delta: Number(add[2]) } };
  const sub = /^(?:减少好感|扣好感|降低好感)\s*(\d{1,15})\s*([+-]?\d{1,3})$/.exec(s);
  if (sub) return { favorAdd: { qq: sub[1], delta: -Math.abs(Number(sub[2])) } };
  const set = /^(?:设置好感|好感设为)\s*(\d{1,15})\s*([+-]?\d{1,5})$/.exec(s);
  if (set) return { favorSet: { qq: set[1], score: Number(set[2]) } };

  // 好感类是控制标签：参数写错（QQ 写成「未知」「QQ号xxx」、缺数字等）时同样必须从正文摘掉，
  // 否则「[增加好感 未知 0]」会原样发进聊天。摘掉但不执行，也不改任何人的分数。
  if (/^(?:增加好感|加好感|提升好感|减少好感|扣好感|降低好感|设置好感|好感设为|好感度|好感)(?=\s|\d|[+\-]|$)/.test(s))
    return { dropped: s };

  // 长期记忆小本本：[记住 QQ号 分类 重要度 内容 关键词=词1,词2] 或 [记住 群备忘 分类 重要度 内容 关键词=词1,词2]
  const splitRememberKeywords = (raw: string): { content: string; keywords?: string } => {
    const m = /\s+(?:关键词|标签|kw)\s*[=＝:：]\s*([^\s]+(?:\s+[^\s]+)*)$/i.exec(raw);
    if (!m) return { content: raw.trim() };
    return {
      content: raw.slice(0, m.index).trim(),
      keywords: m[1].trim(),
    };
  };
  const remStructured = /^(?:记住|记下|小本本记下)\s+(\d{1,15}|群备忘|本群|群聊|老黄历)\s+(\S+)\s+([1-5])(?:\s*(?:星|级|分))?\s+([\s\S]{2,260})$/.exec(s);
  if (remStructured) {
    const who = remStructured[1];
    const isQqTarget = /^\d{1,15}$/.test(who);
    const { content, keywords } = splitRememberKeywords(remStructured[4]);
    return {
      remember: {
        targetQq: isQqTarget ? who : '',
        scope: isQqTarget ? 'profile' : (who === '老黄历' ? 'episodic' : 'session'),
        category: remStructured[2],
        importance: Number(remStructured[3]),
        ...(keywords ? { keywords } : {}),
        content,
      },
    };
  }
  const remShort = /^(?:记住|记下|小本本记下)(?:\s+|[:：])\s*(?:(\d{1,15})\s+)?([\s\S]{2,260})$/.exec(s);
  if (remShort) {
    const { content, keywords } = splitRememberKeywords(remShort[2]);
    return {
      remember: {
        targetQq: remShort[1] ?? undefined,
        ...(keywords ? { keywords } : {}),
        content,
      },
    };
  }
  if (/^(?:记住|记下|小本本记下)(?=\s|[:：]|$)/.test(s)) return { dropped: s };

  const forgetMatch = /^(?:忘掉|忘记|删除记忆)\s+(?:#?(\d{1,10})$|([\s\S]{2,100})$)/.exec(s);
  if (forgetMatch) {
    return {
      forget: forgetMatch[1] ? { id: Number(forgetMatch[1]) } : { keyword: forgetMatch[2].trim() },
    };
  }
  if (/^(?:忘掉|忘记|删除记忆)(?=\s|[:：]|$)/.test(s)) return { dropped: s };

  return null;
}

/** 解析正文里的全部标签，返回干净正文 + 结构化动作 */
export function parseTags(text: string): ParsedTags {
  const out: ParsedTags = {
    text: '',
    actions: [],
    favorDelta: null,
    favorReason: '',
    favorSet: null,
    favorAdd: null,
    mentions: [],
    markedText: '',
    mentionMarkers: new Map(),
    replyTo: null,
    images: [],
    ignore: null,
    ignoreDuration: null,
    ignoreReason: null,
    ignoreInvalid: null,
    unignore: null,
    memories: [],
    forgets: [],
  };
  let src = typeof text === 'string' ? text : '';
  if (!src) return out;
  const original = src;
  let nextMarker = 0xe000;

  // 只整理聊天正文。特别是 Mermaid 思维导图，缩进是语法；不能逐行 trim。
  const fenced: string[] = [];
  let marker = '\u0000FENCE';
  while (src.includes(marker)) marker += '_';
  src = src.replace(/(^|\n)([ \t]*(`{3,})[^\r\n]*\r?\n[\s\S]*?)(?:(?<=\n)[ \t]*\3`*(?=[ \t]*(?:\r?\n|$|\[))|$)/g,
    (block, lead: string) => {
      fenced.push(block.slice(lead.length));
      return `${lead}${marker}${fenced.length - 1}\u0000`;
    });

  // 她有时会照着「身份牌」的样子写 @：`@[名称:xxx| QQ:123|身份:成员]`，
  // 这不是可执行标签，发到群里就是一串字。把它统一改成真正的 [atUin=QQ]。
  src = src.replace(/@\s*\[[^\[\]]*?QQ\s*[:：]\s*(\d{5,12})[^\[\]]*?\]/g, ' [atUin=$1] ');
  // 也有人直接写 @123456789，同样转成真正的 @
  src = src.replace(/@(\d{5,12})(?![\d])/g, ' [atUin=$1] ');

  // 不理理由若夹带方括号，整段控制标签判无效，不能漏到群里或执行内层标签。
  // 仅识别不理命令前缀，不改变普通未知方括号文字。
  const controls = /[\[［]\s*(?:不理|无视|忽略)(?=\s|\d|[０-９])/g;
  let control: RegExpExecArray | null;
  while ((control = controls.exec(src)) !== null) {
    let depth = 1, nested = false, end = control.index + control[0].length;
    for (; end < src.length; end++) {
      if ('[［'.includes(src[end])) { depth++; nested = true; }
      else if (']］'.includes(src[end]) && --depth === 0) { end++; break; }
    }
    if (!nested && depth === 0) continue;
    // 截断/未闭合控制段同样摘除，不能把模型未完成的动作源码发进群。
    src = src.slice(0, control.index) + '[不理]' + src.slice(end);
    controls.lastIndex = control.index + '[不理]'.length;
  }

  // 逐个方括号扫描；只吃「认得的」标签，其余原样保留
  const re = /[\[［]([^\[\]［］]{1,200}|\s*(?:不理|无视|忽略)(?=\s|\d|[０-９])[^\[\]［］]*)[\]］]/g;
  let last = 0;
  let kept = '';
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const hit = interpretTag(m[1]);
    if (!hit) continue;
    kept += src.slice(last, m.index);
    last = m.index + m[0].length;
    if (hit.action) out.actions.push(hit.action);
    else if (hit.muteTone) out.muteTone ??= hit.muteTone;
    else if (hit.mention) {
      out.mentions.push(hit.mention);
      while (nextMarker <= 0xf8ff && original.includes(String.fromCharCode(nextMarker))) nextMarker++;
      if (nextMarker <= 0xf8ff) {
        const token = String.fromCharCode(nextMarker++);
        out.mentionMarkers.set(token, hit.mention);
        kept += token;
      }
    }
    else if (hit.replyTo) out.replyTo = hit.replyTo;
    else if (hit.image) out.images.push(hit.image);
    else if (hit.ignore) {
      out.ignore = hit.ignore;
      out.ignoreDuration = hit.ignoreDuration ?? null;
      out.ignoreReason = hit.ignoreReason ?? null;
    } else if (hit.ignoreInvalid) out.ignoreInvalid = hit.ignoreInvalid;
    else if (hit.unignore) out.unignore = hit.unignore;
    else if (hit.favorDelta) {
      // 多个好感标签累加，理由用「；」拼接
      out.favorDelta = clampInt((out.favorDelta ?? 0) + hit.favorDelta.delta, TAG_FAVOR_MIN, TAG_FAVOR_MAX);
      if (hit.favorDelta.reason) {
        out.favorReason = out.favorReason ? `${out.favorReason}；${hit.favorDelta.reason}` : hit.favorDelta.reason;
      }
    } else if (hit.favorAdd) {
      // 同一个人的加减分合并，换人就以最后一个为准
      if (out.favorAdd && out.favorAdd.qq === hit.favorAdd.qq) out.favorAdd.delta += hit.favorAdd.delta;
      else out.favorAdd = { ...hit.favorAdd };
    } else if (hit.favorSet) {
      out.favorSet = { ...hit.favorSet };
    } else if (hit.remember) {
      out.memories.push(hit.remember);
    } else if (hit.forget) {
      out.forgets.push(hit.forget);
    } else if (hit.dropped) {
      // 非法好感标签：已经在上面被摘掉，这里只是不再往下走（不执行、不记分）。
      log.info(`已拦下非法好感标签并摘除：${hit.dropped.slice(0, 40)}`);
    }
  }
  kept += src.slice(last);

  // 她自己爱写 [原因：xxx] 当解释，这不是可执行标签，但会原样发进群里。
  // 这类"说明性方括号"直接摘掉，正文里要解释就用普通话写。
  kept = kept.replace(/[（(]?\s*\[\s*原因\s*[:：][^\[\]]{0,80}\]\s*[）)]?/g, ' ');

  // 兜底：上面按「已闭合方括号」扫描，模型截断的未闭合好感标签（如「…嘛 [增加好感 未知 0」）
  // 会整段留在正文里，这里按行尾再摘一次，绝不把控制标签发出去。
  kept = kept.replace(
    /[\[［]\s*(?:增加好感|加好感|提升好感|减少好感|扣好感|降低好感|设置好感|好感设为|好感度|好感|记住|记下|小本本记下|忘掉|忘记|删除记忆)(?=[\s\d+\-:])[^\[\]［］\n]{0,120}$/gm,
    ' ',
  );

  // 标签摘掉后收拾一下空白，别留一堆空行和双空格
  const normalize = (body: string) => body
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .trim()
    .replace(/\u0000FENCE_*([0-9]+)\u0000/g, (token, index: string) => token.startsWith(marker + index) ? (fenced[Number(index)] ?? token) : token);

  out.markedText = normalize(kept);
  out.text = normalize(kept.replace(/[\uE000-\uF8FF]/g, token => out.mentionMarkers.has(token) ? '' : token));
  return out;
}

/** 动作的中文说法，用于结果文案 */
const KIND_LABEL: Record<TagAction['kind'], string> = {
  ban: '禁言',
  unban: '解禁',
  whole_ban: '全员禁言',
  whole_unban: '全员解禁',
  recall: '撤回',
};

/**
 * 执行解析出来的群管动作，返回一句句中文结果（失败也返回文字，不抛错）。
 * 权限规则与 tools.ts 保持一致：群管看机器人在本群的职位。
 */
export async function executeTagActions(actions: TagAction[], ctx: ToolContext): Promise<string[]> {
  const results: string[] = [];
  if (!actions || actions.length === 0) return results;

  const isGroup = ctx.msg.type === 'group' && !!ctx.msg.targetId;
  const admin = hasAdmin(ctx);

  for (const act of actions) {
    ctx.replyDeadline?.check();
    const label = KIND_LABEL[act.kind] ?? '操作';
    if (act.kind !== 'recall' && muteModeFor(ctx) !== 'tag') {
      results.push(`${label}未执行：本轮未启用此执行方式。`);
      continue;
    }
    try {
      // 撤回私聊也能用；禁言/全员禁言属于群管动作，必须群聊 + 管理员
      if (act.kind !== 'recall') {
        if (!isGroup) {
          results.push(`${label}失败：只能在群聊里做。`);
          continue;
        }
        if (!admin) {
          results.push(`${label}失败：这个操作需要管理员身份`);
          continue;
        }
      } else if (isGroup && !admin) {
        results.push(`${label}失败：这个操作需要管理员身份`);
        continue;
      }

      switch (act.kind) {
        case 'ban': {
          const target = act.userId;
          if (!target || !isQq(target)) {
            results.push(`${label}失败：QQ 号 ${target ?? '（空）'} 看起来不对。`);
            break;
          }
          const blocked = protectedTarget(ctx, target);
          if (blocked) {
            results.push(`${label}失败：${blocked}`);
            break;
          }
          const sec = clampInt(act.seconds ?? DEFAULT_BAN_SEC, 0, MAX_BAN_SEC);
          await ctx.client.setGroupBan(ctx.msg.targetId, target, sec);
          ctx.note(`标签禁言 ${target} ${sec}s`);
          results.push(sec === 0 ? `已解除 ${target} 的禁言。` : `已禁言 ${target}，${sec} 秒。`);
          break;
        }
        case 'unban': {
          const target = act.userId ?? '';
          if (!target || !isQq(target)) {
            results.push(`${label}失败：QQ 号 ${target || '（空）'} 看起来不对。`);
            break;
          }
          await ctx.client.setGroupBan(ctx.msg.targetId, target, 0);
          ctx.note(`标签解禁 ${target}`);
          results.push(`已解除 ${target} 的禁言。`);
          break;
        }
        case 'whole_ban':
        case 'whole_unban': {
          const enable = act.kind === 'whole_ban' ? true : false;
          await ctx.client.setGroupWholeBan(ctx.msg.targetId, enable);
          ctx.note(`标签全员禁言 ${enable ? '开' : '关'}`);
          results.push(enable ? '已开启全员禁言。' : '已解除全员禁言。');
          break;
        }
        case 'recall': {
          const mid = act.msgId ?? ctx.msg.messageId;
          if (!mid) {
            results.push(`${label}失败：没有消息 ID。`);
            break;
          }
          const blocked = await protectedRecall(ctx, mid);
          if (blocked) {
            results.push(`${label}失败：${blocked}`);
            break;
          }
          ctx.replyDeadline?.check();
          await ctx.client.deleteMsg(mid);
          ctx.note(`标签撤回 ${mid}`);
          results.push(`已撤回消息 ${mid}。`);
          break;
        }
        default:
          results.push(`${label}失败：不认识的动作。`);
      }
    } catch (err) {
      log.warn(`标签动作 ${act.kind} 失败：${String(err)}`);
      const reason = humanError(err);
      results.push(`${label}${reason.includes('结果未确认') ? '：' : '失败：'}${reason}`);
    }
  }
  return results;
}

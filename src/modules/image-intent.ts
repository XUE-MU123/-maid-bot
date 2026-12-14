// 只分类用户原始正文，不接受展开后的昵称、引用文字或历史记录作为动作授权。
// 这是路由的保守硬边界；主模型仍负责边界内的语义、情绪与具体图库选择。
export type RecentImageSource = 'none' | 'session' | 'sender' | 'self';
export interface ImageRequestIntent {
  kind: 'existing-sticker' | 'draw' | 'analyze' | 'none';
  existingSticker: boolean;
  /** 同义字段，便于不依赖 kind 的调用方复用同一规则。 */
  requestExistingSticker: boolean;
  draw: boolean;
  analysis: boolean;
  /** 无当前图/精确引用时，只有明确指向才允许查最近图。 */
  recentSource: RecentImageSource;
  /** 只影响已经确定的图片，不能单凭“再看/你确定”授权回溯。 */
  force: boolean;
  brief: boolean;
}

const META = /(?:逻辑|原理|代码|接口|实现|机制|规则|教程|功能(?:是什么|如何|怎么|介绍|说明)|如何|怎么(?:样)?(?:才能|实现|设置|配置|发|画|制作)|为什么.{0,8}(?:不能|不会|可以|能|要)(?:发|画|制作|生成)|能否实现|能不能实现|是否支持|支不支持)/;
const CAPABILITY = /(?:会不会|会不|会|支持|能否|是否(?:能|可以))[^，。！？!?；;]{0,12}(?:发|发送|画|绘制|制作|生成)[^，。！？!?；;]{0,18}(?:表情包|图片|图)[^，。！？!?；;]{0,5}(?:吗|么|不|？|\?)?$|(?:你)?(?:能|可以)(?:发|发送|画|绘制|制作|生成)(?:表情包|图片|图)(?:吗|么|？|\?)?$/;
const NEGATIVE = /(?:不要|别|不用|不必|无需|不能|不许|不准|禁止|不想|不需要|没(?:有)?让你|没(?:有)?叫你|没(?:有)?要你|不是让你|并非让你|不是叫你|不是|并非|不让你|不叫你|不打算|不会|不支持)(?:再|给我|给别人|给他|给她|给群里|帮我|替我|你|去|继续|给咱|给俺|随便|随意|自己|自行|自作主张|乱|擅自|直接|主动)*\s*$/;

/** 检查动词本身是否被否定，不能把“没让你画”当作新的绘画命令。 */
function positiveAction(text: string, pattern: RegExp): boolean {
  for (const match of text.matchAll(pattern)) {
    const prefix = text.slice(0, match.index).split(/[，。！？!?；;\n]/).at(-1) ?? '';
    if (!NEGATIVE.test(prefix) && !/(?:不|没)$/.test(prefix)) return true;
  }
  return false;
}

export function classifyImageRequest(raw: string): ImageRequestIntent {
  const text = String(raw || '').replace(/\[(?:at|reply):[^\]]*\]|\[CQ:[^\]]*\]/g, '').trim();
  const compact = text.replace(/\s+/g, '');
  // 元讨论/功能提问不是发送或制作授权；不能因昵称或引用中有关键词而触发。
  const discussion = META.test(compact) || CAPABILITY.test(compact)
    || /(?:为什么|为何|怎么)(?:要|会|又|还|给我|帮我|突然|一直)*(?:发|画|制作|生成)|(?:你)?(?:发|发送|画|绘制|制作|生成)(?:表情包|图片|图)(?:吗|么|不)/.test(compact)
    || /[“「『"'](?:发|来|画).{0,20}表情包[”」』"'].{0,8}(?:意思|含义|代表)/.test(compact)
    || /(?:说过|他说|她说|有人说|例如|比如|假如|如果).{0,18}(?:发|来|画).{0,12}表情包/.test(compact);
  const draw = !discussion && positiveAction(compact,
    /(?:画|绘制|制作|生成|做)(?!的|了|过|着|法|吗|么|不|画)(?:一(?:个|张|幅|套|只|条)?|个|张|幅|套|只|条|.{0,18}(?:表情包|图片|头像|插画|图像|图))/g);
  const existingSticker = !discussion && !draw && positiveAction(compact,
    /(?:发送|发|来|甩|丢|给我|给咱|给俺|给爷|我想要|我要)(?!送逻辑|过|了|的|不|吗|么)[^，。！？!?；;]{0,16}表情包/g);

  const brief = /^(?:请|帮我|你)?(?:看看|瞧瞧|认得(?:吗)?|识别(?:一下)?|啥意思|什么梗|这是谁)[？?！!。]*$/.test(compact);
  const force = !discussion && positiveAction(compact,
    /(?:再看|再识|重新看|重新识|仔细看|看清楚|你确定|再看一遍)/g);
  const imageWord = /(?:图片|这张|那张|上一张|上张|前一张|这图|那图|这个图|那个图|截图|表情包|图里|图中|画的|看图)/.test(compact);
  const analysisAction = positiveAction(compact,
    /(?:看(?:看|一看)?|瞧(?:瞧)?|识别|分析|解读|描述|辨认|检查|评价|解释|认得|读一下)/g);
  const imageQuestion = /(?:图|表情包|画的).{0,14}(?:什么|啥|谁|哪|怎么|为何|为什么|是否|是不是|有点问题|有问题|不对|看不清)|(?:什么|啥|谁).{0,8}(?:图|表情包)/.test(compact);
  const senderPointer = /我(?:刚才?|刚刚|之前|上次)?(?:发|传|贴|给你)(?:过|送|来)?的(?:那|这|上|一)?(?:张)?(?:图|图片|截图|表情包)/.test(compact);
  const selfPointer = /你(?:刚才?|刚刚|之前|上次)?(?:(?:画|绘制|生成)(?:过)?的|(?:发(?:送|来)?|做|制作)(?:过)?的(?:那|这|上|一)?(?:张)?(?:图|图片|截图|表情包))/.test(compact);
  const sessionPointer = /(?:刚才|刚刚|之前|上次|前面|先前|上一张|上张|前一张|这张|那张|这个图|那个图|这图|那图).{0,8}(?:图|表情包)|(?:上一张|上张|前一张)/.test(compact);
  const blockedAnalysis = discussion || existingSticker || draw
    || /(?:不要|别|不用|不必|无需|没让你|不是让你)(?:再|重新)?(?:看|识别|分析|描述)/.test(compact);
  const analysis = !blockedAnalysis && (senderPointer || selfPointer || (imageWord && (analysisAction || imageQuestion || force)));
  // 图片提问可以保留，但无指向的“发一张图片看看”绝不授权 recent。
  const recentSource: RecentImageSource = !analysis ? 'none'
    : senderPointer ? 'sender' : selfPointer ? 'self' : sessionPointer ? 'session' : 'none';
  return {kind:existingSticker?'existing-sticker':draw?'draw':analysis?'analyze':'none',
    existingSticker,requestExistingSticker:existingSticker,draw,analysis,recentSource,force,brief};
}

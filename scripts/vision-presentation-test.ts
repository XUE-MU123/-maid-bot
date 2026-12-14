import assert from 'node:assert/strict';
import { parseVisionPresentation as parse } from '../src/modules/vision-presentation.ts';

let count=0;
function check(name:string,fn:()=>void){fn();console.log(`ok ${++count} - ${name}`);}
check('new concise header wins, cleans Markdown, preserves entire description input',()=>{
  const description='**简述：** 一只[蓝猫](https://example.invalid)在挥手\n分类：表情包\n1. 大概内容：很长的另一份正文。\n2. 图片类型：用户图片';
  const p=parse(description);assert.equal(p.summary,'一只蓝猫在挥手');assert.equal(p.category,'meme');assert(p.categoryBasis.includes('明确分类'));
  assert(description.includes('另一份正文'));
});
check('old numbered five-part description gets first section and explicit coarse type',()=>{
  const p=parse('# 图片分析\n以下是按五部分给出的详细分析：\n## 1. **大概内容：**\n一只橘猫坐在窗边。后面还有很长的详细描述。\n## 2. 图片类型\n- 粗分类：表情包（用于表达无语）\n3. 具体细节：蓝色窗框');
  assert.equal(p.summary,'一只橘猫坐在窗边。');assert.equal(p.category,'meme');
});
check('packed production-style headings are split after code exclusion',()=>{
  const text='以下是对该图片的详细分析： ### 1. 大概内容 画面整体设计为一张仿造钞票／代金券样式的横版手绘插画。画面主体分为两大部分：左侧是一位系着红色围巾的人。 ### 2. 图片类型 - 粗分类：表情包（用于调侃） ### 3. 具体细节 更多细节';
  const p=parse(text);assert.equal(p.summary,'仿造钞票／代金券样式的横版手绘插画。');assert.equal(p.category,'meme');
  assert.equal(parse('```svg\n'+text+'\n```').summary,'暂无可用画面简述');
  assert.equal(parse('```svg\n'+text+'\n```').category,'user');
});
check('legacy plain first sentence, title and preamble skipped',()=>{
  const p=parse('图片描述\n下面是对图片的详细描述：\n蓝色猫咪戴着帽子。第二句不要充当标题。');
  assert.equal(p.summary,'蓝色猫咪戴着帽子。');assert.equal(p.category,'user');assert(p.categoryBasis.includes('待分类'));assert(!p.categoryBasis.includes('识图'));
  assert.equal(parse('# 钞票梗图分析\n好的，以下是详细分析：\n一张手绘钞票上有卡通人物。更多内容。').summary,'一张手绘钞票上有卡通人物。');
});
check('generated five-part legacy report selects actual picture, never its preamble or critique',()=>{
  const description='按要求对这张自产图片进行详细检查与分析如下：\n\n### 1. 实际画面\n* **主体及数量**：画面正中为一个绿色机器人。后面有装饰。\n### 2. 回答用户问题\n符合用户要求。\n### 3. 不足与缺点\n文字有些拥挤。\n### 4. 原因与修改建议\n请调整坐标。\n### 5. 优化方案\n```svg\n简述：不采代码\n```';
  const p=parse(description);assert.equal(p.summary,'画面正中为一个绿色机器人。');assert.equal(p.category,'user');
  assert.equal(parse(description.replace('按要求','按照要求')).summary,p.summary);
  assert.equal(parse('按要求对这张自产图片进行详细检查与分析如下：\n### 1. 实际画面\n### 2. 回答用户问题\n画面符合用户要求。').summary,'暂无可用画面简述');
  assert.equal(parse('按要求对这张自产图片进行详细检查与分析如下： ### 1. 实际画面 主体及数量：画面正中为一个绿色机器人。 ### 2. 回答用户问题 符合要求。').summary,p.summary);
  for(const section of ['回答用户问题','不足与缺点','原因与修改建议','优化方案'])assert.equal(parse('按照要求对图片进行检查如下：\n### 2. '+section+'\n这是一段评语，不是画面描述。').summary,'暂无可用画面简述');
});
check('concrete legacy first sentence is preserved before later analysis boilerplate',()=>{
  const p=parse('这是一张手机端即时通讯软件（界面风格符合QQ）的“群聊的聊天记录”截图。整体为竖屏布局，以下是各部分详细分析与描述： ### 1. 顶部 导航栏与群聊标题。');
  assert.equal(p.summary,'手机端即时通讯软件（界面风格符合QQ）的“群聊的聊天记录”截图。');
  assert.equal(parse('这是一张极简风格的黑白线稿插画，具体画面内容描述如下： ### 1. 画面主体 一位卡通人物。').summary,'极简风格的黑白线稿插画');
});
check('explicit Chinese-numbered detailed-picture section skips requirement checking and subheading',()=>{
  const text='### 一、原绘画要求核对\n用户要求一个机器人，结论是大体符合。\n### 二、画面详细描述\n1. 主体与外观特征\n* 数量与造型：画面正中央有一个绿色机器人。手臂向两侧伸展。\n### 三、回答用户问题\n符合要求。';
  assert.equal(parse(text).summary,'画面正中央有一个绿色机器人。');
  assert.equal(parse(text.replaceAll('\n',' ')).summary,'画面正中央有一个绿色机器人。');
  assert.equal(parse('### 一、原绘画要求核对\n用户要求一个机器人，结论是大体符合。\n### 二、回答用户问题\n它很符合要求。').summary,'暂无可用画面简述');
  assert.equal(parse('### 二、画面详细描述\n### 三、总结\n整体符合用户要求。').summary,'暂无可用画面简述');
  assert.equal(parse('```svg\n'+text+'\n```').summary,'暂无可用画面简述');
});
check('mechanical visual boilerplate removal preserves concrete noun phrases',()=>{
  for(const prefix of ['画面整体设计为','画面主体为','这是一张','画面是一张','主体与外观：']){
    const description='1. 大概内容：'+prefix+'蓝色机器人。旁边有树。';
    assert.equal(parse(description).summary,'蓝色机器人。');assert(description.includes(prefix));
  }
  assert.equal(parse('1. 大概内容：画面整体设计为一幅夜晚的城市插画。').summary,'夜晚的城市插画。');
  assert.equal(parse('简述：一只猫坐在窗边').summary,'一只猫坐在窗边');
});
check('narrative meme mentions are not category evidence',()=>{
  for(const description of ['一张介绍表情包制作方法的截图。','1. 大概内容：截图中有表情包一词。\n2. 图片类型：照片，不是表情包。','分类：用户图片\n1. 大概内容：聊天框里有表情包。','分类：表情包制作教程\n1. 大概内容：一个教程页面。']) assert.equal(parse(description).category,'user');
});
check('explicit legacy direct image type and user classification recognized',()=>{
  assert.equal(parse('1. 大概内容：猫咪抬手。\n2. 图片类型：表情包（反应图）').category,'meme');
  assert.equal(parse('分类：用户图片（实拍）\n简述：一朵花').category,'user');
});
check('fenced, indented and inline code do not supply summary or category',()=>{
  const p=parse('```svg\n简述：伪造标题\n分类：表情包\n<svg>代码</svg>\n```\n    简述：缩进代码\n1. 大概内容：\n`纯代码`\n2. 图片类型：\n粗分类：用户图片');
  assert.equal(p.summary,'暂无可用画面简述');assert.equal(p.category,'user');
  assert.equal(parse('~~~draw\n简述：未闭合代码\n分类：表情包').summary,'暂无可用画面简述');
  for(const description of ['````svg\n```\n简述：仍在四反引号代码中\n分类：表情包\n````','        简述：更深的缩进代码\n        分类：表情包','`### 1. 大概内容 内联代码 ### 2. 图片类型 - 粗分类：表情包`']){assert.equal(parse(description).summary,'暂无可用画面简述');assert.equal(parse(description).category,'user');}
});
check('classification, mood, and code sections never become fallback summary',()=>{
  for(const description of ['分类：表情包\n5. 发图人的可能心情和意图：开心','5. 发图人的可能心情和意图：想表达无语','生成代码：\n<svg>not prose</svg>','2. 图片类型：表情包\n3. 具体细节：猫','1. 大概内容\n2. 图片类型 - 粗分类：表情包']) assert.equal(parse(description).summary,'暂无可用画面简述');
});
check('Unicode summary bound and semantic first clause fallback',()=>{
  assert.equal(parse('简述：一只猫坐在窗边，'+ '后面的细节'.repeat(30)).summary,'一只猫坐在窗边');
  const summary=parse('简述：'+ '🐱'.repeat(70)).summary;assert.equal(Array.from(summary).length,48);assert.equal(summary,'🐱'.repeat(47)+'…');
});
check('XSS stays inert unescaped text for textContent, not executable markup',()=>{
  const text='<img src=x onerror=alert(1)>';
  assert.equal(parse('简述：'+text+'\n分类：用户图片').summary,text);
});
check('description claims never infer generated',()=>{
  const p=parse('简述：机器人自产图片\n分类：自产图片\n1. 大概内容：我自己创作了一幅图。');
  assert.equal(p.category,'user');assert(p.categoryBasis.includes('待分类'));
});
console.log(`vision-presentation ${count}/${count} passed; pure text fixtures, no IO.`);

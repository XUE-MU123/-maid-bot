// 纯函数离线回归：不导入数据库、流水线、渲染器或模型，不读写历史记录。
import assert from 'node:assert/strict';
import { assistantHistoryText, sanitizeVisibleReply, stripVisualBlocks } from '../src/modules/render/content.ts';

let passed = 0;
function test(name: string, check: () => void) {
  check();
  console.log(`PASS ${++passed} ${name}`);
}
const fence = (kind: string, source: string, closed = true) => '```' + kind + '\n' + source + (closed ? '\n```' : '');
const summary = (labels = '') => `【SVG 图片内容摘要${labels ? '，图中文字：' + labels : ''}】`;
const svg = (source: string) => assistantHistoryText(fence('svg', source));

// 先复现误把 SVG 命名空间、坐标、颜色和属性值存为“图中文字”的问题。
test('无文本的 SVG 仅保留通用标记，不编造描述或提取任何属性', () => {
  assert.equal(svg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300"><rect fill="#ff8800" width="400" height="300" aria-label="不属于图中文字"/></svg>'), summary());
});
test('text/tspan 单双引号、多行属性与带 > 的属性均只提取节点文本', () => {
  assert.equal(svg(`<svg xmlns='http://www.w3.org/2000/svg'>
  <text x='10' y="20" data-note='>属性不是文字'>第一段<tspan
    x="10" dy='20' data-note="另一个 > 属性">第二段</tspan>末尾</text>
  <text
    x='10'
    y="60">另一行</text></svg>`), summary('第一段第二段末尾；另一行'));
});
test('多行节点文本折叠空白，嵌套 tspan 不重复', () => {
  assert.equal(svg('<svg><text>  第一行\n  <tspan>第二行<tspan>内层</tspan></tspan>\n 第三行 </text></svg>'), summary('第一行 第二行内层 第三行'));
});
test('XML 预定义实体及十进制/十六进制数字实体只解码一次', () => {
  assert.equal(svg('<svg><text>&lt;字&gt; &amp; &quot;双引号&quot; &apos;单引号&apos; &#20013; &#x6587; &#x1F600; &amp;lt;</text></svg>'), summary('<字> & "双引号" \'单引号\' 中 文 😀 &lt;'));
});
test('无效数字实体不抛错，未知实体不展开', () => {
  assert.equal(svg('<svg><text>A&#0;&#xD800;&#x110000;B &custom;</text></svg>'), summary('AB &custom;'));
});
test('script/style/title/desc 及其中伪造的 text/tspan 不算可见文字', () => {
  assert.equal(svg(`<svg>
    <script>const label = "脚本属性"; const fake = '<text>脚本伪装</text>';</script>
    <style>.x::after { content: "样式文字"; } /* <tspan>样式伪装</tspan> */</style>
    <title>标题 <text>标题伪装</text></title><desc>描述 <tspan>描述伪装</tspan></desc>
    <text>实际文字<title>嵌套标题</title><desc>嵌套描述</desc><tspan>续文</tspan></text>
  </svg>`), summary('实际文字续文'));
});
test('注释、处理指令与 DTD 不提供文字，不读取外部实体', () => {
  assert.equal(svg(`<?xml version="1.0"?>
<!DOCTYPE svg [<!ENTITY external SYSTEM "file:///DO-NOT-READ"><!ENTITY fake "<text>DTD伪装</text>">]>
<svg><!-- <text>注释伪装</text> --><text>实际 &external;</text></svg>`), summary('实际 &external;'));
});
test('只有 CDATA 位于 text/tspan 中时才是文字，且不解码其中实体', () => {
  assert.equal(svg('<svg><![CDATA[<text>外部伪装</text>]]><text><![CDATA[A < B &amp; "引号"]]><tspan>后文</tspan></text></svg>'), summary('A < B &amp; "引号"后文'));
});
test('非显示定义块和普通元素的正文不提取', () => {
  assert.equal(svg('<svg><defs><text>定义</text></defs><symbol><text>符号定义</text></symbol><metadata><text>元信息</text></metadata><g>非文本元素正文</g><text>显示节点</text></svg>'), summary('显示节点'));
});
test('空白和自闭合文本节点不生成图中文字', () => {
  assert.equal(svg('<svg><text x="10"/><tspan data-label="属性"/><text> \n <tspan>\t</tspan></text></svg>'), summary());
});
test('独立 tspan 节点与大写 SVG 围栏正确识别', () => {
  assert.equal(assistantHistoryText(fence('SVG', '<svg><tspan x="1">跨度文字</tspan></svg>')), summary('跨度文字'));
});
test('未闭合旧围栏和节点只提取已有正文，不泄露源码', () => {
  assert.equal(assistantHistoryText(fence('svg', '<svg xmlns="原始属性"><text x="12">已存在文字', false)), summary('已存在文字'));
  assert.equal(assistantHistoryText(fence('svg', '<svg xmlns="原始属性"><text x="12"', false)), summary());
  assert.equal(assistantHistoryText(fence('svg', '<svg><text>已存在文字<tspan data-note="不完整属性', false)), summary('已存在文字'));
});
test('围栏前后正文保留，SVG 源码在历史及可见回复中隔离', () => {
  const source = '前文\n' + fence('svg', '<svg viewBox="0 0 10 10"><text>图中文字</text></svg>') + '\n后文';
  assert.equal(assistantHistoryText(source), '前文\n\n后文\n' + summary('图中文字'));
  assert.equal(sanitizeVisibleReply(source), '前文\n\n后文');
  assert.equal(stripVisualBlocks(source), '前文\n\n后文');
});
test('draw 的既有标签行为不变', () => {
  assert.equal(assistantHistoryText(fence('draw', '@400x300 #FFF\nT 200,50 "原有标题" #000 20\nTB 200,100 150 "原有说明" #000 16')), '【绘图内容摘要，图中文字：原有标题；原有说明】');
});
test('mermaid 的既有标签行为不变', () => {
  assert.equal(assistantHistoryText(fence('mermaid', 'graph TD\nA["开始"] --> B["结束"]')), '【MERMAID 图片内容摘要，图中文字：开始；结束】');
});
test('普通代码及外层普通围栏中的 SVG 示例均不处理', () => {
  for (const source of [
    '普通说明\n```ts\nconst text = "正常代码";\n```\n后文',
    '````markdown\n' + fence('svg', '<svg><text>这是代码示例</text></svg>') + '\n````',
    '```\n<svg><text>无语言代码示例</text></svg>\n```',
  ]) {
    assert.equal(assistantHistoryText(source), source);
    assert.equal(sanitizeVisibleReply(source), source);
  }
});
test('多个图块保持隔离和原有摘要顺序', () => {
  const source = fence('svg', '<svg fill="red"/>') + '\n' + fence('draw', 'T 1,2 "绘图标签" #000 12') + '\n' + fence('svg', '<svg><text>文字图</text></svg>');
  assert.equal(assistantHistoryText(source), summary() + '\n【绘图内容摘要，图中文字：绘图标签】\n' + summary('文字图'));
});
test('标签数量/长度与摘要总长仍有界', () => {
  const many = svg('<svg>' + Array.from({ length: 10 }, (_, i) => `<text>节点${i}</text>`).join('') + '</svg>');
  assert.equal(many, summary(Array.from({ length: 8 }, (_, i) => `节点${i}`).join('；')));
  assert.equal(svg('<svg><text>' + '字'.repeat(200) + '</text></svg>'), summary('字'.repeat(160)));
  const long = svg('<svg>' + Array.from({ length: 8 }, () => '<text>' + '字'.repeat(160) + '</text>').join('') + '</svg>');
  assert.equal(long, summary(('字'.repeat(160) + '；').repeat(8).slice(0, 400)));
  assert(assistantHistoryText(fence('svg', '<svg><text>' + '字'.repeat(200) + '</text></svg>'), 60).length <= 60);
});
test('历史投影是纯函数且反复读取幂等，不改写旧记录', () => {
  const saved = Object.freeze({ content: fence('svg', '<svg xmlns="旧属性"><text>旧图文字</text>', false) });
  const original = saved.content;
  const projected = assistantHistoryText(saved.content);
  assert.equal(saved.content, original);
  assert.equal(projected, summary('旧图文字'));
  assert.equal(assistantHistoryText(projected), projected);
  assert.equal(assistantHistoryText(summary()), summary());
});
test('普通聊天和超长普通代码行为不变', () => {
  assert.equal(assistantHistoryText('普通聊天 (｡･ω･｡)'), '普通聊天 (｡･ω･｡)');
  const source = '说明\n```ts\n' + 'const x = 1;\n'.repeat(300) + '```';
  assert.equal(assistantHistoryText(source), '说明\n【代码内容略】');
});
console.log(`结果：${passed}/${passed}（纯断言，无网络/模型/数据库操作）`);

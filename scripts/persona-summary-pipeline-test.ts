// 第二人格 + SVG 的同一真实 pipeline 契约矩阵；默认脚本用紫苑/DRAW，此入口用琥珀船长/SVG。
// 两种假 final 都只是线协议/本地渲染与安全交付 fixture，不作为真人格自然遵循率证据。
// 不读生产配置/数据库，不调用真实模型/QQ；每次 image final 真实本地渲染4张图，超过全局maxImages=1。
// SVG源尺寸320x220；当前SVG renderer会把长边拟合至4096，测试依真实renderer PNG字节比较。
import { runPersonaSummaryPipelineTests } from './summary-pipeline-test.ts';
await runPersonaSummaryPipelineTests({ persona: 'amber', engine: 'svg', label: 'persona summary pipeline (amber/SVG)' });

# 柚子控制台

React 面板源码在 `frontend/src/`。从项目根执行 `npm --prefix frontend ci`、`npm run test:web` 和 `npm run build:web`。最终入口和带哈希的静态资源会写到当前副本的 `web/`。

用 `npm --prefix frontend run test:browser` 跑浏览器测试。测试默认读取本机构建，拦截面板 API，使用自建测试数据。需要 Chromium。测试截图和报告由本地产生，发布时只选审核后的源码。

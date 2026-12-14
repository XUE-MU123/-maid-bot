# maid-bot

QQ 聊天助手。使用 OneBot v11 收发消息，通过可配置的 OpenAI 兼容接口或 Gemini 原生接口调用模型。

当前控制台使用 React。后端保留会话和群聊设置、长期记忆、群黑话、好感度、识图和表情包、绘图、网页读取及定时任务。发布版本的运行数据、图片、模型线路、身份配置和梗百科数据库由部署者自行准备。

## 本机启动

需要 Node.js 22.18 或更高版本。安装依赖并构建控制台。

```sh
npm ci
npm --prefix frontend ci
npm run build:web
npm start
```

打开 `http://127.0.0.1:3210`。首次启动会在本机生成 `data/config.json`。自动回复和 Mermaid 外发渲染默认关闭，模型为模拟模式。OneBot 默认连接本机 3001，HTTP 默认使用本机 3000。填写自己的 OneBot 和模型连接，配置所需账号，再按需启用自动回复。确认可用后再关闭模拟模式。启用 Mermaid 时，图表文本会发往外部渲染服务。

梗百科支持自行提供数据库。数据库和上游授权说明由部署者按授权准备。

## 面板部署

`deploy/` 内是通用 systemd 和环境模板。启用前用自己的域名、TLS 证书、服务用户和安装路径替换示例，创建独立的 htpasswd 文件，把凭据和环境文件放在仓库外。将 `scripts/nginx-panel-cookie.conf` 作为 nginx 模板。公网仅暴露 HTTPS，后端 3210 与登录网关 3213 仅监听环回地址。网关的 `PANEL_PUBLIC_ORIGIN` 使用部署后的完整 HTTPS 来源。

`npm run build:web` 会更新当前副本的 `web/`。独立登录网关在启动时读取网页文件，重新发布后要用部署流程加载新构建。

## 验证

```sh
npm run typecheck
npm test
npm run test:web
npm run build:web
npm run audit:release -- --history --web web
```

安装 Playwright 所需浏览器后可运行 `npm --prefix frontend run test:browser`。发布维护按 [AI 脱敏方法](docs/AI-REDACTION.md) 执行。

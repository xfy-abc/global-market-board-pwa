# 环球金市 · iPhone 实时行情 PWA

一个无广告、手机优先的实时行情看板。Cloudflare Worker 聚合免费公开行情，通过 Durable Object 向浏览器广播 WebSocket；前端为纯 HTML、CSS、JavaScript，可添加到 iPhone 主屏幕。

当前公网地址：

```text
https://global-market-board.380514979.workers.dev
```

## 已实现

- 布伦特原油 `B00Y`
- 美元指数 `DXY / UDI`
- 国际现货黄金 `XAU / USD`
- 融通金黄金回购价、销售价
- WebSocket 实时推送、断线自动重连、HTTP 轮询降级
- Cloudflare Worker + SQLite Durable Object，无需自己的服务器
- 数字跳动提示，中国习惯的红涨绿跌
- iPhone 安全区适配、PWA 离线外壳、添加到主屏幕指引
- 单一 `ws` 依赖，无数据库、无广告、无第三方前端库

## 项目结构

```text
market-board-pwa/
├── package.json
├── server.mjs                 # 行情聚合、HTTP 静态服务、WebSocket 推送
├── worker.mjs                 # Cloudflare Worker + Durable Object
├── wrangler.jsonc             # Cloudflare Workers 配置
├── Dockerfile
├── render.yaml
├── vendor/blowfish.mjs        # 融通金官方 WSS 握手所需，MIT
├── public/
│   ├── index.html
│   ├── styles.css
│   ├── app.js
│   ├── sw.js
│   ├── manifest.webmanifest
│   └── icons/                 # Safari 桌面图标、PWA 普通/遮罩图标
└── .env.example
```

## 本地运行

要求 Node.js 20 或更高版本。

```bash
npm install
npm start
```

电脑打开 `http://localhost:3000`。手机在同一 Wi-Fi 下可临时访问 `http://电脑局域网IP:3000`，但只有 HTTPS 地址才能在 iPhone 上完整安装 PWA。

检查服务状态：

```bash
curl http://localhost:3000/healthz
curl http://localhost:3000/api/quotes
```

## 部署到 Cloudflare Workers（当前使用）

项目代码已经位于：

```text
https://github.com/xfy-abc/global-market-board-pwa
```

在有 `package.json` 的目录执行：

```bash
npx wrangler login
npm run cf:deploy
```

`wrangler.jsonc` 已配置：

- Worker 入口 `worker.mjs`
- 静态 PWA 目录 `public`
- SQLite Durable Object 类 `MarketHub`
- `/ws` WebSocket 与 `/api/quotes` 行情接口

Cloudflare 免费计划支持本项目的 SQLite Durable Object。

> `workers.dev` 在少数网络环境可能无法解析，建议最终绑定自己的 Cloudflare 自定义域名。手机网络能打开当前公网地址即可正常安装 PWA。

## Render 可选部署

项目仍保留 `server.mjs` 与 `render.yaml`。Render 目前创建 Web Service 时要求绑定付款方式，即使选择 Free；不需要 Render 时可直接忽略本节。

## Docker 部署

```bash
docker build -t market-board-pwa .
docker run --rm -p 3000:3000 market-board-pwa
```

公网部署时必须由 Nginx、Caddy、Cloudflare 或云平台提供 HTTPS。WebSocket 会从页面自动使用 `wss://`，无须额外配置前端地址。

### 国内云服务器 + 自动 HTTPS

适合阿里云、腾讯云、华为云等中国大陆或香港轻量服务器。准备一个已备案域名（大陆服务器需要备案），把域名的 DNS `A` 记录指向服务器公网 IP，并放行 `80`、`443` 端口。

1. 安装 Docker 与 Docker Compose。
2. 进入项目目录，创建 `.env`：

```text
APP_DOMAIN=行情.your-domain.com
```

3. 启动：

```bash
docker compose up -d --build
```

Caddy 会自动申请和续期 HTTPS 证书。随后用手机 Safari 打开 `https://行情.your-domain.com`。

更新代码后重新执行：

```bash
docker compose up -d --build
```

## 添加到苹果手机桌面

1. 必须使用 iPhone 自带的 **Safari** 打开公网 HTTPS 地址。
2. 点击 Safari 底部工具栏的“分享”图标。
3. 向下滚动，选择 **添加到主屏幕**。
4. 名称可保留“金市行情”，点击右上角 **添加**。
5. 从桌面“金市行情”图标启动，即会全屏运行。

微信、支付宝等内置浏览器通常不能正确安装 PWA，请先在右上角选择“在 Safari 中打开”。

## 数据源说明

- 布伦特原油、美元指数、XAU/USD：东方财富公开行情接口；失败时自动切换新浪财经公开行情作为备用源。
- 融通金：优先尝试融通金官方 WSS 行情；官方源在当前 Cloudflare 网络不可达时，自动显示明确标注的“上金所 Au99.99 国内现货参考价”，并每 10 分钟重试融通金官方源。
- 服务端每约 1.6 秒拉取国际行情，每约 2.8 秒拉取融通金，再通过 WebSocket 持续推送给已打开的页面。
- 页面打开时持续更新；iPhone 完全退出 PWA 后，Safari 不会让网页在后台保持 WebSocket，再次打开时自动恢复连接。
- 融通金官方行情可用时，主价格显示回购价，小字同时显示回购/销售，并使用官方前收计算涨跌幅。
- 融通金官方行情不可用时，行名会变为“国内现货黄金”，小字明确显示上金所参考价，避免把回退价格误当作融通金报价。

这些是免费公开页面接口，适合个人自用，但没有交易所授权或 SLA 稳定性承诺。接口字段、限频或访问策略可能调整；用于交易决策时应改用有授权的商业行情服务。本看板仅供行情参考，不构成投资建议。

## 可选环境变量

复制 `.env.example` 中需要的项目到部署平台：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | 服务监听端口，云平台通常自动提供 |
| `QUOTE_POLL_MS` | `1600` | 国际行情拉取间隔，最小 1000ms |
| `RTJ_POLL_MS` | `2800` | 融通金拉取间隔，最小 1500ms |
| `RTJ_URLS` | 北京、上海接口 | 多个融通金报价接口，用英文逗号分隔 |
| `DATA_DIR` | `./data` | 保存当日融通金参考价的目录 |

自定义融通金城市报价示例：

```text
RTJ_URLS=http://beijingrtj.com/admin/get_price5.php,http://www.shanghairtj.com/admin/get_price5.php
```

`RTJ_URLS` 仅供本地 `server.mjs` 使用；Cloudflare Worker 使用官方 WSS 与上金所参考回退。

## 常用命令

```bash
npm run check   # 检查 JavaScript 语法
npm run dev     # Node watch 模式，开发时自动重启
npm start       # 生产启动
```

## 品牌与图标

页面和图标均使用本项目自带的 SVG/PNG 资产，不依赖外部字体、图库或 CDN，因此加载稳定，也不会出现广告或第三方追踪脚本。

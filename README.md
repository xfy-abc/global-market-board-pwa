# 环球金市 · iPhone 实时行情 PWA

一个无广告、手机优先的实时行情看板。服务端聚合免费公开行情，再通过 WebSocket 推送给浏览器；前端为纯 HTML、CSS、JavaScript，可添加到 iPhone 主屏幕。

## 已实现

- 布伦特原油 `B00Y`
- 美元指数 `DXY / UDI`
- 国际现货黄金 `XAU / USD`
- 融通金黄金回购价、销售价
- WebSocket 实时推送、断线自动重连、HTTP 轮询降级
- 数字跳动提示，中国习惯的红涨绿跌
- iPhone 安全区适配、PWA 离线外壳、添加到主屏幕指引
- 单一 `ws` 依赖，无数据库、无广告、无第三方前端库

## 项目结构

```text
market-board-pwa/
├── package.json
├── server.mjs                 # 行情聚合、HTTP 静态服务、WebSocket 推送
├── Dockerfile
├── render.yaml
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

## 部署到公网（推荐 Render）

1. 将整个 `market-board-pwa` 文件夹上传到一个 GitHub 仓库。
2. 登录 [Render](https://render.com/)，选择 **New > Blueprint**。
3. 连接该 GitHub 仓库。项目内已有 `render.yaml`，确认创建免费 Web Service。
4. 等待构建结束，得到类似 `https://your-market-board.onrender.com` 的 HTTPS 地址。
5. 打开 `/healthz`，确认返回 `"ok": true`。

Render 免费实例长时间无人访问时可能休眠，首次打开会慢一些；重新访问后会自行启动。若用于每天高频查看，可升级到始终在线的付费实例。

也可以手动创建 Web Service：

```text
Runtime: Node
Build Command: npm ci
Start Command: npm start
Health Check Path: /healthz
```

服务会自动读取平台提供的 `PORT` 环境变量。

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
- 融通金：融通金实时报价页面公开接口，默认读取北京报价，失败时切换上海报价。
- 服务端每约 1.6 秒拉取国际行情，每约 2.8 秒拉取融通金，再通过 WebSocket 持续推送给已打开的页面。
- 页面打开时持续更新；iPhone 完全退出 PWA 后，Safari 不会让网页在后台保持 WebSocket，再次打开时自动恢复连接。
- 融通金公开接口没有提供前一交易日收盘价，因此该行的涨跌幅以上海时间当天首次获取到的回购报价为参考。主价格显示“回购价”，小字同时显示回购/销售。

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

融通金不同城市的回购报价可能略有差异。默认先取北京报价。

## 常用命令

```bash
npm run check   # 检查 JavaScript 语法
npm run dev     # Node watch 模式，开发时自动重启
npm start       # 生产启动
```

## 品牌与图标

页面和图标均使用本项目自带的 SVG/PNG 资产，不依赖外部字体、图库或 CDN，因此加载稳定，也不会出现广告或第三方追踪脚本。

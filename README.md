# StreamX

StreamX 是一个多平台多账号视频发布工具：**云端控制面 + 本地执行 Agent**。

- 官网/控制台：<https://streamx.cc.cd>
- 控制台入口：<https://streamx.cc.cd/console/>
- 默认管理员：`admin` / `admin2026`（首次登录后请尽快修改）

## 架构

| 目录 | 说明 |
| --- | --- |
| `apps/cloud` | Cloudflare Worker（`streamx.cc.cd`）：静态站点/控制台 + D1 `streamx_control` + Durable Object Room + Cron 清理 |
| `apps/web` | 官网、使用指南、下载页、控制台 SPA 静态资源 |
| `apps/agent` | 本地 Agent（Node 20+，零外部依赖）：配对、本地媒体服务、Chrome for Testing 管理、多账号隔离环境、扩展命令队列 |
| `extension` | StreamX 内容同步助手（Chrome MV3）：本地 Agent 协议、环境 bootstrap、平台发布器（含 X） |
| `packages/shared` | 共享常量（品牌、平台、版本、默认端口等） |

关键约束：

- 仅使用 Cloudflare 免费额度（Workers / D1 / Durable Objects / 静态 Assets / Cron），不依赖 $5 套餐与 Queues。
- 媒体默认**纯本地、零 R2**；仅跨设备发布时可选用 R2 临时中转并在完成后自动删除。
- Worker 不代理视频；Agent 只发起出站 HTTPS/WSS，连接本地监听 `127.0.0.1:17892`。
- 绑定账号与发布分离；每个账号使用独立 Chrome user-data-dir 环境。
- 默认并发：每设备 2 个环境、单账号串行、账号间隔 60–180 秒随机抖动（可调有上限）。
- 任务提交结果不确定后绝不自动重发（转为 `UNVERIFIED` / `NEEDS_MANUAL` 人工确认）。

## 本地运行

需要 Node.js 20+。

```powershell
# 启动本地 Agent（默认 http://127.0.0.1:17892）
node apps\agent\src\main.js
# 或双击项目根目录下的 start.bat
```

首次绑定账号或启动环境时，Agent 会自动下载固定版本 Chrome for Testing（`131.0.6778.85`）与扩展。也可通过环境变量覆盖：

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `STREAMX_PORT` | `17892` | 本地监听端口 |
| `STREAMX_DATA_DIR` | `%LOCALAPPDATA%\StreamX` | 数据目录（视频、环境、Chrome、日志） |
| `STREAMX_CLOUD_URL` | `https://streamx.cc.cd` | 云端地址（可用本地 `wrangler dev` 调试） |
| `STREAMX_CHROME_PATH` | 空 | 指定本机 Chrome 可执行文件，跳过下载 |
| `STREAMX_EXTENSION_DIR` | 空 | 指定扩展目录，跳过下载 |

## 扩展构建

```powershell
cd extension
npm install
npm run build   # 产物：extension/build/chrome-mv3-prod
```

## 云端部署

```powershell
cd apps\cloud
npx wrangler deploy
```

- `wrangler.toml` 已绑定 D1 `streamx_control`、自定义域名 `streamx.cc.cd`、Durable Object Room 与每 5 分钟 Cron。
- 首次请求或 Cron 会自动初始化全部数据表并种子化管理员 `admin`。
- 默认未绑定 R2；如需跨设备临时中转，取消 `wrangler.toml` 中 `RELAY` R2 绑定注释并创建 bucket。

## 发布包

- 精简包：`apps/web/public/downloads/streamx-agent.zip`（随站点 `/downloads/streamx-agent.zip` 分发，内置扩展，首次启动下载 Chrome）。
- 完整离线包：内置 Chrome for Testing 131.0.6778.85，体积约 150MB，通过 GitHub Releases 分发（Worker 静态资源单文件上限 25MiB）。
- 扩展包：`apps/web/public/downloads/streamx-extension.zip`。
- 校验值：`apps/web/public/downloads/SHA256SUMS.txt`。

## 文档

- [使用指南（在线）](https://streamx.cc.cd/guide)
- [docs/README.md](docs/README.md)
- [docs/使用说明书.md](docs/使用说明书.md)

## 许可

扩展部分基于上游开源项目改造，许可证与附加条款见 [extension/LICENSE](extension/LICENSE)。

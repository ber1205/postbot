# 09 Phase 0 验证结果

> 验证日期：2026-11-29
> 范围：本地控制面 + 扩展 Agent + YouTube 单平台闭环技术验证
> 结论：**Phase 0 自动化部分通过**；四个平台发布器已实现，真实账号登录与上传仍需人工验证

---

## 1. 环境

| 项 | 值 |
| --- | --- |
| 操作系统 | Windows |
| Node | v24.19.0（原生 TypeScript 类型擦除 + `node:sqlite`） |
| npm | 11.17.0 |
| 基线 | PostBot `1.1.20`（Plasmo 0.90.5 + Vue 3） |
| 控制面 | `http://127.0.0.1:17890` |
| 数据库 | `apps/control/data/postbot.db`（SQLite WAL） |

---

## 2. 本次交付物

```
apps/control/
  package.json
  src/main.ts          # HTTP 入口、静态资源、路由
  src/db.ts            # 表结构、种子数据、批次统计
  src/http.ts          # JSON/CORS/multipart/请求体
  src/api.ts           # Profile/账号/内容/批次/任务 API
  src/agent.ts         # Agent 注册/心跳/claim/状态/日志/证据
  src/media.ts         # /media Range 通道
  public/index.html    # 最小控制台
  public/app.js
  public/style.css

extension/
  src/agent/           # Agent 配置、客户端、执行器、生命周期
  src/media/publisher/platform/en/
    youtube.publisher.ts
    facebook.publisher.ts
    instagram.publisher.ts
    tiktok.publisher.ts
  src/media/meta/en/
    youtube.meta.ts
    facebook.meta.ts
    instagram.meta.ts
    tiktok.meta.ts
  src/media/publisher/selectors/
    youtube.json / facebook.json / instagram.json / tiktok.json
  （其余为 1.1.20 基线改造）

start.bat              # Windows 一键启动（启动控制面并打开控制台）
```

启动：

```powershell
cd apps/control
node src/main.ts
# 浏览器打开 http://127.0.0.1:17890
```

扩展：

```powershell
cd extension
npm install
npm run build
# Chrome -> 扩展 -> 加载已解压的扩展程序 -> extension/build/chrome-mv3-prod
```

默认 Agent 配置（侧边栏「本地 Agent」卡片可修改）：

| Profile | Token |
| --- | --- |
| A | `dev-token-A` |
| B | `dev-token-B` |

---

## 3. 自动化验证结果

通过 Node 脚本对控制面执行端到端接口冒烟（内容 2KB 占位视频）：

| 验证项 | 结果 | 说明 |
| --- | --- | --- |
| Agent 注册 | PASS | `POST /api/agent/register` 返回 `ok` 与待体检账号 |
| 心跳 | PASS | `POST /api/agent/heartbeat` 返回 `checks` |
| 账号上报 | PASS | YouTube 账号状态更新为 `ONLINE` |
| 内容上传 | PASS | multipart 上传、落盘、sha256、标题/描述 |
| 媒体通道 | PASS | `Range: bytes=0-99` 返回 `206` + `Content-Range`，`HEAD` 返回 `Accept-Ranges: bytes` |
| 批次创建 | PASS | 1 内容 × 1 平台 × 1 Profile = 1 任务 |
| 长轮询领取 | PASS | `claim` 返回任务、`videoUrl` 指向本地媒体 |
| 状态/日志上报 | PASS | 日志落库，任务转 `SUCCESS` |
| 批次聚合 | PASS | 批次自动转 `COMPLETED`，`success_jobs=1` |
| 控制台页面 | PASS | 浏览器验证：标题、Profile A/B、Token、内容行、SUCCESS 任务行均正常渲染 |
| 四平台批次 | PASS | 1 内容 × 4 平台 × 1 Profile 生成 4 个任务，`claim` 依次取到 YouTube/Facebook/Instagram/TikTok |
| 自动重试 | PASS | `E_VIDEO_FETCH` 失败后任务转 `PENDING` 并带 `scheduled_at`，退避 60/180/600 秒 |
| 不重试映射 | PASS | `E_SELECTOR` / `E_CAPTCHA` 自动归为 `NEEDS_MANUAL`，不进入重试 |
| 证据类型 | PASS | `DOM_SNAPSHOT` 以 `text/html` 落盘为 `.html` 并可查询 |
| 浏览器启动 | PASS | `POST /api/profiles/A/launch` 成功用独立 `user-data-dir` 拉起浏览器进程；`close` 可结束并置为 OFFLINE |
| 一键启动 | PASS | `start.bat` 可启动控制面并自动打开 `http://127.0.0.1:17890` |

构建验证：

- `npm run build` 成功，产物 `extension/build/chrome-mv3-prod`；
- manifest 已包含 `alarms` 权限；
- 构建产物中未检出 `postbot.exmay.com` / `postar.exmay.com` / `cdn.exmay.com` 等云端域名引用。

---

## 4. 扩展改造结果

| 改造项 | 结果 |
| --- | --- |
| 移除启动时云端登录/平台清单/客户端上报 | 已完成（`src/api/index.ts`） |
| `checkLogin` 去云端化 | 已完成，恒返回 `isLogin: true` |
| 侧边栏云链接 | 已替换为本地控制台 `http://127.0.0.1:17890` |
| 侧边栏用户信息 | 已替换为「本地 Agent」配置卡（地址/Profile/Token/启用） |
| 侧边栏任务列表 | 已改为读取本地 `/api/jobs?profile_id=` |
| 素材库同步入口 | 已从侧边栏移除 |
| Agent | 已新增：注册、心跳、claim、执行、状态/日志/证据、账号体检 |
| YouTube | 已实现 publisher、登录检测、选择器配置 |
| Facebook | 已实现 publisher（首页视频弹窗）、登录检测、选择器配置 |
| Instagram | 已实现 publisher（新建 → 裁剪 → 编辑 → 分享）、登录检测、选择器配置 |
| TikTok | 已实现 publisher（Studio 上传 → 文案 → 发布/草稿）、登录检测、选择器配置 |
| 失败兜底 | 选择器/验证码失败转 `NEEDS_MANUAL`，截图 + DOM 快照留证 |
| 自动重试 | 网络/超时类失败按 60/180/600 秒退避重试，最多 `max_attempts` 次 |

---

## 5. Phase 0 关键结论

1. `node:sqlite` + 原生 TypeScript 足以支撑本地控制面，无需外部依赖。
2. 本地 `/media` 的 Range 通道可被普通 HTTP 客户端正确分段读取，满足“publisher 自己拉取视频构造 File”的前提。
3. Agent 协议闭环成立：注册 → 心跳/体检 → claim → 执行 → 状态/日志/证据 → 批次聚合。
4. 账号未登录时，claim 会阻塞等待而不消耗任务；体检转为 `ONLINE` 后任务可继续执行，避免误把整批任务打成失败。
5. 扩展仍可正常用 Plasmo 构建，原有国内平台内容提取/发布代码未破坏。

---

## 6. 仍需人工验证（Phase 0 未覆盖）

| 项 | 说明 |
| --- | --- |
| 加载扩展 | Chrome 加载 `build/chrome-mv3-prod`，确认 Service Worker 无报错 |
| 四平台登录态 | 在 Profile A 浏览器中分别登录 YouTube/Facebook/Instagram/TikTok，点「体检」确认 `ONLINE` |
| 真实视频上传 | 每个平台用真实 mp4 走完整 publisher，确认文件注入、文案、草稿/发布 |
| 混合内容 / CORS | 验证各平台 HTTPS 页面内 fetch `http://127.0.0.1` 是否被拦截 |
| 大文件内存 | 当前控制面 multipart 仍为内存缓冲，256MB 上限；需验证真实视频内存占用 |
| 选择器有效性 | 四个平台 DOM 均可能变化，需按实际页面修正对应 `selectors/*.json` |
| Page/频道选择 | Facebook 发布身份取决于当前主页，需确认切换主页后的发布结果 |
| 存草稿/发布结果 | 验证各平台草稿与 `autoPublish` 自动发布两条路径 |
| 多 Profile 并行 | 当前默认每 Profile 并发 1，尚未做双浏览器压测 |
| 扩展安装 | 用 `start.bat` 拉起的独立浏览器 Profile 需首次手动加载扩展 |

> 建议人工验证时打开 `chrome://extensions` 的 Service Worker 控制台，观察 `[agent]` 日志。

---

## 7. 已知限制与 Phase 0 决策

| 项 | 现状 | 后续 |
| --- | --- | --- |
| 视频上传内存 | 控制面整包缓冲，上限 256MB | 改为流式落盘 |
| 失败重试 | 已实现 60/180/600 秒退避，最多 3 次 | 可按平台细分重试策略 |
| 控制面鉴权 | UI 接口本机无鉴权 | 增加本地 session token |
| Profile 启动 | 已支持自动检测 Chrome/Edge 并用独立 user-data-dir 启动 | 支持自定义浏览器路径与多开检测 |
| 自动发布 | 已支持 `autoPublish`，默认存草稿 | 按平台补充发布结果强校验 |
| 其他平台 | 四个平台均已实现 publisher/meta | 依据实际 DOM 热修选择器 |
| 证据 | 失败时截图 + DOM 快照；无控制台日志 | 增加 console 捕获 |
| 首次安装 | 新 Profile 需手动加载一次扩展 | 增加安装引导或策略下发 |

---

## 8. 账号体检修复验证（2026-11-30）

### 8.1 修复内容

| 问题 | 修复 |
| --- | --- |
| 点击体检直接清空为 `UNKNOWN` | 改为创建 `account_check` 任务，账号进入 `CHECKING` |
| 检测依赖心跳批量下发 | 新增 `/api/agent/checks/claim` 独立领取与结果回报 |
| 异常被映射为 `OFFLINE` | 新增 `CHECK_FAILED`，失败不再覆盖上次 `ONLINE`，保留 `last_online_at` |
| 检测器误判 | 四个平台改为登录表单/应用壳确定性判断，无法确认返回 `INCONCLUSIVE` |
| 检测标签页打断登录 | `NEEDS_LOGIN` 时保留标签页，便于用户直接登录 |
| 多浏览器共用 Profile | 增加 `instanceId` 租约，重复实例注册返回 `409 E_AGENT_DUPLICATE` |
| 控制台看不到 Agent 状态 | Profile 列表返回 `agent_online/instance/last_seen/version`，界面展示 |
| 强杀浏览器可能丢会话 | 关闭改为先优雅结束，5 秒后才强制结束 |
| 换解压目录丢登录态 | 数据目录默认迁移到 `%LOCALAPPDATA%\PostBot-Local\data`，支持 `POSTBOT_DATA_DIR` 覆盖 |

### 8.2 自动化验证

- 重复实例注册被拒绝（409）
- 点击检测后状态为 `CHECKING`，重复点击复用同一检测任务
- Agent 显式领取检测，`attempt` 递增
- `INCONCLUSIVE` 自动 15 秒后重试，最多 2 次
- `NEEDS_LOGIN`、`ONLINE` 正常落库；`ONLINE` 写入 `last_online_at`
- 最终 `CHECK_FAILED` 保留上次 `last_online_at`
- 检测证据（DOM 快照）落盘为 `.html`
- 四平台发布任务与失败重试回归通过

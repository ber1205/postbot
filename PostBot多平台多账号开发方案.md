# PostBot 3×4×2 多平台多账号开发方案

> 目标场景：一次批量任务，把 **3 条短视频** 发布到 **4 个平台（TikTok / YouTube / Facebook / Instagram）**，每个平台 **2 个账号**，共 **24 次发布**。
>
> 结论：**技术可行，但不能用“单个浏览器 + 单个扩展 + 账号切换”实现。**
> 推荐形态是：**本地调度器（控制面）+ 2 套隔离浏览器 Profile（执行面）+ 扩展发布器**。
> 仍然不申请平台 API，但平台风控、账号关联和维护成本必须提前接受。

---

## 一、目标、边界与术语

### 1.1 目标

| 项目 | 要求 |
| --- | --- |
| 内容 | 3 条短视频（本地文件）+ 标题/描述/封面 |
| 平台 | TikTok、YouTube、Facebook、Instagram |
| 账号 | 每个平台 2 个账号，共 8 个账号 |
| 发布量 | 3 × 4 × 2 = **24 个发布任务** |
| 运行方式 | 本地、免官网登录、不申请平台 API |
| 操作方式 | 用户点一次“开始批量”，系统排队执行 |
| 结果 | 每个任务有成功/失败状态、截图、日志，可重试 |

### 1.2 非目标

- 不做云端账号托管、云端任务调度；
- 不保存平台密码，不自动登录；
- 不做“无限账号”的号池营销系统；
- 不保证平台 100% 不触发验证码或封号；
- 不在第一版做代理/IP 隔离和指纹伪装（可作为 P2）。

### 1.3 术语

| 术语 | 含义 |
| --- | --- |
| Profile | 一套独立的浏览器用户数据目录，拥有独立 Cookie/登录态 |
| 账号组 | 一组账号，对应一个 Profile；本方案为 A、B 两组 |
| 平台账号 | 某个平台在某个 Profile 里的登录账号或发布目标（Page/频道） |
| 任务 | 一条视频 × 一个平台 × 一个账号 |
| 控制面 | 本地服务：账号、内容、任务队列、日志、UI |
| 执行面 | 浏览器 Profile + 扩展；实际打开发布页并执行自动化 |

---

## 二、可行性深度分析

### 2.1 任务拆解

```
视频 V1、V2、V3
  × 平台 TikTok、YouTube、Facebook、Instagram
  × 账号组 A、B
  = 24 个发布任务
```

每个账号组内：

```
Profile A：TikTok-A、YouTube-A、Facebook-A、Instagram-A
Profile B：TikTok-B、YouTube-B、Facebook-B、Instagram-B
```

每个账号承担 3 条视频，即：

```
TikTok-A：V1、V2、V3
YouTube-A：V1、V2、V3
...
```

### 2.2 为什么必须是 2 套 Profile

一个 Chrome Profile 对同一个站点通常只有一份登录态：

- 扩展的 `chrome.cookies` 只能读当前 Profile；
- 扩展不能跨 Profile 操作另一个账号的 Cookie；
- 开多个标签页不等于多账号，它们共享 Cookie；
- `meta` 登录检测只能返回当前账号。

因此：

| 方案 | 3×4×2 可行性 | 说明 |
| --- | --- | --- |
| 单 Profile + 单扩展 | 不可行 | TikTok/Facebook/Instagram 无法稳定同时挂 2 个账号 |
| 单 Profile + 平台内账号切换 | 部分可行 | IG 可切 5 个、YT 可切频道、FB 可切 Page，但 TikTok 很脆弱，四平台逻辑不统一 |
| **2 套 Profile + 扩展** | **可行** | 每个 Profile 一套 Cookie，账号天然隔离 |
| 2 套 Profile + 本地调度器 | **推荐** | 支持队列、重试、日志、人工接管 |

**结论：2 个账号/平台，最稳的模型就是 2 个 Profile，每个 Profile 内每个平台 1 个账号。**

### 2.3 四个平台的多账号差异

| 平台 | 同一登录态下的多账号能力 | 本方案处理 |
| --- | --- | --- |
| TikTok | Web 端通常一个会话一个账号，切换需退出/登录 | 一个 Profile 一个 TikTok 账号 |
| YouTube | 一个 Google 账号下可有多个 Brand Account/频道，可切换 | 一个 Profile 一个频道；切换作为备选 |
| Facebook | 一个个人号可管理多个 Page；多个人号需切 Profile | 优先发布到 Page；多个人号用独立 Profile |
| Instagram | Web 端支持最多 5 个账号切换 | 一个 Profile 一个账号；切换作为备选 |

> 关键：不要试图用“平台内账号切换”统一解决四个平台。TikTok 会把这个方案拖垮。统一用 Profile 隔离，逻辑最简单。

### 2.4 24 个任务是否要同时执行

不建议同时开 24 个上传页：

- 浏览器资源占用高；
- 平台风控更容易触发；
- 上传带宽被 24 个视频同时抢占；
- 失败后难以定位。

推荐：

- **每个 Profile 同时只跑 1 个任务**；
- 两个 Profile 可以并行，也可以串行；
- 默认串行（更安全），高级设置允许“2 个 Profile 并行”；
- 同一账号两次发布之间加入随机延迟。

“一次批量”指的是**一次提交任务队列**，不是 24 个同时上传。

### 2.5 三条技术路线对比

| 路线 | 多账号 | 视频文件 | 复用现有代码 | 风控 | 结论 |
| --- | --- | --- | --- | --- | --- |
| A. 2 Profile + 扩展 + 本地调度 | 好 | 需要本地 HTTP 通道 | 高（复用发布器模式） | 较低（真实浏览器） | **推荐 v1** |
| B. Playwright/Electron 桌面端 | 很好 | `setInputFiles` 直接传 | 低（发布器需重写） | 较高（自动化特征明显） | 备选/规模化 |
| C. 官方 API | 很好 | 直接上传字节 | 无 | 合规但需审核 | 长期稳定方案 |

**推荐：A 作为第一版；把执行面抽象成 Agent 接口，后续可替换为 B 或 C。**

---

## 三、总体架构

### 3.1 架构图

```
┌────────────────────────────────────────────────────────────┐
│                    本地控制面（127.0.0.1）                  │
│  Web UI  |  账号管理  |  内容库  |  任务队列  |  SQLite     │
│  视频文件服务（Range + CORS）  |  Agent API  |  日志/截图   │
└───────────────┬──────────────────────────────┬─────────────┘
                │ HTTP/JSON（仅本机）           │
      ┌─────────▼─────────┐          ┌─────────▼─────────┐
      │ 浏览器 Profile A   │          │ 浏览器 Profile B   │
      │ 扩展实例 A         │          │ 扩展实例 B         │
      │ TikTok-A/YT-A/...  │          │ TikTok-B/YT-B/...  │
      └─────────┬─────────┘          └─────────┬─────────┘
                │ chrome.scripting.executeScript │
      ┌─────────▼─────────┐          ┌─────────▼─────────┐
      │ 平台发布页标签      │          │ 平台发布页标签      │
      │ 自动填表/上传/提交  │          │ 自动填表/上传/提交  │
      └───────────────────┘          └───────────────────┘
```

### 3.2 控制面与执行面

**控制面（本地 Node 服务 + Web UI）**

- 账号组/Profile 管理；
- 内容库（3 条视频、标题、描述、封面）；
- 任务生成：3 × 4 × 2 = 24；
- 任务队列、调度、重试、限速；
- 视频文件存储与 HTTP 服务；
- 接收 Agent 的状态回传；
- 日志、截图、人工接管。

**执行面（2 个浏览器 Profile + 扩展）**

- 每个 Profile 加载同一份扩展，但使用不同的 `profileId`；
- 扩展后台轮询本机控制面，领取任务；
- 打开对应平台发布页；
- 注入 publisher；
- 上报开始/成功/失败/需人工；
- 不保存账号密码。

### 3.3 为什么不用 Native Messaging

Native Messaging 需要在 Windows 注册表写 Host 清单，和“绿色、不写注册表”冲突。

改用：

```
扩展 <-> http://127.0.0.1:<port> <-> 本地控制面
```

- 扩展 `host_permissions` 已允许 `http://127.0.0.1/*`；
- 本地服务只绑定 127.0.0.1，不监听公网；
- 每个 Profile 使用独立 `profileId` + 随机 token；
- 不需要安装任何系统组件。

### 3.4 与 PostBot 1.1.20 的复用关系

| 现有能力 | 复用方式 |
| --- | --- |
| 平台定义 `src/media/platform/index.ts` | 保留模式，新增国际平台模块 |
| 登录态解析 `src/media/meta/*` | 保留模式，新增 4 个 meta |
| 发布器注入 `src/tabs/index.ts` + `chrome.scripting.executeScript` | 保留，新增 4 个 publisher |
| 内容提取/编辑器 | 单账号手动模式保留；批量模式用本地 Web UI |
| 侧边栏/popup | 保留为手动单发入口 |
| 云端登录/任务/素材库 | 全部移除，不参与批量链路 |

> 重要：现有 `createTabsForPlatforms` 是“一次内容 -> 多平台”，没有账号、队列、结果回传。批量模式要新增 `agent` 执行器，不能直接复用这个函数。

---

## 四、账号与 Profile 模型

### 4.1 Profile 规划

| Profile | 目录 | 平台账号 |
| --- | --- | --- |
| A | `data/profiles/A` | TikTok-A、YouTube-A、Facebook-A、Instagram-A |
| B | `data/profiles/B` | TikTok-B、YouTube-B、Facebook-B、Instagram-B |

- 每个 Profile 独立 `--user-data-dir`；
- 首次使用由用户手动登录 4 个平台；
- 登录完成后执行“账号体检”，记录账号名、头像、可用状态；
- 不在数据库中保存密码、Cookie 明文。

### 4.2 平台账号与发布目标

同一个平台账号可能对应多个发布目标：

| 平台 | 账号 | 发布目标 |
| --- | --- | --- |
| TikTok | 登录账号 | 该账号本身 |
| YouTube | Google 账号 | 频道（Channel） |
| Facebook | 个人账号 | Page（推荐）或个人主页 |
| Instagram | 登录账号 | 该账号本身（推荐 Professional） |

数据模型：

```
profile(id, name, browser_path, status, last_check_at)
platform_account(id, profile_id, platform, display_name, target_type, target_id, target_name, status)
```

- Facebook 的 `target_type` = `page` / `profile`；
- YouTube 的 `target_type` = `channel`；
- 其他平台 `target_type` = `account`。

### 4.3 扩展如何识别自己属于哪个 Profile

三种做法，推荐第 1 种：

1. **扩展设置页手动选择 Profile A/B**，写入 `chrome.storage.local`；
2. 启动器为每个 Profile 准备不同的扩展配置（维护麻烦）；
3. 控制面根据浏览器实例指纹分配（不稳定）。

```ts
// chrome.storage.local
{ "agentProfileId": "A", "agentToken": "随机串" }
```

扩展后台轮询时带上 `profileId` 和 `token`。

### 4.4 账号体检

每个账号发布前做一次轻量检查：

- 打开平台首页/创作者中心；
- 解析当前登录账号；
- 校验目标 Page/频道是否存在；
- 未登录或目标不符 -> 任务标记 `NEEDS_LOGIN`，暂停该账号队列；
- 控制面提示用户打开对应 Profile 手动登录。

---

## 五、内容与任务模型

### 5.1 内容

```
content(
  id,
  video_path,
  video_size,
  duration,
  title,
  description,
  cover_path,
  created_at
)
```

平台差异字段：

```
content_override(content_id, platform, title, description, cover_path, extra_json)
```

例如：

- TikTok 标题较短、需要话题标签；
- YouTube 标题/描述/可见性；
- Instagram 需要 caption 和封面比例；
- Facebook 需要 Page 与正文。

### 5.2 任务

```
job(
  id,
  content_id,
  platform,
  profile_id,
  platform_account_id,
  status,
  attempts,
  scheduled_at,
  started_at,
  finished_at,
  result_url,
  error_code,
  error_message,
  screenshot_path,
  idempotency_key
)
```

生成逻辑：

```
for video in [V1, V2, V3]:
  for platform in [tiktok, youtube, facebook, instagram]:
    for profile in [A, B]:
      create job
```

### 5.3 状态机

```
PENDING
  -> ASSIGNED
  -> OPENING
  -> UPLOADING
  -> FILLING
  -> SUBMITTING
  -> VERIFYING
  -> SUCCESS

任意阶段 -> FAILED（可重试）
任意阶段 -> NEEDS_MANUAL（验证码/2FA/选择器失效）
任意阶段 -> NEEDS_LOGIN（账号掉线）
```

规则：

- `FAILED` 最多重试 2 次；
- `NEEDS_MANUAL` 不自动重试，等待人工处理；
- `NEEDS_LOGIN` 暂停该账号后续任务；
- 同一账号同一时间只允许 1 个 `OPENING~VERIFYING` 任务；
- 成功后写入 `result_url` 和截图。

### 5.4 调度策略

默认：

- 每个 Profile 串行；
- Profile A/B 默认串行，高级设置可并行；
- 同一账号两次发布之间 60–180 秒随机延迟；
- 每个账号每日发布上限可配置（例如 10 条）；
- 连续失败 2 次 -> 暂停该账号。

任务顺序建议：

```
Profile A:
  YouTube × 3 -> Facebook × 3 -> Instagram × 3 -> TikTok × 3
Profile B:
  同上
```

先做稳定性高的平台，TikTok 最后，避免一开始就触发风控。

### 5.5 幂等与去重

- `idempotency_key = hash(content_id + platform + profile_id + video_hash)`；
- 已成功的任务不允许重复创建；
- 重试复用同一 job，不新建；
- 发布前检查账号最近是否已发过同一视频（本地记录）。

### 5.6 失败与人工接管

- 失败时保存截图、当前 URL、控制台日志；
- 控制面提供“打开现场”按钮：打开对应 Profile 的标签页；
- 人工处理完成后可标记“已人工完成”或“重试”；
- 验证码/2FA 一律转人工，不做绕过。

---

## 六、视频文件通道

### 6.1 问题

扩展页面拿到的 `File` 不能直接传给另一个标签页；`blob:` URL 跨标签页/跨扩展页面不可用。现有 PostBot 视频发布器依赖 `videoData.objectUrl`，本地批量模式不能直接用。

### 6.2 方案对比

| 方案 | 大视频 | 实现复杂度 | 结论 |
| --- | --- | --- | --- |
| 本地 HTTP 服务 + 页面 fetch | 好 | 中 | **推荐** |
| 分片 base64 消息 | 差 | 中 | 仅小文件 |
| `chrome.debugger` + `DOM.setFileInputFiles` | 好 | 高（需文件绝对路径） | 备选 |
| Playwright `setInputFiles` | 很好 | 低（但换执行面） | 备选 |

### 6.3 推荐：本地 HTTP + Range

控制面提供：

```
GET /media/<content_id>
  Accept-Ranges: bytes
  Access-Control-Allow-Origin: <平台域名>
  Content-Type: video/mp4
```

publisher 中：

```ts
const res = await fetch(`http://127.0.0.1:17890/media/${contentId}`);
const blob = await res.blob();
const file = new File([blob], `${title}.mp4`, { type: 'video/mp4' });
const dt = new DataTransfer();
dt.items.add(file);
input.files = dt.files;
input.dispatchEvent(new Event('change', { bubbles: true }));
```

需要验证：

- HTTPS 平台页 fetch `http://127.0.0.1` 是否被混合内容拦截（loopback 通常视为可信）；
- CORS 预检是否通过；
- 大文件内存占用。

### 6.4 大小限制与降级

- 第一版限制单视频 ≤ 500MB；
- 超过限制提示改用 Playwright 执行器或手动上传；
- 上传中显示进度，失败可重试；
- 不在 `chrome.storage` 存视频，视频只存在本地磁盘。

### 6.5 Playwright 备选

如果本地 HTTP 方案在某个平台被拦，执行面可增加 `PlaywrightAgent`：

```
page.setInputFiles('input[type=file]', videoPath)
```

不需要 HTTP 服务，视频路径直接可用。控制面通过 Agent 接口切换执行器。

---

## 七、四个平台 Publisher 设计

### 7.1 通用流程

每个 publisher 统一实现：

```
1. 等待发布页就绪
2. 校验当前账号/目标（Page/频道）
3. 上传视频（file input）
4. 等待上传/转码
5. 填标题、描述、话题、封面
6. 设置可见性/受众（平台支持时）
7. 提交（默认存草稿，确认后发布）
8. 校验成功提示/跳转 URL
9. 上报结果
```

### 7.2 YouTube

| 项目 | 内容 |
| --- | --- |
| 发布页 | `https://studio.youtube.com` |
| 目标 | 频道（Brand Account） |
| 账号检测 | 读取 Studio 当前频道名/头像 |
| 视频上传 | `input[type=file]` |
| 字段 | 标题、描述、缩略图、可见性、受众 |
| 结果校验 | 上传完成提示、视频 URL、处理状态 |
| 风险 | 频道切换、处理时间较长、Studio DOM 改版 |

### 7.3 TikTok

| 项目 | 内容 |
| --- | --- |
| 发布页 | `https://www.tiktok.com/tiktokstudio/upload` |
| 目标 | 当前登录账号 |
| 账号检测 | 读取 Studio 头像/用户名 |
| 视频上传 | `input[type=file]` |
| 字段 | 标题/描述、话题、封面、可见性 |
| 结果校验 | 上传成功提示、内容管理页 |
| 风险 | 风控最强、验证码、地区限制、页面结构频繁变化 |

### 7.4 Facebook

| 项目 | 内容 |
| --- | --- |
| 发布页 | Page 的发布入口或 Meta Business Suite |
| 目标 | Page（推荐）；个人主页风险更高 |
| 账号检测 | 当前个人账号 + 可管理 Page 列表 |
| 视频上传 | `input[type=file]` |
| 字段 | 正文、标题、缩略图、受众 |
| 结果校验 | 发布成功提示、Page 内容列表 |
| 风险 | DOM 混淆严重、Page 选择、个人号限制 |

### 7.5 Instagram

| 项目 | 内容 |
| --- | --- |
| 发布页 | `https://www.instagram.com/` 创建入口 |
| 目标 | 当前登录账号（建议 Professional） |
| 账号检测 | 读取当前用户名/头像 |
| 视频上传 | `input[type=file]` |
| 字段 | caption、封面、Reel/Feed 类型 |
| 结果校验 | 发布成功提示、个人主页 |
| 风险 | Web 风控最强、比例/时长限制、验证频繁 |

### 7.6 选择器配置化

不要把选择器硬编码在代码里。每个平台一份配置：

```json
{
  "platform": "youtube",
  "version": 1,
  "selectors": {
    "fileInput": "input[type=file]",
    "title": "input#textbox",
    "description": "div#textbox",
    "nextButton": "button:has-text('Next')",
    "visibility": "text=Public"
  },
  "texts": {
    "submit": ["Publish", "发布"],
    "success": ["Video published", "已发布"]
  }
}
```

- 配置可热更新，不必重新构建扩展；
- 选择器失败时保存页面截图和 DOM 片段，便于修复；
- 优先使用 `aria-label`、`name`、`role`、文本，而不是混淆 class。

### 7.7 结果校验

不能只看“点击成功”。至少满足一项：

- 出现成功 toast；
- 跳转到内容管理页；
- 内容列表出现新条目；
- URL 包含视频/帖子 ID。

否则标记 `UNVERIFIED`，转人工确认。

### 7.8 平台差异提示

- 同一套“视频 + 标题 + 描述 + 封面”可以覆盖四个平台；
- 但标题长度、话题格式、封面比例、可见性选项不同，必须在 `content_override` 中按平台配置；
- 不要把文章形态作为四平台通用内容。

---

## 八、控制面与 UI

### 8.1 本地 API 草案

```
GET  /api/health
GET  /api/profiles
POST /api/profiles/:id/open
GET  /api/accounts
POST /api/accounts/check

POST /api/contents            # 上传视频/封面/标题/描述
GET  /api/contents
POST /api/batches             # { contentIds, platforms, profileIds } -> 生成任务
GET  /api/jobs
POST /api/jobs/:id/retry
POST /api/jobs/:id/manual-done

# Agent（扩展调用）
POST /api/agent/next          # { profileId, token } -> 下一个任务或空
POST /api/agent/:jobId/status # { status, error, resultUrl, screenshot }
POST /api/agent/:jobId/log
GET  /media/:contentId        # 视频流
```

### 8.2 数据表

```sql
profile(id, name, user_data_dir, status, last_check_at)
platform_account(id, profile_id, platform, display_name, target_type, target_id, target_name, status)
content(id, video_path, video_size, duration, title, description, cover_path, created_at)
content_override(id, content_id, platform, title, description, cover_path, extra_json)
job(id, content_id, platform, profile_id, platform_account_id, status, attempts,
    scheduled_at, started_at, finished_at, result_url, error_code, error_message,
    screenshot_path, idempotency_key)
job_log(id, job_id, level, message, created_at)
```

### 8.3 页面

| 页面 | 功能 |
| --- | --- |
| 账号管理 | Profile A/B 状态、打开登录、账号体检 |
| 内容库 | 上传 3 条视频、标题/描述/封面、平台差异化字段 |
| 批量发布 | 勾选视频 × 平台 × Profile，预览 24 个任务 |
| 任务看板 | 状态、进度、截图、日志、重试、人工接管 |
| 设置 | 延迟、并发、每日上限、视频大小限制、Profile 路径 |

### 8.4 安全

- 服务只绑定 `127.0.0.1`；
- 每个 Profile 一个随机 token；
- CORS 只允许扩展 origin 和目标平台 origin；
- 不提供公网访问；
- 日志中不记录 Cookie/密码；
- 视频目录不允许目录遍历。

---

## 九、基于 PostBot 1.1.20 的改造清单

### 9.1 保留

- `src/media/platform/index.ts` 的平台表模式；
- `src/media/meta/*` 的登录态解析模式；
- `src/media/publisher/**` 的“页面内自动填表”模式；
- `chrome.scripting.executeScript` 注入方式；
- 本地编辑器（单账号手动发布）。

### 9.2 删除/替换

| 文件 | 处理 |
| --- | --- |
| `src/api/index.ts` | 删除云端初始化（登录、平台清单、客户端上报） |
| `src/background/message.background.ts` | `checkLogin` 恒 true；新增 Agent 轮询与任务执行 |
| `src/contents/components/PostbotModal.tsx` | 未登录跳官网逻辑删除，改本地入口 |
| `src/components/sidepanel/*` | 云端用户/任务列表改为本地或仅保留手动单发 |
| `src/popup/index.vue` | 改为打开本地编辑器/控制面 |
| `src/utils/media.ts` | 移除云端素材库与 `*.exmay.com` 来源限制 |
| `src/contents/messageEventListener.ts` | 不再接受外部网页消息；批量模式走 Agent API |

### 9.3 新增

```
src/agent/
  index.ts              # 后台轮询、任务执行、状态上报
  executor.ts           # 打开标签页、注入 publisher、超时控制
  heartbeat.ts          # 账号体检
  config.ts             # profileId/token/控制面地址

src/media/platform/en.ts        # TikTok/YouTube/Facebook/Instagram 平台定义
src/media/meta/en/*.ts          # 四个平台的登录态检测
src/media/publisher/platform/en/
  tiktok.publisher.ts
  youtube.publisher.ts
  facebook.publisher.ts
  instagram.publisher.ts

src/media/publisher/selectors/
  tiktok.json
  youtube.json
  facebook.json
  instagram.json
```

### 9.4 目录结构建议

```
postbot-local/
├─ app/                     # 控制面（Node + Web UI）
│  ├─ server/
│  ├─ web/
│  └─ data/
│     ├─ app.db
│     ├─ videos/
│     ├─ screenshots/
│     └─ profiles/
│        ├─ A/
│        └─ B/
├─ extension/               # 构建后的扩展
├─ browser/                 # 便携 Chromium
├─ start.bat
└─ README.md
```

---

## 十、绿色打包与启动

### 10.1 目录

```
PostBot-Local/
├─ app/                 # 本地控制面（可打包为单个 node exe）
├─ extension/           # build/chrome-mv3-prod
├─ browser/             # 便携 Chromium / Chrome for Testing
├─ data/
│  ├─ profiles/A
│  ├─ profiles/B
│  ├─ videos
│  └─ screenshots
├─ start.bat / start.exe
└─ LICENSE
```

### 10.2 启动流程

1. 启动本地控制面（127.0.0.1:17890）；
2. 启动浏览器 Profile A（加载扩展 A）；
3. 启动浏览器 Profile B（加载扩展 B）；
4. 用户首次手动登录 8 个账号；
5. 打开控制面 Web UI，上传视频，创建批次；
6. 扩展轮询任务并执行。

### 10.3 浏览器限制

- Chrome 137 起官方版移除 `--load-extension`，建议内置便携 Chromium / Chrome for Testing；
- 两个 Profile 必须使用不同 `--user-data-dir`；
- 扩展目录只读，数据写入 `data/`；
- 删除整个目录即卸载（浏览器 Profile 也在目录内）。

### 10.4 升级与数据

- 升级扩展：替换 `extension/`，保留 `data/`；
- 升级控制面：替换 `app/`，数据库做迁移；
- 视频与截图按批次归档，避免无限增长。

---

## 十一、实施阶段

### Phase 0：技术验证（必须先做）

目标：验证最危险的 4 个假设。

1. 两个 Profile 同时加载扩展，互不干扰；
2. 扩展后台能通过 `http://127.0.0.1` 领取任务；
3. 平台页能 fetch 本地视频并构造 `File` 设置到 `input[type=file]`；
4. 至少一个平台（建议 YouTube）能完成“上传视频 -> 填标题 -> 存草稿 -> 校验成功”。

任何一项失败，立即切换备选方案（Playwright 执行器或 `chrome.debugger`）。

### Phase 1：单平台闭环

- 控制面骨架（账号、内容、任务、日志）；
- 2 个 Profile；
- YouTube publisher；
- 3 条视频 × 2 个账号 = 6 个任务；
- 验收：6 个任务全部有状态、截图、结果 URL。

### Phase 2：四平台 3×4×2

- 增加 TikTok、Facebook、Instagram publisher；
- 24 个任务全量跑通；
- 失败重试、人工接管、账号体检；
- 验收：24 个任务可完成，失败可定位。

### Phase 3：稳定性与绿色打包

- 选择器配置化、热更新；
- 限速、每日上限、连续失败熔断；
- 便携 Chromium + 启动器 + 数据目录；
- 验收：换一台电脑，解压即用。

### Phase 4：扩展能力

- Playwright 执行器（大视频/更稳的多账号）；
- 代理/IP 隔离；
- 官方 API 混合（YouTube/Facebook Page/Instagram Business）；
- 更多平台。

---

## 十二、验收标准

### 12.1 功能验收

- [ ] 2 个 Profile 可同时登录 8 个账号；
- [ ] 一次创建 24 个任务，队列可见；
- [ ] 每个任务有 `PENDING/ASSIGNED/.../SUCCESS/FAILED` 状态；
- [ ] 每个成功任务有结果 URL 或截图；
- [ ] 失败任务可重试，人工接管可恢复；
- [ ] 重启控制面和浏览器后，未完成任务可继续；
- [ ] 不会重复发布同一视频到同一账号。

### 12.2 离线验收

- [ ] 全程不请求 `*.exmay.com`；
- [ ] 不依赖任何云端账号；
- [ ] 断网时控制面可用（平台发布除外）。

### 12.3 安全验收

- [ ] 不保存平台密码；
- [ ] 本地服务只监听 127.0.0.1；
- [ ] 日志不包含 Cookie/Token；
- [ ] 视频目录不可目录遍历。

### 12.4 绿色验收

- [ ] 解压到任意目录可运行；
- [ ] 不写注册表；
- [ ] 删除目录即卸载；
- [ ] 数据、Profile、视频都在目录内。

---

## 十三、风险与合规

| 风险 | 等级 | 说明 | 对策 |
| --- | --- | --- | --- |
| 平台条款 | 高 | 自动化发布、多账号分发通常违反平台条款 | 仅用于自有账号；不对外承诺；阅读并遵守平台条款 |
| 账号关联封禁 | 高 | 同一 IP/设备/指纹易被关联 | 第一版不解决；P2 增加独立代理/指纹隔离 |
| 验证码/2FA | 高 | TikTok/IG/FB 风控强 | 转人工接管，不绕过 |
| 页面改版 | 高 | 选择器失效 | 配置化 + 截图 + 快速热修 |
| 视频通道失败 | 高 | 混合内容/CORS/内存 | Phase 0 验证；备选 Playwright/调试器 |
| 大视频 | 中 | 内存和上传时间 | 限制 500MB；备选 Playwright |
| 资源占用 | 中 | 2 个 Chromium + 24 任务 | 串行/限并发；任务间隔 |
| 重复发布 | 中 | 重试导致重复 | 幂等键 + 发布前检查 |
| 法律/商标 | 中 | 再分发与品牌 | 保留 Apache 2.0 声明；不使用官方名义 |
| 维护成本 | 高 | 四平台持续变化 | 选择器配置、日志、版本化 |

**必须明确：本方案是“自有账号的效率工具”，不是“可对外售卖的号池系统”。多账号自动化分发的封号与合规风险由使用者承担。**

---

## 十四、工作量与资源评估

不使用时间估算，按复杂度分级：

| 模块 | 复杂度 | 说明 |
| --- | --- | --- |
| 控制面骨架 | M | Node + SQLite + Web UI + 任务队列 |
| 2 Profile 启动与扩展联动 | M | 启动器、profileId、token、轮询 |
| 视频本地 HTTP 通道 | M | Range、CORS、内存、失败降级 |
| YouTube publisher | M | 上传、频道、标题/描述、可见性 |
| TikTok publisher | L | 风控、验证码、页面变化 |
| Facebook publisher | L | DOM 混淆、Page 选择 |
| Instagram publisher | L | 风控、比例、验证 |
| 任务调度/重试/人工接管 | M | 状态机、日志、截图 |
| 绿色打包 | S/M | 便携 Chromium、启动器、目录 |
| 选择器配置化 | S | JSON + 热更新 |
| Playwright 备选执行器 | L | 新执行面，发布器重写 |

**总体复杂度：L。核心难点不是写页面自动化，而是多账号隔离、视频通道和长期维护。**

---

## 十五、最终建议

1. **3 条 × 4 平台 × 2 账号 = 24 个任务，技术可行**；
2. **不要用单扩展 + 账号切换**，统一用 **2 个隔离 Profile**；
3. **先做 Phase 0 技术验证**，尤其是“本地视频 -> 平台页 File”这一环；
4. **第一版只承诺“批量排队执行”**，不要承诺 24 个同时上传；
5. **TikTok 最后做**，它是四个平台里风控最高、最容易失败的；
6. **不要把这个能力包装成“号池”对外售卖**；如果要做大，走 Playwright 桌面端或官方 API；
7. **保留 PostBot 1.1.20 的 Apache 2.0 声明**，不要使用官方名义和 Logo 误导用户。

**一句话：能做，但要把它当成一个“本地批量发布工作台”来开发，而不是给现有扩展加一个循环。**

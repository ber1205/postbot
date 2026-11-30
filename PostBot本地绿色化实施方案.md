# PostBot 本地绿色化改造：可行性与实施方案

> 结论先行：**可行，推荐“纯本地 MV3 浏览器扩展 + 内置本地编辑器”方案**。核心发布能力（平台登录态复用、DOM 自动填充、发布器）全部在本地代码里，不依赖官网接口；但**不能只“去掉登录校验”**，因为“新建任务”打开的云端编辑器本身不在开源仓库中，必须自己补一个本地编辑页。
>
> 另一个关键前提：**必须使用 `1.1.20` 分支，不能用默认的 `main`（1.4.2）或 `1.2.0`**。后两者依赖未公开的私有 npm 包，源码无法独立构建。

---

## 一、可行性结论

| 问题 | 结论 |
| --- | --- |
| 能否去掉官网登录限制 | 能。登录校验集中在 4 处本地代码，均可移除或改为本地判断 |
| 能否完全离线运行 | 核心发布链路可以。仅访问目标平台站点（微信、知乎等），不再访问 `*.exmay.com` |
| 能否保留一键多平台发布 | 能。发布器（publisher）全部在仓库内，负责打开平台发布页并自动填表 |
| 能否做成“绿色软件” | 扩展本身就是绿色形态（文件夹即装、删除即卸、不写注册表）；如需双击启动，可加便携浏览器 + 启动器 |
| 能否直接做成单个 `.exe` | 不建议。Electron/Tauri 重写成本高、风险大；推荐“便携 Chromium + 启动器”的折中方案 |
| 最大工作量在哪里 | 新增本地编辑器（云端编辑器的替代品），以及清理账号/任务/素材库等云端功能 |

**总判断：技术上可行，改造范围可控，但属于“二次开发”而不是“改两行代码”。**

---

## 二、调研与实测证据

以下结论均基于对上传源码和 GitHub 仓库的实际检查：

### 2.1 默认 `main` 分支（1.4.2）不可独立构建

`package.json` 依赖了 24 个 `@gitcoffee-os/*` 私有包，例如：

- `@gitcoffee-os/postbot-api`
- `@gitcoffee-os/postbot-sidepanel-ui`
- `@gitcoffee-os/postbot-publish-engine`
- `@gitcoffee-os/postbot-publisher-cn`

实际情况：

- `pnpm-lock.yaml` 中**没有任何 `@gitcoffee-os` 条目**；
- `registry.npmjs.org` 和 `registry.npmmirror.com` 均返回 **404**；
- 仓库里没有这些包的源码或 workspace 配置。

因此 `pnpm install` 会直接失败。即使绕过安装，`src/sidepanel/index.vue` 只是一个 31 行的壳，真正的侧边栏 UI 在私有包 `@gitcoffee-os/postbot-sidepanel-ui` 里，**无法修改“新建同步任务”按钮**。

> 这直接否定了原方案中“下载 main、搜索 sidepanel、去掉 disabled”的可行性。

### 2.2 `1.2.0` 分支同样不可用

`1.2.0` 依赖 23 个 `@gitcoffee/*` 私有包（注意 scope 从 `@gitcoffee-os` 变成 `@gitcoffee`），npm 上同样 404。

### 2.3 `1.1.20` 是最后一个自包含版本，且已实测可构建

`1.1.20` 分支的依赖全部来自公开 npm，代码完整包含：

- 侧边栏 UI：`src/components/sidepanel/*`
- 本地 API 封装：`src/api/media/*`
- 平台定义：`src/media/platform/index.ts`
- 平台登录态解析：`src/media/meta/*`
- 发布器：`src/media/publisher/**`
- 内容提取：`src/media/parser`、`src/media/reader`

实测环境与结果：

| 项目 | 结果 |
| --- | --- |
| Node.js | v24.19.0 |
| npm | 11.17.0 |
| `npm install` | 成功，安装 639 个包 |
| `npm run build` | 成功，Plasmo 0.90.5，约 18 秒 |
| 构建产物 | `build/chrome-mv3-prod/` |
| manifest | MV3，包含 `side_panel`、`background.service_worker`、2 个 content script |

构建产物中已经自动生成了：

- `popup.html`
- `sidepanel.html`
- `tabs/index.html`（Plasmo 把 `src/tabs/index.ts` 当成了标签页入口）
- `contents.*.js`
- `messageEventListener.*.js`

> 说明：`1.1.20` 的 `build` 脚本就是 `plasmo build`，在 Windows PowerShell 下可以直接运行，不需要 `bash`。

### 2.4 许可证差异

- `1.1.20` 的 `LICENSE` 是标准 **Apache License 2.0**，允许修改和再分发。
- `main`（1.4.2）的 `LICENSE` 追加了 GitCoffee 额外条款（多租户限制、不得移除 LOGO/版权信息等）。

因此从**改造与分发自由度**看，也应选择 `1.1.20`。Apache 2.0 仍要求保留版权与许可声明，并标明修改过的文件。

---

## 三、现有架构与服务端依赖盘点

### 3.1 核心发布链路（本地）

```
页面浮动按钮
  -> contents/components/PostbotModal.tsx
  -> 检查登录态 checkLogin
  -> 本地弹出预览 Modal
  -> 点击“立即同步”
  -> 发送 PUBLISH_SYNC_DATA 给 background
  -> 打开云端编辑器（当前实现）
  -> 云端编辑器通过 window.postMessage 下发 PUBLISH_NOW
  -> contents/messageEventListener.ts 转发到 background
  -> background/message.background.ts
  -> tabs/index.ts 创建各平台发布页
  -> chrome.scripting.executeScript 注入 publisher
  -> publisher 在目标平台页面自动填表/上传/发布
```

关键点：**最后 4 步完全本地，不经过官网服务器**。这是整个方案成立的基础。

### 3.2 真正依赖官网的功能

| 功能 | 代码位置 | 依赖方式 | 处理方式 |
| --- | --- | --- | --- |
| 登录态判断 | `src/api/media/user.api.ts` `isLoginApi` | `POST /exmay/api/ums/member/islogin` | 删除或恒返回已登录 |
| 用户信息卡片 | `src/components/sidepanel/UserCard.vue` | `GET /exmay/api/member/center/info` | 改为本地静态卡片 |
| 历史任务列表 | `src/components/sidepanel/TaskList.vue` | `GET /exmay/postbot/media/task/list` | 改为 `chrome.storage.local` 本地记录 |
| 平台清单 | `src/api/media/platform.api.ts` `listingApi` | `POST /exmay/postbot/media/meta/listing` | 删除；平台清单本地已有 |
| 客户端上报 | `src/api/media/client.api.ts` `updateApi` | `PUT /exmay/postbot/media/client/update` | 删除 |
| 云端编辑器 | 不在仓库中 | `https://postbot.exmay.com/exmay/postbot/media/publish` | **新增本地编辑器** |
| 素材库同步 | `src/utils/media.ts` | 打开 `https://postbot.exmay.com/exmay/postbot/file/list` | 隐藏入口或改为本地素材页 |
| 远程图片 | `UserCard.vue` | `cdn.exmay.com` | 换成本地 `assets/icon.png` |
| 云端消息白名单 | `messageEventListener.ts`、`media.services.ts` | 仅接受 `*.exmay.com` 来源 | 本地编辑器直接走 runtime 消息，不再需要 |

### 3.3 登录拦截的实际位置

不是某一个 `disabled` 属性，而是分散在以下位置：

1. `src/background/message.background.ts` 的 `case 'checkLogin'`：调用 `isLoginApi` 并返回 `res.data.login`。
2. `src/contents/components/PostbotModal.tsx` 的 `handleClick`：未登录时 `window.open(云端发布页)`。
3. `src/events/contextMenus.event.ts`：右键“提取内容并同步”前先调用 `isLoginApi`，未登录则通知内容脚本 `doLogin`。
4. `src/contents/services/message.services.ts` 的 `case 'doLogin'`：打开云端发布页。
5. `src/components/sidepanel/TabsManage.vue`：`新建同步任务` 本身是 `<a href="云端发布页">`，`onPlus` 也 `chrome.tabs.create` 到云端。
6. `src/popup/index.vue`：popup 打开后直接跳转云端发布页。

> 在 `1.1.20` 中，“新建同步任务”按钮**没有 disabled**，它就是一个指向云端编辑器的链接。原方案里“去掉 disabled”的描述更接近 `1.4.2` 的闭源 UI，但那个 UI 的源码并不在仓库里，无法直接改。

---

## 四、最佳方案：纯本地 MV3 扩展 + 内置本地编辑器

### 4.1 目标架构

```
浮动按钮 / 右键菜单 / 侧边栏 / popup
  -> 打开本地编辑器（chrome-extension://<id>/tabs/editor.html）
  -> 编辑器读取已提取内容，选择平台
  -> chrome.runtime.sendMessage(PUBLISH_NOW)
  -> background 创建平台标签页
  -> chrome.scripting.executeScript 注入 publisher
  -> 平台页面自动填表
```

改造后：

- 不再请求 `*.exmay.com`；
- 不需要账号、不需要登录官网；
- 不依赖任何云端任务/素材库；
- 仍复用浏览器中已登录的各平台 Cookie；
- 扩展文件夹即全部程序。

### 4.2 为什么不让编辑器继续用云端页面

云端编辑器不是简单的前端静态页，它的任务创建、账号信息、素材库、发布调度都依赖服务端。只绕过登录，编辑器仍然无法离线工作。正确做法是**替换编辑器**，而不是“骗过登录”。

### 4.3 方案对比

| 方案 | 做法 | 评价 |
| --- | --- | --- |
| A（推荐） | `1.1.20` + 去云端 + 本地编辑器 | 改动集中、发布器可直接复用、绿色形态天然成立 |
| B | Electron 内嵌扩展 | Electron 对 MV3、`sidePanel`、`tabGroups`、`debugger` 支持有限，需大量适配，产物也大 |
| C | Tauri 内嵌 | WebView2 不支持 Chrome 扩展，等于重写全部发布器 |
| D | Node + Playwright CLI | 需要把浏览器内注入式发布器改造成 Playwright 脚本，是另一个项目 |
| E | 便携 Chromium + 启动器 | 不是重写，只是 A 的“双击启动”外壳，推荐作为 A 的补充 |

**推荐路径：A 为主，E 作为可选的绿色启动器；不建议 B/C/D 作为第一版。**

---

## 五、实施步骤与文件级改造清单

### 阶段 0：基线准备

1. 从 `1.1.20` 分支下载源码（GitHub 仓库没有 tag，`1.1.20` 是分支）：
   `https://github.com/gitcoffee-os/postbot/tree/1.1.20`
2. 安装 Node.js 20 LTS（推荐）或更新的 LTS。
3. `npm install` 即可；`pnpm` 不是必需，实测 npm 可以完成构建。
4. 先执行一次 `npm run build`，确认原始版本能产出 `build/chrome-mv3-prod`。
5. 在 Chrome/Edge `chrome://extensions` 打开开发者模式，加载该目录，确认原始扩展能启动。

> 目的：先建立“可构建、可加载”的基线，后续每次改动都能回归。

### 阶段 1（P0）：解除登录与云端初始化

| 文件 | 当前行为 | 修改建议 |
| --- | --- | --- |
| `src/config/config.ts` | 写死 `https://postbot.exmay.com` | 新增 `getEditorUrl()` 返回 `chrome.runtime.getURL('tabs/editor.html')`；`BASE_URL` 在删除所有引用后移除 |
| `src/api/index.ts` | `initPostBot` 调用 `isLoginApi`、`listingApi`、`updateApi` | 只保留可信域名初始化，删除 3 个网络调用与 `startPostBot` |
| `src/background/index.ts` | 启动时调用 `initPostBot()` | 可保留，但 `initPostBot` 已不再联网 |
| `src/background/message.background.ts` | `checkLogin` 调云端接口 | 改为 `sendResponse({ isLogin: true })`，或直接删除该分支并让调用方不再检查 |
| `src/contents/components/PostbotModal.tsx` | 未登录跳云端；确认后打开云端编辑器 | 删除 `checkLogin`；点击直接打开本地编辑器；`onOk` 改为打开本地编辑器 |
| `src/events/contextMenus.event.ts` | 右键菜单先校验登录 | 删除 `isLoginApi` 判断，直接发送 `previewContent` |
| `src/contents/services/message.services.ts` | `doLogin` 打开云端发布页 | 改为打开本地编辑器，或删除该分支 |
| `src/components/sidepanel/TabsManage.vue` | “新建同步任务”是云端链接 | 改为按钮，`chrome.tabs.create({ url: getEditorUrl() })` |
| `src/popup/index.vue` | 打开即跳云端 | 改为打开本地编辑器 |
| `src/components/sidepanel/UserCard.vue` | 请求云端用户信息 | 改为本地静态卡片（本地模式/离线可用） |
| `src/components/sidepanel/TaskList.vue` | 请求云端任务列表 | 改为读取 `chrome.storage.local` 的本地历史 |

关键改动示意（`PostbotModal.tsx`）：

```ts
// 原逻辑：先 checkLogin，未登录打开云端
const handleClick = () => {
  chrome.runtime.sendMessage({ type: 'request', action: 'checkLogin' }, (response) => {
    if (response?.isLogin) {
      state.isModalVisible = true;
    } else {
      window.open(`${getPostBotBaseUrl()}/exmay/postbot/media/publish`, '_blank');
    }
  });
};

// 新逻辑：直接打开本地编辑器
const handleClick = () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('tabs/editor.html') });
};
```

关键改动示意（`message.background.ts`）：

```ts
case 'checkLogin':
  sendResponse({ isLogin: true });
  break;
```

> 如果保留 `checkLogin` 分支，建议恒返回 `true`，这样即使某个旧组件还在调用，也不会再弹官网。

### 阶段 2（P0）：新增本地编辑器

这是整个改造的核心新增部分。

#### 2.1 页面位置

Plasmo 会自动把 `src/tabs/` 下的入口打包成标签页。实测原始项目已经生成了 `build/chrome-mv3-prod/tabs/index.html`，说明该目录机制可用。

建议新增：

```
src/tabs/editor.vue          // 编辑器页面入口
src/components/editor/*.vue  // 平台选择、预览、历史等子组件（可选）
```

无需手动改 `manifest.json`，Plasmo 构建时会生成 `tabs/editor.html`。

#### 2.2 编辑器最小功能（v1）

1. **标题**：单行输入，默认取网页标题。
2. **正文**：HTML 源码/可视化二选一；第一版可用 `contenteditable` 或 `textarea + iframe` 预览，避免引入重型富文本依赖。
3. **封面**：URL 输入；本地图片上传可后置。
4. **内容类型**：文章 / 动态（先支持这两类）。
5. **平台多选**：从本地平台表读取，显示每类平台；标注“已检测到登录 / 未检测到登录”。
6. **发布按钮**：默认 `isAutoPublish: false`（保存草稿），二次确认后才自动发布。
7. **本地草稿**：输入变化自动写入 `chrome.storage.local`。
8. **本地历史**：记录标题、平台、时间、结果；不上传。

#### 2.3 内容来源：复用现有消息协议

`1.1.20` 已经有现成的“内容暂存”协议：

- `POSTBOT_EXTENSION.PUBLISH_SYNC_DATA`：把内容写入 background 的 `state.contentData`
- `POSTBOT_EXTENSION.PUBLISH_SYNC_CONTENT`：取出并清空

因此编辑器打开后可以这样取内容：

```ts
const content = await chrome.runtime.sendMessage({
  type: 'request',
  action: 'POSTBOT_EXTENSION.PUBLISH_SYNC_CONTENT',
});
```

但要注意：MV3 的 Service Worker 会被回收，`state.contentData` 可能丢失。更稳妥的做法是**同时写入 `chrome.storage.local` 草稿**，编辑器优先读草稿，读不到再读 background 状态。

#### 2.4 平台列表与登录态检测

平台清单本身是本地数据，不需要云端：

```ts
const res = await chrome.runtime.sendMessage({
  type: 'request',
  action: 'POSTBOT_EXTENSION.PLATFORM_LIST',
  data: { type: 'article' },
});
// res.platforms
```

登录态检测走本地 meta 解析：

```ts
const metaRes = await chrome.runtime.sendMessage({
  type: 'request',
  action: 'POSTBOT_EXTENSION.META_INFO_LIST',
});
// metaRes.metaInfoList
```

注意顺序：**必须先请求 `META_INFO_LIST`，再发 `PUBLISH_NOW`**。因为 `background/message.background.ts` 的 `PUBLISH_NOW` 会读取 `state.metaInfoList[item.code]` 并挂到平台对象上；如果没先请求，`metaInfo` 为空，发布器可能拿不到 token。

#### 2.5 发布消息格式

编辑器最终发送：

```ts
await chrome.runtime.sendMessage({
  type: 'request',
  action: 'POSTBOT_EXTENSION.PUBLISH_NOW',
  data: {
    mediaType: 'article',        // article | moment | video | audio
    platformCodes: ['weixin', 'zhihu', 'toutiao'],
    title: '标题',
    content: '<p>正文 HTML</p>',
    cover: '',                   // 可选，URL 数组
    images: [],                  // 可选
    isAutoPublish: false,        // 默认只保存草稿
  },
});
```

background 收到后会：

1. 从本地 `platforms` 表按 `platformCodes` 过滤平台；
2. 给每个平台挂上 `metaInfo`；
3. `tabs/index.ts` 依次创建平台发布页；
4. `chrome.scripting.executeScript` 注入对应 publisher。

#### 2.6 需要提前修复的一个 P0 问题：微信 meta 依赖“当前活动标签页”

`src/media/meta/weixin.meta.ts` 的流程是：

1. background 请求 `https://mp.weixin.qq.com/`；
2. 把 HTML 发给**当前活动标签页**的 content script；
3. 由 content script 里的 `getWeixinMetaInfo` 解析 token/ticket。

当活动页是本地编辑器（`chrome-extension://`）时，没有 content script，解析会失败，微信平台的 `metaInfo` 就拿不到。

建议改法（任选其一）：

- **推荐**：在 background 里直接用正则从 HTML 中提取 `window.wx.commonData`，不再依赖活动标签页；
- 或者：检测到当前页不是普通网页时，临时打开/复用一个普通标签页执行解析；
- 或者：把解析逻辑放到编辑器页面内执行（编辑器是扩展页，有完整 DOM 能力）。

这是本地化后必须处理的差异点，否则“微信文章发布”会在本地编辑器场景下失效。

#### 2.7 本地文件与视频的限制

- 文章/动态的正文图片：发布器会通过 `fetchImage` 从 URL 拉取，远程图片可直接用。
- 本地图片上传：可转成 `data:` URL 传给发布器；注意 `chrome.storage.local` 配额，不建议把大图长期存进 storage。
- 本地视频：部分视频发布器依赖 `videoData.objectUrl`（blob URL）。blob URL 跨扩展页/标签页不可直接访问，第一版不要把“本地视频上传”列为验收项；需要单独设计（base64 分片、临时 HTTP 服务或平台页内选文件）。

### 阶段 3（P1）：清理剩余云端入口

| 文件 | 处理 |
| --- | --- |
| `src/utils/media.ts` | `isValidOrigin` 只允许 `*.exmay.com`，改为不再使用；`syncImagesToMediaLibrary` 打开云端素材库，改为隐藏“同步至素材库”按钮或实现本地素材页 |
| `src/contents/services/media.services.ts` | 删除 `*.exmay.com` 来源校验；如果不再需要云端消息通道，可整文件删除 |
| `src/contents/messageEventListener.ts` | 同上；本地编辑器不需要 `window.postMessage` 桥 |
| `src/api/media/*.ts` | 在确认无引用后删除，避免误用和死代码 |
| `src/components/sidepanel/ImageList.vue` | 检查是否有远程资源，改为本地 |
| `src/components/sidepanel/UserCard.vue` | 移除 `cdn.exmay.com` 图片，改 `assets/icon.png` |

> 建议保留 `messageEventListener` 的“白名单”能力但改为拒绝所有外部来源，而不是简单放宽；否则任何网页都能向扩展发消息。

### 阶段 4（P1）：打包与绿色化

#### 4.1 构建

```powershell
npm install
npm run build
```

产物：

```
build/chrome-mv3-prod/
├─ manifest.json
├─ background service worker
├─ popup.html
├─ sidepanel.html
├─ tabs/editor.html
├─ contents.*.js
└─ ...
```

#### 4.2 加载方式

1. 打开 Chrome/Edge：`chrome://extensions` 或 `edge://extensions`；
2. 开启“开发者模式”；
3. “加载已解压的扩展程序”，选择 `build/chrome-mv3-prod`；
4. 固定扩展图标，打开侧边栏测试。

删除文件夹即卸载；扩展本身不写注册表。

#### 4.3 便携启动（可选）

绿色目录结构：

```
PostBot-Portable/
├─ extension/          # build/chrome-mv3-prod 的内容
├─ browser/            # 便携版 Chromium / Chrome for Testing
├─ profile/            # 浏览器用户数据（首次启动生成）
└─ 启动.bat
```

`启动.bat` 示例：

```bat
@echo off
set ROOT=%~dp0
start "" "%ROOT%browser\chrome.exe" ^
  --user-data-dir="%ROOT%profile" ^
  --load-extension="%ROOT%extension" ^
  --no-first-run ^
  --no-default-browser-check
```

注意事项：

- **Chrome 137 起官方版移除了 `--load-extension` 命令行开关**。如果使用新版官方 Chrome，上述命令可能被忽略；
- 解决方式：使用便携版 Chromium / Chrome for Testing，或首次手动“加载已解压的扩展程序”；
- 便携浏览器 + 独立 `profile` 目录可以实现“整个文件夹拷走即可用”，不写系统注册表；
- 扩展数据（草稿、历史、设置）保存在 `profile` 目录里，迁移时连同 `profile` 一起拷贝。

#### 4.4 不建议的做法

- 不要尝试打包成 `.crx` 分发：Chrome 默认禁止非商店来源的 CRX 安装，除非企业策略；
- 不要用 `--disable-extensions-except` 作为长期方案，新版浏览器同样有限制。

### 阶段 5（P2）：可选增强

- 本地素材库页面（替代云端素材库）
- 本地任务历史导入/导出 JSON
- 编辑器支持 Markdown 渲染、封面裁剪
- 平台插件（CSDN、掘金、博客园等）按需启用
- 视频/音频发布链路
- 便携启动器（Bat To Exe 或小型启动器）

---

## 六、桌面 `.exe` 方案评估

如果目标是“双击一个 exe 就能用”，有三种路径：

### 路径 1：便携 Chromium + 启动器（推荐）

- 本质仍是方案 A；
- exe 只负责启动浏览器、指定 profile 和扩展目录；
- 改动最小，风险最低；
- 缺点：任务栏里仍是浏览器窗口，不是原生桌面应用。

### 路径 2：Electron 内嵌扩展

- Electron 支持 `session.loadExtension`，但对 MV3 的支持不完整；
- `chrome.sidePanel`、`chrome.tabGroups`、`chrome.debugger` 等 API 在 Electron 中支持有限或不存在；
- 需要为发布器重新适配标签页管理、脚本注入、权限模型；
- 产物大、升级维护成本高；
- **不作为第一版方案**。

### 路径 3：Tauri

- Tauri 使用系统 WebView（Windows 上是 WebView2），**不支持 Chrome 扩展**；
- 等于用 Rust/JS 重写全部发布器与平台适配；
- 不推荐。

**结论：想要“绿色 exe”的体验，用路径 1；不要为了 exe 而重写整个扩展。**

---

## 七、验收清单

改造完成后，按以下顺序验收：

1. **可构建**：`npm run build` 成功，`build/chrome-mv3-prod/manifest.json` 存在。
2. **可加载**：Chrome/Edge 开发者模式加载无报错，扩展图标出现。
3. **无官网依赖**：在 DevTools Network 中过滤 `exmay.com`，从打开侧边栏、新建任务、提取内容、发布，全程**无请求**。
4. **登录墙消失**：打开侧边栏、点击浮动按钮、右键菜单、popup，均不再跳转官网登录页。
5. **本地编辑器可用**：新建任务打开 `chrome-extension://.../tabs/editor.html`；标题、正文、平台选择正常。
6. **平台检测可用**：已登录的平台显示“已检测到登录”；未登录平台给出提示。
7. **发布可用**：选择 2 个平台（建议微信 + 知乎 + 头条中的两个），执行后能打开平台发布页并自动填入标题/正文，默认保存草稿。
8. **草稿/历史持久化**：关闭浏览器再打开，草稿和历史仍在。
9. **全新 profile**：新建浏览器 profile，仅加载扩展，仍可完成上述流程。
10. **卸载干净**：删除扩展目录后，浏览器中不再有该扩展；系统无注册表残留（浏览器 profile 除外）。

> 建议第一版只验收“文章”类型 + 3 个平台，稳定后再扩展动态、视频、音频。

---

## 八、风险与对策

| 风险 | 等级 | 说明 | 对策 |
| --- | --- | --- | --- |
| 微信 meta 依赖活动标签页 | 高 | 本地编辑器是扩展页，没有 content script | 改为 background 正则解析，或临时普通标签页解析 |
| meta 请求不带 Cookie | 高 | `fetch` 默认 `credentials: 'same-origin'`，跨域可能不带登录态 | 实测；必要时加 `credentials: 'include'`，或用 `chrome.cookies` 组装请求 |
| MV3 Service Worker 被回收 | 高 | `state.contentData` / `state.metaInfoList` 可能丢失 | 内容与设置落 `chrome.storage.local`；发布前重新拉 meta |
| 平台 DOM 改版 | 高 | 发布器依赖 CSS 选择器，平台一改就失效 | 保留日志与选择器配置；按平台拆分维护；先覆盖高频平台 |
| 自动发布误操作 | 中 | `isAutoPublish: true` 可能直接发出内容 | 默认 false；二次确认；提供“仅保存草稿” |
| 本地图片/视频 | 中 | blob URL 不能跨标签页；base64 受消息与存储大小限制 | 第一版只支持远程图片；本地视频后置 |
| 存储配额 | 中 | `chrome.storage.local` 默认约 10MB | 图片不落库；只存文本与元数据 |
| 平台账号风控 | 中 | 自动化填表可能触发平台风控 | 控制频率；不并发过多；遵守平台条款 |
| 许可证/品牌 | 中 | Apache 2.0 要求保留版权与许可；商标条款仍适用 | 保留 `LICENSE`；标注修改；不冒充官方 |
| Chrome 加载策略 | 低 | 新版 Chrome 对 `--load-extension` 有限制 | 使用便携 Chromium 或手动加载 |
| 原方案误判 | 高 | main 分支无法构建；按钮不是 disabled | 以本报告的 1.1.20 基线为准 |

---

## 九、与原四步方案的逐条对照

| 原方案 | 判断 | 修正 |
| --- | --- | --- |
| 安装 Node.js + `npm install -g pnpm` | 部分正确 | Node 必需；pnpm 非必需，实测 npm 可构建 |
| 下载 GitHub 源码，建议 1.1.20 | 方向正确 | 默认页是 `main` 1.4.2，必须显式切到 `1.1.20` 分支；仓库没有 tag |
| 搜索 `exmay.com` / `Sync Center` | 正确 | 但仅注释登录跳转不够；云端编辑器本身不可用 |
| 去掉 `New Sync Task` 的 `disabled` | 不准确 | 1.1.20 中没有 disabled，它是云端链接；1.4.2 的按钮在私有包里，改不到 |
| 自己写一个本地编辑页面 | 正确且必要 | 这是本方案的核心工作，不是可选项 |
| `pnpm build` | 可用 | 1.1.20 用 `plasmo build`，产物在 `build/chrome-mv3-prod` |
| 打包成扩展文件夹 | 正确 | 绿色形态成立；但“双击 exe”需要额外启动器 |
| Electron/Tauri 做 exe | 不建议 | Electron 的 MV3/扩展 API 支持不足；Tauri 不支持扩展；优先便携 Chromium + 启动器 |

---

## 十、建议的落地顺序

1. **P0-1**：以 `1.1.20` 建立可构建基线，加载原始扩展。
2. **P0-2**：移除登录校验与云端初始化（阶段 1 清单）。
3. **P0-3**：实现最小本地编辑器（标题、正文、文章类型、平台多选、发布）。
4. **P0-4**：修复微信 meta 的活动标签页依赖，验证 meta 请求 Cookie。
5. **P0-5**：用 2-3 个平台打通“本地编辑器 -> 自动填表 -> 保存草稿”。
6. **P1-1**：侧边栏、popup、右键菜单全部改为本地入口。
7. **P1-2**：本地草稿/历史、移除 `cdn.exmay.com`、隐藏素材库入口。
8. **P1-3**：构建产物打包为绿色目录，编写加载说明。
9. **P2**：便携 Chromium 启动器、本地素材库、视频/音频、插件扩展。

---

## 附录 A：关键文件索引（1.1.20）

| 作用 | 路径 |
| --- | --- |
| 全局配置/云端地址 | `src/config/config.ts` |
| 登录/用户/任务/平台 API | `src/api/media/*.ts` |
| 背景初始化 | `src/api/index.ts`、`src/background/index.ts` |
| 背景消息处理 | `src/background/message.background.ts` |
| 浮动按钮/预览 Modal | `src/contents/components/PostbotModal.tsx` |
| 内容脚本消息 | `src/contents/services/message.services.ts` |
| 右键菜单 | `src/events/contextMenus.event.ts` |
| 侧边栏 | `src/components/sidepanel/TabsManage.vue` |
| 用户卡片 | `src/components/sidepanel/UserCard.vue` |
| 历史任务 | `src/components/sidepanel/TaskList.vue` |
| 平台定义 | `src/media/platform/index.ts` |
| 平台登录态解析 | `src/media/meta/*.meta.ts` |
| 发布器 | `src/media/publisher/**` |
| 标签页编排/脚本注入 | `src/tabs/index.ts`、`src/media/publisher/publisher.script.ts` |
| 图片同步 | `src/utils/media.ts` |
| 云端消息桥 | `src/contents/messageEventListener.ts` |

## 附录 B：实测记录

```
环境：Windows / PowerShell 5
Node：v24.19.0
npm：11.17.0
pnpm：未安装

源码：gitcoffee-os/postbot 分支 1.1.20
命令：npm install --no-audit --no-fund
结果：added 639 packages

命令：npm run build
结果：Plasmo v0.90.5，Finished in 18036ms
产物：build/chrome-mv3-prod/
      manifest.json（MV3）
      popup.html / sidepanel.html / tabs/index.html
      contents.*.js / messageEventListener.*.js
      static/background/index.js
```

> 本报告未修改任何源码；上述构建在临时副本中完成，仅用于验证 1.1.20 的可构建性。

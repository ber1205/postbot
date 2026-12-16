# StreamX 文档

StreamX 已统一品牌为 **StreamX**，线上入口为 <https://streamx.cc.cd>。

## 文档

| 文档 | 内容 |
| --- | --- |
| [使用说明书](./使用说明书.md) | 安装、启动、配对设备、绑定账号、上传与发布、状态与排障 |
| [在线使用指南](https://streamx.cc.cd/guide) | 与控制台同步的网页版指南 |
| [下载页](https://streamx.cc.cd/download) | Agent 精简包、扩展包与离线完整包说明 |

## 仓库结构

```
apps/cloud         Cloudflare Worker（API + 静态 Assets + D1 + Durable Object Room + Cron）
apps/web           官网 / 指南 / 下载页 / 控制台 SPA
apps/agent         本地 Agent（Node 20+，零外部依赖）
extension          StreamX Chrome MV3 扩展与平台发布器
packages/shared    共享常量
```

## 关键设计

- **认证**：控制台使用用户名 + 密码（默认管理员 `admin` / `admin2026`），HttpOnly Cookie `streamx_session`，数据按 `owner_id` 归属；设备使用一次性配对码换取设备令牌，D1 仅保存令牌哈希。
- **媒体**：默认纯本地媒体、零 R2。视频由浏览器上传到本机 Agent（`127.0.0.1:17892`），扩展通过本地 Range 通道读取；只有跨设备发布时才启用可选 R2 分片临时中转，任务完成后自动清理。
- **执行环境**：每个账号 1 个独立 Chrome user-data-dir；Agent 首次启动下载固定版本 Chrome for Testing `131.0.6778.85`；离线完整包可内嵌该运行时。
- **调度**：云端创建 batch + jobs，Agent 长轮询接单（25 秒兜底）；默认每设备 2 个并发环境、单账号串行、账号间隔 60–180 秒随机抖动，可调但有上限。
- **安全**：提交阶段租约 25 分钟；进入终态后重复上报幂等；提交结果不确定时绝不自动重发，转为 `NEEDS_MANUAL` / `UNVERIFIED` 人工确认。
- **平台**：YouTube、Facebook、Instagram、TikTok、X；X 遇到验证码、选择器异常或身份不匹配时默认 `NEEDS_MANUAL`。
- **云端资源**：仅 Cloudflare 免费额度，Worker 不代理视频，不依赖 $5 套餐与 Queues。

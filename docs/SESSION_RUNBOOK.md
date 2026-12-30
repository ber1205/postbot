# StreamX 半自动发布 Runbook（v2.3）

> 当前阶段定位：L1 半自动。账号检测/恢复自动，运营创建并启动会话；平台证据闭环后，才进入自动会话（L2）。

## 0. 启动前硬门禁（任一不满足就停）

- [ ] Cloud Worker 可访问，cron 正常，`autoPause.paused=false`
- [ ] Agent 在线、已配对，扩展版本 **2.2.13**，`extensionBuildHash` 非空
- [ ] 设备在线，账号检查没有遗留超过 6 分钟的 `pendingCheck`
- [ ] 目标账号为 `ONLINE`，`lastCheckAt` 是本次检查时间
- [ ] 无 RUNNING 会话；无残留 active batch 影响计数
- [ ] YouTube 账号不在 quota/验证冷却；否则先跳过 YouTube
- [ ] 若刚升级扩展，已重启 Agent，且 health 显示新 buildHash

## 1. 恢复账号（不允许手改 D1）

1. 打开控制台 Overview，确认 `0 ONLINE` 的原因。
2. 触发/等待账号检查；agent 会在 heartbeat、启动和每 5 分钟自动补检 `OFFLINE/CHECK_FAILED` 账号。
3. 观察 `account_checks` 结果：
   - `ONLINE`：可参与排期。
   - `NEEDS_LOGIN`：人工重新登录/扫码，不改数据库状态。
   - `CHECK_FAILED/INCONCLUSIVE`：看 error，修代理/Chrome/环境后再检查。
4. 不要用 SQL 把 OFFLINE 改成 ONLINE；不要让旧 2.2.12 领取发布任务。

## 2. 新建并启动会话（半自动）

1. 新建 Session：选择语言、平台、账号、日期、剧目/集数。
2. 审核 Preview：确认平台、账号 ONLINE、YouTube 已按配额跳过、没有错误 FB target。
3. 确认并 Launch。若计划在未来 24 小时外，使用 Run-now 让本批立即物化。
4. 在 Overview 确认：
   - `activeSessions > 0`
   - `lastMaterialized > 0`
   - 出现 PENDING 任务
5. 保持 Agent 存活；单设备串行执行。

## 3. 运行中监控

- 账号：是否仍 ONLINE，是否出现 NEEDS_LOGIN。
- 任务：每 5–10 分钟看 PENDING/ASSIGNED/UPLOADING/VERIFYING 是否推进。
- 平台异常：
  - YouTube E_UPLOAD_LIMIT：只影响该平台，不手工改账号；下一轮跳过。
  - IG `E_ASPECT_*`、`E_CAPTION_*`：不要重试上传，先看裁剪框/文案证据。
  - FB `UNVERIFIED`：不要在上传前未核对的情况下重试。
- 资源：内存/WUDFHost；资源失败不消耗 attempt，等待系统恢复。
- 证据：job 详情能看到截图 / 裁剪 / 回读证据（evidence API 非空）。

## 4. 结束/异常处理

- 成功必须有：真实平台 permalink、原版比例、完整 caption、证据、覆盖记录。
- 待人工：NEEDS_MANUAL/UNVERIFIED 先核对平台；已发→confirm-published，未发→confirm-not-published 后才允许 retry。
- 重复提交：任何 attempt>=2 必须先做平台查重；历史 FB 多提交先人工去重。
- 会话不能手动标记完成来绕过；用 stop/cancel/正式确认接口。
- 旧 IG 方形产物、旧 FB 多提交、旧批次由运营按对账单处理，不当作当前成功。

## 5. 升级与构建

1. 修改后必须 bump 扩展版本，构建生成 `build-info.json`（32 位 buildHash）。
2. 云端 minExtensionVersion 同步；旧版本不得领取发布任务。
3. 重装 `D:\Code\StreamXData\extension`；重启 Agent。
4. health 与任务证据必须显示同一 version/buildHash。

## 6. 本轮不承诺

- 不承诺无人值守 8 账号一次通过；先做单平台/单语言验收。
- 不承诺平台不会限流/版权/要求登录；这些进异常队列。
- 不做自动改 D1、不绕过证据、不用“主页有帖”替代 permalink。

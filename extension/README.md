# StreamX 内容同步助手

Chrome MV3 扩展，配合 StreamX 本地 Agent 在独立 Chrome 环境中执行账号登录检测与多平台视频发布。

- 版本：2.0.0
- 支持平台：YouTube、Facebook、Instagram、TikTok、X
- 本地协议：`http://127.0.0.1:17892`（`/local/extension/*`）
- 环境凭证由 Agent 创建的本地 bootstrap 页面自动注入，无需手动填写

## 构建

```powershell
npm install
npm run build
```

产物位于 `build/chrome-mv3-prod`，发布包位于 `apps/web/public/downloads/streamx-extension.zip`。

## 平台适配

- 发布器：`src/media/publisher/platform/<type>/<lang>/<platform>.publisher.ts`
- 选择器：`src/media/publisher/selectors/<platform>.json`
- 元信息：`src/media/meta/<lang>/<platform>.meta.ts`

X 适配器位于 `src/media/publisher/platform/en/x.publisher.ts`，选择器位于 `src/media/publisher/selectors/x.json`；遇到验证码、选择器异常或无法确认结果时转为 `NEEDS_MANUAL`。

许可证见 [LICENSE](./LICENSE)。

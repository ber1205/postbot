# 03 数据模型与 API / Agent 协议

## 1. 设计原则

- SQLite 单文件，WAL 模式；
- 所有表使用 UUID 主键；
- 所有时间存 UTC ISO 8601；
- 状态枚举大写下划线；
- 任务与日志分离，日志只追加；
- 视频/截图只存路径，不存二进制；
- 所有 schema 变更有版本号与迁移脚本。

---

## 2. ER 关系

```
profile 1 ─── N platform_account
profile 1 ─── N job
content 1 ─── N content_variant
content 1 ─── N job
batch   1 ─── N job
job     1 ─── N job_log
job     1 ─── N evidence
profile 1 ─── 1 agent_session（运行时）
```

---

## 3. 表结构

### 3.1 schema_migrations

```sql
CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);
```

### 3.2 profile

```sql
CREATE TABLE profile (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  user_data_dir TEXT NOT NULL,
  browser_path TEXT,
  status TEXT NOT NULL DEFAULT 'OFFLINE',
  concurrency INTEGER NOT NULL DEFAULT 1,
  daily_limit INTEGER NOT NULL DEFAULT 10,
  proxy_url TEXT,
  last_check_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

`status`：`OFFLINE | STARTING | ONLINE | NEEDS_LOGIN | DISABLED`

### 3.3 platform_account

```sql
CREATE TABLE platform_account (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  display_name TEXT,
  target_type TEXT NOT NULL DEFAULT 'account',
  target_id TEXT,
  target_name TEXT,
  status TEXT NOT NULL DEFAULT 'UNKNOWN',
  last_check_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(profile_id, platform, target_type, target_id)
);
```

`target_type`：`account | page | channel`
`status`：`UNKNOWN | ONLINE | OFFLINE | NEEDS_LOGIN | DISABLED`

### 3.4 content

```sql
CREATE TABLE content (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT,
  video_path TEXT NOT NULL,
  cover_path TEXT,
  video_size INTEGER NOT NULL,
  duration_ms INTEGER,
  video_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'READY',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

`status`：`UPLOADING | READY | INVALID | DELETED`

### 3.5 content_variant

```sql
CREATE TABLE content_variant (
  id TEXT PRIMARY KEY,
  content_id TEXT NOT NULL REFERENCES content(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  title TEXT,
  description TEXT,
  cover_path TEXT,
  visibility TEXT,
  extra_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(content_id, platform)
);
```

### 3.6 batch

```sql
CREATE TABLE batch (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'DRAFT',
  total_jobs INTEGER NOT NULL DEFAULT 0,
  success_jobs INTEGER NOT NULL DEFAULT 0,
  failed_jobs INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
```

`status`：`DRAFT | QUEUED | RUNNING | PAUSED | COMPLETED | PARTIAL_FAILED | FAILED | CANCELLED`

### 3.7 job

```sql
CREATE TABLE job (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES batch(id) ON DELETE CASCADE,
  content_id TEXT NOT NULL REFERENCES content(id),
  platform TEXT NOT NULL,
  profile_id TEXT NOT NULL REFERENCES profile(id),
  platform_account_id TEXT REFERENCES platform_account(id),
  status TEXT NOT NULL DEFAULT 'PENDING',
  priority INTEGER NOT NULL DEFAULT 100,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  scheduled_at TEXT,
  assigned_at TEXT,
  started_at TEXT,
  finished_at TEXT,
  result_url TEXT,
  error_code TEXT,
  error_message TEXT,
  idempotency_key TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(idempotency_key)
);
```

索引：

```sql
CREATE INDEX idx_job_status ON job(status, priority, created_at);
CREATE INDEX idx_job_profile ON job(profile_id, status);
CREATE INDEX idx_job_batch ON job(batch_id, status);
CREATE INDEX idx_job_account ON job(platform_account_id, status);
```

`status`：

```
PENDING
ASSIGNED
OPENING
UPLOADING
FILLING
SUBMITTING
VERIFYING
SUCCESS
FAILED
NEEDS_MANUAL
NEEDS_LOGIN
UNVERIFIED
CANCELLED
```

### 3.8 job_log

```sql
CREATE TABLE job_log (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES job(id) ON DELETE CASCADE,
  level TEXT NOT NULL,
  step TEXT,
  message TEXT NOT NULL,
  detail_json TEXT,
  created_at TEXT NOT NULL
);
```

### 3.9 evidence

```sql
CREATE TABLE evidence (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES job(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  path TEXT NOT NULL,
  mime TEXT,
  size INTEGER,
  created_at TEXT NOT NULL
);
```

`type`：`SCREENSHOT | DOM_SNAPSHOT | CONSOLE_LOG | RESULT_PAGE`

### 3.10 agent_session

```sql
CREATE TABLE agent_session (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  extension_version TEXT,
  capabilities_json TEXT,
  last_seen_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(profile_id)
);
```

### 3.11 app_setting

```sql
CREATE TABLE app_setting (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

---

## 4. 状态机

### 4.1 Job

```
PENDING
  └─ claim ─> ASSIGNED
        └─ open ─> OPENING
              └─ upload ─> UPLOADING
                    └─ fill ─> FILLING
                          └─ submit ─> SUBMITTING
                                └─ verify ─> VERIFYING
                                      ├─ ok ─> SUCCESS
                                      ├─ uncertain ─> UNVERIFIED
                                      └─ fail ─> FAILED
任意阶段
  ├─ captcha/2FA/selector ─> NEEDS_MANUAL
  ├─ account offline ─> NEEDS_LOGIN
  └─ user cancel ─> CANCELLED
```

规则：

- `SUCCESS/FAILED/NEEDS_*/CANCELLED` 为终态；
- `FAILED` 可重试（attempts < max_attempts）；
- `NEEDS_MANUAL/NEEDS_LOGIN` 不自动重试；
- `UNVERIFIED` 需人工确认，确认后可转 `SUCCESS` 或 `FAILED`。

### 4.2 Batch

```
DRAFT -> QUEUED -> RUNNING -> COMPLETED
                         ├─ PARTIAL_FAILED
                         ├─ FAILED
                         └─ CANCELLED
RUNNING <-> PAUSED
```

批次统计由 job 聚合，不单独维护复杂状态。

---

## 5. API 通用约定

- Base URL：`http://127.0.0.1:17890/api`
- 媒体：`http://127.0.0.1:17890/media/{contentId}`
- 编码：JSON UTF-8；文件上传 `multipart/form-data`
- 认证：
  - 控制面 UI：启动时下发短期 session token，放在 `Authorization: Bearer <token>`；
  - Agent：`X-Agent-Token: <token>` + `X-Profile-Id: <profileId>`；
- 幂等：创建批次/重试可带 `Idempotency-Key`；
- 错误格式：

```json
{
  "code": "E_ACCOUNT_OFFLINE",
  "message": "账号未登录",
  "details": { "profileId": "A", "platform": "tiktok" },
  "traceId": "..."
}
```

- 分页：`?page=1&pageSize=50`，返回 `{ items, page, pageSize, total }`。

---

## 6. 控制面 API

### 6.1 Profile

```
GET    /api/profiles
POST   /api/profiles
GET    /api/profiles/:id
PATCH  /api/profiles/:id
DELETE /api/profiles/:id
POST   /api/profiles/:id/launch
POST   /api/profiles/:id/close
```

创建示例：

```json
{
  "name": "A",
  "userDataDir": "profiles/A",
  "browserPath": "browser/chrome.exe",
  "concurrency": 1,
  "dailyLimit": 10
}
```

### 6.2 账号

```
GET  /api/accounts?profileId=A
POST /api/accounts
POST /api/accounts/:id/check
PATCH /api/accounts/:id
DELETE /api/accounts/:id
```

体检返回：

```json
{
  "id": "...",
  "platform": "youtube",
  "status": "ONLINE",
  "displayName": "Channel A",
  "targets": [
    { "type": "channel", "id": "UC...", "name": "Channel A" }
  ]
}
```

### 6.3 内容

```
POST /api/contents            # multipart: video + cover + fields
GET  /api/contents
GET  /api/contents/:id
PATCH /api/contents/:id
DELETE /api/contents/:id
```

返回：

```json
{
  "id": "...",
  "title": "Video 1",
  "videoSize": 104857600,
  "durationMs": 30000,
  "videoHash": "sha256:...",
  "status": "READY"
}
```

### 6.4 批次与任务

```
POST /api/batches
GET  /api/batches
GET  /api/batches/:id
POST /api/batches/:id/start
POST /api/batches/:id/pause
POST /api/batches/:id/resume
POST /api/batches/:id/cancel
GET  /api/batches/:id/jobs
```

创建批次：

```json
{
  "name": "2026-11-29 批量",
  "contentIds": ["c1", "c2", "c3"],
  "platforms": ["tiktok", "youtube", "facebook", "instagram"],
  "profileIds": ["A", "B"],
  "options": {
    "autoPublish": false,
    "concurrencyPerProfile": 1,
    "delaySeconds": [60, 180]
  }
}
```

返回：

```json
{
  "batchId": "...",
  "totalJobs": 24,
  "jobs": [
    { "id": "...", "contentId": "c1", "platform": "youtube", "profileId": "A" }
  ]
}
```

任务操作：

```
GET  /api/jobs?status=FAILED&platform=youtube
GET  /api/jobs/:id
POST /api/jobs/:id/retry
POST /api/jobs/:id/manual-resolve   # { result: "SUCCESS" | "FAILED" }
GET  /api/jobs/:id/logs
GET  /api/jobs/:id/evidence
```

### 6.5 事件流

```
GET /api/events
```

SSE 事件：

```
event: job.updated
data: {"jobId":"...","status":"UPLOADING","progress":0.35}

event: batch.updated
data: {"batchId":"...","success":3,"failed":0,"total":24}

event: agent.offline
data: {"profileId":"A"}
```

---

## 7. Agent 协议

### 7.1 注册

```
POST /api/agent/register
X-Profile-Id: A
Content-Type: application/json

{
  "profileId": "A",
  "token": "<首次配置的 token>",
  "extensionVersion": "1.4.2-local.1",
  "capabilities": ["video", "draft", "evidence"]
}
```

返回：

```json
{ "ok": true, "serverTime": "2026-11-29T10:00:00Z" }
```

### 7.2 心跳

```
POST /api/agent/heartbeat
X-Profile-Id: A
X-Agent-Token: ...

{ "status": "IDLE", "currentJobId": null }
```

控制面 60s 未收到心跳 -> `agent.offline`。

### 7.3 领取任务（长轮询）

```
POST /api/agent/claim
X-Profile-Id: A
X-Agent-Token: ...

{ "maxJobs": 1, "waitSeconds": 25 }
```

有任务返回：

```json
{
  "job": {
    "id": "...",
    "traceId": "...",
    "platform": "youtube",
    "contentId": "...",
    "videoUrl": "http://127.0.0.1:17890/media/...",
    "mediaType": "video",
    "title": "Video 1",
    "description": "...",
    "coverUrl": "http://127.0.0.1:17890/media/...",
    "target": { "type": "channel", "id": "UC...", "name": "Channel A" },
    "options": { "autoPublish": false, "visibility": "public" },
    "timeoutMs": 1800000,
    "attempt": 1
  }
}
```

无任务返回 `204 No Content`。

### 7.4 状态上报

```
POST /api/agent/jobs/:jobId/status
X-Profile-Id: A
X-Agent-Token: ...

{
  "status": "UPLOADING",
  "progress": 0.42,
  "message": "上传中"
}
```

终态示例：

```json
{
  "status": "SUCCESS",
  "resultUrl": "https://www.youtube.com/watch?v=...",
  "message": "发布成功"
}
```

```json
{
  "status": "NEEDS_MANUAL",
  "errorCode": "E_CAPTCHA",
  "message": "需要人工完成验证码",
  "evidence": { "screenshot": true, "domSnapshot": true }
}
```

### 7.5 日志与证据

```
POST /api/agent/jobs/:jobId/log
{ "level": "INFO", "step": "UPLOADING", "message": "..." }

POST /api/agent/jobs/:jobId/evidence
multipart: file=@screenshot.png, type=SCREENSHOT
```

### 7.6 账号上报

```
POST /api/agent/accounts/report
{
  "profileId": "A",
  "platform": "youtube",
  "status": "ONLINE",
  "displayName": "Channel A",
  "targets": [{ "type": "channel", "id": "UC...", "name": "Channel A" }]
}
```

---

## 8. 错误码

| 错误码 | 含义 | 是否重试 |
| --- | --- | --- |
| `E_AUTH` | Agent token 无效 | 否 |
| `E_AGENT_OFFLINE` | Agent 离线 | 是 |
| `E_ACCOUNT_OFFLINE` | 账号未登录 | 否，等人工 |
| `E_TARGET_NOT_FOUND` | Page/频道不存在 | 否 |
| `E_VIDEO_FETCH` | 视频拉取失败 | 是 |
| `E_UPLOAD_TIMEOUT` | 上传超时 | 是 |
| `E_SELECTOR` | 选择器失效 | 否，转人工 |
| `E_CAPTCHA` | 验证码/2FA | 否，转人工 |
| `E_PLATFORM_REJECT` | 平台拒绝发布 | 否 |
| `E_VERIFY` | 结果无法确认 | 人工确认 |
| `E_TIMEOUT` | 任务总超时 | 是 |
| `E_CAPACITY` | 队列/磁盘/并发超限 | 是 |

---

## 9. 迁移与版本

- `schema_migrations` 记录版本；
- 每次变更提供 `up`/`down`；
- 启动时自动迁移，失败则拒绝启动；
- API 版本通过 `/api/v1` 预留，第一版可省略；
- Agent 协议版本放在注册请求 `protocolVersion`，控制面兼容最近 2 个版本。

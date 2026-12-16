/**
 * StreamX 云端控制面、本地 Agent 共用的常量与状态定义。
 * 保持纯 ESM JavaScript，Node 与 Cloudflare Worker 均可直接导入。
 */
export const APP_NAME = 'StreamX';
export const AGENT_VERSION = '0.1.0';
export const CLOUD_VERSION = '0.1.0';
export const DEFAULT_CLOUD_URL = 'https://streamx.cc.cd';
export const DEFAULT_LOCAL_PORT = 17892;
export const DEFAULT_LOCAL_BASE_URL = `http://127.0.0.1:${DEFAULT_LOCAL_PORT}`;

export const PLATFORMS = ['youtube', 'facebook', 'instagram', 'tiktok', 'x'];

export const PLATFORM_LABELS = {
  youtube: 'YouTube',
  facebook: 'Facebook',
  instagram: 'Instagram',
  tiktok: 'TikTok',
  x: 'X (Twitter)',
};

export const TARGET_TYPE = {
  youtube: 'channel',
  facebook: 'page',
  instagram: 'account',
  tiktok: 'account',
  x: 'account',
};

export const PLATFORM_LOGIN_URLS = {
  youtube: 'https://accounts.google.com/ServiceLogin?service=youtube',
  facebook: 'https://www.facebook.com/login',
  instagram: 'https://www.instagram.com/accounts/login/',
  tiktok: 'https://www.tiktok.com/login',
  x: 'https://x.com/i/flow/login',
};

export const ACCOUNT_STATUSES = ['UNKNOWN', 'CHECKING', 'ONLINE', 'NEEDS_LOGIN', 'CHECK_FAILED', 'OFFLINE'];

export const JOB_STATUSES = [
  'PENDING',
  'ASSIGNED',
  'OPENING',
  'UPLOADING',
  'FILLING',
  'SUBMITTING',
  'VERIFYING',
  'SUCCESS',
  'FAILED',
  'NEEDS_MANUAL',
  'NEEDS_LOGIN',
  'UNVERIFIED',
  'CANCELLED',
];

export const ACTIVE_JOB_STATUSES = ['ASSIGNED', 'OPENING', 'UPLOADING', 'FILLING', 'SUBMITTING', 'VERIFYING'];
export const TERMINAL_JOB_STATUSES = ['SUCCESS', 'FAILED', 'NEEDS_MANUAL', 'NEEDS_LOGIN', 'UNVERIFIED', 'CANCELLED'];
export const SUBMITTED_JOB_STATUSES = ['SUBMITTING', 'VERIFYING'];

export const BATCH_STATUSES = ['QUEUED', 'RUNNING', 'PARTIAL', 'SUCCESS', 'FAILED', 'NEEDS_MANUAL', 'CANCELLED'];
export const BIND_STATUSES = ['PENDING', 'OPENING', 'WAITING_LOGIN', 'DETECTED', 'CONFIRMED', 'CANCELLED', 'EXPIRED', 'FAILED'];
export const ACTIVE_BIND_STATUSES = ['OPENING', 'WAITING_LOGIN', 'DETECTED'];

export const LIMITS = {
  maxConcurrentDefault: 2,
  maxConcurrentMin: 1,
  maxConcurrentMax: 4,
  intervalMinDefault: 60,
  intervalMaxDefault: 180,
  intervalMinFloor: 30,
  intervalMinCeil: 300,
  intervalMaxCeil: 600,
  maxVideoBytes: 1024 * 1024 * 1024,
  evidenceCloudMaxBytes: 80 * 1024,
  maxAccountsPerDevice: 30,
  maxJobsPerBatch: 50,
  pairingCodeTtlSec: 600,
  bindSessionTtlSec: 900,
  jobLeaseMs: 25 * 60 * 1000,
  checkLeaseMs: 3 * 60 * 1000,
  heartbeatOfflineMs: 90 * 1000,
};

export const ERROR_CODES = {
  E_AUTH_REQUIRED: '未登录或会话已过期',
  E_INVALID_CREDENTIALS: '用户名或密码错误',
  E_DEVICE_AUTH: '设备未配对或凭证无效',
  E_NOT_FOUND: '资源不存在',
  E_VALIDATION: '参数校验失败',
  E_CONFLICT: '状态冲突',
  E_PAIRING_CODE: '配对码无效或已过期',
  E_CROSS_DEVICE: '跨设备任务需要先开启 R2 临时中转并完成上传',
  E_RELAY_UNAVAILABLE: '云端未启用 R2 临时中转',
  E_ACCOUNT_NOT_ONLINE: '账号当前不在线，请先检测或重新登录',
  E_CONTENT_MISSING: '本机找不到该视频文件',
};

export function platformLabel(platform) {
  return PLATFORM_LABELS[platform] || platform;
}

export function isPlatform(value) {
  return typeof value === 'string' && PLATFORMS.includes(value);
}

export function normalizeInterval(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return null;
  return Math.min(LIMITS.intervalMaxCeil, Math.max(0, n));
}

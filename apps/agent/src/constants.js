export const APP_NAME = 'StreamX';
export const AGENT_VERSION = '0.1.2';
export const DEFAULT_CLOUD_URL = 'https://streamx.cc.cd';
export const DEFAULT_PORT = 17892;
export const LOCAL_HOST = '127.0.0.1';

export const PLATFORMS = ['youtube', 'facebook', 'instagram', 'tiktok', 'x'];
export const PLATFORM_LABELS = {
  youtube: 'YouTube',
  facebook: 'Facebook',
  instagram: 'Instagram',
  tiktok: 'TikTok',
  x: 'X',
};
export const PLATFORM_LOGIN_URLS = {
  // 直接打开各平台登录页：YouTube 走 Google 登录后回到 Studio，便于识别频道身份
  youtube: 'https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fstudio.youtube.com%2F',
  facebook: 'https://www.facebook.com/login',
  instagram: 'https://www.instagram.com/accounts/login/',
  tiktok: 'https://www.tiktok.com/login',
  x: 'https://x.com/i/flow/login',
};

export const CHROME_VERSION = '159.0.8154.112';
export const CHROME_API_BASE = `https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}`;

export const MAX_VIDEO_BYTES = 1024 * 1024 * 1024;
export const EVIDENCE_MAX_BYTES = 80 * 1024;
export const RELAY_CHUNK_SIZE = 5 * 1024 * 1024;
export const MAX_RELAY_CHUNKS = 500;

export const IDLE_ENV_MIN_MS = 180 * 1000;
export const IDLE_ENV_MAX_MS = 300 * 1000;
// 单设备同时存活的 Chrome 环境上限：发布期间只保留当前任务环境 + 少量检查/绑定环境，避免 8 账号场景内存膨胀。
export const MAX_RUNNING_ENVS = 3;
export const EXTENSION_WAIT_CAP_MS = 25000;
export const JOB_TIMEOUT_MS = 25 * 60 * 1000;
export const BIND_SESSION_TTL_MS = 15 * 60 * 1000;
export const CHECK_TIMEOUT_MS = 3 * 60 * 1000;

export const AGENT_GIT_COMMIT = '';

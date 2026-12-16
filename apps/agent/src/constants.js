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
  youtube: 'https://www.youtube.com/',
  facebook: 'https://www.facebook.com/',
  instagram: 'https://www.instagram.com/accounts/login/',
  tiktok: 'https://www.tiktok.com/login',
  x: 'https://x.com/',
};

export const CHROME_VERSION = '131.0.6778.85';
export const CHROME_API_BASE = `https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}`;

export const MAX_VIDEO_BYTES = 1024 * 1024 * 1024;
export const EVIDENCE_MAX_BYTES = 80 * 1024;
export const RELAY_CHUNK_SIZE = 5 * 1024 * 1024;
export const MAX_RELAY_CHUNKS = 500;

export const IDLE_ENV_MIN_MS = 180 * 1000;
export const IDLE_ENV_MAX_MS = 300 * 1000;
export const EXTENSION_WAIT_CAP_MS = 25000;
export const JOB_TIMEOUT_MS = 25 * 60 * 1000;
export const BIND_SESSION_TTL_MS = 15 * 60 * 1000;
export const CHECK_TIMEOUT_MS = 3 * 60 * 1000;

export const AGENT_GIT_COMMIT = '';

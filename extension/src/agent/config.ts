/**
 * StreamX 环境配置。
 * 每个 Chrome 环境（独立 user-data-dir）由本地 Agent 通过 bootstrap 页面注入 envId / envSecret，
 * 仅存储在 chrome.storage.local，不保存平台密码。
 */
export const DEFAULT_LOCAL_URL = 'http://127.0.0.1:17892';

export interface EnvConfig {
  envId: string;
  envSecret: string;
  platform: string;
  baseUrl: string;
}

const ENV_KEYS = {
  envId: 'streamxEnvId',
  envSecret: 'streamxEnvSecret',
  platform: 'streamxEnvPlatform',
  baseUrl: 'streamxLocalBase',
};

export function normalizeBaseUrl(url?: string): string {
  return String(url || DEFAULT_LOCAL_URL).trim().replace(/\/+$/, '') || DEFAULT_LOCAL_URL;
}

export async function loadEnvConfig(): Promise<EnvConfig | null> {
  const stored = await chrome.storage.local.get(Object.values(ENV_KEYS));
  const envId = String(stored.streamxEnvId || '');
  const envSecret = String(stored.streamxEnvSecret || '');
  if (!envId || !envSecret) return null;
  return {
    envId,
    envSecret,
    platform: String(stored.streamxEnvPlatform || ''),
    baseUrl: normalizeBaseUrl(stored.streamxLocalBase),
  };
}

export async function saveEnvConfig(patch: Partial<EnvConfig>): Promise<void> {
  const current = (await loadEnvConfig()) || {
    envId: '',
    envSecret: '',
    platform: '',
    baseUrl: DEFAULT_LOCAL_URL,
  };
  const next = { ...current, ...patch };
  await chrome.storage.local.set({
    streamxEnvId: next.envId,
    streamxEnvSecret: next.envSecret,
    streamxEnvPlatform: next.platform,
    streamxLocalBase: normalizeBaseUrl(next.baseUrl),
  });
}

export async function clearEnvConfig(): Promise<void> {
  await chrome.storage.local.remove(Object.values(ENV_KEYS));
}

/* ---------- 兼容旧侧边栏组件的最小配置接口 ---------- */
export interface AgentConfig {
  baseUrl: string;
  profileId: string;
  token: string;
  enabled: boolean;
  instanceId: string;
}

export async function loadAgentConfig(): Promise<AgentConfig> {
  const stored = await chrome.storage.local.get([
    'agentBaseUrl',
    'agentProfileId',
    'agentToken',
    'agentEnabled',
    'agentInstanceId',
  ]);
  let instanceId = String(stored.agentInstanceId || '');
  if (!instanceId) {
    instanceId = crypto.randomUUID();
    await chrome.storage.local.set({ agentInstanceId: instanceId });
  }
  return {
    baseUrl: normalizeBaseUrl(stored.agentBaseUrl),
    profileId: String(stored.agentProfileId || ''),
    token: String(stored.agentToken || ''),
    enabled: Boolean(stored.agentEnabled),
    instanceId,
  };
}

export async function saveAgentConfig(patch: Partial<AgentConfig>): Promise<AgentConfig> {
  const current = await loadAgentConfig();
  const next: AgentConfig = { ...current, ...patch };
  await chrome.storage.local.set({
    agentBaseUrl: normalizeBaseUrl(next.baseUrl),
    agentProfileId: next.profileId,
    agentToken: next.token,
    agentEnabled: next.enabled,
  });
  return next;
}

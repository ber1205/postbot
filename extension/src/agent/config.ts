/**
 * Agent 本地配置：控制面地址、Profile、Token。
 * 只存储在 chrome.storage.local，不保存平台密码。
 */
export const DEFAULT_CONTROL_URL = 'http://127.0.0.1:17890';

export interface AgentConfig {
  baseUrl: string;
  profileId: string;
  token: string;
  enabled: boolean;
  /** 当前浏览器实例唯一 ID，用于防止两个浏览器共用同一个 Profile */
  instanceId: string;
}

const DEFAULTS: AgentConfig = {
  baseUrl: DEFAULT_CONTROL_URL,
  profileId: 'A',
  token: 'dev-token-A',
  enabled: true,
  instanceId: '',
};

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
    baseUrl: String(stored.agentBaseUrl || DEFAULTS.baseUrl).replace(/\/+$/, ''),
    profileId: String(stored.agentProfileId || DEFAULTS.profileId),
    token: String(stored.agentToken || DEFAULTS.token),
    enabled: stored.agentEnabled === undefined ? DEFAULTS.enabled : Boolean(stored.agentEnabled),
    instanceId,
  };
}

export async function saveAgentConfig(patch: Partial<AgentConfig>): Promise<AgentConfig> {
  const current = await loadAgentConfig();
  const next: AgentConfig = { ...current, ...patch };
  await chrome.storage.local.set({
    agentBaseUrl: next.baseUrl.replace(/\/+$/, ''),
    agentProfileId: next.profileId,
    agentToken: next.token,
    agentEnabled: next.enabled,
  });
  return next;
}

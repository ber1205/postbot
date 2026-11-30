/**
 * 控制面 HTTP 客户端。所有请求只发往本地 127.0.0.1。
 */
import type { AgentConfig } from './config';

export interface ClaimedJob {
  id: string;
  traceId: string;
  platform: string;
  contentId: string;
  videoUrl: string;
  mediaType: string;
  title: string;
  description: string;
  coverUrl?: string | null;
  target?: { type?: string; id?: string; name?: string };
  options: { autoPublish?: boolean; visibility?: string; tags?: string[] };
  timeoutMs: number;
  attempt: number;
}

export interface AccountCheck {
  checkId: string;
  accountId: string;
  platform: string;
  targetType?: string;
  attempt: number;
  maxAttempts: number;
}

export interface CheckResultPayload {
  status: 'ONLINE' | 'NEEDS_LOGIN' | 'INCONCLUSIVE';
  displayName?: string;
  targets?: Array<{ type?: string; id?: string; name?: string; avatar?: string }>;
  errorCode?: string;
  errorMessage?: string;
  logs?: string[];
}

function headers(config: AgentConfig, withJson = true): Record<string, string> {
  const result: Record<string, string> = {
    'X-Profile-Id': config.profileId,
    'X-Agent-Token': config.token,
    'X-Agent-Instance': config.instanceId,
  };
  if (withJson) result['Content-Type'] = 'application/json';
  return result;
}

async function request(config: AgentConfig, path: string, init: RequestInit = {}) {
  const res = await fetch(`${config.baseUrl}${path}`, {
    ...init,
    headers: { ...headers(config, init.body !== undefined), ...(init.headers || {}) },
  });
  if (res.status === 204) return null;
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    throw Object.assign(new Error(data?.message || `HTTP ${res.status}`), {
      code: data?.code,
      status: res.status,
    });
  }
  return data;
}

export async function registerAgent(config: AgentConfig, extensionVersion: string) {
  return request(config, '/api/agent/register', {
    method: 'POST',
    body: JSON.stringify({
      profileId: config.profileId,
      token: config.token,
      instanceId: config.instanceId,
      extensionVersion,
      capabilities: ['video', 'draft', 'evidence', 'check-task'],
      protocolVersion: 1,
    }),
  });
}

export async function heartbeat(config: AgentConfig, payload: any) {
  return request(config, '/api/agent/heartbeat', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function claim(config: AgentConfig, waitSeconds = 25): Promise<{ job: ClaimedJob } | null> {
  return request(config, '/api/agent/claim', {
    method: 'POST',
    body: JSON.stringify({ maxJobs: 1, waitSeconds }),
  });
}

export async function reportStatus(config: AgentConfig, jobId: string, payload: any) {
  return request(config, `/api/agent/jobs/${jobId}/status`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function reportLog(
  config: AgentConfig,
  jobId: string,
  level: string,
  step: string,
  message: string
) {
  return request(config, `/api/agent/jobs/${jobId}/log`, {
    method: 'POST',
    body: JSON.stringify({ level, step, message }),
  });
}

export async function reportEvidence(
  config: AgentConfig,
  jobId: string,
  type: string,
  mime: string,
  dataBase64: string
) {
  return request(config, `/api/agent/jobs/${jobId}/evidence`, {
    method: 'POST',
    body: JSON.stringify({ type, mime, dataBase64 }),
  });
}

export async function reportAccount(config: AgentConfig, payload: any) {
  return request(config, '/api/agent/accounts/report', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/** 显式领取账号检测任务，避免依赖心跳批量触发 */
export async function claimCheck(
  config: AgentConfig,
  waitSeconds = 20
): Promise<{ check: AccountCheck } | null> {
  return request(config, '/api/agent/checks/claim', {
    method: 'POST',
    body: JSON.stringify({ waitSeconds }),
  });
}

export async function reportCheckResult(
  config: AgentConfig,
  checkId: string,
  payload: CheckResultPayload
) {
  return request(config, `/api/agent/checks/${checkId}/result`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function reportCheckEvidence(
  config: AgentConfig,
  checkId: string,
  type: string,
  mime: string,
  dataBase64: string
) {
  return request(config, `/api/agent/checks/${checkId}/evidence`, {
    method: 'POST',
    body: JSON.stringify({ type, mime, dataBase64 }),
  });
}

/**
 * 本地 StreamX Agent 协议客户端。
 * 扩展只与本机 http://127.0.0.1:17892 通信，由 Agent 统一转发云端并校验权限。
 */
import { normalizeBaseUrl, type EnvConfig } from './config';

export interface JobAccount {
  id: string;
  label?: string;
  targetType?: string;
  targetId?: string;
  targetName?: string;
  envId?: string;
  status?: string;
}

export interface JobContent {
  id: string;
  title: string;
  description?: string;
  filename: string;
  mime: string;
  size: number;
  durationMs?: number | null;
  hash?: string;
}

export interface JobPayload {
  id: string;
  batchId?: string;
  platform: string;
  attempt?: number;
  leaseId?: string;
  traceId?: string;
  timeoutMs?: number;
  content: JobContent;
  account: JobAccount;
  options?: {
    autoPublish?: boolean;
    visibility?: string;
    tags?: string[];
    [key: string]: any;
  };
  expectedIdentity?: {
    handle?: string;
    targetId?: string;
    targetName?: string;
    [key: string]: any;
  };
}

export interface BindCommand {
  type: 'BIND';
  envId?: string;
  sessionId: string;
  kind?: string;
  platform: string;
  label?: string;
  loginUrl?: string;
  account?: { id: string } | null;
  expiresAt?: string;
}

export interface CheckCommand {
  type: 'CHECK';
  envId?: string;
  checkId: string;
  accountId: string;
  platform: string;
  label?: string;
  targetId?: string;
  targetName?: string;
}

export interface JobCommand {
  type: 'JOB';
  envId?: string;
  jobId?: string;
  job: JobPayload;
  mediaUrl: string;
  loginUrl?: string;
}

export type ExtensionCommand = BindCommand | CheckCommand | JobCommand;

export interface BindSession {
  id: string;
  status: string;
  kind?: string;
  platform?: string;
  label?: string;
  accountId?: string | null;
  expiresAt?: string;
  error?: string;
  account?: {
    id: string;
    envId?: string;
    platform?: string;
    label?: string;
    targetId?: string;
    targetName?: string;
  } | null;
}

function headers(env: EnvConfig, withJson = true): Record<string, string> {
  const result: Record<string, string> = {
    'x-streamx-env-id': env.envId,
    'x-streamx-env-secret': env.envSecret,
  };
  if (withJson) result['content-type'] = 'application/json';
  return result;
}

async function request<T = any>(
  env: EnvConfig,
  path: string,
  init: RequestInit = {},
  timeoutMs = 30000
): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(1000, timeoutMs));
  try {
    const res = await fetch(`${normalizeBaseUrl(env.baseUrl)}${path}`, {
      ...init,
      signal: ctrl.signal,
      headers: { ...headers(env, init.body !== undefined), ...(init.headers || {}) },
    });
    const text = await res.text();
    let data: any = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!res.ok) {
      throw Object.assign(new Error(data?.message || `HTTP ${res.status}`), {
        code: data?.code || `HTTP_${res.status}`,
        status: res.status,
      });
    }
    return data as T;
  } finally {
    clearTimeout(timer);
  }
}

export async function hello(env: EnvConfig, version: string) {
  return request(env, '/local/extension/hello', {
    method: 'POST',
    body: JSON.stringify({ envId: env.envId, version, platform: env.platform }),
  });
}

export async function heartbeat(env: EnvConfig, version: string) {
  return request(env, '/local/extension/heartbeat', {
    method: 'POST',
    body: JSON.stringify({ envId: env.envId, version, platform: env.platform }),
  });
}

export async function nextCommand(
  env: EnvConfig,
  waitSeconds = 25
): Promise<{ ok: boolean; command: ExtensionCommand | null }> {
  return request(
    env,
    `/local/extension/next?envId=${encodeURIComponent(env.envId)}&wait=${waitSeconds}`,
    { method: 'GET' },
    (waitSeconds + 15) * 1000
  );
}

export async function reportStatus(env: EnvConfig, jobId: string, payload: Record<string, any>) {
  return request(env, `/local/extension/jobs/${encodeURIComponent(jobId)}/status`, {
    method: 'POST',
    body: JSON.stringify({ ...payload, envId: env.envId }),
  });
}

export async function reportLog(
  env: EnvConfig,
  jobId: string,
  level: string,
  step: string,
  message: string,
  detail?: any
) {
  return request(env, `/local/extension/jobs/${encodeURIComponent(jobId)}/log`, {
    method: 'POST',
    body: JSON.stringify({ envId: env.envId, level, step, message, detail }),
  });
}

export async function reportEvidence(
  env: EnvConfig,
  jobId: string,
  type: string,
  mime: string,
  dataBase64: string
) {
  return request(env, `/local/extension/jobs/${encodeURIComponent(jobId)}/evidence`, {
    method: 'POST',
    body: JSON.stringify({ envId: env.envId, type, mime, dataBase64 }),
  });
}

export async function reportCheckResult(
  env: EnvConfig,
  checkId: string,
  payload: Record<string, any>
) {
  return request(env, `/local/extension/checks/${encodeURIComponent(checkId)}/result`, {
    method: 'POST',
    body: JSON.stringify({ ...payload, envId: env.envId }),
  });
}

export async function reportBindResult(env: EnvConfig, payload: Record<string, any>) {
  return request(env, '/local/extension/bind/result', {
    method: 'POST',
    body: JSON.stringify({ ...payload, envId: env.envId }),
  });
}

export async function getBindSession(
  env: EnvConfig,
  sessionId: string
): Promise<{ ok: boolean; bindSession: BindSession | null }> {
  return request(
    env,
    `/local/extension/bind/${encodeURIComponent(sessionId)}?envId=${encodeURIComponent(env.envId)}`,
    { method: 'GET' }
  );
}

import type { Env } from './env';
import { ensureSchema, hashToken } from './schema';
import { json, nowIso, parseCookies } from './util';

export interface SessionUser {
  id: string;
  username: string;
  role: string;
}

export interface DeviceRow {
  id: string;
  owner_id: string;
  name: string;
  token_hash: string;
  platform: string | null;
  agent_version: string | null;
  extension_version: string | null;
  status: string;
  last_seen_at: string | null;
  settings_json: string;
  capabilities_json: string;
  info_json: string;
  created_at: string;
  updated_at: string;
}

/** 实时推送默认关闭，仅当 REALTIME=on 时启用 */
export function realtimeEnabled(env: Env): boolean {
  return String(env.REALTIME || '').trim().toLowerCase() === 'on';
}

export async function notifyOwner(
  env: Env,
  ownerId: string,
  type: string,
  deviceId?: string | null,
  data?: unknown
): Promise<void> {
  if (!realtimeEnabled(env)) return;
  try {
    const id = env.ROOM.idFromName(`owner:${ownerId}`);
    const stub = env.ROOM.get(id);
    await stub.fetch('https://room.internal/notify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ownerId, type, deviceId: deviceId || null, data: data || null }),
    });
  } catch (error) {
    console.warn('[room] notify failed', error);
  }
}

export async function wakeWait(
  env: Env,
  ownerId: string,
  deviceId: string,
  timeoutMs: number
): Promise<boolean> {
  if (!realtimeEnabled(env)) {
    // 关闭实时推送时不做房间唤醒，由调用方按轮询节奏自行等待
    return false;
  }
  try {
    const id = env.ROOM.idFromName(`owner:${ownerId}`);
    const stub = env.ROOM.get(id);
    const res = await stub.fetch('https://room.internal/wait', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ownerId, deviceId, timeoutMs }),
    });
    const data: any = await res.json().catch(() => ({}));
    return Boolean(data.notified);
  } catch (error) {
    console.warn('[room] wait failed', error);
    await new Promise((r) => setTimeout(r, Math.min(timeoutMs, 3000)));
    return false;
  }
}

export async function getSessionUser(req: Request, env: Env): Promise<SessionUser | null> {
  await ensureSchema(env);
  const cookies = parseCookies(req);
  let token = cookies['streamx_session'] || '';
  if (!token) {
    const auth = req.headers.get('authorization') || '';
    if (auth.toLowerCase().startsWith('bearer ')) token = auth.slice(7).trim();
  }
  if (!token) return null;
  const tokenHash = await hashToken(token);
  const now = nowIso();
  const row = await env.DB.prepare(
    `SELECT s.token_hash, s.expires_at, u.id, u.username, u.role, u.disabled
     FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`
  )
    .bind(tokenHash)
    .first<any>();
  if (!row) return null;
  if (row.expires_at <= now || Number(row.disabled) === 1) {
    await env.DB.prepare(`DELETE FROM sessions WHERE token_hash = ?`).bind(tokenHash).run().catch(() => undefined);
    return null;
  }
  // 每 5 分钟更新一次 last_seen_at，避免每请求都写库
  const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  await env.DB.prepare(`UPDATE sessions SET last_seen_at = ? WHERE token_hash = ? AND last_seen_at < ?`)
    .bind(now, tokenHash, fiveMinAgo)
    .run()
    .catch(() => undefined);
  return { id: row.id, username: row.username, role: row.role };
}

export async function getDeviceByAuth(req: Request, env: Env): Promise<DeviceRow | null> {
  await ensureSchema(env);
  const deviceId = req.headers.get('x-device-id') || '';
  const token = req.headers.get('x-device-token') || '';
  if (!deviceId || !token) return null;
  const tokenHash = await hashToken(token);
  const row = await env.DB.prepare(`SELECT * FROM devices WHERE id = ?`).bind(deviceId).first<DeviceRow>();
  if (!row) return null;
  // 常量时间比较
  if (row.token_hash.length !== tokenHash.length) return null;
  let diff = 0;
  for (let i = 0; i < tokenHash.length; i++) diff |= row.token_hash.charCodeAt(i) ^ tokenHash.charCodeAt(i);
  if (diff !== 0) return null;
  return row;
}

export interface DeviceSettings {
  maxConcurrent: number;
  intervalMin: number;
  intervalMax: number;
}

export function getDeviceSettings(row: { settings_json?: string | null }): DeviceSettings {
  let raw: any = {};
  try {
    raw = JSON.parse(row.settings_json || '{}');
  } catch {
    raw = {};
  }
  const maxConcurrent = Math.min(4, Math.max(1, Math.round(Number(raw.maxConcurrent) || 2)));
  let intervalMin = Math.min(300, Math.max(30, Math.round(Number(raw.intervalMin) || 60)));
  let intervalMax = Math.min(600, Math.max(30, Math.round(Number(raw.intervalMax) || 180)));
  if (intervalMax < intervalMin) intervalMax = intervalMin;
  return { maxConcurrent, intervalMin, intervalMax };
}

export function unauth(): Response {
  return json({ code: 'E_AUTH_REQUIRED', message: '未登录或会话已过期' }, 401);
}

export function deviceUnauth(): Response {
  return json({ code: 'E_DEVICE_AUTH', message: '设备未配对或凭证无效' }, 401);
}

export function parseJsonSafe<T = any>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

import type { Env } from './env';
import {
  getDeviceByAuth,
  getDeviceSettings,
  notifyOwner,
  parseJsonSafe,
  realtimeEnabled,
  wakeWait,
  type DeviceRow,
} from './context';
import { ensureSchema, hashToken, issueDeviceToken, newIdSafe } from './schema';
import { refreshBatch, resumeNeedsLoginJobs } from './api-console';
import { AT_TIME_GRACE_MS, IMMEDIATE_GRACE_MS, applyJobSlotOutcome, isScheduledVerified, markSlotsReserved } from './schedule';
import { syncLedger } from './quota-ledger';
import { recordCleanupLedger, recordPublishCoverage } from './supply';
import { extractPlatformPostId } from './platform-identity';
import { queueOfflineAccountChecks } from './account-health';
import { extensionIdentityAllowed } from './version-gate';
import {
  addMs,
  base64ToBytes,
  bytesToBase64,
  clampInt,
  fail,
  json,
  normalizePairingCode,
  nowIso,
  readJson,
  sha256Hex,
} from './util';

const ACTIVE_STATUSES = ['ASSIGNED', 'OPENING', 'UPLOADING', 'FILLING', 'SUBMITTING', 'VERIFYING'];
const INCOMING_JOB_STATUSES = ['OPENING', 'UPLOADING', 'FILLING', 'SUBMITTING', 'VERIFYING', 'SUCCESS', 'FAILED', 'NEEDS_MANUAL', 'NEEDS_LOGIN', 'UNVERIFIED', 'CANCELLED'];
const TERMINAL = ['SUCCESS', 'FAILED', 'NEEDS_MANUAL', 'NEEDS_LOGIN', 'UNVERIFIED', 'CANCELLED'];

function deviceViewPublic(row: any) {
  return {
    id: row.id,
    name: row.name,
    platform: row.platform || '',
    settings: getDeviceSettings(row),
    createdAt: row.created_at,
  };
}

async function handlePair(req: Request, env: Env): Promise<Response> {
  const body = await readJson<any>(req);
  const code = normalizePairingCode(body.code);
  const name = String(body.name || '').trim().slice(0, 60) || 'StreamX Agent';
  if (code.length !== 8) return fail(400, 'E_PAIRING_CODE', '配对码格式不正确');
  const codeHash = await sha256Hex(`streamx-pair:${code}`);
  const now = nowIso();
  const row = await env.DB.prepare(
    `SELECT * FROM pairing_codes WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?`
  )
    .bind(codeHash, now)
    .first<any>();
  if (!row) return fail(401, 'E_PAIRING_CODE', '配对码无效、已使用或已过期');
  const deviceId = newIdSafe('dev');
  const { token, tokenHash } = await issueDeviceToken();
  await env.DB.prepare(
    `INSERT INTO devices (id, owner_id, name, token_hash, platform, agent_version, extension_version, extension_build_hash, status, last_seen_at,
     settings_json, capabilities_json, info_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ONLINE', ?, '{}', '{}', '{}', ?, ?)`
  )
    .bind(
      deviceId,
      row.owner_id,
      name,
      tokenHash,
      String(body.os || '').slice(0, 40),
      String(body.agentVersion || '').slice(0, 40),
      String(body.extensionVersion || '').slice(0, 40),
      String(body.extensionBuildHash || '').slice(0, 80),
      now,
      now,
      now
    )
    .run();
  await env.DB.prepare(`UPDATE pairing_codes SET used_at = ?, used_by_device = ? WHERE id = ?`).bind(now, deviceId, row.id).run();
  await notifyOwner(env, row.owner_id, 'devices', deviceId);
  const device = await env.DB.prepare(`SELECT * FROM devices WHERE id = ?`).bind(deviceId).first<any>();
  return json({ ok: true, deviceId, deviceToken: token, device: deviceViewPublic(device) }, 201);
}

export async function handleAgentApi(req: Request, env: Env, url: URL, parts: string[]): Promise<Response> {
  await ensureSchema(env);
  const method = req.method || 'GET';

  if (parts[2] === 'pair' && method === 'POST') return handlePair(req, env);

  const device = await getDeviceByAuth(req, env);
  if (!device) return fail(401, 'E_DEVICE_AUTH', '设备未配对或凭证无效');
  const ownerId = device.owner_id;

  const action = parts[2] || '';

  if (action === 'heartbeat' && method === 'POST') {
    return agentHeartbeat(req, env, url, device);
  }

  if (action === 'sync' && method === 'POST') {
    return agentSync(req, env, url, device);
  }

  if (action === 'jobs' && parts.length >= 5) {
    const jobId = parts[3];
    const sub = parts[4];
    if (sub === 'state' && method === 'GET') return agentJobState(env, device, jobId);
    if (sub === 'status' && method === 'POST') return agentJobStatus(req, env, device, jobId);
    if (sub === 'log' && method === 'POST') return agentJobLog(req, env, device, jobId);
    if (sub === 'evidence' && method === 'POST') return agentJobEvidence(req, env, device, jobId);
  }

  if (action === 'checks' && parts.length === 5 && parts[4] === 'result' && method === 'POST') {
    return agentCheckResult(req, env, device, parts[3]);
  }

  if (action === 'bind-sessions' && parts[3]) {
    const sessionId = parts[3];
    if (parts.length === 4 && method === 'GET') return agentBindGet(env, device, sessionId);
    if (parts.length === 5 && parts[4] === 'update' && method === 'POST') return agentBindUpdate(req, env, device, sessionId);
  }

  if (action === 'contents' && parts.length === 3 && method === 'POST') {
    return agentRegisterContent(req, env, device);
  }

  if (action === 'contents' && parts[3] === 'purgeable' && method === 'POST') {
    return agentContentsPurgeable(req, env, device);
  }

  if (action === 'contents' && parts[3] && parts[4] === 'purged' && method === 'POST') {
    return agentContentPurged(req, env, device, parts[3]);
  }

  if (action === 'relay' && parts[3]) {
    return handleRelay(req, env, url, parts, device, ownerId, method);
  }

  return fail(404, 'E_NOT_FOUND', '接口不存在');
}

async function touchDevice(env: Env, device: DeviceRow, patch: Record<string, any> = {}) {
  const wasOffline = device.status !== 'ONLINE';
  const now = nowIso();
  const fields: string[] = ['status = ?', 'last_seen_at = ?', 'updated_at = ?'];
  const binds: any[] = ['ONLINE', now, now];
  if (patch.platform !== undefined) {
    fields.push('platform = ?');
    binds.push(String(patch.platform || '').slice(0, 60));
  }
  if (patch.agentVersion !== undefined) {
    fields.push('agent_version = ?');
    binds.push(String(patch.agentVersion || '').slice(0, 40));
  }
  if (patch.extensionVersion !== undefined) {
    fields.push('extension_version = ?');
    binds.push(String(patch.extensionVersion || '').slice(0, 40));
  }
  if (patch.extensionBuildHash !== undefined) {
    fields.push('extension_build_hash = ?');
    binds.push(String(patch.extensionBuildHash || '').slice(0, 80));
  }
  if (patch.info !== undefined) {
    fields.push('info_json = ?');
    binds.push(JSON.stringify(patch.info || {}).slice(0, 4000));
  }
  if (patch.capabilities !== undefined) {
    fields.push('capabilities_json = ?');
    binds.push(JSON.stringify(patch.capabilities || {}).slice(0, 2000));
  }
  binds.push(device.id);
  await env.DB.prepare(`UPDATE devices SET ${fields.join(', ')} WHERE id = ?`).bind(...binds).run();
  device.status = 'ONLINE';
  device.last_seen_at = now;
  if (patch.extensionVersion !== undefined) device.extension_version = String(patch.extensionVersion || '').slice(0, 40);
  if (patch.extensionBuildHash !== undefined) device.extension_build_hash = String(patch.extensionBuildHash || '').slice(0, 80);
  if (patch.agentVersion !== undefined) device.agent_version = String(patch.agentVersion || '').slice(0, 40);

  // R5 + v2.3 FIX-23.1：设备在线并不等于账号已恢复。恢复在线时立即补检；
  // 设备一直在线时也每 5 分钟补检一次 OFFLINE/CHECK_FAILED 账号（真实 check，不伪造 ONLINE）。
  const lastSweep = Date.parse(String(device.last_account_check_sweep_at || '')) || 0;
  const sweepDue = wasOffline || !lastSweep || Date.now() - lastSweep > 5 * 60 * 1000;
  if (sweepDue) {
    try {
      await queueOfflineAccountChecks(env, { ownerId: device.owner_id, deviceId: device.id, limit: 30 });
      await env.DB.prepare(`UPDATE devices SET last_account_check_sweep_at = ? WHERE id = ?`).bind(now, device.id).run();
      device.last_account_check_sweep_at = now;
    } catch (error) {
      console.warn('[account-health] heartbeat queue failed', error);
    }
  }
}

async function agentHeartbeat(req: Request, env: Env, url: URL, device: DeviceRow): Promise<Response> {
  const body = await readJson<any>(req).catch(() => ({}));
  await touchDevice(env, device, {
    platform: body.platform,
    agentVersion: body.agentVersion,
    extensionVersion: body.extensionVersion,
    extensionBuildHash: body.extensionBuildHash,
    info: body.info,
    capabilities: body.capabilities,
  });
  const fresh = await env.DB.prepare(`SELECT * FROM devices WHERE id = ?`).bind(device.id).first<any>();
  return json({
    ok: true,
    serverTime: nowIso(),
    device: deviceViewPublic(fresh),
    host: url.origin,
  });
}

export async function recoverStale(env: Env, ownerId: string): Promise<void> {
  const now = nowIso();
  const staleJobs = (await env.DB.prepare(
    `SELECT * FROM jobs WHERE owner_id = ? AND status IN ('ASSIGNED','OPENING','UPLOADING','FILLING','SUBMITTING','VERIFYING')
     AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? LIMIT 50`
  )
    .bind(ownerId, now)
    .all<any>()).results || [];
  const touchedBatches = new Set<string>();
  for (const job of staleJobs) {
    if (job.status === 'SUBMITTING' || job.status === 'VERIFYING') {
      // 提交阶段失联：绝不自动重发，转待人工核对
      await env.DB.prepare(
        `UPDATE jobs SET status = 'UNVERIFIED', step = '设备失联', message = '提交阶段设备失联，请人工核对平台是否已发布',
         error_code = 'E_LEASE_EXPIRED', error_message = '提交阶段设备失联，请人工核对后决定是否重试', lease_id = NULL, lease_expires_at = NULL,
         finished_at = ?, updated_at = ? WHERE id = ? AND status = ?`
      )
        .bind(now, now, job.id, job.status)
        .run();
      touchedBatches.add(job.batch_id);
    } else if (Number(job.attempt) < Number(job.max_attempts)) {
      await env.DB.prepare(
        `UPDATE jobs SET status = 'PENDING', step = '设备失联，重新排队', message = NULL, lease_id = NULL, lease_expires_at = NULL,
         not_before = ?, updated_at = ? WHERE id = ? AND status = ?`
      )
        .bind(addMs(5000 + Math.floor(Math.random() * 10000)), now, job.id, job.status)
        .run();
      touchedBatches.add(job.batch_id);
    } else {
      await env.DB.prepare(
        `UPDATE jobs SET status = 'FAILED', step = '设备失联', error_code = 'E_LEASE_EXPIRED', error_message = '设备失联导致任务失败',
         lease_id = NULL, lease_expires_at = NULL, finished_at = ?, updated_at = ? WHERE id = ? AND status = ?`
      )
        .bind(now, now, job.id, job.status)
        .run();
      touchedBatches.add(job.batch_id);
    }
  }

  const staleBinds = (await env.DB.prepare(
    `SELECT id, device_id FROM bind_sessions WHERE owner_id = ? AND status IN ('PENDING','OPENING','WAITING_LOGIN','DETECTED') AND expires_at <= ? LIMIT 50`
  )
    .bind(ownerId, now)
    .all<any>()).results || [];
  for (const b of staleBinds) {
    await env.DB.prepare(`UPDATE bind_sessions SET status = 'EXPIRED', error = COALESCE(error, '会话超时'), updated_at = ? WHERE id = ?`).bind(now, b.id).run();
    await notifyOwner(env, ownerId, 'bind', b.device_id, { sessionId: b.id, status: 'EXPIRED' });
  }

  const staleChecks = (await env.DB.prepare(
    `SELECT * FROM account_checks WHERE owner_id = ? AND status = 'RUNNING' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? LIMIT 50`
  )
    .bind(ownerId, now)
    .all<any>()).results || [];
  for (const c of staleChecks) {
    await env.DB.prepare(
      `UPDATE account_checks SET status = 'FAILED', error_code = 'E_LEASE_EXPIRED', error_message = '设备失联导致检测超时',
       finished_at = ?, updated_at = ? WHERE id = ? AND status = 'RUNNING'`
    )
      .bind(now, now, c.id)
      .run();
    await env.DB.prepare(
      `UPDATE accounts SET status = 'CHECK_FAILED', last_check_at = ?, last_error = ?, updated_at = ? WHERE id = ? AND status = 'CHECKING'`
    )
      .bind(now, '设备失联导致检测超时', now, c.account_id)
      .run();
    await notifyOwner(env, ownerId, 'accounts', c.device_id, { checkId: c.id });
  }

  for (const batchId of touchedBatches) await refreshBatch(env, batchId);
}

async function claimTask(env: Env, device: DeviceRow): Promise<any | null> {
  const ownerId = device.owner_id;
  const settings = getDeviceSettings(device);
  const now = nowIso();

  const activeJobs = await env.DB.prepare(
    `SELECT COUNT(*) AS c FROM jobs WHERE device_id = ? AND status IN ('ASSIGNED','OPENING','UPLOADING','FILLING','SUBMITTING','VERIFYING') AND lease_expires_at > ?`
  )
    .bind(device.id, now)
    .first<any>();
  const activeBinds = await env.DB.prepare(
    `SELECT COUNT(*) AS c FROM bind_sessions WHERE device_id = ? AND status IN ('OPENING','WAITING_LOGIN','DETECTED') AND expires_at > ?`
  )
    .bind(device.id, now)
    .first<any>();
  const activeChecks = await env.DB.prepare(
    `SELECT COUNT(*) AS c FROM account_checks WHERE device_id = ? AND status = 'RUNNING' AND lease_expires_at > ?`
  )
    .bind(device.id, now)
    .first<any>();
  const active = Number(activeJobs?.c || 0) + Number(activeBinds?.c || 0) + Number(activeChecks?.c || 0);
  if (active >= settings.maxConcurrent) return null;

  // 1) 绑定/重登会话优先
  const bind = await env.DB.prepare(
    `SELECT * FROM bind_sessions WHERE device_id = ? AND status = 'PENDING' AND expires_at > ? ORDER BY created_at ASC LIMIT 1`
  )
    .bind(device.id, now)
    .first<any>();
  if (bind) {
    const res = await env.DB.prepare(
      `UPDATE bind_sessions SET status = 'OPENING', updated_at = ? WHERE id = ? AND status = 'PENDING'`
    )
      .bind(now, bind.id)
      .run();
    if (Number(res.meta?.changes || 0) === 1) {
      await notifyOwner(env, ownerId, 'bind', device.id, { sessionId: bind.id });
      return {
        kind: 'BIND',
        bindSession: {
          id: bind.id,
          kind: bind.kind,
          platform: bind.platform,
          label: bind.label || '',
          accountId: bind.account_id || null,
          expiresAt: bind.expires_at,
        },
      };
    }
  }

  // 2) 账号检测
  const check = await env.DB.prepare(
    `SELECT c.id, c.account_id, c.platform, a.label, a.target_id, a.target_name, a.env_id
     FROM account_checks c JOIN accounts a ON a.id = c.account_id
     WHERE c.device_id = ? AND c.status = 'PENDING' AND a.enabled = 1 ORDER BY c.requested_at ASC LIMIT 1`
  )
    .bind(device.id)
    .first<any>();
  if (check) {
    const lease = addMs(3 * 60 * 1000);
    const res = await env.DB.prepare(
      `UPDATE account_checks SET status = 'RUNNING', lease_expires_at = ?, started_at = ?, updated_at = ? WHERE id = ? AND status = 'PENDING'`
    )
      .bind(lease, now, now, check.id)
      .run();
    if (Number(res.meta?.changes || 0) === 1) {
      await notifyOwner(env, ownerId, 'accounts', device.id, { checkId: check.id });
      return {
        kind: 'CHECK',
        check: {
          id: check.id,
          checkId: check.id,
          accountId: check.account_id,
          platform: check.platform,
          label: check.label || '',
          targetId: check.target_id || '',
          targetName: check.target_name || '',
          envId: check.env_id || null,
        },
      };
    }
  }

  // 3) 发布任务（FIX-08：at_time 仅在 publish_at >= now-15min 且未超过计划日截止时可领取；native 仅未来可领取）
  const atTimeCutoff = new Date(Date.parse(now) - AT_TIME_GRACE_MS).toISOString();
  // 立即发布模式由 run-now 写入 immediate + planDayEndAt；给足队列消化时间，避免 15 分钟宽限把同批任务判死。
  const immediateCutoff = new Date(Date.parse(now) - IMMEDIATE_GRACE_MS).toISOString();
  // v2.3 FIX-23.3：旧扩展可以继续做 check/bind，但不能领取发布任务，避免旧 2.2.12 产生假成功。
  const job = !extensionIdentityAllowed(device.extension_version, device.extension_build_hash) ? null : await env.DB.prepare(
    `SELECT j.* FROM jobs j JOIN accounts a ON a.id = j.account_id
     WHERE j.owner_id = ? AND j.device_id = ? AND j.status = 'PENDING'
       AND COALESCE(j.cancel_requested, 0) = 0
       AND (j.not_before IS NULL OR j.not_before <= ?)
       AND (j.session_id IS NULL OR EXISTS (SELECT 1 FROM publish_sessions ps WHERE ps.id = j.session_id AND ps.status = 'RUNNING'))
       AND a.enabled = 1 AND a.status = 'ONLINE' AND a.owner_id = j.owner_id
       AND (a.next_allowed_at IS NULL OR a.next_allowed_at <= ?)
       AND NOT (j.platform = 'youtube' AND a.quota_limited_until IS NOT NULL AND a.quota_limited_until > ?)
       AND NOT EXISTS (SELECT 1 FROM jobs j2 WHERE j2.account_id = j.account_id AND j2.status IN ('ASSIGNED','OPENING','UPLOADING','FILLING','SUBMITTING','VERIFYING'))
       AND NOT EXISTS (SELECT 1 FROM bind_sessions b WHERE b.account_id = j.account_id AND b.status IN ('PENDING','OPENING','WAITING_LOGIN','DETECTED'))
       AND NOT EXISTS (SELECT 1 FROM account_checks c WHERE c.account_id = j.account_id AND c.status IN ('PENDING','RUNNING'))
       AND (
         j.publish_at IS NULL OR j.publish_at = ''
         OR (
           j.options_json NOT LIKE '%"nativeSchedule":true%' AND
           (
             (j.options_json LIKE '%"immediate":true%' AND j.publish_at >= ?)
             OR (j.options_json NOT LIKE '%"immediate":true%' AND j.publish_at >= ?)
           )
           AND ? <= COALESCE(json_extract(j.options_json, '$.planDayEndAt'), '9999-12-31T23:59:59.999Z')
         )
         OR (j.options_json LIKE '%"nativeSchedule":true%' AND j.publish_at > ?)
       )
     ORDER BY j.priority DESC, j.created_at ASC, j.id ASC LIMIT 1`
  )
    .bind(ownerId, device.id, now, now, now, immediateCutoff, atTimeCutoff, now, now)
    .first<any>();
  if (job) {
    const leaseId = newIdSafe('lease');
    const leaseExpires = addMs(25 * 60 * 1000);
    const res = await env.DB.prepare(
      `UPDATE jobs SET status = 'ASSIGNED', progress = 0, step = '设备已接单', message = NULL, attempt = attempt + 1,
       lease_id = ?, lease_expires_at = ?, started_at = COALESCE(started_at, ?), last_submit_at = ?,
       queue_wait_ms = ?, updated_at = ? WHERE id = ? AND status = 'PENDING'`
    )
      .bind(
        leaseId, leaseExpires, now, now,
        Math.max(0, Date.now() - Date.parse(String(job.publish_at || job.not_before || job.created_at || now))),
        now, job.id
      )
      .run();
    if (Number(res.meta?.changes || 0) === 1) {
      const updated = await env.DB.prepare(`SELECT * FROM jobs WHERE id = ?`).bind(job.id).first<any>();
      const content = await env.DB.prepare(`SELECT * FROM contents WHERE id = ?`).bind(updated.content_id).first<any>();
      const account = await env.DB.prepare(`SELECT * FROM accounts WHERE id = ?`).bind(updated.account_id).first<any>();
      await markSlotsReserved(env, ownerId, updated.id);
      await refreshBatch(env, updated.batch_id);
      await notifyOwner(env, ownerId, 'job', device.id, { jobId: updated.id });
      return {
        kind: 'JOB',
        job: {
          id: updated.id,
          batchId: updated.batch_id,
          platform: updated.platform,
          attempt: Number(updated.attempt || 1),
          traceId: updated.trace_id,
          leaseId,
          leaseExpiresAt: leaseExpires,
          timeoutMs: 25 * 60 * 1000,
          cancelRequested: Number(updated.cancel_requested || 0) === 1,
          content: content
            ? {
                id: content.id,
                title: content.title,
                description: content.description || '',
                filename: content.filename || '',
                mime: content.mime || '',
                size: Number(content.size || 0),
                hash: content.hash,
                durationMs: content.duration_ms || null,
                deviceId: content.device_id,
                relayStatus: content.relay_status,
                source: content.source || 'local',
                sourceRef: content.source_ref || '',
                language: content.language || '',
                dramaKey: content.drama_key || '',
                promoGoUrl: content.promo_go_url || '',
                promoLandingUrl: content.promo_landing_url || '',
                ownerSubId: content.owner_sub_id || '',
                apexSource: content.apex_source || '',
                apexBaseId: content.apex_base_id || '',
                attributionReady: content.attribution_ready === undefined || content.attribution_ready === null
                  ? true
                  : Number(content.attribution_ready) !== 0,
                coverKey: content.id,
                storageState: content.storage_state || 'READY',
              }
            : null,
          account: account
            ? {
                id: account.id,
                label: account.label || '',
                targetType: account.target_type,
                targetId: account.target_id || '',
                targetName: account.target_name || '',
                envId: account.env_id || null,
                status: account.status || '',
              }
            : null,
          options: parseJsonSafe(updated.options_json, {}),
          expectedIdentity: parseJsonSafe(updated.expected_identity_json, {}),
          publishAt: updated.publish_at || null,
          planId: updated.plan_id || null,
        },
      };
    }
  }

  return null;
}

async function agentSync(req: Request, env: Env, url: URL, device: DeviceRow): Promise<Response> {
  const body = await readJson<any>(req).catch(() => ({}));
  const waitSec = clampInt(body.waitSeconds, 0, 25, 25);
  await touchDevice(env, device, {
    platform: body.platform,
    agentVersion: body.agentVersion,
    extensionVersion: body.extensionVersion,
    extensionBuildHash: body.extensionBuildHash,
    info: body.info,
  });
  await recoverStale(env, device.owner_id);
  const deadline = Date.now() + waitSec * 1000;
  const realtime = realtimeEnabled(env);
  let loops = 0;
  while (true) {
    const task = await claimTask(env, device);
    if (task) return json({ ok: true, task, serverTime: nowIso() });
    const remaining = deadline - Date.now();
    if (remaining < 300 || waitSec <= 0) return json({ ok: true, task: null, serverTime: nowIso() });
    if (realtime) {
      if (loops >= 2) return json({ ok: true, task: null, serverTime: nowIso() });
      loops += 1;
      await wakeWait(env, device.owner_id, device.id, Math.min(25000, remaining));
    } else {
      // 实时推送关闭：在请求内按 5 秒节奏轮询，保持与原有长轮询一致的等待时长
      await new Promise((resolve) => setTimeout(resolve, Math.min(5000, Math.max(0, remaining - 300))));
    }
    if (Date.now() >= deadline) {
      const lastChance = await claimTask(env, device);
      return json({ ok: true, task: lastChance, serverTime: nowIso() });
    }
  }
}

async function agentJobState(env: Env, device: DeviceRow, jobId: string): Promise<Response> {
  const job = await env.DB.prepare(`SELECT id, status, cancel_requested, cancel_requested_at, step FROM jobs WHERE id = ? AND device_id = ? AND owner_id = ?`)
    .bind(jobId, device.id, device.owner_id)
    .first<any>();
  if (!job) return fail(404, 'E_NOT_FOUND', '任务不存在');
  return json({
    ok: true,
    jobId: job.id,
    status: job.status,
    cancelRequested: Number(job.cancel_requested || 0) === 1,
    cancelRequestedAt: job.cancel_requested_at || null,
    step: job.step || null,
  });
}

function jsonField(value: any, max = 6000): string | null {
  if (value === undefined || value === null) return null;
  try {
    return JSON.stringify(value).slice(0, max);
  } catch {
    return null;
  }
}

async function recordJobSubmission(
  env: Env,
  job: any,
  fields: {
    attempt: number;
    status: string;
    resultUrl: string;
    platformPostId: string;
    errorCode: string;
    errorMessage: string;
    submittedAt: string;
    finishedAt: string;
    mediaJson: string | null;
    readbackJson: string | null;
    baselineJson: string | null;
  }
): Promise<void> {
  const id = `sub_${String(job.id)}_${Math.max(1, Number(fields.attempt) || 1)}`;
  await env.DB.prepare(
    `INSERT OR REPLACE INTO job_submissions
      (id, owner_id, job_id, attempt, account_id, platform, status, result_url, platform_post_id, error_code, error_message, submitted_at, finished_at, detail_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id,
      job.owner_id,
      job.id,
      Math.max(1, Number(fields.attempt) || 1),
      job.account_id || '',
      job.platform || '',
      fields.status,
      fields.resultUrl || '',
      fields.platformPostId || '',
      fields.errorCode || '',
      fields.errorMessage || '',
      fields.submittedAt || '',
      fields.finishedAt || '',
      JSON.stringify({ media: fields.mediaJson, readback: fields.readbackJson, baseline: fields.baselineJson }).slice(0, 8000),
      nowIso()
    )
    .run()
    .catch((error) => console.warn('[job_submissions] insert failed', error));
}

async function agentJobStatus(req: Request, env: Env, device: DeviceRow, jobId: string): Promise<Response> {
  const body = await readJson<any>(req);
  const status = String(body.status || '');
  if (!INCOMING_JOB_STATUSES.includes(status)) return fail(400, 'E_VALIDATION', '不支持的任务状态');
  const job = await env.DB.prepare(`SELECT * FROM jobs WHERE id = ? AND device_id = ? AND owner_id = ?`)
    .bind(jobId, device.id, device.owner_id)
    .first<any>();
  if (!job) return fail(404, 'E_NOT_FOUND', '任务不存在');
  if (TERMINAL.includes(job.status)) {
    if (job.status === status) return json({ ok: true, duplicate: true });
    return fail(409, 'E_CONFLICT', '任务已结束');
  }
  if (job.lease_id && body.leaseId && body.leaseId !== job.lease_id) return fail(409, 'E_CONFLICT', '租约不匹配');
  const now = nowIso();
  const jobOptions = parseJsonSafe(job.options_json, {}) as any;
  const nativeRequested = Boolean(jobOptions?.nativeSchedule);
  const visibility = body.visibility !== undefined ? String(body.visibility || '').slice(0, 60) : '';
  const scheduledAt = body.scheduledAt !== undefined ? String(body.scheduledAt || '').slice(0, 40) : '';
  const scheduleVerifiedFlag = body.scheduleVerified === true || body.scheduleVerified === 1 || body.scheduleVerified === 'true';
  // 服务端兜底：原生排期任务必须回读确认“已排期”才算成功；否则转 NEEDS_MANUAL，不占额度、不伪造成功
  let effectiveStatus = status;
  let overrideErrorCode: string | null = null;
  let overrideErrorMessage: string | null = null;
  if (nativeRequested && status === 'SUCCESS' && !isScheduledVerified({ visibility, scheduleVerified: scheduleVerifiedFlag })) {
    effectiveStatus = 'NEEDS_MANUAL';
    overrideErrorCode = 'E_SCHEDULE_NOT_VERIFIED';
    overrideErrorMessage = `原生排期未回读确认（平台状态：${visibility || '未知'}），未计入已排期与额度，请人工核对`;
  }
  // FIX-08：停止请求在开始上传前生效；已进入上传（UPLOADING/FILLING/SUBMITTING/VERIFYING）不打断，按真实结果回写
  const uploadStarted = ['UPLOADING', 'FILLING', 'SUBMITTING', 'VERIFYING'].includes(status);
  if (
    Number(job.cancel_requested || 0) === 1 &&
    !uploadStarted &&
    !TERMINAL.includes(effectiveStatus) &&
    !(overrideErrorCode === 'E_SCHEDULE_NOT_VERIFIED')
  ) {
    effectiveStatus = 'CANCELLED';
    overrideErrorCode = 'E_STOP_REQUESTED';
    overrideErrorMessage = '会话已请求停止，任务尚未开始上传，已取消';
  }
  const statusForWrite = effectiveStatus;
  const progress = statusForWrite === 'SUCCESS' ? 100 : clampInt(body.progress, 0, 99, Number(job.progress) || 0);
  const stepRaw =
    overrideErrorCode === 'E_SCHEDULE_NOT_VERIFIED'
      ? '原生排期未确认'
      : overrideErrorCode === 'E_STOP_REQUESTED'
        ? '已按停止请求取消'
        : String(body.step || body.message || statusForWrite).slice(0, 120);
  const message =
    overrideErrorMessage !== null
      ? overrideErrorMessage
      : body.message !== undefined
        ? String(body.message || '').slice(0, 500)
        : job.message;
  const isTerminal = TERMINAL.includes(statusForWrite);
  const resourceErrorCode =
    overrideErrorCode !== null
      ? overrideErrorCode
      : body.errorCode !== undefined
        ? String(body.errorCode || '').slice(0, 80)
        : '';
  // v2.3 FIX-23.11：资源自检失败（内存/WUDFHost）不是平台发布失败，不消耗 attempt。
  if (statusForWrite === 'FAILED' && ['E_SYSTEM_MEMORY', 'E_WUDF_MEMORY'].includes(resourceErrorCode)) {
    const retryAt = addMs(5 * 60 * 1000);
    await env.DB.prepare(
      `UPDATE jobs SET status = 'PENDING', attempt = CASE WHEN attempt > 0 THEN attempt - 1 ELSE 0 END,
       progress = 0, step = '等待资源恢复', message = ?, error_code = ?, error_message = ?,
       lease_id = NULL, lease_expires_at = NULL, started_at = NULL, not_before = ?, updated_at = ?
       WHERE id = ? AND owner_id = ?`
    )
      .bind(
        `资源自检失败，5 分钟后重排（不消耗 attempt）：${String(message || resourceErrorCode).slice(0, 180)}`,
        resourceErrorCode,
        String(message || '').slice(0, 1000),
        retryAt,
        now,
        jobId,
        device.owner_id
      )
      .run();
    if (job.batch_id) await refreshBatch(env, job.batch_id).catch(() => undefined);
    return json({ ok: true, requeued: true, errorCode: resourceErrorCode, retryAt });
  }
  const mediaJson = jsonField(body.media);
  const readbackJson = jsonField(body.readback);
  const baselineJson = jsonField(body.baseline);
  const platformPostId = String(body.platformPostId || extractPlatformPostId(job.platform, body.resultUrl !== undefined ? body.resultUrl : job.result_url) || '').slice(0, 120);

  if (isTerminal) {
    const resultUrl = body.resultUrl !== undefined ? String(body.resultUrl || '').slice(0, 500) : job.result_url;
    const errorCode = overrideErrorCode !== null ? overrideErrorCode : body.errorCode !== undefined ? String(body.errorCode || '').slice(0, 80) : null;
    const errorMessage = overrideErrorMessage !== null ? overrideErrorMessage : body.errorMessage !== undefined ? String(body.errorMessage || '').slice(0, 1000) : null;
    const lastSubmitAt = job.last_submit_at || now;
    const platformWaitMs = Math.max(0, Date.now() - Date.parse(String(job.started_at || job.last_submit_at || now)));
    await env.DB.prepare(
      `UPDATE jobs SET status = ?, progress = ?, step = ?, message = ?, result_url = ?, error_code = ?, error_message = ?,
       platform_post_id = COALESCE(?, platform_post_id), media_json = COALESCE(?, media_json), readback_json = COALESCE(?, readback_json),
       baseline_json = COALESCE(?, baseline_json), last_submit_at = COALESCE(?, last_submit_at), platform_wait_ms = ?,
       lease_id = NULL, lease_expires_at = NULL, finished_at = ?, updated_at = ? WHERE id = ?`
    )
      .bind(
        statusForWrite, progress, stepRaw, message || null, resultUrl || null, errorCode, errorMessage,
        platformPostId || null, mediaJson, readbackJson, baselineJson, lastSubmitAt, platformWaitMs,
        now, now, jobId
      )
      .run();
    await recordJobSubmission(env, job, {
      attempt: Number(job.attempt || 1),
      status: statusForWrite,
      resultUrl: String(resultUrl || ''),
      platformPostId,
      errorCode: String(errorCode || ''),
      errorMessage: String(errorMessage || ''),
      submittedAt: lastSubmitAt,
      finishedAt: now,
      mediaJson,
      readbackJson,
      baselineJson,
    });
    if (job.platform === 'youtube' && statusForWrite === 'SUCCESS') {
      await env.DB.prepare(
        `UPDATE accounts SET quota_limited_until = NULL, quota_reason = NULL, quota_platform = NULL, updated_at = ? WHERE id = ? AND owner_id = ?`
      ).bind(now, job.account_id, device.owner_id).run().catch(() => undefined);
    }

    const settings = getDeviceSettings(device);
    const waitMs = (settings.intervalMin + Math.floor(Math.random() * (settings.intervalMax - settings.intervalMin + 1))) * 1000;
    const nextAllowed = addMs(waitMs);
    const accountFields = ['last_job_at = ?', 'next_allowed_at = ?', 'updated_at = ?'];
    const accountBinds: any[] = [now, nextAllowed, now];
    if (statusForWrite === 'SUCCESS') {
      accountFields.push('last_online_at = ?');
      accountBinds.push(now);
    }
    if (statusForWrite === 'NEEDS_LOGIN') {
      accountFields.push(`status = 'NEEDS_LOGIN'`, 'last_error = ?');
      accountBinds.push(errorMessage || '发布时需要重新登录');
    }
    accountBinds.push(job.account_id, device.owner_id);
    await env.DB.prepare(`UPDATE accounts SET ${accountFields.join(', ')} WHERE id = ? AND owner_id = ?`)
      .bind(...accountBinds)
      .run();
    await refreshBatch(env, job.batch_id);
    await env.DB.prepare(`UPDATE plan_items SET status = ?, updated_at = ? WHERE job_id = ? AND owner_id = ?`)
      .bind(statusForWrite, now, jobId, device.owner_id)
      .run()
      .catch(() => undefined);
    await upsertPublishRecord(env, device, job, {
      status: statusForWrite,
      resultUrl: resultUrl || '',
      errorCode: errorCode || '',
      errorMessage: errorMessage || '',
      finishedAt: now,
      copySnapshot: body.copySnapshot,
    }).catch((error) => console.warn('[publish_records] upsert failed', error));
    if (statusForWrite === 'SUCCESS') {
      await recordPublishCoverage(env, device.owner_id, job, statusForWrite, resultUrl || '').catch((error) =>
        console.warn('[coverage] write failed', error)
      );
    }
    // Phase 3：YouTube 当日上传限额已用尽 → 记录账号配额到期（预览/下一轮跳过），不暂停整个会话
    if (errorCode === 'E_UPLOAD_LIMIT') {
      try {
        const quotaUntil = addMs(24 * 60 * 60 * 1000);
        await env.DB.prepare(
          `UPDATE accounts SET quota_limited_until = ?, quota_reason = ?, quota_platform = 'youtube', updated_at = ? WHERE id = ? AND owner_id = ?`
        ).bind(quotaUntil, `YouTube 上传限额：${String(errorMessage || '').slice(0, 180)}`, now, job.account_id, device.owner_id).run();
      } catch (error) {
        console.warn('[quota] account quota state write failed', error);
      }
    }
    if (errorCode === 'E_UPLOAD_LIMIT' && job.session_id) {
      try {
        const quotaMsg = `YouTube 上传限额已用尽：${String(errorMessage || '').slice(0, 180)}（仅该 YouTube 任务失败，会话继续执行其他账号/任务）`;
        const warned = await env.DB.prepare(
          `UPDATE publish_sessions SET error = ?, updated_at = ? WHERE id = ? AND owner_id = ? AND status = 'RUNNING'`
        )
          .bind(quotaMsg, now, job.session_id, device.owner_id)
          .run();
        if (Number(warned.meta?.changes || 0) === 1) {
          await env.DB.prepare(
            `INSERT INTO session_events (id, owner_id, session_id, event, detail_json, created_at) VALUES (?, ?, ?, 'session.quota_warning', ?, ?)`
          )
            .bind(
              newIdSafe('sev'),
              device.owner_id,
              job.session_id,
              JSON.stringify({ platform: job.platform, accountId: job.account_id, jobId, errorCode, errorMessage: errorMessage || '' }).slice(0, 1500),
              now
            )
            .run();
        }
      } catch (error) {
        console.warn('[quota] pause session failed', error);
      }
    }
    // Phase 2：回写排期时段状态（原生排期确认后进入 SCHEDULED 并占用未来日期额度）
    try {
      const planItem = await env.DB.prepare(`SELECT id FROM plan_items WHERE job_id = ? AND owner_id = ?`)
        .bind(jobId, device.owner_id)
        .first<any>();
      await applyJobSlotOutcome(env, device.owner_id, job, planItem?.id || null, statusForWrite, {
        visibility,
        scheduledAt: scheduledAt || null,
        scheduleVerified: scheduleVerifiedFlag || isScheduledVerified({ visibility }),
      });
      await syncLedger(env, device.owner_id);
    } catch (error) {
      console.warn('[schedule] slot/ledger update failed', error);
    }
    await notifyOwner(env, device.owner_id, 'job', device.id, { jobId, status: statusForWrite });
  } else {
    const enteringSubmit = ['FILLING', 'SUBMITTING'].includes(statusForWrite) && !['FILLING', 'SUBMITTING'].includes(String(job.status || ''));
    await env.DB.prepare(
      `UPDATE jobs SET status = ?, progress = ?, step = ?, message = ?, lease_expires_at = ?,
       media_json = COALESCE(?, media_json), readback_json = COALESCE(?, readback_json), baseline_json = COALESCE(?, baseline_json),
       platform_post_id = COALESCE(?, platform_post_id), last_submit_at = COALESCE(?, last_submit_at), updated_at = ? WHERE id = ?`
    )
      .bind(
        statusForWrite, progress, stepRaw, message || null, addMs(25 * 60 * 1000),
        mediaJson, readbackJson, baselineJson, platformPostId || null, enteringSubmit ? now : null, now, jobId
      )
      .run();
    await notifyOwner(env, device.owner_id, 'job', device.id, { jobId, status: statusForWrite });
  }
  return json({ ok: true, status: statusForWrite, cancelled: statusForWrite === 'CANCELLED' });
}

async function agentJobLog(req: Request, env: Env, device: DeviceRow, jobId: string): Promise<Response> {
  const body = await readJson<any>(req).catch(() => ({}));
  const job = await env.DB.prepare(`SELECT id, owner_id, device_id FROM jobs WHERE id = ? AND device_id = ?`)
    .bind(jobId, device.id)
    .first<any>();
  if (!job) return fail(404, 'E_NOT_FOUND', '任务不存在');
  const level = String(body.level || 'INFO').toUpperCase().slice(0, 10);
  const step = body.step ? String(body.step).slice(0, 60) : null;
  const message = String(body.message || '').slice(0, 1500);
  if (!message) return fail(400, 'E_VALIDATION', '日志内容不能为空');
  await env.DB.prepare(
    `INSERT INTO job_events (id, owner_id, job_id, level, step, message, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(newIdSafe('evt'), job.owner_id, jobId, level, step, message, body.detail ? JSON.stringify(body.detail).slice(0, 2000) : null, nowIso())
    .run();
  return json({ ok: true });
}

async function agentJobEvidence(req: Request, env: Env, device: DeviceRow, jobId: string): Promise<Response> {
  const body = await readJson<any>(req);
  const job = await env.DB.prepare(`SELECT id, owner_id, device_id FROM jobs WHERE id = ? AND device_id = ?`)
    .bind(jobId, device.id)
    .first<any>();
  if (!job) return fail(404, 'E_NOT_FOUND', '任务不存在');
  const mime = String(body.mime || 'image/jpeg').toLowerCase();
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) return fail(400, 'E_VALIDATION', '仅支持图片缩略证据');
  const b64 = String(body.dataBase64 || '');
  if (!b64) return fail(400, 'E_VALIDATION', '缺少证据数据');
  const bytes = base64ToBytes(b64);
  if (bytes.length > 80 * 1024) return json({ ok: true, stored: false, reason: 'TOO_LARGE' });
  const count = await env.DB.prepare(`SELECT COUNT(*) AS c FROM evidence WHERE job_id = ?`).bind(jobId).first<any>();
  if (Number(count?.c || 0) >= 12) return json({ ok: true, stored: false, reason: 'LIMIT' });
  await env.DB.prepare(
    `INSERT INTO evidence (id, owner_id, job_id, type, mime, data_base64, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(newIdSafe('evd'), job.owner_id, jobId, String(body.type || 'SCREENSHOT').slice(0, 40), mime, bytesToBase64(bytes), bytes.length, nowIso())
    .run();
  await notifyOwner(env, job.owner_id, 'evidence', device.id, { jobId });
  return json({ ok: true, stored: true });
}

const MAX_CHECK_AUTO_REPAIR = 2;

/**
 * CHECK_FAILED 自动修复：检测失败/无结论时自动重新排队检测（最多 3 次）；仍失败进入 WAITING_USER 等人工处理。
 */
async function scheduleCheckAutoRepair(
  env: Env,
  device: DeviceRow,
  account: any,
  reason: string
): Promise<{ status: string; autoRetry: boolean; attempt: number }> {
  const now = nowIso();
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS c FROM account_checks
     WHERE account_id = ? AND owner_id = ? AND status IN ('FAILED','INCONCLUSIVE') AND finished_at >= ?`
  )
    .bind(account.id, device.owner_id, since)
    .first<any>();
  const failedCount = Number(row?.c || 0);
  const safeReason = String(reason || '检测未得到明确结果').slice(0, 220);
  if (failedCount <= MAX_CHECK_AUTO_REPAIR) {
    const checkId = newIdSafe('chk');
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO account_checks (id, owner_id, account_id, device_id, platform, status, requested_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?)`
      ).bind(checkId, device.owner_id, account.id, device.id, account.platform, now, now),
      env.DB.prepare(
        `UPDATE accounts SET status = 'CHECKING', last_check_at = ?, last_error = ?, updated_at = ? WHERE id = ?`
      ).bind(
        now,
        `自动修复检测（第 ${failedCount + 1} 次，共 ${MAX_CHECK_AUTO_REPAIR + 1} 次）：${safeReason}`,
        now,
        account.id
      ),
    ]);
    return { status: 'CHECKING', autoRetry: true, attempt: failedCount + 1 };
  }
  await env.DB.prepare(
    `UPDATE accounts SET status = 'WAITING_USER', last_check_at = ?, last_error = ?, updated_at = ? WHERE id = ?`
  )
    .bind(now, `自动修复 ${MAX_CHECK_AUTO_REPAIR + 1} 次仍失败，等待人工处理：${safeReason}`, now, account.id)
    .run();
  return { status: 'WAITING_USER', autoRetry: false, attempt: failedCount };
}

async function agentCheckResult(req: Request, env: Env, device: DeviceRow, checkId: string): Promise<Response> {
  const body = await readJson<any>(req);
  const incoming = String(body.status || '').toUpperCase();
  const mapped = incoming === 'ONLINE' ? 'ONLINE' : incoming === 'NEEDS_LOGIN' ? 'NEEDS_LOGIN' : incoming === 'INCONCLUSIVE' ? 'INCONCLUSIVE' : 'FAILED';
  const check = await env.DB.prepare(`SELECT * FROM account_checks WHERE id = ? AND device_id = ? AND owner_id = ?`)
    .bind(checkId, device.id, device.owner_id)
    .first<any>();
  if (!check) return fail(404, 'E_NOT_FOUND', '检测任务不存在');
  if (['ONLINE', 'NEEDS_LOGIN', 'INCONCLUSIVE', 'FAILED'].includes(check.status)) {
    return json({ ok: true, duplicate: true });
  }
  const now = nowIso();
  const targets = Array.isArray(body.targets) ? body.targets.slice(0, 20) : [];
  const resultJson = JSON.stringify({ status: mapped, displayName: body.displayName || '', targets, errorCode: body.errorCode || '', errorMessage: body.errorMessage || '' }).slice(0, 6000);
  await env.DB.prepare(
    `UPDATE account_checks SET status = ?, result_json = ?, error_code = ?, error_message = ?, lease_expires_at = NULL,
     finished_at = ?, updated_at = ? WHERE id = ?`
  )
    .bind(
      mapped,
      resultJson,
      mapped === 'INCONCLUSIVE' || mapped === 'FAILED' ? String(body.errorCode || 'E_CHECK_INCONCLUSIVE').slice(0, 80) : null,
      mapped === 'INCONCLUSIVE' || mapped === 'FAILED' ? String(body.errorMessage || '检测未得到明确结果').slice(0, 500) : null,
      now,
      now,
      checkId
    )
    .run();

  const account = await env.DB.prepare(`SELECT * FROM accounts WHERE id = ? AND owner_id = ?`).bind(check.account_id, device.owner_id).first<any>();
  if (account) {
    if (mapped === 'ONLINE') {
      const firstTarget = targets[0] || {};
      // R2：历史脏数据（例如把显示名写成 target_id）不保留，改为从检测结果中挑选合法身份
      const FB_RESERVED_TARGETS = new Set([
        'l.php', 'l', 'm', 'wap', 'messenger', 'messenger_ads', 'inbox', 'home', 'create',
        'profile', 'account', 'accounts', 'jobs', 'careers', 'weather', 'recent', 'feeds',
        'filters', 'nearby', 'campus', 'games', 'page', 'pages', 'r', 'ajax', 'connect',
        'login', 'login.php', 'logout', 'logout.php', 'settings', 'friends', 'messages',
        'notifications', 'watch', 'marketplace', 'groups', 'gaming', 'video', 'reels',
        'bookmarks', 'memories', 'events', 'stories', 'feed', 'home.php', 'photo.php',
        'photos', 'about', 'help', 'privacy', 'policies', 'ads', 'business', 'share',
        'sharer', 'share.php', 'dialog', 'plugins', 'search', 'hashtag', 'people',
        'places', 'saved', 'offers', 'fundraisers', 'live', 'p', 'permalink.php',
        'story.php', 'checkpoint', 'recover', 'r.php', 'reg', 'signup', 'mobile', 'lite',
      ]);
      const isValidTargetId = (value: any): boolean => {
        const v = String(value || '').trim();
        if (!/^(profile\.php\?id=\d+|\d+|[A-Za-z0-9._-]{2,80})$/.test(v)) return false;
        if (/\.php$/i.test(v) && !/^profile\.php\?id=\d+$/i.test(v)) return false;
        if (String(account.platform || '').toLowerCase() === 'facebook' && FB_RESERVED_TARGETS.has(v.toLowerCase())) {
          return false;
        }
        return true;
      };
      const existingId = String(account.target_id || '').trim();
      const existingValid = isValidTargetId(existingId);
      const matchedTarget = existingValid
        ? targets.find((t: any) => String(t?.id || '') === existingId)
        : null;
      const sameTypeTarget = targets.find(
        (t: any) =>
          String(t?.type || '').toLowerCase() === String(account.target_type || '').toLowerCase() &&
          isValidTargetId(t?.id)
      );
      const chosen =
        matchedTarget ||
        (existingValid ? { id: existingId, name: account.target_name } : null) ||
        sameTypeTarget ||
        targets.find((t: any) => isValidTargetId(t?.id)) ||
        firstTarget;
      const targetId = String(chosen?.id || (existingValid ? existingId : '') || body.targetId || '')
        .trim()
        .slice(0, 120);
      const targetName = String(
        chosen?.name || account.target_name || body.displayName || firstTarget.name || ''
      ).slice(0, 120);
      // 公共主页账号必须拿到合法主页 ID 才算 ONLINE，否则提示重新绑定
      if (String(account.target_type || '').toLowerCase() === 'page' && !targetId) {
        await scheduleCheckAutoRepair(env, device, account, '未检测到可管理的公共主页（缺少唯一 ID），请重新检测或重新绑定');
        await notifyOwner(env, device.owner_id, 'accounts', device.id, { checkId, accountId: check.account_id });
        return json({ ok: true });
      }
      await env.DB.prepare(
        `UPDATE accounts SET status = 'ONLINE', target_id = ?, target_name = ?, last_check_at = ?, last_online_at = ?, last_error = NULL, updated_at = ? WHERE id = ?`
      )
        .bind(targetId || null, targetName || null, now, now, now, account.id)
        .run();
      await resumeNeedsLoginJobs(env, device.owner_id, account.id);
    } else if (mapped === 'NEEDS_LOGIN') {
      await env.DB.prepare(
        `UPDATE accounts SET status = 'NEEDS_LOGIN', last_check_at = ?, last_error = ?, updated_at = ? WHERE id = ?`
      )
        .bind(now, String(body.errorMessage || '需要重新登录').slice(0, 300), now, account.id)
        .run();
    } else {
      await scheduleCheckAutoRepair(env, device, account, String(body.errorMessage || '检测未得到明确结果'));
    }
  }
  await notifyOwner(env, device.owner_id, 'accounts', device.id, { checkId, accountId: check.account_id });
  return json({ ok: true });
}

async function agentBindUpdate(req: Request, env: Env, device: DeviceRow, sessionId: string): Promise<Response> {
  const body = await readJson<any>(req);
  const session = await env.DB.prepare(`SELECT * FROM bind_sessions WHERE id = ? AND device_id = ? AND owner_id = ?`)
    .bind(sessionId, device.id, device.owner_id)
    .first<any>();
  if (!session) return fail(404, 'E_NOT_FOUND', '绑定会话不存在');
  if (['CONFIRMED', 'CANCELLED', 'EXPIRED', 'FAILED'].includes(session.status)) {
    return json({ ok: true, session: { id: session.id, status: session.status } });
  }
  const incoming = String(body.status || '').toUpperCase();
  const allowed = ['OPENING', 'WAITING_LOGIN', 'DETECTED', 'FAILED'];
  if (!allowed.includes(incoming)) return fail(400, 'E_VALIDATION', '不支持的绑定状态');
  const now = nowIso();

  // RELOGIN 的“登录成功”不应再要求人工二次确认：
  // 如果 Agent 检测到的身份与该账号已有 target/label 对得上，直接恢复 ONLINE 并确认会话。
  if (incoming === 'DETECTED' && session.kind === 'RELOGIN' && session.account_id) {
    const account = await env.DB.prepare(`SELECT * FROM accounts WHERE id = ? AND owner_id = ?`)
      .bind(session.account_id, device.owner_id)
      .first<any>();
    if (account) {
      const detectedId = String(body.detectedId !== undefined ? body.detectedId : session.detected_id || '').trim().slice(0, 120);
      const detectedName = String(body.detectedName !== undefined ? body.detectedName : session.detected_name || '').trim().slice(0, 120);
      const norm = (v: any) => String(v || '').trim().toLowerCase();
      const expected = [account.target_id, account.target_name, account.label].map(norm).filter(Boolean);
      const matched = Boolean(expected.length && [norm(detectedId), norm(detectedName)].filter(Boolean).some((v) => expected.includes(v)));
      if (matched || (!account.target_id && (detectedId || detectedName))) {
        const t = nowIso();
        const newTargetId = detectedId || detectedName || null;
        await env.DB.prepare(
          `UPDATE accounts SET status = 'ONLINE', target_id = COALESCE(?, target_id), target_name = COALESCE(?, target_name),
             env_id = COALESCE(?, env_id), last_check_at = ?, last_online_at = ?, last_error = NULL, updated_at = ? WHERE id = ? AND owner_id = ?`
        ).bind(
          newTargetId, detectedName || newTargetId, session.env_id || null, t, t, t, account.id, device.owner_id
        ).run();
        await env.DB.prepare(
          `UPDATE bind_sessions SET status = 'CONFIRMED', account_id = ?, label = ?, detected_id = ?, detected_name = ?,
             confirmed_at = ?, updated_at = ? WHERE id = ?`
        ).bind(
          account.id, detectedName || account.label || account.target_name || '', detectedId || null, detectedName || null, t, t, sessionId
        ).run();
        await resumeNeedsLoginJobs(env, device.owner_id, account.id);
        await notifyOwner(env, device.owner_id, 'accounts', device.id, { sessionId, accountId: account.id, autoConfirmed: true });
        return json({ ok: true, autoConfirmed: true, account: { id: account.id, status: 'ONLINE' }, session: { id: sessionId, status: 'CONFIRMED' } });
      }
    }
  }
  const fields = ['status = ?', 'updated_at = ?'];
  const binds: any[] = [incoming, now];
  if (body.envId !== undefined) {
    fields.push('env_id = ?');
    binds.push(String(body.envId || '').slice(0, 80) || null);
  }
  if (body.detectedId !== undefined) {
    fields.push('detected_id = ?');
    binds.push(String(body.detectedId || '').slice(0, 120) || null);
  }
  if (body.detectedName !== undefined) {
    fields.push('detected_name = ?');
    binds.push(String(body.detectedName || '').slice(0, 120) || null);
  }
  if (body.targets !== undefined) {
    fields.push('targets_json = ?');
    binds.push(JSON.stringify(body.targets || []).slice(0, 4000));
  }
  if (body.error !== undefined) {
    fields.push('error = ?');
    binds.push(String(body.error || '').slice(0, 500) || null);
  }
  binds.push(sessionId);
  await env.DB.prepare(`UPDATE bind_sessions SET ${fields.join(', ')} WHERE id = ?`).bind(...binds).run();
  await notifyOwner(env, device.owner_id, 'bind', device.id, { sessionId, status: incoming });
  return json({ ok: true });
}

async function agentBindGet(env: Env, device: DeviceRow, sessionId: string): Promise<Response> {
  const session = await env.DB.prepare(`SELECT * FROM bind_sessions WHERE id = ? AND device_id = ? AND owner_id = ?`)
    .bind(sessionId, device.id, device.owner_id)
    .first<any>();
  if (!session) return fail(404, 'E_NOT_FOUND', '绑定会话不存在');
  let account = null;
  if (session.account_id) {
    const a = await env.DB.prepare(`SELECT * FROM accounts WHERE id = ?`).bind(session.account_id).first<any>();
    if (a) {
      account = {
        id: a.id,
        platform: a.platform,
        label: a.label || '',
        targetId: a.target_id || '',
        targetName: a.target_name || '',
        status: a.status,
        envId: a.env_id || null,
      };
    }
  }
  return json({
    ok: true,
    bindSession: {
      id: session.id,
      kind: session.kind,
      platform: session.platform,
      label: session.label || '',
      accountId: session.account_id || null,
      status: session.status,
      envId: session.env_id || null,
      detectedId: session.detected_id || '',
      detectedName: session.detected_name || '',
      targets: parseJsonSafe(session.targets_json, []),
      error: session.error,
      expiresAt: session.expires_at,
      account,
    },
  });
}

async function agentRegisterContent(req: Request, env: Env, device: DeviceRow): Promise<Response> {
  const body = await readJson<any>(req);
  const id = String(body.id || '');
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) return fail(400, 'E_VALIDATION', '内容 ID 格式不正确');
  const title = String(body.title || '').trim().slice(0, 200) || '未命名视频';
  const description = String(body.description || '').trim().slice(0, 10000);
  const filename = String(body.filename || '').slice(0, 200);
  const mime = String(body.mime || '').slice(0, 80);
  const size = Math.max(0, Math.round(Number(body.size) || 0));
  const hash = String(body.hash || '').slice(0, 128);
  const durationMs = body.durationMs ? Math.max(0, Math.round(Number(body.durationMs))) : null;
  const source = String(body.source || 'local').slice(0, 40);
  const sourceRef = body.sourceRef ? String(body.sourceRef).slice(0, 200) : null;
  const language = body.language ? String(body.language).slice(0, 20) : null;
  const dramaKey = body.dramaKey ? String(body.dramaKey).slice(0, 200) : null;
  const coverPath = body.coverPath ? String(body.coverPath).slice(0, 500) : null;
  const promoGoUrl = body.promoGoUrl ? String(body.promoGoUrl).slice(0, 500) : null;
  const promoLandingUrl = body.promoLandingUrl ? String(body.promoLandingUrl).slice(0, 500) : null;
  const ownerSubId = body.ownerSubId ? String(body.ownerSubId).slice(0, 80) : null;
  const dubSource = body.dubSource ? String(body.dubSource).slice(0, 40) : null;
  const apexSource = body.apexSource ? String(body.apexSource).slice(0, 40) : null;
  const apexBaseId = body.apexBaseId ? String(body.apexBaseId).slice(0, 80) : null;
  const attributionReady = body.attributionReady === false ? 0 : 1;
  const requestedStorageState = String(body.storageState || 'READY').toUpperCase();
  const storageState = ['READY', 'STALE'].includes(requestedStorageState) ? requestedStorageState : 'READY';
  if (!hash) return fail(400, 'E_VALIDATION', '缺少文件哈希');
  const existing = await env.DB.prepare(`SELECT * FROM contents WHERE id = ?`).bind(id).first<any>();
  const now = nowIso();
  if (existing) {
    if (existing.owner_id !== device.owner_id || existing.device_id !== device.id) {
      return fail(409, 'E_CONFLICT', '内容 ID 已被占用');
    }
    await env.DB.prepare(
      `UPDATE contents SET title = ?, description = ?, filename = ?, mime = ?, size = ?, hash = ?, duration_ms = ?,
       source = ?, source_ref = ?, language = ?, drama_key = ?, cover_path = ?, promo_go_url = ?, promo_landing_url = ?,
       owner_sub_id = ?, dub_source = ?, apex_source = ?, apex_base_id = ?, storage_state = ?, purged_at = NULL, attribution_ready = ?, updated_at = ? WHERE id = ?`
    )
      .bind(title, description, filename, mime, size, hash, durationMs, source, sourceRef, language, dramaKey, coverPath, promoGoUrl, promoLandingUrl, ownerSubId, dubSource, apexSource, apexBaseId, storageState, attributionReady, now, id)
      .run();
  } else {
    await env.DB.prepare(
      `INSERT INTO contents (id, owner_id, device_id, title, description, filename, mime, size, hash, duration_ms,
       source, source_ref, language, drama_key, cover_path, promo_go_url, promo_landing_url, owner_sub_id, dub_source,
       apex_source, apex_base_id, storage_state, attribution_ready, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(id, device.owner_id, device.id, title, description, filename, mime, size, hash, durationMs,
        source, sourceRef, language, dramaKey, coverPath, promoGoUrl, promoLandingUrl, ownerSubId, dubSource,
        apexSource, apexBaseId, storageState, attributionReady, now, now)
      .run();
  }
  const row = await env.DB.prepare(`SELECT * FROM contents WHERE id = ?`).bind(id).first<any>();
  await notifyOwner(env, device.owner_id, 'contents', device.id, { contentId: id });
  return json({ ok: true, content: { id: row.id, title: row.title, size: Number(row.size), hash: row.hash, relayStatus: row.relay_status, storageState: row.storage_state || 'READY' } }, existing ? 200 : 201);
}

async function upsertPublishRecord(
  env: Env,
  device: DeviceRow,
  job: any,
  data: {
    status: string;
    resultUrl: string;
    errorCode: string;
    errorMessage: string;
    finishedAt: string;
    copySnapshot?: any;
  }
): Promise<void> {
  const content = await env.DB.prepare(`SELECT * FROM contents WHERE id = ?`).bind(job.content_id).first<any>();
  const options = parseJsonSafe(job.options_json, {}) as any;
  const snap = data.copySnapshot && typeof data.copySnapshot === 'object' ? data.copySnapshot : {};
  const title = String(snap.title || options.title || content?.title || '').slice(0, 300);
  const copyText = String(snap.description || snap.copyText || options.description || content?.description || '').slice(0, 10000);
  const promoGoUrl = String(snap.promoGoUrl || content?.promo_go_url || '').slice(0, 500);
  const promoLandingUrl = String(snap.promoLandingUrl || content?.promo_landing_url || '').slice(0, 500);
  const now = nowIso();
  const id = `rec_${String(job.id).replace(/[^A-Za-z0-9_]/g, '_')}`.slice(0, 64);
  await env.DB.prepare(
    `INSERT INTO publish_records (id, owner_id, device_id, batch_id, job_id, plan_id, content_id, account_id, platform,
       language, drama_key, title, copy_text, promo_go_url, promo_landing_url, cover_key, result_url, status,
       error_code, error_message, publish_at, finished_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(job_id) DO UPDATE SET
       status = excluded.status, result_url = excluded.result_url, error_code = excluded.error_code,
       error_message = excluded.error_message, title = excluded.title, copy_text = excluded.copy_text,
       promo_go_url = excluded.promo_go_url, promo_landing_url = excluded.promo_landing_url,
       cover_key = excluded.cover_key, finished_at = excluded.finished_at, updated_at = excluded.updated_at`
  )
    .bind(
      id,
      device.owner_id,
      device.id,
      job.batch_id || null,
      job.id,
      job.plan_id || null,
      job.content_id || null,
      job.account_id || null,
      job.platform || '',
      content?.language || snap.language || '',
      content?.drama_key || snap.dramaKey || '',
      title,
      copyText,
      promoGoUrl,
      promoLandingUrl,
      job.content_id || null,
      data.resultUrl || null,
      data.status,
      data.errorCode || null,
      data.errorMessage || null,
      job.publish_at || job.not_before || null,
      data.finishedAt,
      now,
      now
    )
    .run();
}

const CONTENT_TERMINAL_STATUSES = ['SUCCESS', 'FAILED', 'NEEDS_MANUAL', 'NEEDS_LOGIN', 'UNVERIFIED', 'CANCELLED'];
const PURGE_FAILED_RETENTION_MS = 72 * 3600 * 1000;
const PURGE_SUCCESS_GRACE_MS = 3 * 60 * 1000;

async function agentContentsPurgeable(req: Request, env: Env, device: DeviceRow): Promise<Response> {
  const body = await readJson<any>(req).catch(() => ({}));
  const ids = [...new Set((Array.isArray(body.contentIds) ? body.contentIds : []).map(String).filter((x) => /^[A-Za-z0-9_-]{8,64}$/.test(x)))].slice(0, 200);
  const items: any[] = [];
  const nowMs = Date.now();
  for (const contentId of ids) {
    const content = await env.DB.prepare(`SELECT * FROM contents WHERE id = ? AND owner_id = ? AND device_id = ?`)
      .bind(contentId, device.owner_id, device.id)
      .first<any>();
    if (!content) {
      items.push({ contentId, purgeable: false, reason: 'not_found' });
      continue;
    }
    const jobs = (await env.DB.prepare(
      `SELECT id, status, platform, account_id, result_url, finished_at, publish_at FROM jobs
       WHERE content_id = ? AND owner_id = ? ORDER BY created_at ASC`
    )
      .bind(contentId, device.owner_id)
      .all<any>()).results || [];
    if (!jobs.length) {
      items.push({ contentId, purgeable: false, reason: 'no_jobs', source: content.source || '', assetKey: content.source_ref || '' });
      continue;
    }
    if (jobs.some((j) => !CONTENT_TERMINAL_STATUSES.includes(String(j.status || '')))) {
      items.push({ contentId, purgeable: false, reason: 'active_jobs', source: content.source || '', assetKey: content.source_ref || '' });
      continue;
    }
    // 计划项仍引用（未物化或尚未结束）时不清理
    const pendingPlan = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM plan_items pi
       LEFT JOIN jobs j ON j.id = pi.job_id
       WHERE pi.content_id = ? AND pi.owner_id = ?
         AND (j.id IS NULL OR j.status NOT IN ('SUCCESS','FAILED','NEEDS_MANUAL','NEEDS_LOGIN','UNVERIFIED','CANCELLED'))`
    )
      .bind(contentId, device.owner_id)
      .first<any>();
    if (Number(pendingPlan?.c || 0) > 0) {
      items.push({ contentId, purgeable: false, reason: 'future_plan_ref', source: content.source || '', assetKey: content.source_ref || '' });
      continue;
    }
    const failed = jobs.filter((j) => j.status !== 'SUCCESS');
    const lastFinishedMs = jobs.reduce((max, j) => {
      const t = j.finished_at ? Date.parse(j.finished_at) : 0;
      return Number.isFinite(t) && t > max ? t : max;
    }, 0);
    const copies = jobs.filter((j) => j.status === 'SUCCESS').map((j) => ({
      jobId: j.id,
      platform: j.platform || '',
      accountId: j.account_id || '',
      resultUrl: j.result_url || '',
      finishedAt: j.finished_at || '',
    }));
    if (failed.length) {
      const expired = lastFinishedMs > 0 && nowMs - lastFinishedMs >= PURGE_FAILED_RETENTION_MS;
      items.push({
        contentId,
        purgeable: expired,
        reason: expired ? 'retention_expired' : 'awaiting_manual_or_retry',
        purgeAt: expired ? new Date(nowMs).toISOString() : new Date(lastFinishedMs + PURGE_FAILED_RETENTION_MS).toISOString(),
        source: content.source || '',
        assetKey: content.source_ref || '',
        dramaKey: content.drama_key || '',
        language: content.language || '',
        copies,
      });
    } else {
      const purgeAtMs = (lastFinishedMs || nowMs) + PURGE_SUCCESS_GRACE_MS;
      const ready = nowMs >= purgeAtMs;
      items.push({
        contentId,
        purgeable: ready,
        reason: ready ? 'all_success' : 'grace_period',
        purgeAt: new Date(purgeAtMs).toISOString(),
        source: content.source || '',
        assetKey: content.source_ref || '',
        dramaKey: content.drama_key || '',
        language: content.language || '',
        copies,
      });
    }
  }
  return json({ ok: true, items, graceMs: PURGE_SUCCESS_GRACE_MS, failedRetentionMs: PURGE_FAILED_RETENTION_MS });
}

async function agentContentPurged(req: Request, env: Env, device: DeviceRow, contentId: string): Promise<Response> {
  const body = await readJson<any>(req).catch(() => ({}));
  const content = await env.DB.prepare(`SELECT * FROM contents WHERE id = ? AND owner_id = ? AND device_id = ?`)
    .bind(contentId, device.owner_id, device.id)
    .first<any>();
  if (!content) return fail(404, 'E_NOT_FOUND', '内容不存在');
  const now = nowIso();
  await env.DB.prepare(
    `UPDATE contents SET storage_state = 'PURGED', purged_at = ?, relay_status = 'DELETED', relay_chunks = 0, updated_at = ?
     WHERE id = ? AND owner_id = ? AND device_id = ?`
  )
    .bind(now, now, contentId, device.owner_id, device.id)
    .run();
  if (env.RELAY) {
    const chunks = Math.min(500, Number(content.relay_chunks) || 0);
    for (let i = 0; i < chunks; i += 1) {
      await env.RELAY.delete(`relay/${contentId}/${i}`).catch(() => undefined);
    }
    await env.RELAY.delete(`relay-cover/${contentId}`).catch(() => undefined);
  }
  await notifyOwner(env, device.owner_id, 'contents', device.id, { contentId, purged: true, reason: body.reason || '' });
  await recordCleanupLedger(env, device.owner_id, {
    contentId,
    state: 'CLEANED',
    reason: body.reason || 'all_success',
    targetAccounts: Array.isArray(body.copies) ? body.copies.map((c: any) => c.agentAccountId || c.accountId || c.platform).filter(Boolean) : [],
    ack: { freedBytes: Math.max(0, Math.round(Number(body.freedBytes) || 0)), copies: body.copies || [] },
    diskFreedBytes: Math.max(0, Math.round(Number(body.freedBytes) || 0)),
  }).catch((error) => console.warn('[cleanup_ledger] write failed', error));
  return json({ ok: true, contentId, storageState: 'PURGED', purgedAt: now, freedBytes: Math.max(0, Math.round(Number(body.freedBytes) || 0)) });
}

async function handleRelay(
  req: Request,
  env: Env,
  url: URL,
  parts: string[],
  device: DeviceRow,
  ownerId: string,
  method: string
): Promise<Response> {
  const contentId = parts[3];
  const action = parts[4] || '';
  if (!env.RELAY) {
    if (action === 'status') return json({ ok: true, available: false });
    return fail(501, 'E_RELAY_UNAVAILABLE', '云端未配置 R2 临时中转（默认关闭）');
  }
  const content = await env.DB.prepare(`SELECT * FROM contents WHERE id = ? AND owner_id = ?`).bind(contentId, ownerId).first<any>();
  if (!content) return fail(404, 'E_NOT_FOUND', '内容不存在');

  if (action === 'status' && method === 'GET') {
    return json({ ok: true, available: true, relayStatus: content.relay_status });
  }

  if (action === 'init' && method === 'POST') {
    if (content.device_id !== device.id) return fail(403, 'E_CONFLICT', '只有上传该视频的原始设备可以发起中转上传');
    const body = await readJson<any>(req);
    const size = Math.max(0, Math.round(Number(body.size) || 0));
    const chunks = Math.round(Number(body.chunks) || 0);
    if (size <= 0 || chunks < 1 || chunks > 500) return fail(400, 'E_VALIDATION', '分片参数不正确');
    const now = nowIso();
    await env.DB.prepare(
      `INSERT INTO relay_uploads (content_id, owner_id, size, chunks, hash, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'UPLOADING', ?, ?)
       ON CONFLICT(content_id) DO UPDATE SET size = excluded.size, chunks = excluded.chunks, hash = excluded.hash, status = 'UPLOADING', updated_at = excluded.updated_at`
    )
      .bind(contentId, ownerId, size, chunks, String(body.hash || ''), now, now)
      .run();
    await env.DB.prepare(`UPDATE contents SET relay_status = 'UPLOADING', relay_chunks = ?, updated_at = ? WHERE id = ?`).bind(chunks, now, contentId).run();
    return json({ ok: true, chunkSize: 5 * 1024 * 1024 });
  }

  if (action === 'chunk' && method === 'PUT') {
    if (content.device_id !== device.id) return fail(403, 'E_CONFLICT', '无权上传该内容分片');
    const upload = await env.DB.prepare(`SELECT * FROM relay_uploads WHERE content_id = ?`).bind(contentId).first<any>();
    if (!upload || upload.status === 'DELETED') return fail(409, 'E_CONFLICT', '请先初始化中转上传');
    const index = Number(url.searchParams.get('index'));
    if (!Number.isInteger(index) || index < 0 || index >= Number(upload.chunks)) return fail(400, 'E_VALIDATION', '分片序号不正确');
    const buf = await req.arrayBuffer();
    if (buf.byteLength > 8 * 1024 * 1024) return fail(413, 'E_VALIDATION', '分片过大');
    await env.RELAY!.put(`relay/${contentId}/${index}`, buf);
    return json({ ok: true, index, size: buf.byteLength });
  }

  if (action === 'complete' && method === 'POST') {
    if (content.device_id !== device.id) return fail(403, 'E_CONFLICT', '无权完成该内容中转上传');
    const upload = await env.DB.prepare(`SELECT * FROM relay_uploads WHERE content_id = ?`).bind(contentId).first<any>();
    if (!upload) return fail(409, 'E_CONFLICT', '请先初始化中转上传');
    for (let i = 0; i < Number(upload.chunks); i++) {
      const head = await env.RELAY!.head(`relay/${contentId}/${i}`);
      if (!head) return fail(409, 'E_VALIDATION', `缺少分片 ${i}`);
    }
    const now = nowIso();
    await env.DB.prepare(`UPDATE relay_uploads SET status = 'READY', updated_at = ? WHERE content_id = ?`).bind(now, contentId).run();
    await env.DB.prepare(`UPDATE contents SET relay_status = 'READY', updated_at = ? WHERE id = ?`).bind(now, contentId).run();
    await notifyOwner(env, ownerId, 'contents', null, { contentId });
    return json({ ok: true });
  }

  if (action === 'cover' && method === 'POST') {
    if (content.device_id !== device.id) return fail(403, 'E_CONFLICT', '只有上传该视频的原始设备可以上传封面');
    const mime = String(req.headers.get('content-type') || 'image/jpeg').toLowerCase();
    if (!/^image\/(jpeg|png|webp)$/.test(mime)) return fail(400, 'E_VALIDATION', '封面类型仅支持 jpeg/png/webp');
    const buf = await req.arrayBuffer();
    if (!buf.byteLength || buf.byteLength > 2 * 1024 * 1024) return fail(413, 'E_VALIDATION', '封面大小需在 2MB 以内');
    await env.RELAY!.put(`relay-cover/${contentId}`, buf, { httpMetadata: { contentType: mime, cacheControl: 'private, max-age=1800' } });
    return json({ ok: true, size: buf.byteLength, mime });
  }
  if (action === 'cover' && method === 'GET') {
    const obj = await env.RELAY!.get(`relay-cover/${contentId}`);
    if (!obj) return fail(404, 'E_NOT_FOUND', '封面不存在');
    return new Response(obj.body, {
      status: 200,
      headers: {
        'content-type': obj.httpMetadata?.contentType || 'image/jpeg',
        'content-length': String(obj.size),
        'cache-control': 'private, max-age=1800',
      },
    });
  }

  if (action === 'meta' && method === 'GET') {
    const upload = await env.DB.prepare(`SELECT * FROM relay_uploads WHERE content_id = ?`).bind(contentId).first<any>();
    if (!upload || upload.status !== 'READY') return fail(409, 'E_CONFLICT', '中转文件尚未就绪');
    const coverHead = await env.RELAY!.head(`relay-cover/${contentId}`).catch(() => null);
    return json({
      ok: true,
      meta: {
        contentId,
        title: content.title,
        description: content.description || '',
        filename: content.filename || '',
        mime: content.mime || '',
        size: Number(upload.size || content.size || 0),
        chunks: Number(upload.chunks || 0),
        hash: upload.hash || content.hash,
        coverAvailable: Boolean(coverHead),
      },
    });
  }

  if (action === 'chunk' && method === 'GET') {
    const upload = await env.DB.prepare(`SELECT * FROM relay_uploads WHERE content_id = ?`).bind(contentId).first<any>();
    if (!upload || upload.status !== 'READY') return fail(409, 'E_CONFLICT', '中转文件尚未就绪');
    const index = Number(url.searchParams.get('index'));
    if (!Number.isInteger(index) || index < 0 || index >= Number(upload.chunks)) return fail(400, 'E_VALIDATION', '分片序号不正确');
    const obj = await env.RELAY!.get(`relay/${contentId}/${index}`);
    if (!obj) return fail(404, 'E_NOT_FOUND', '分片不存在或已清理');
    return new Response(obj.body, {
      headers: { 'content-type': 'application/octet-stream', 'content-length': String(obj.size), 'cache-control': 'no-store' },
    });
  }

  if (action === 'cleanup' && method === 'POST') {
    let cursor: string | undefined;
    do {
      const listed = await env.RELAY!.list({ prefix: `relay/${contentId}/`, cursor, limit: 500 });
      if (listed.objects.length > 0) await env.RELAY!.delete(listed.objects.map((o: any) => o.key));
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
    await env.RELAY!.delete(`relay-cover/${contentId}`).catch(() => undefined);
    const now = nowIso();
    await env.DB.prepare(`UPDATE relay_uploads SET status = 'DELETED', updated_at = ? WHERE content_id = ?`).bind(now, contentId).run().catch(() => undefined);
    await env.DB.prepare(`UPDATE contents SET relay_status = 'DELETED', relay_chunks = 0, updated_at = ? WHERE id = ?`).bind(now, contentId).run().catch(() => undefined);
    await notifyOwner(env, ownerId, 'contents', null, { contentId });
    return json({ ok: true });
  }

  return fail(404, 'E_NOT_FOUND', '接口不存在');
}

/** 公开发布媒体地址：将 R2 临时中转分片按顺序合并返回，供浏览器发布页安全拉取视频 */
export async function serveRelayMedia(req: Request, env: any, contentId: string): Promise<Response> {
  const cors: Record<string, string> = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, HEAD, OPTIONS',
    'access-control-allow-headers': '*',
    'access-control-allow-private-network': 'true',
    'cache-control': 'no-store',
  };
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (!env.RELAY) return json({ code: 'E_RELAY_UNAVAILABLE', message: '未配置中转存储' }, 501);
  const upload = await env.DB.prepare(`SELECT * FROM relay_uploads WHERE content_id = ?`).bind(contentId).first<any>();
  if (!upload || upload.status !== 'READY') {
    return new Response(JSON.stringify({ code: 'E_RELAY_NOT_READY', message: '媒体尚未准备好' }), {
      status: 404,
      headers: { ...cors, 'content-type': 'application/json; charset=utf-8' },
    });
  }
  const chunks = Number(upload.chunks) || 0;
  if (chunks < 1 || chunks > 500) {
    return new Response(JSON.stringify({ code: 'E_RELAY_INVALID', message: '分片信息无效' }), {
      status: 409,
      headers: { ...cors, 'content-type': 'application/json; charset=utf-8' },
    });
  }
  const parts: Uint8Array[] = [];
  let total = 0;
  for (let i = 0; i < chunks; i += 1) {
    const obj = await env.RELAY.get(`relay/${contentId}/${i}`);
    if (!obj) {
      return new Response(JSON.stringify({ code: 'E_RELAY_MISSING', message: `缺少分片 ${i}` }), {
        status: 404,
        headers: { ...cors, 'content-type': 'application/json; charset=utf-8' },
      });
    }
    const buf = new Uint8Array(await obj.arrayBuffer());
    parts.push(buf);
    total += buf.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return new Response(out, {
    status: 200,
    headers: {
      ...cors,
      'content-type': 'video/mp4',
      'content-length': String(total),
      'accept-ranges': 'none',
    },
  });
}

import { PLATFORMS, TARGET_TYPE, isPlatform } from '../../../packages/shared/index.js';
import type { Env } from './env';
import { getDeviceSettings, getSessionUser, notifyOwner, parseJsonSafe, realtimeEnabled, type SessionUser } from './context';
import { ensureSchema, hashToken, newIdSafe } from './schema';
import { isValidFacebookPageRow, isValidFacebookPageTarget, isValidFacebookTargetId } from './fb-target';

import { MIN_EXTENSION_VERSION } from './version-gate';
import { getCostGuard, setCostGuard } from './cost-guard';
import { handlePlans, normalizeLanguages, parseAccountLanguages } from './planner';
import { computeReconcile, getMatrixView, seedMatrix } from './account-matrix';
import { handleMaterials, handleQuota, handleSessions } from './sessions';
import { handlePlatformPolicy } from './schedule';
import {
  createSupplyOrder,
  episodeKeyForContent,
  listCleanupLedger,
  listPublishCoverage,
  listSupplyOrders,
  recordCleanupLedger,
  supplyOrderView,
} from './supply';
import { extractPlatformPostId, platformUrlLooksPublished } from './platform-identity';
import { finalizeDoneSessions } from './sessions-engine';
import {
  addMs,
  clampInt,
  fail,
  json,
  normalizePairingCode,
  nowIso,
  randomToken,
  readJson,
  sha256Hex,
} from './util';

function encodePairingCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let out = '';
  for (let i = 0; i < 8; i++) {
    out += alphabet[bytes[i] % alphabet.length];
    if (i === 3) out += '-';
  }
  return out;
}

function deviceView(row: any) {
  const settings = getDeviceSettings(row);
  const lastSeen = row.last_seen_at ? Date.parse(row.last_seen_at) : 0;
  const online = Date.now() - lastSeen <= 90 * 1000;
  return {
    id: row.id,
    name: row.name,
    platform: row.platform || '',
    agentVersion: row.agent_version || '',
    extensionVersion: row.extension_version || '',
    extensionBuildHash: row.extension_build_hash || '',
    status: online ? 'ONLINE' : 'OFFLINE',
    online,
    lastSeenAt: row.last_seen_at,
    settings,
    capabilities: parseJsonSafe(row.capabilities_json, {}),
    info: parseJsonSafe(row.info_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function refreshBatch(env: Env, batchId: string): Promise<any | null> {
  const batch = await env.DB.prepare(`SELECT * FROM batches WHERE id = ?`).bind(batchId).first<any>();
  if (!batch) return null;
  const rows = (await env.DB.prepare(`SELECT status, COUNT(*) AS c FROM jobs WHERE batch_id = ? GROUP BY status`).bind(batchId).all<any>()).results || [];
  const counts: Record<string, number> = {};
  let total = 0;
  for (const r of rows) {
    counts[r.status] = Number(r.c) || 0;
    total += Number(r.c) || 0;
  }
  const success = counts.SUCCESS || 0;
  const failed = counts.FAILED || 0;
  const needsManual = (counts.NEEDS_MANUAL || 0) + (counts.NEEDS_LOGIN || 0) + (counts.UNVERIFIED || 0);
  const pending = counts.PENDING || 0;
  const cancelled = counts.CANCELLED || 0;
  const active =
    (counts.ASSIGNED || 0) +
    (counts.OPENING || 0) +
    (counts.UPLOADING || 0) +
    (counts.FILLING || 0) +
    (counts.SUBMITTING || 0) +
    (counts.VERIFYING || 0);
  const startedCount = total - pending - (counts.QUEUED || 0);

  let status = 'QUEUED';
  if (total === 0) status = 'CANCELLED';
  else if (active > 0) status = 'RUNNING';
  else if (pending > 0) status = startedCount > 0 ? 'RUNNING' : 'QUEUED';
  else if (success === total) status = 'SUCCESS';
  else if (success > 0) status = 'PARTIAL';
  else if (cancelled === total) status = 'CANCELLED';
  else if (needsManual > 0) status = 'NEEDS_MANUAL';
  else status = 'FAILED';

  const now = nowIso();
  const startedAt = batch.started_at || (startedCount > 0 ? now : null);
  const finishedAt = pending === 0 && active === 0 ? batch.finished_at || now : null;
  await env.DB.prepare(
    `UPDATE batches SET status = ?, total_jobs = ?, success_jobs = ?, failed_jobs = ?, needs_manual_jobs = ?,
     started_at = ?, finished_at = ?, updated_at = ? WHERE id = ?`
  )
    .bind(status, total, success, failed, needsManual, startedAt, finishedAt, now, batchId)
    .run();
  return { ...batch, status, total_jobs: total, success_jobs: success, failed_jobs: failed, needs_manual_jobs: needsManual, started_at: startedAt, finished_at: finishedAt, updated_at: now };
}

export async function runMaintenanceCleanup(env: any, ownerId: string, body: any): Promise<any> {
  const dryRun = body?.dryRun !== false;
  const archiveDays = clampInt(body?.archiveDays, 1, 365, 14);
  const cancelledDeleteDays = Number(body?.cancelledDeleteDays) === 0 ? 0 : clampInt(body?.cancelledDeleteDays, 1, 3650, 30);
  const cronRetentionDays = clampInt(body?.cronRetentionDays, 1, 90, 7);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const archiveCutoff = new Date(nowMs - archiveDays * 86400000).toISOString();
  const cancelledCutoff =
    cancelledDeleteDays > 0 ? new Date(nowMs - cancelledDeleteDays * 86400000).toISOString() : null;
  const cronCutoff = new Date(nowMs - cronRetentionDays * 86400000).toISOString();
  const archiveStatuses = ['CANCELLED', 'FAILED', 'NEEDS_MANUAL', 'NEEDS_LOGIN', 'UNVERIFIED'];
  const archivePlaceholders = archiveStatuses.map(() => '?').join(',');
  const sessionTerminalStatuses = ['STOPPED', 'COMPLETED', 'PARTIAL', 'FAILED', 'CANCELLED'];
  const sessionPlaceholders = sessionTerminalStatuses.map(() => '?').join(',');
  const jobsArchiveWhere = `owner_id = ? AND status IN (${archivePlaceholders}) AND archived_at IS NULL AND COALESCE(finished_at, updated_at) <= ?`;
  const sessionsArchiveWhere = `owner_id = ? AND status IN (${sessionPlaceholders}) AND archived_at IS NULL AND updated_at <= ?`;
  const countOf = async (sql: string, binds: any[]) =>
    Number((await env.DB.prepare(sql).bind(...binds).first<any>())?.c || 0);

  const jobsToArchive = await countOf(`SELECT COUNT(*) AS c FROM jobs WHERE ${jobsArchiveWhere}`, [
    ownerId,
    ...archiveStatuses,
    archiveCutoff,
  ]);
  const sessionsToArchive = await countOf(`SELECT COUNT(*) AS c FROM publish_sessions WHERE ${sessionsArchiveWhere}`, [
    ownerId,
    ...sessionTerminalStatuses,
    archiveCutoff,
  ]);
  const cancelledJobsToDelete = cancelledCutoff
    ? await countOf(
        `SELECT COUNT(*) AS c FROM jobs WHERE owner_id = ? AND status = 'CANCELLED' AND COALESCE(finished_at, updated_at) <= ?`,
        [ownerId, cancelledCutoff]
      )
    : 0;
  const cronRunsToDelete = Number(
    (await env.DB.prepare(`SELECT COUNT(*) AS c FROM cron_runs WHERE started_at <= ?`).bind(cronCutoff).first<any>())?.c || 0
  );
  const ledgerDuplicates = ((await env.DB.prepare(
    `SELECT account_id, local_date, COUNT(*) AS c FROM account_quota_ledger
     WHERE owner_id = ? GROUP BY account_id, local_date HAVING COUNT(*) > 1 LIMIT 50`
  )
    .bind(ownerId)
    .all<any>()).results || []).map((r: any) => ({
    accountId: r.account_id,
    date: r.local_date,
    count: Number(r.c) || 0,
  }));
  const successJobsTotal = await countOf(`SELECT COUNT(*) AS c FROM jobs WHERE owner_id = ? AND status = 'SUCCESS'`, [
    ownerId,
  ]);

  let executed: any = null;
  if (!dryRun) {
    const archivedJobsRes = await env.DB.prepare(`UPDATE jobs SET archived_at = ? WHERE ${jobsArchiveWhere}`)
      .bind(now, ownerId, ...archiveStatuses, archiveCutoff)
      .run();
    const archivedSessionsRes = await env.DB.prepare(`UPDATE publish_sessions SET archived_at = ? WHERE ${sessionsArchiveWhere}`)
      .bind(now, ownerId, ...sessionTerminalStatuses, archiveCutoff)
      .run();
    let deletedCancelledJobs = 0;
    if (cancelledCutoff) {
      const rows = (await env.DB.prepare(
        `SELECT id FROM jobs WHERE owner_id = ? AND status = 'CANCELLED' AND COALESCE(finished_at, updated_at) <= ? LIMIT 500`
      )
        .bind(ownerId, cancelledCutoff)
        .all<any>()).results || [];
      for (const row of rows) {
        await env.DB.batch([
          env.DB.prepare(`UPDATE plan_items SET job_id = NULL WHERE job_id = ?`).bind(row.id),
          env.DB.prepare(`UPDATE schedule_slots SET job_id = NULL WHERE job_id = ?`).bind(row.id),
          env.DB.prepare(`DELETE FROM evidence WHERE job_id = ?`).bind(row.id),
          env.DB.prepare(`DELETE FROM job_events WHERE job_id = ?`).bind(row.id),
          env.DB.prepare(`DELETE FROM jobs WHERE id = ? AND owner_id = ? AND status = 'CANCELLED'`).bind(row.id, ownerId),
        ]);
        deletedCancelledJobs += 1;
      }
    }
    const deletedCronRunsRes = await env.DB.prepare(`DELETE FROM cron_runs WHERE started_at <= ?`).bind(cronCutoff).run();
    executed = {
      archivedJobs: Number(archivedJobsRes?.meta?.changes || 0),
      archivedSessions: Number(archivedSessionsRes?.meta?.changes || 0),
      deletedCancelledJobs,
      deletedCronRuns: Number(deletedCronRunsRes?.meta?.changes || 0),
    };
  }
  return {
    dryRun,
    at: now,
    policy: { archiveDays, cancelledDeleteDays, cronRetentionDays, protectedStatuses: ['SUCCESS'] },
    counts: {
      jobsToArchive,
      sessionsToArchive,
      cancelledJobsToDelete,
      cronRunsToDelete,
      ledgerDuplicateGroups: ledgerDuplicates.length,
      ledgerDuplicateRows: ledgerDuplicates.reduce((sum, d) => sum + Math.max(0, d.count - 1), 0),
      successJobsTotal,
    },
    ledgerDuplicates,
    executed,
  };
}

export async function handleConsoleApi(
  req: Request,
  env: Env,
  url: URL,
  parts: string[]
): Promise<Response> {
  await ensureSchema(env);
  const user = await getSessionUser(req, env);
  if (!user) return fail(401, 'E_AUTH_REQUIRED', '未登录或会话已过期');
  const method = req.method || 'GET';
  const ownerId = user.id;
  const resource = parts[1] || '';

  // v1.5 成本护栏：只给管理员设置运行开关与清理/检查/批次上限，不改变成功判定。
  if (resource === 'maintenance' && parts.length === 3 && parts[2] === 'cost-guard') {
    if (method === 'GET') return json({ ok: true, costGuard: await getCostGuard(env) });
    if (method === 'POST') {
      if (user.role && user.role !== 'admin') return fail(403, 'E_FORBIDDEN', '仅管理员可修改成本护栏');
      const body = await readJson<any>(req).catch(() => ({}));
      const costGuard = await setCostGuard(env, body || {}, user.username || 'admin');
      return json({ ok: true, costGuard });
    }
  }

  // v1.4 FIX-14：历史归档清理（默认 dry-run；永不改动 SUCCESS 任务行）
  if (resource === 'maintenance' && parts.length === 3 && parts[2] === 'cleanup' && method === 'POST') {
    const body = await readJson<any>(req).catch(() => ({} as any));
    return json({ ok: true, ...(await runMaintenanceCleanup(env, ownerId, body || {})) });
  }

  if (resource === 'plans') {
    return handlePlans(req, env, url, parts, user);
  }

  if (resource === 'supply') {
    if (parts.length === 2 && method === 'GET') {
      const [orders, coverage, cleanup] = await Promise.all([
        listSupplyOrders(env, ownerId, 50),
        listPublishCoverage(env, ownerId, { limit: 1000 }),
        listCleanupLedger(env, ownerId, 200),
      ]);
      const devices = (await env.DB.prepare(`SELECT * FROM devices WHERE owner_id = ? ORDER BY last_seen_at DESC LIMIT 1`)
        .bind(ownerId)
        .all<any>()).results || [];
      return json({
        ok: true,
        orders,
        coverage,
        cleanup,
        device: devices[0] ? deviceView(devices[0]) : null,
        policies: {
          productionOwner: 'op_001',
          allowAppOnly: true,
          allowPlatform: true,
          cleanupGraceMs: 180000,
          failedRetentionMs: 259200000,
        },
      });
    }
    if (parts.length === 3 && parts[2] === 'orders' && method === 'POST') {
      const body = await readJson<any>(req).catch(() => ({}));
      const device = await env.DB.prepare(`SELECT id FROM devices WHERE owner_id = ? ORDER BY last_seen_at DESC LIMIT 1`)
        .bind(ownerId)
        .first<any>()
        .catch(() => null);
      const res = await createSupplyOrder(env, ownerId, body, device?.id || '');
      if (res?.error) return fail(res.error.status, res.error.code, res.error.message, res.error.details);
      return json(res, res.idempotent ? 200 : 201);
    }
    if (parts.length === 4 && parts[2] === 'orders' && method === 'GET') {
      const row = await env.DB.prepare(`SELECT * FROM supply_orders WHERE id = ? AND owner_id = ?`)
        .bind(parts[3], ownerId)
        .first<any>();
      if (!row) return fail(404, 'E_NOT_FOUND', '供应订单不存在');
      return json({ ok: true, order: supplyOrderView(row) });
    }
  }

  if (resource === 'coverage' && method === 'GET') {
    const language = String(url.searchParams.get('language') || '').toLowerCase();
    const rows = await listPublishCoverage(env, ownerId, { language, limit: 2000 });
    return json({ ok: true, coverage: rows });
  }

  if (resource === 'cleanup') {
    if (method === 'GET') {
      const rows = await listCleanupLedger(env, ownerId, 300);
      return json({ ok: true, cleanup: rows });
    }
    if (method === 'POST' && parts.length === 2) {
      const body = await readJson<any>(req).catch(() => ({}));
      const res = await recordCleanupLedger(env, ownerId, body);
      if (res?.error) return fail(res.error.status, res.error.code, res.error.message);
      return json(res, 201);
    }
  }

  if (resource === 'ws') {
    if (!realtimeEnabled(env)) {
      return fail(409, 'E_REALTIME_OFF', '实时推送未开启，请使用定时刷新');
    }
    if ((req.headers.get('upgrade') || '').toLowerCase() !== 'websocket') {
      return fail(400, 'E_VALIDATION', '需要 WebSocket 升级');
    }
    const id = env.ROOM.idFromName(`owner:${ownerId}`);
    const stub = env.ROOM.get(id);
    const roomReq = new Request(`https://room.internal/ws?ownerId=${encodeURIComponent(ownerId)}`, {
      method: 'GET',
      headers: { Upgrade: 'websocket' },
    });
    return stub.fetch(roomReq);
  }

  if (resource === 'overview' && method === 'GET') {
    const devices = (await env.DB.prepare(`SELECT * FROM devices WHERE owner_id = ?`).bind(ownerId).all<any>()).results || [];
    const onlineDevices = devices.filter((d) => d.last_seen_at && Date.now() - Date.parse(d.last_seen_at) <= 90 * 1000).length;
    const accounts = (await env.DB.prepare(`SELECT status, COUNT(*) AS c FROM accounts WHERE owner_id = ? AND enabled = 1 GROUP BY status`).bind(ownerId).all<any>()).results || [];
    const accountCounts: Record<string, number> = {};
    let accountTotal = 0;
    for (const r of accounts) {
      accountCounts[r.status] = Number(r.c) || 0;
      accountTotal += Number(r.c) || 0;
    }
    const jobCountsRows = (await env.DB.prepare(`SELECT status, COUNT(*) AS c FROM jobs WHERE owner_id = ? GROUP BY status`).bind(ownerId).all<any>()).results || [];
    const jobCounts: Record<string, number> = {};
    for (const r of jobCountsRows) jobCounts[r.status] = Number(r.c) || 0;
    const activeBatches = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM batches WHERE owner_id = ? AND status IN ('QUEUED','RUNNING')`
    )
      .bind(ownerId)
      .first<any>();
    // v1.4 FIX-14（overview 健康字段）：真实数据汇总，缺数据时返回 null/0 不造数
    const cronRow = await env.DB.prepare(`SELECT * FROM cron_runs ORDER BY started_at DESC LIMIT 1`).first<any>().catch(() => null);
    const runningRow = await env.DB.prepare(`SELECT COUNT(*) AS c FROM publish_sessions WHERE owner_id = ? AND status = 'RUNNING'`)
      .bind(ownerId)
      .first<any>()
      .catch(() => null);
    const matrixRows = (await env.DB.prepare(`SELECT state, COUNT(*) AS c FROM account_matrix_slots WHERE owner_id = ? GROUP BY state`)
      .bind(ownerId)
      .all<any>()
      .catch(() => ({ results: [] }))).results || [];
    const matrixStates: Record<string, number> = {};
    let matrixSeats = 0;
    for (const r of matrixRows) {
      matrixStates[r.state] = Number(r.c) || 0;
      matrixSeats += Number(r.c) || 0;
    }
    const fbRows = (await env.DB.prepare(
      `SELECT a.target_type, a.target_id FROM account_matrix_slots s JOIN accounts a ON a.id = s.account_id
       WHERE s.owner_id = ? AND s.platform = 'facebook' AND s.state = 'ACTIVE'`
    )
      .bind(ownerId)
      .all<any>()
      .catch(() => ({ results: [] }))).results || [];
    const fbInvalidTargets = fbRows.filter((r) => !isValidFacebookPageRow(r)).length;
    const extRow = await env.DB.prepare(
      `SELECT extension_version, extension_build_hash FROM devices WHERE owner_id = ? AND extension_version IS NOT NULL AND extension_version != '' ORDER BY last_seen_at DESC LIMIT 1`
    )
      .bind(ownerId)
      .first<any>()
      .catch(() => null);
    // FIX-14：上报本机 Agent 自动暂停状态（取最近心跳设备中最新的 autoPause 记录）
    let autoPause = { paused: false, reasons: [] as any[], at: null as string | null, deviceName: '' };
    let autoPauseSeen = 0;
    for (const d of devices) {
      const info = parseJsonSafe<any>(d.info_json, {});
      const ap = info?.autoPause;
      if (!ap || typeof ap !== 'object') continue;
      const seen = d.last_seen_at ? Date.parse(d.last_seen_at) || 0 : 0;
      if (seen < autoPauseSeen) continue;
      autoPauseSeen = seen;
      autoPause = {
        paused: Boolean(ap.paused),
        reasons: Array.isArray(ap.reasons) ? ap.reasons : [],
        at: ap.at || null,
        deviceName: d.name || '',
      };
    }
    return json({
      ok: true,
      overview: {
        devices: { total: devices.length, online: onlineDevices },
        accounts: { total: accountTotal, statuses: accountCounts },
        jobs: { statuses: jobCounts },
        batches: { active: Number(activeBatches?.c || 0) },
        platforms: PLATFORMS,
        health: {
          cronLastRun: cronRow?.started_at || null,
          cronFinishedAt: cronRow?.finished_at || null,
          cronStatus: cronRow?.status || 'UNKNOWN',
          cronError: cronRow?.error || null,
          lastMaterialized: Number(cronRow?.materialized || 0),
          activeSessions: Number(runningRow?.c || 0),
          unboundSeats: Number(matrixStates.UNBOUND || 0),
          pendingReviewSeats: Number(matrixStates.PENDING_REVIEW || 0),
          checkFailedSeats: Number(matrixStates.CHECK_FAILED || 0),
          matrixActiveSeats: Number(matrixStates.ACTIVE || 0),
          matrixSeats,
          fbInvalidTargets,
          latestExtensionVersion: extRow?.extension_version || '',
          latestExtensionBuildHash: extRow?.extension_build_hash || '',
          minExtensionVersion: MIN_EXTENSION_VERSION,
          costGuard: await getCostGuard(env),
          deviceOnline: onlineDevices,
          autoPausePaused: autoPause.paused,
          autoPauseReasons: autoPause.reasons,
          autoPauseAt: autoPause.at,
          autoPauseDevice: autoPause.deviceName,
        },
      },
    });
  }

  if (resource === 'devices') {
    if (parts.length === 2 && method === 'GET') {
      const rows = (await env.DB.prepare(`SELECT * FROM devices WHERE owner_id = ? ORDER BY created_at DESC`).bind(ownerId).all<any>()).results || [];
      const accounts = (await env.DB.prepare(`SELECT device_id, platform, status FROM accounts WHERE owner_id = ? AND enabled = 1`).bind(ownerId).all<any>()).results || [];
      const list = rows.map((d) => {
        const own = accounts.filter((a) => a.device_id === d.id);
        return { ...deviceView(d), accounts: own.length, onlineAccounts: own.filter((a) => a.status === 'ONLINE').length };
      });
      return json({ ok: true, devices: list });
    }
    if (parts.length === 3 && parts[2] === 'pairing-code' && method === 'POST') {
      const body = await readJson<{ expiresInSec?: number }>(req).catch(() => ({}));
      const ttl = clampInt(body.expiresInSec, 60, 900, 600);
      const code = encodePairingCode();
      const codeHash = await sha256Hex(`streamx-pair:${normalizePairingCode(code)}`);
      const now = nowIso();
      const expiresAt = addMs(ttl * 1000);
      await env.DB.prepare(
        `INSERT INTO pairing_codes (id, owner_id, code_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`
      )
        .bind(newIdSafe('pair'), ownerId, codeHash, expiresAt, now)
        .run();
      return json({ ok: true, code, expiresAt, ttl });
    }
    if (parts.length === 3 && method === 'PATCH') {
      const deviceId = parts[2];
      const existing = await env.DB.prepare(`SELECT * FROM devices WHERE id = ? AND owner_id = ?`).bind(deviceId, ownerId).first<any>();
      if (!existing) return fail(404, 'E_NOT_FOUND', '设备不存在');
      const body = await readJson<any>(req);
      const current = getDeviceSettings(existing);
      const nextSettings = { ...current };
      if (body.settings && typeof body.settings === 'object') {
        if (body.settings.maxConcurrent !== undefined) nextSettings.maxConcurrent = clampInt(body.settings.maxConcurrent, 1, 4, current.maxConcurrent);
        if (body.settings.intervalMin !== undefined) nextSettings.intervalMin = clampInt(body.settings.intervalMin, 30, 300, current.intervalMin);
        if (body.settings.intervalMax !== undefined) nextSettings.intervalMax = clampInt(body.settings.intervalMax, 30, 600, current.intervalMax);
        if (nextSettings.intervalMax < nextSettings.intervalMin) nextSettings.intervalMax = nextSettings.intervalMin;
      }
      const name = body.name !== undefined ? String(body.name || '').trim().slice(0, 60) || existing.name : existing.name;
      await env.DB.prepare(`UPDATE devices SET name = ?, settings_json = ?, updated_at = ? WHERE id = ? AND owner_id = ?`)
        .bind(name, JSON.stringify(nextSettings), nowIso(), deviceId, ownerId)
        .run();
      await notifyOwner(env, ownerId, 'devices', deviceId);
      const row = await env.DB.prepare(`SELECT * FROM devices WHERE id = ?`).bind(deviceId).first<any>();
      return json({ ok: true, device: deviceView(row) });
    }
    if (parts.length === 3 && method === 'DELETE') {
      const deviceId = parts[2];
      const existing = await env.DB.prepare(`SELECT * FROM devices WHERE id = ? AND owner_id = ?`).bind(deviceId, ownerId).first<any>();
      if (!existing) return fail(404, 'E_NOT_FOUND', '设备不存在');
      const active = await env.DB.prepare(
        `SELECT COUNT(*) AS c FROM jobs WHERE device_id = ? AND status IN ('ASSIGNED','OPENING','UPLOADING','FILLING','SUBMITTING','VERIFYING')`
      )
        .bind(deviceId)
        .first<any>();
      if (Number(active?.c || 0) > 0) return fail(409, 'E_CONFLICT', '设备仍有执行中的任务，暂不能移除');
      await env.DB.prepare(`DELETE FROM pairing_codes WHERE used_by_device = ?`).bind(deviceId).run().catch(() => undefined);
      await env.DB.prepare(`DELETE FROM bind_sessions WHERE device_id = ?`).bind(deviceId).run().catch(() => undefined);
      await env.DB.prepare(`DELETE FROM account_checks WHERE device_id = ?`).bind(deviceId).run().catch(() => undefined);
      await env.DB.prepare(`DELETE FROM accounts WHERE device_id = ?`).bind(deviceId).run().catch(() => undefined);
      await env.DB.prepare(`DELETE FROM devices WHERE id = ? AND owner_id = ?`).bind(deviceId, ownerId).run();
      await notifyOwner(env, ownerId, 'devices');
      return json({ ok: true });
    }
    return fail(404, 'E_NOT_FOUND', '接口不存在');
  }

  if (resource === 'sessions') {
    return handleSessions(req, env, url, parts, user);
  }

  if (resource === 'materials') {
    return handleMaterials(req, env, url, parts, user);
  }

  if (resource === 'quota') {
    return handleQuota(req, env, url, parts, user);
  }

  if (resource === 'platform-schedule-policy') {
    return handlePlatformPolicy(req, env, ownerId);
  }

  if (resource === 'account-matrix') {
    if (parts.length === 2 && method === 'GET') {
      return json({ ok: true, ...(await getMatrixView(env, ownerId)) });
    }
    if (parts.length === 3 && parts[2] === 'seed' && method === 'POST') {
      return json({ ok: true, ...(await seedMatrix(env, ownerId)) });
    }
    if (parts.length === 3 && parts[2] === 'reconcile' && method === 'POST') {
      return json({ ok: true, ...(await computeReconcile(env, ownerId)) });
    }
    return fail(404, 'E_NOT_FOUND', '接口不存在');
  }

  if (resource === 'accounts') {
    if (parts.length === 2 && method === 'GET') {
      const platform = url.searchParams.get('platform') || '';
      const deviceId = url.searchParams.get('deviceId') || '';
      let sql = `SELECT a.*, d.name AS device_name, d.status AS device_status, d.last_seen_at AS device_last_seen_at
                 FROM accounts a LEFT JOIN devices d ON d.id = a.device_id WHERE a.owner_id = ?`;
      const binds: any[] = [ownerId];
      if (platform) {
        sql += ` AND a.platform = ?`;
        binds.push(platform);
      }
      if (deviceId) {
        sql += ` AND a.device_id = ?`;
        binds.push(deviceId);
      }
      sql += ` ORDER BY a.created_at DESC`;
      const rows = (await env.DB.prepare(sql).bind(...binds).all<any>()).results || [];
      const accounts = rows.map((r) => ({
        id: r.id,
        deviceId: r.device_id,
        deviceName: r.device_name || '',
        deviceOnline: r.device_last_seen_at ? Date.now() - Date.parse(r.device_last_seen_at) <= 90 * 1000 : false,
        platform: r.platform,
        label: r.label || '',
        targetType: r.target_type,
        targetId: r.target_id || '',
        targetName: r.target_name || '',
        languages: parseAccountLanguages(r),
        status: r.status,
        enabled: Number(r.enabled) === 1,
        envId: r.env_id || null,
        lastCheckAt: r.last_check_at,
        lastOnlineAt: r.last_online_at,
        lastJobAt: r.last_job_at,
        nextAllowedAt: r.next_allowed_at,
        quotaLimitedUntil: r.quota_limited_until || null,
        quotaReason: r.quota_reason || '',
        quotaPlatform: r.quota_platform || '',
        lastError: r.last_error,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }));
      return json({ ok: true, accounts });
    }

    if (parts.length === 3 && parts[2] === 'bind' && method === 'POST') {
      const body = await readJson<any>(req);
      const deviceId = String(body.deviceId || '');
      const platform = String(body.platform || '');
      const kind = body.kind === 'RELOGIN' ? 'RELOGIN' : 'BIND';
      const label = String(body.label || '').trim().slice(0, 60);
      if (!isPlatform(platform)) return fail(400, 'E_VALIDATION', '不支持的平台');
      const device = await env.DB.prepare(`SELECT * FROM devices WHERE id = ? AND owner_id = ?`).bind(deviceId, ownerId).first<any>();
      if (!device) return fail(404, 'E_NOT_FOUND', '设备不存在');
      const now = nowIso();
      if (kind === 'RELOGIN') {
        const accountId = String(body.accountId || '');
        const account = await env.DB.prepare(`SELECT * FROM accounts WHERE id = ? AND owner_id = ?`).bind(accountId, ownerId).first<any>();
        if (!account) return fail(404, 'E_NOT_FOUND', '账号不存在');
        if (account.platform !== platform) return fail(400, 'E_VALIDATION', '平台不匹配');
        const active = await env.DB.prepare(
          `SELECT id FROM bind_sessions WHERE account_id = ? AND status IN ('PENDING','OPENING','WAITING_LOGIN','DETECTED') LIMIT 1`
        )
          .bind(accountId)
          .first<any>();
        if (active) return fail(409, 'E_CONFLICT', '该账号已有进行中的绑定/重登会话');
        const sessionId = newIdSafe('bind');
        const expiresAt = addMs(15 * 60 * 1000);
        await env.DB.prepare(
          `INSERT INTO bind_sessions (id, owner_id, device_id, account_id, platform, kind, label, status, expires_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'RELOGIN', ?, 'PENDING', ?, ?, ?)`
        )
          .bind(sessionId, ownerId, account.device_id, accountId, platform, account.label || label, expiresAt, now, now)
          .run();
        await notifyOwner(env, ownerId, 'bind', account.device_id, { sessionId });
        return json({ ok: true, bindSession: { id: sessionId, kind: 'RELOGIN', platform, accountId, status: 'PENDING', expiresAt } }, 201);
      }
      // 同一设备 + 平台 + 备注已有进行中的绑定时直接返回原会话，避免每次点击都新开 Chrome 环境并重新登录
      const existingBind = await env.DB.prepare(
        `SELECT id, status, label, env_id, expires_at FROM bind_sessions
         WHERE owner_id = ? AND device_id = ? AND platform = ? AND kind = 'BIND'
           AND COALESCE(label, '') = ?
           AND status IN ('PENDING','OPENING','WAITING_LOGIN','DETECTED')
           AND expires_at > ?
         ORDER BY created_at DESC LIMIT 1`
      )
        .bind(ownerId, deviceId, platform, label, now)
        .first<any>();
      if (existingBind) {
        if (existingBind.status === 'PENDING') {
          await notifyOwner(env, ownerId, 'bind', deviceId, { sessionId: existingBind.id });
        }
        return json(
          {
            ok: true,
            existing: true,
            bindSession: {
              id: existingBind.id,
              kind: 'BIND',
              platform,
              label: existingBind.label || '',
              status: existingBind.status,
              envId: existingBind.env_id || null,
              expiresAt: existingBind.expires_at,
            },
          },
          200
        );
      }
      const accountCount = await env.DB.prepare(`SELECT COUNT(*) AS c FROM accounts WHERE device_id = ?`).bind(deviceId).first<any>();
      if (Number(accountCount?.c || 0) >= 30) return fail(409, 'E_CONFLICT', '该设备绑定的账号数量已达上限（30）');
      const sessionId = newIdSafe('bind');
      const expiresAt = addMs(15 * 60 * 1000);
      await env.DB.prepare(
        `INSERT INTO bind_sessions (id, owner_id, device_id, platform, kind, label, status, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'BIND', ?, 'PENDING', ?, ?, ?)`
      )
        .bind(sessionId, ownerId, deviceId, platform, label, expiresAt, now, now)
        .run();
      await notifyOwner(env, ownerId, 'bind', deviceId, { sessionId });
      return json({ ok: true, bindSession: { id: sessionId, kind: 'BIND', platform, label, status: 'PENDING', expiresAt } }, 201);
    }

    if (parts.length === 3 && parts[2] === 'bind-sessions' && method === 'GET') {
      // 兼容路径（实际使用 /api/bind-sessions）
    }

    if (parts.length === 3 && method === 'PATCH') {
      const accountId = parts[2];
      const existing = await env.DB.prepare(`SELECT * FROM accounts WHERE id = ? AND owner_id = ?`).bind(accountId, ownerId).first<any>();
      if (!existing) return fail(404, 'E_NOT_FOUND', '账号不存在');
      const body = await readJson<any>(req);
      const label = body.label !== undefined ? String(body.label || '').trim().slice(0, 60) : existing.label;
      const enabled = body.enabled !== undefined ? (body.enabled ? 1 : 0) : existing.enabled;
      const targetTypes = ['account', 'page', 'channel', 'profile'];
      const requestedType = body.targetType !== undefined ? String(body.targetType || '').trim().toLowerCase() : '';
      const targetType = body.targetType !== undefined
        ? (targetTypes.includes(requestedType) ? requestedType : existing.target_type || 'account')
        : existing.target_type;
      const targetId = body.targetId !== undefined ? (String(body.targetId || '').trim().slice(0, 120) || null) : existing.target_id;
      const targetName = body.targetName !== undefined ? (String(body.targetName || '').trim().slice(0, 120) || null) : existing.target_name;
      const languages = body.languages !== undefined ? normalizeLanguages(body.languages) : parseAccountLanguages(existing);
      if (String(existing.platform || '').toLowerCase() === 'facebook' && !isValidFacebookPageTarget(targetType, targetId)) {
        return fail(400, 'E_VALIDATION', 'Facebook 账号必须绑定到合法公共主页（page + 唯一主页 ID），请通过重新绑定选择公共主页');
      }
      if (targetId && (targetId !== existing.target_id || targetType !== existing.target_type)) {
        const dup = await env.DB.prepare(
          `SELECT id FROM accounts WHERE owner_id = ? AND device_id = ? AND platform = ? AND target_id = ? AND id != ? LIMIT 1`
        )
          .bind(ownerId, existing.device_id, existing.platform, targetId, accountId)
          .first<any>();
        if (dup) return fail(409, 'E_CONFLICT', '该目标身份已绑定到当前设备的其他账号');
      }
      await env.DB.prepare(
        `UPDATE accounts SET label = ?, enabled = ?, target_type = ?, target_id = ?, target_name = ?, languages_json = ?, updated_at = ? WHERE id = ? AND owner_id = ?`
      )
        .bind(label, enabled, targetType, targetId, targetName, JSON.stringify(languages), nowIso(), accountId, ownerId)
        .run();
      await notifyOwner(env, ownerId, 'accounts', existing.device_id);
      return json({ ok: true });
    }

    if (parts.length === 3 && method === 'DELETE') {
      const accountId = parts[2];
      const existing = await env.DB.prepare(`SELECT * FROM accounts WHERE id = ? AND owner_id = ?`).bind(accountId, ownerId).first<any>();
      if (!existing) return fail(404, 'E_NOT_FOUND', '账号不存在');
      const active = await env.DB.prepare(
        `SELECT COUNT(*) AS c FROM jobs WHERE account_id = ? AND status IN ('ASSIGNED','OPENING','UPLOADING','FILLING','SUBMITTING','VERIFYING')`
      )
        .bind(accountId)
        .first<any>();
      if (Number(active?.c || 0) > 0) return fail(409, 'E_CONFLICT', '账号仍有执行中的任务，暂不能删除');
      await env.DB.prepare(`UPDATE bind_sessions SET status = 'CANCELLED', updated_at = ? WHERE account_id = ? AND status IN ('PENDING','OPENING','WAITING_LOGIN','DETECTED')`)
        .bind(nowIso(), accountId)
        .run();
      await env.DB.prepare(`DELETE FROM account_checks WHERE account_id = ?`).bind(accountId).run();
      await env.DB.prepare(`DELETE FROM accounts WHERE id = ? AND owner_id = ?`).bind(accountId, ownerId).run();
      await notifyOwner(env, ownerId, 'accounts', existing.device_id);
      return json({ ok: true });
    }

    if (parts.length === 4 && parts[3] === 'check' && method === 'POST') {
      const accountId = parts[2];
      const account = await env.DB.prepare(`SELECT * FROM accounts WHERE id = ? AND owner_id = ?`).bind(accountId, ownerId).first<any>();
      if (!account) return fail(404, 'E_NOT_FOUND', '账号不存在');
      const active = await env.DB.prepare(
        `SELECT id FROM account_checks WHERE account_id = ? AND status IN ('PENDING','RUNNING') LIMIT 1`
      )
        .bind(accountId)
        .first<any>();
      if (active) return fail(409, 'E_CONFLICT', '该账号已有进行中的检测');
      const now = nowIso();
      const checkId = newIdSafe('chk');
      await env.DB.prepare(
        `INSERT INTO account_checks (id, owner_id, account_id, device_id, platform, status, requested_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?)`
      )
        .bind(checkId, ownerId, accountId, account.device_id, account.platform, now, now)
        .run();
      await env.DB.prepare(`UPDATE accounts SET status = 'CHECKING', updated_at = ? WHERE id = ?`).bind(now, accountId).run();
      await notifyOwner(env, ownerId, 'accounts', account.device_id, { checkId });
      return json({ ok: true, check: { id: checkId, status: 'PENDING' } }, 201);
    }

    if (parts.length === 4 && parts[3] === 'relogin' && method === 'POST') {
      // 转交绑定会话创建逻辑
      const accountId = parts[2];
      const account = await env.DB.prepare(`SELECT * FROM accounts WHERE id = ? AND owner_id = ?`).bind(accountId, ownerId).first<any>();
      if (!account) return fail(404, 'E_NOT_FOUND', '账号不存在');
      const active = await env.DB.prepare(
        `SELECT id FROM bind_sessions WHERE account_id = ? AND status IN ('PENDING','OPENING','WAITING_LOGIN','DETECTED') LIMIT 1`
      )
        .bind(accountId)
        .first<any>();
      if (active) return fail(409, 'E_CONFLICT', '该账号已有进行中的重新登录会话');
      const now = nowIso();
      const sessionId = newIdSafe('bind');
      const expiresAt = addMs(15 * 60 * 1000);
      await env.DB.prepare(
        `INSERT INTO bind_sessions (id, owner_id, device_id, account_id, platform, kind, label, status, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'RELOGIN', ?, 'PENDING', ?, ?, ?)`
      )
        .bind(sessionId, ownerId, account.device_id, accountId, account.platform, account.label || '', expiresAt, now, now)
        .run();
      await notifyOwner(env, ownerId, 'bind', account.device_id, { sessionId });
      return json({ ok: true, bindSession: { id: sessionId, kind: 'RELOGIN', platform: account.platform, accountId, status: 'PENDING', expiresAt } }, 201);
    }

    return fail(404, 'E_NOT_FOUND', '接口不存在');
  }

  if (resource === 'bind-sessions') {
    if (parts.length === 2 && method === 'GET') {
      const rows = (await env.DB.prepare(
        `SELECT b.*, d.name AS device_name FROM bind_sessions b LEFT JOIN devices d ON d.id = b.device_id
         WHERE b.owner_id = ? ORDER BY b.created_at DESC LIMIT 40`
      )
        .bind(ownerId)
        .all<any>()).results || [];
      const sessions = rows.map((b) => ({
        id: b.id,
        deviceId: b.device_id,
        deviceName: b.device_name || '',
        accountId: b.account_id,
        platform: b.platform,
        kind: b.kind,
        label: b.label || '',
        status: b.status,
        envId: b.env_id,
        detectedId: b.detected_id || '',
        detectedName: b.detected_name || '',
        targets: parseJsonSafe(b.targets_json, []),
        error: b.error,
        expiresAt: b.expires_at,
        createdAt: b.created_at,
        updatedAt: b.updated_at,
        confirmedAt: b.confirmed_at,
      }));
      return json({ ok: true, bindSessions: sessions });
    }
    if (parts.length === 3 && method === 'GET') {
      const row = await env.DB.prepare(`SELECT * FROM bind_sessions WHERE id = ? AND owner_id = ?`).bind(parts[2], ownerId).first<any>();
      if (!row) return fail(404, 'E_NOT_FOUND', '绑定会话不存在');
      return json({
        ok: true,
        bindSession: {
          id: row.id,
          deviceId: row.device_id,
          accountId: row.account_id,
          platform: row.platform,
          kind: row.kind,
          label: row.label || '',
          status: row.status,
          envId: row.env_id,
          detectedId: row.detected_id || '',
          detectedName: row.detected_name || '',
          targets: parseJsonSafe(row.targets_json, []),
          error: row.error,
          expiresAt: row.expires_at,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          confirmedAt: row.confirmed_at,
        },
      });
    }
    if (parts.length === 4 && parts[3] === 'confirm' && method === 'POST') {
      const sessionId = parts[2];
      const session = await env.DB.prepare(`SELECT * FROM bind_sessions WHERE id = ? AND owner_id = ?`).bind(sessionId, ownerId).first<any>();
      if (!session) return fail(404, 'E_NOT_FOUND', '绑定会话不存在');
      if (session.status !== 'DETECTED') return fail(409, 'E_CONFLICT', '当前状态不可确认（需先检测到登录身份）');
      if (session.expires_at <= nowIso()) {
        await env.DB.prepare(`UPDATE bind_sessions SET status = 'EXPIRED', updated_at = ? WHERE id = ?`).bind(nowIso(), sessionId).run();
        return fail(409, 'E_CONFLICT', '绑定会话已过期');
      }
      const body = await readJson<any>(req).catch(() => ({}));
      const now = nowIso();
      const targets = parseJsonSafe<any[]>(session.targets_json, []);
      const bodyTargetId = String(body.targetId || '').trim();
      const bodyTargetName = String(body.targetName || '').trim();
      const bodyTargetType = String(body.targetType || '').trim().toLowerCase();
      // 按控制台选择的身份在 targets 中定位（优先 id，其次 type+name）；v1.4 FIX-04：禁止回退到 targets[0]/个人主页
      const matched =
        targets.find((t) => bodyTargetId && String(t?.id || '') === bodyTargetId) ||
        targets.find(
          (t) =>
            (bodyTargetType ? String(t?.type || '').toLowerCase() === bodyTargetType : true) &&
            bodyTargetName &&
            String(t?.name || '') === bodyTargetName
        ) ||
        {};
      let targetId = String(bodyTargetId || matched.id || session.detected_id || '').trim().slice(0, 120);
      const detectedName = String(bodyTargetName || matched.name || session.detected_name || '').trim().slice(0, 120);
      const label = String(body.label || session.label || detectedName || targetId || '未命名账号').trim().slice(0, 60);
      const confirmLanguages = normalizeLanguages(body.languages);
      const allowedTargetTypes = ['account', 'page', 'channel', 'profile'];
      const candidateType = String(bodyTargetType || matched.type || '').trim().toLowerCase();
      const targetType = allowedTargetTypes.includes(candidateType)
        ? candidateType
        : TARGET_TYPE[session.platform] || 'account';

      const platform = String(session.platform || '').toLowerCase();
      const validTargetId = (value: string): boolean => {
        const v = String(value || '').trim();
        if (!/^(profile\.php\?id=\d+|\d+|[A-Za-z0-9._-]{2,80})$/.test(v)) return false;
        if (/\.php$/i.test(v) && !/^profile\.php\?id=\d+$/i.test(v)) return false;
        if (platform === 'facebook') return isValidFacebookTargetId(v);
        return true;
      };
      if (platform === 'facebook') {
        // v1.4 FIX-04：Facebook 必须落到合法公共主页；个人主页(account)/photo/me/显示名一律拒绝
        if (!isValidFacebookPageTarget(targetType, targetId)) {
          return fail(
            400,
            'E_VALIDATION',
            `Facebook 账号必须绑定到公共主页（page）且具有唯一主页 ID（当前 type=${targetType || '空'} id=${targetId || '空'}），请重新检测并选择具体公共主页`
          );
        }
      } else if (targetId && !validTargetId(targetId)) {
        if (session.kind === 'RELOGIN') {
          targetId = '';
        } else {
          return fail(
            400,
            'E_VALIDATION',
            `目标身份 ID 不合法（${targetId.slice(0, 40)}），请重新检测账号后选择具体身份，不要使用显示名`
          );
        }
      }
      if (targetType === 'page' && !targetId && session.kind !== 'RELOGIN') {
        return fail(400, 'E_VALIDATION', '公共主页缺少唯一 ID，请重新检测账号并选择带唯一 ID 的公共主页');
      }

      let account: any;
      if (session.kind === 'RELOGIN' && session.account_id) {
        account = await env.DB.prepare(`SELECT * FROM accounts WHERE id = ? AND owner_id = ?`).bind(session.account_id, ownerId).first<any>();
        if (!account) return fail(404, 'E_NOT_FOUND', '原账号不存在');
        await env.DB.prepare(
          `UPDATE accounts SET label = ?, target_type = ?, target_id = ?, target_name = ?, languages_json = ?,
           status = 'ONLINE', env_id = COALESCE(?, env_id),
           last_check_at = ?, last_online_at = ?, last_error = NULL, updated_at = ? WHERE id = ?`
        )
          .bind(
            label,
            targetType || account.target_type,
            targetId || (validTargetId(String(account.target_id || '')) ? account.target_id : '') || null,
            detectedName || account.target_name,
            JSON.stringify(confirmLanguages.length ? confirmLanguages : parseAccountLanguages(account)),
            session.env_id,
            now,
            now,
            now,
            account.id
          )
          .run();
      } else {
        if (targetId) {
          const dup = await env.DB.prepare(
            `SELECT id FROM accounts WHERE owner_id = ? AND device_id = ? AND platform = ? AND target_id = ? LIMIT 1`
          )
            .bind(ownerId, session.device_id, session.platform, targetId)
            .first<any>();
          if (dup && dup.id !== session.account_id) {
            return fail(409, 'E_CONFLICT', '该平台账号已绑定到当前设备，请勿重复绑定');
          }
        }
        const accountId = newIdSafe('acc');
        await env.DB.prepare(
          `INSERT INTO accounts (id, owner_id, device_id, platform, label, target_type, target_id, target_name, languages_json, status, enabled, env_id,
           last_check_at, last_online_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ONLINE', 1, ?, ?, ?, ?, ?)`
        )
          .bind(accountId, ownerId, session.device_id, session.platform, label, targetType, targetId || null, detectedName || null, JSON.stringify(confirmLanguages), session.env_id, now, now, now, now)
          .run();
        account = await env.DB.prepare(`SELECT * FROM accounts WHERE id = ?`).bind(accountId).first<any>();
      }

      await env.DB.prepare(
        `UPDATE bind_sessions SET status = 'CONFIRMED', account_id = ?, label = ?, detected_id = ?, detected_name = ?,
         confirmed_at = ?, updated_at = ? WHERE id = ?`
      )
        .bind(account.id, label, targetId || null, detectedName || null, now, now, sessionId)
        .run();

      // 账号恢复在线后，自动恢复因需要登录而暂停的任务
      await resumeNeedsLoginJobs(env, ownerId, account.id);

      await notifyOwner(env, ownerId, 'accounts', session.device_id, { sessionId, accountId: account.id });
      return json({ ok: true, account: { id: account.id, platform: account.platform, label, targetType, targetId, targetName: detectedName, languages: parseAccountLanguages(account), status: 'ONLINE', deviceId: session.device_id } });
    }
    if (parts.length === 4 && parts[3] === 'cancel' && method === 'POST') {
      const sessionId = parts[2];
      const session = await env.DB.prepare(`SELECT * FROM bind_sessions WHERE id = ? AND owner_id = ?`).bind(sessionId, ownerId).first<any>();
      if (!session) return fail(404, 'E_NOT_FOUND', '绑定会话不存在');
      if (['CONFIRMED', 'CANCELLED', 'EXPIRED', 'FAILED'].includes(session.status)) return json({ ok: true });
      await env.DB.prepare(`UPDATE bind_sessions SET status = 'CANCELLED', updated_at = ? WHERE id = ?`).bind(nowIso(), sessionId).run();
      await notifyOwner(env, ownerId, 'bind', session.device_id, { sessionId });
      return json({ ok: true });
    }
    return fail(404, 'E_NOT_FOUND', '接口不存在');
  }

  if (resource === 'contents') {
    if (parts.length === 2 && method === 'GET') {
      const rows = (await env.DB.prepare(
        `SELECT c.*, d.name AS device_name FROM contents c LEFT JOIN devices d ON d.id = c.device_id
         WHERE c.owner_id = ? ORDER BY c.created_at DESC LIMIT 100`
      )
        .bind(ownerId)
        .all<any>()).results || [];
      const contents = rows.map((c) => ({
        id: c.id,
        deviceId: c.device_id,
        deviceName: c.device_name || '',
        title: c.title,
        description: c.description || '',
        filename: c.filename || '',
        mime: c.mime || '',
        size: Number(c.size) || 0,
        hash: c.hash,
        durationMs: c.duration_ms || null,
        source: c.source || 'local',
        sourceRef: c.source_ref || '',
        language: c.language || '',
        dramaKey: c.drama_key || '',
        attributionReady: c.attribution_ready === undefined || c.attribution_ready === null ? true : Number(c.attribution_ready) !== 0,
        promoGoUrl: c.promo_go_url || '',
        promoLandingUrl: c.promo_landing_url || '',
        ownerSubId: c.owner_sub_id || '',
        dubSource: c.dub_source || '',
        storageState: c.storage_state || 'READY',
        purgedAt: c.purged_at || null,
        coverKey: c.id,
        createdAt: c.created_at,
        updatedAt: c.updated_at,
      }));
      return json({ ok: true, contents });
    }
    if (parts.length === 3 && method === 'DELETE') {
      const contentId = parts[2];
      const content = await env.DB.prepare(`SELECT * FROM contents WHERE id = ? AND owner_id = ?`).bind(contentId, ownerId).first<any>();
      if (!content) return fail(404, 'E_NOT_FOUND', '内容不存在');
      const pending = await env.DB.prepare(
        `SELECT COUNT(*) AS c FROM jobs WHERE content_id = ? AND status IN ('PENDING','ASSIGNED','OPENING','UPLOADING','FILLING','SUBMITTING','VERIFYING')`
      )
        .bind(contentId)
        .first<any>();
      if (Number(pending?.c || 0) > 0) return fail(409, 'E_CONFLICT', '该视频仍有未完成任务，暂不能删除');
      const now = nowIso();
      // 云端保留轻量归档记录，发布台账不依赖 contents 行继续存在
      await env.DB.prepare(
        `UPDATE contents SET storage_state = 'PURGED', purged_at = ?, relay_status = 'DELETED', relay_chunks = 0, updated_at = ?
         WHERE id = ? AND owner_id = ?`
      )
        .bind(now, now, contentId, ownerId)
        .run();
      return json({ ok: true, archived: true });
    }
    return fail(404, 'E_NOT_FOUND', '接口不存在');
  }

  if (resource === 'publish-records' && method === 'GET') {
    const limit = clampInt(url.searchParams.get('limit'), 1, 200, 100);
    const language = String(url.searchParams.get('language') || '').trim().toLowerCase();
    const platform = String(url.searchParams.get('platform') || '').trim().toLowerCase();
    const status = String(url.searchParams.get('status') || '').trim().toUpperCase();
    const date = String(url.searchParams.get('date') || '').trim();
    const where = ['r.owner_id = ?'];
    const binds: any[] = [ownerId];
    const accountId = String(url.searchParams.get('accountId') || url.searchParams.get('account_id') || '').trim();
    const sessionId = String(url.searchParams.get('session_id') || url.searchParams.get('sessionId') || '').trim();
    if (language) { where.push('LOWER(r.language) = ?'); binds.push(language); }
    if (platform) { where.push('LOWER(r.platform) = ?'); binds.push(platform); }
    if (status) { where.push('r.status = ?'); binds.push(status); }
    if (accountId) { where.push('r.account_id = ?'); binds.push(accountId); }
    if (sessionId) { where.push('r.plan_id IN (SELECT id FROM plans WHERE owner_id = ? AND session_id = ?)'); binds.push(ownerId, sessionId); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) { where.push("substr(r.finished_at, 1, 10) = ?"); binds.push(date); }
    binds.push(limit);
    const rows = (await env.DB.prepare(
      `SELECT r.*, a.label AS account_label, a.target_name AS account_name,
              s.visibility AS slot_visibility, s.status AS slot_status, s.scheduled_at AS slot_scheduled_at,
              s.verified_at AS slot_verified_at, s.error AS slot_error
       FROM publish_records r LEFT JOIN accounts a ON a.id = r.account_id
       LEFT JOIN schedule_slots s ON s.job_id = r.job_id AND s.owner_id = r.owner_id
       WHERE ${where.join(' AND ')} ORDER BY r.finished_at DESC, r.created_at DESC LIMIT ?`
    )
      .bind(...binds)
      .all<any>()).results || [];
    return json({
      ok: true,
      records: rows.map((r) => ({
        id: r.id,
        jobId: r.job_id,
        batchId: r.batch_id,
        planId: r.plan_id,
        contentId: r.content_id,
        accountId: r.account_id,
        accountLabel: r.account_label || r.account_name || '',
        platform: r.platform || '',
        language: r.language || '',
        dramaKey: r.drama_key || '',
        title: r.title || '',
        copyText: r.copy_text || '',
        promoGoUrl: r.promo_go_url || '',
        promoLandingUrl: r.promo_landing_url || '',
        coverKey: r.cover_key || r.content_id || '',
        resultUrl: r.result_url || '',
        status: r.status,
        errorCode: r.error_code || '',
        errorMessage: r.error_message || '',
        publishAt: r.publish_at || null,
        finishedAt: r.finished_at || null,
        createdAt: r.created_at || null,
        visibility: r.slot_visibility || '',
        scheduleVerified: Boolean(r.slot_verified_at) && ['SCHEDULED', 'PUBLISHED'].includes(String(r.slot_status || '')),
        scheduleStatus: r.slot_status || '',
        scheduledAt: r.slot_scheduled_at || null,
        verifiedAt: r.slot_verified_at || null,
        scheduleError: r.slot_error || '',
      })),
    });
  }

  if (resource === 'batches') {
    // v1.4：旧批次入口归档，写接口不再创建/取消任务
    if (method === 'POST' && (parts.length === 2 || (parts.length === 4 && parts[3] === 'cancel'))) {
      return fail(410, 'E_DEPRECATED', '旧批次写接口已归档（v1.4），请使用发布会话 /api/sessions 流程');
    }
    if (parts.length === 2 && method === 'GET') {
      const limit = clampInt(url.searchParams.get('limit'), 1, 100, 30);
      const rows = (await env.DB.prepare(
        `SELECT b.*, c.title AS content_title, c.size AS content_size
         FROM batches b LEFT JOIN contents c ON c.id = b.content_id
         WHERE b.owner_id = ? ORDER BY b.created_at DESC LIMIT ?`
      )
        .bind(ownerId, limit)
        .all<any>()).results || [];
      return json({ ok: true, batches: rows.map(batchView) });
    }
    if (parts.length === 2 && method === 'POST') {
      const body = await readJson<any>(req);
      const contentId = String(body.contentId || '');
      const content = await env.DB.prepare(`SELECT * FROM contents WHERE id = ? AND owner_id = ?`).bind(contentId, ownerId).first<any>();
      if (!content) return fail(404, 'E_NOT_FOUND', '视频内容不存在，请先上传视频');
      const rawTargets: any[] = Array.isArray(body.targets) ? body.targets : [];
      const accountIds = [...new Set(rawTargets.map((t) => (typeof t === 'string' ? t : t?.accountId)).filter(Boolean))] as string[];
      if (accountIds.length === 0) return fail(400, 'E_VALIDATION', '请至少选择一个发布账号');
      if (accountIds.length > 50) return fail(400, 'E_VALIDATION', '单批次最多 50 个任务');
      const accounts = (await env.DB.prepare(
        `SELECT * FROM accounts WHERE owner_id = ? AND id IN (${accountIds.map(() => '?').join(',')})`
      )
        .bind(ownerId, ...accountIds)
        .all<any>()).results || [];
      if (accounts.length !== accountIds.length) return fail(400, 'E_VALIDATION', '包含不存在或无权访问的账号');
      const notOnline = accounts.filter((a) => !Number(a.enabled) || a.status !== 'ONLINE');
      if (notOnline.length > 0) {
        return fail(409, 'E_ACCOUNT_NOT_ONLINE', `以下账号当前不在线，请先检测或重新登录：${notOnline.map((a) => a.label || a.id).join('、')}`);
      }
      const offsets = new Set(accounts.map((a) => a.device_id).filter((d) => d !== content.device_id));
      if (offsets.size > 0) {
        if (content.relay_status !== 'READY') {
          return fail(409, 'E_CROSS_DEVICE', '所选账号不在上传该视频的电脑上，请在同一台电脑上上传并发布，或在本机重新上传');
        }
        if (!env.RELAY) return fail(409, 'E_CROSS_DEVICE', '所选账号不在上传该视频的电脑上，请在同一台电脑上上传并发布');
      }
      const options = normalizeBatchOptions(body);
      const now = nowIso();
      const traceId = newIdSafe('trc');
      const rawIdem = String(body.idempotencyKey || '').trim();
      const idem = /^[A-Za-z0-9_-]{1,64}$/.test(rawIdem) ? rawIdem : '';
      // 幂等键映射为确定性批次 ID，避免 LIKE 查询与并发重复创建
      const batchId = idem
        ? `bat_${(await sha256Hex(`${ownerId}:idem:${idem}`)).slice(0, 20)}`
        : newIdSafe('bat');
      if (idem) {
        const existing = await env.DB.prepare(`SELECT * FROM batches WHERE id = ? AND owner_id = ?`)
          .bind(batchId, ownerId)
          .first<any>();
        if (existing) {
          const b = await env.DB.prepare(
            `SELECT b.*, c.title AS content_title, c.size AS content_size FROM batches b LEFT JOIN contents c ON c.id = b.content_id WHERE b.id = ?`
          )
            .bind(existing.id)
            .first<any>();
          return json({ ok: true, batch: batchView(b), duplicate: true });
        }
      }
      const optionsStored = JSON.stringify({ ...options, idempotencyKey: idem || undefined });
      const statements: any[] = [];
      statements.push(
        env.DB.prepare(
          `INSERT INTO batches (id, owner_id, name, content_id, status, options_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'QUEUED', ?, ?, ?)`
        ).bind(batchId, ownerId, options.name || content.title || '未命名发布', contentId, optionsStored, now, now)
      );
      accounts.forEach((account, idx) => {
        const jobId = newIdSafe('job');
        const expected = JSON.stringify({ targetId: account.target_id || '', targetName: account.target_name || '', label: account.label || '' });
        statements.push(
          env.DB.prepare(
            `INSERT INTO jobs (id, owner_id, batch_id, content_id, account_id, device_id, platform, status, progress, step,
             priority, attempt, max_attempts, expected_identity_json, options_json, idempotency_key, trace_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, '等待设备接单', ?, 0, 2, ?, ?, ?, ?, ?, ?)`
          ).bind(
            jobId,
            ownerId,
            batchId,
            contentId,
            account.id,
            account.device_id,
            account.platform,
            100 - idx,
            expected,
            optionsStored,
            `${batchId}:${account.id}`,
            traceId,
            now,
            now
          )
        );
      });
      try {
        await env.DB.batch(statements);
      } catch (error) {
        if (idem) {
          const existing = await env.DB.prepare(
            `SELECT b.*, c.title AS content_title, c.size AS content_size FROM batches b LEFT JOIN contents c ON c.id = b.content_id WHERE b.id = ?`
          )
            .bind(batchId)
            .first<any>();
          if (existing) return json({ ok: true, batch: batchView(existing), duplicate: true });
        }
        throw error;
      }
      await refreshBatch(env, batchId);
      const batch = await env.DB.prepare(
        `SELECT b.*, c.title AS content_title, c.size AS content_size FROM batches b LEFT JOIN contents c ON c.id = b.content_id WHERE b.id = ?`
      )
        .bind(batchId)
        .first<any>();
      const devices = [...new Set(accounts.map((a) => a.device_id))];
      for (const d of devices) await notifyOwner(env, ownerId, 'batch', d, { batchId });
      return json({ ok: true, batch: batchView(batch) }, 201);
    }
    if (parts.length === 3 && method === 'GET') {
      const batchId = parts[2];
      const batch = await env.DB.prepare(
        `SELECT b.*, c.title AS content_title, c.size AS content_size FROM batches b LEFT JOIN contents c ON c.id = b.content_id WHERE b.id = ? AND b.owner_id = ?`
      )
        .bind(batchId, ownerId)
        .first<any>();
      if (!batch) return fail(404, 'E_NOT_FOUND', '批次不存在');
      const jobs = (await env.DB.prepare(
        `SELECT j.*, a.label AS account_label, a.target_id AS account_target_id, a.target_name AS account_target_name
         FROM jobs j LEFT JOIN accounts a ON a.id = j.account_id WHERE j.batch_id = ? ORDER BY j.priority DESC, j.created_at ASC`
      )
        .bind(batchId)
        .all<any>()).results || [];
      return json({ ok: true, batch: batchView(batch), jobs: jobs.map(jobView) });
    }
    if (parts.length === 4 && parts[3] === 'cancel' && method === 'POST') {
      const batchId = parts[2];
      const batch = await env.DB.prepare(`SELECT * FROM batches WHERE id = ? AND owner_id = ?`).bind(batchId, ownerId).first<any>();
      if (!batch) return fail(404, 'E_NOT_FOUND', '批次不存在');
      const now = nowIso();
      await env.DB.prepare(
        `UPDATE jobs SET status = 'CANCELLED', step = '已取消', message = '用户取消', finished_at = ?, updated_at = ?
         WHERE batch_id = ? AND owner_id = ? AND status = 'PENDING'`
      )
        .bind(now, now, batchId, ownerId)
        .run();
      const updated = await refreshBatch(env, batchId);
      await notifyOwner(env, ownerId, 'batch', null, { batchId });
      return json({ ok: true, batch: batchView(updated) });
    }
    return fail(404, 'E_NOT_FOUND', '接口不存在');
  }

  if (resource === 'jobs') {
    if (parts.length === 2 && method === 'GET') {
      const status = url.searchParams.get('status') || '';
      const batchId = url.searchParams.get('batchId') || '';
      const sessionId = url.searchParams.get('session_id') || url.searchParams.get('sessionId') || '';
      const limit = clampInt(url.searchParams.get('limit'), 1, 200, 50);
      let sql = `SELECT j.*, a.label AS account_label, a.target_name AS account_target_name,
                        c.language AS content_language, c.drama_key AS content_drama_key, c.title AS content_title
                 FROM jobs j LEFT JOIN accounts a ON a.id = j.account_id LEFT JOIN contents c ON c.id = j.content_id WHERE j.owner_id = ?`;
      const binds: any[] = [ownerId];
      if (status) {
        sql += ` AND j.status = ?`;
        binds.push(status);
      }
      if (batchId) {
        sql += ` AND j.batch_id = ?`;
        binds.push(batchId);
      }
      if (sessionId) {
        sql += ` AND j.session_id = ?`;
        binds.push(sessionId);
      }
      sql += ` ORDER BY j.created_at DESC LIMIT ?`;
      binds.push(limit);
      const rows = (await env.DB.prepare(sql).bind(...binds).all<any>()).results || [];
      return json({ ok: true, jobs: rows.map(jobView) });
    }
    if (parts.length === 3 && method === 'GET') {
      const job = await env.DB.prepare(
        `SELECT j.*, a.label AS account_label, a.target_name AS account_target_name, a.target_id AS account_target_id,
                c.title AS content_title, c.language AS content_language, c.drama_key AS content_drama_key
         FROM jobs j LEFT JOIN accounts a ON a.id = j.account_id LEFT JOIN contents c ON c.id = j.content_id
         WHERE j.id = ? AND j.owner_id = ?`
      )
        .bind(parts[2], ownerId)
        .first<any>();
      if (!job) return fail(404, 'E_NOT_FOUND', '任务不存在');
      const events = (await env.DB.prepare(
        `SELECT id, level, step, message, created_at FROM job_events WHERE job_id = ? AND owner_id = ? ORDER BY created_at DESC LIMIT 200`
      )
        .bind(parts[2], ownerId)
        .all<any>()).results || [];
      const evidence = (await env.DB.prepare(
        `SELECT id, type, mime, size, created_at FROM evidence WHERE job_id = ? AND owner_id = ? ORDER BY created_at DESC LIMIT 20`
      )
        .bind(parts[2], ownerId)
        .all<any>()).results || [];
      const submissions = (await env.DB.prepare(
        `SELECT id, attempt, status, result_url, platform_post_id, error_code, error_message, submitted_at, finished_at, detail_json, created_at
         FROM job_submissions WHERE job_id = ? AND owner_id = ? ORDER BY attempt DESC, created_at DESC LIMIT 50`
      )
        .bind(parts[2], ownerId)
        .all<any>()).results || [];
      return json({ ok: true, job: jobView(job), events: events.reverse(), evidence, submissions });
    }
    if (parts.length === 4 && parts[3] === 'confirm-published' && method === 'POST') {
      const jobId = parts[2];
      const body = await readJson<any>(req).catch(() => ({} as any));
      const job = await env.DB.prepare(`SELECT * FROM jobs WHERE id = ? AND owner_id = ?`).bind(jobId, ownerId).first<any>();
      if (!job) return fail(404, 'E_NOT_FOUND', '任务不存在');
      if (!['NEEDS_MANUAL', 'UNVERIFIED'].includes(job.status)) {
        return fail(409, 'E_CONFLICT', `当前状态 ${job.status} 不是待确认状态`);
      }
      const url = String(body.url || '').trim();
      if (!platformUrlLooksPublished(job.platform, url)) {
        return fail(400, 'E_VALIDATION', '请填写该平台真实帖子/视频链接（不能是主页链接）');
      }
      const content = await env.DB.prepare(`SELECT * FROM contents WHERE id = ? AND owner_id = ?`).bind(job.content_id, ownerId).first<any>();
      if (!content) return fail(404, 'E_NOT_FOUND', '素材不存在');
      const duplicate = await env.DB.prepare(
        `SELECT id, result_url FROM jobs WHERE owner_id = ? AND content_id = ? AND account_id = ? AND platform = ? AND status = 'SUCCESS' AND id != ? LIMIT 1`
      )
        .bind(ownerId, job.content_id, job.account_id, job.platform, jobId)
        .first<any>();
      if (duplicate) {
        return fail(409, 'E_DUPLICATE_PUBLISHED', `同一内容/账号/平台已有成功任务 ${duplicate.id}，不能重复记账`, { duplicate });
      }
      const now = nowIso();
      const operator = String(body.operator || body.by || (user as any).username || user.id || 'admin').slice(0, 80);
      const note = String(body.note || '').slice(0, 500);
      const postId = String(extractPlatformPostId(job.platform, url) || body.platformPostId || '').slice(0, 120);
      const attempt = Math.max(1, Number(job.attempt) || 1);
      const episodeKey = episodeKeyForContent(content);
      const covId = newIdSafe('cov');
      const eventId = newIdSafe('evt');
      const submissionId = `sub_${jobId}_${attempt}`;
      const detail = JSON.stringify({ url, note, operator, attempt, source: 'manual-confirm' }).slice(0, 2000);
      const mediaJson = job.media_json || null;
      const readbackJson = job.readback_json || null;
      const baselineJson = job.baseline_json || null;
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE jobs SET status = 'SUCCESS', progress = 100, step = '人工确认已发布', message = ?, result_url = ?, platform_post_id = ?,
           error_code = NULL, error_message = NULL, confirmed_at = ?, confirmed_by = ?, confirm_note = ?,
           lease_id = NULL, lease_expires_at = NULL, finished_at = ?, updated_at = ? WHERE id = ? AND owner_id = ?`
        ).bind(note || '运营人工确认已发布', url, postId || null, now, operator, note || null, now, now, jobId, ownerId),
        env.DB.prepare(
          `UPDATE plan_items SET status = 'SUCCESS', updated_at = ? WHERE job_id = ? AND owner_id = ?`
        ).bind(now, jobId, ownerId),
        env.DB.prepare(
          `UPDATE schedule_slots SET status = 'PUBLISHED', error = NULL, verified_at = COALESCE(verified_at, ?), updated_at = ? WHERE owner_id = ? AND job_id = ? AND status IN ('PLANNED','RESERVED','SCHEDULED','FAILED')`
        ).bind(now, now, ownerId, jobId),
        env.DB.prepare(
          `INSERT INTO publish_coverage
            (id, owner_id, episode_key, content_id, account_id, platform, status, job_id, result_url, published_at, source, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'PUBLISHED', ?, ?, ?, 'manual-confirm', ?, ?)
           ON CONFLICT(owner_id, episode_key, account_id) DO UPDATE SET
             content_id = excluded.content_id, platform = excluded.platform, status = 'PUBLISHED', job_id = excluded.job_id,
             result_url = excluded.result_url, published_at = excluded.published_at, updated_at = excluded.updated_at`
        ).bind(covId, ownerId, episodeKey, job.content_id, job.account_id, job.platform, jobId, url, now, now, now),
        env.DB.prepare(
          `INSERT OR REPLACE INTO job_submissions
            (id, owner_id, job_id, attempt, account_id, platform, status, result_url, platform_post_id, error_code, error_message, submitted_at, finished_at, detail_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'SUCCESS', ?, ?, '', '', ?, ?, ?, ?)`
        ).bind(
          submissionId, ownerId, jobId, attempt, job.account_id, job.platform, url, postId || null,
          job.last_submit_at || job.started_at || now, now, detail, now
        ),
        env.DB.prepare(
          `INSERT INTO job_events (id, owner_id, job_id, level, step, message, detail_json, created_at) VALUES (?, ?, ?, 'INFO', '人工确认已发布', ?, ?, ?)`
        ).bind(eventId, ownerId, jobId, note || '运营人工确认已发布', detail, now),
      ]);
      await refreshBatch(env, job.batch_id);
      await finalizeDoneSessions(env).catch(() => 0);
      await notifyOwner(env, ownerId, 'job', job.device_id, { jobId, status: 'SUCCESS', manualConfirm: true });
      return json({ ok: true, jobId, status: 'SUCCESS', resultUrl: url, platformPostId: postId, coverage: true });
    }
    if (parts.length === 4 && parts[3] === 'confirm-not-published' && method === 'POST') {
      const jobId = parts[2];
      const body = await readJson<any>(req).catch(() => ({} as any));
      const job = await env.DB.prepare(`SELECT * FROM jobs WHERE id = ? AND owner_id = ?`).bind(jobId, ownerId).first<any>();
      if (!job) return fail(404, 'E_NOT_FOUND', '任务不存在');
      if (!['NEEDS_MANUAL', 'UNVERIFIED'].includes(job.status)) {
        return fail(409, 'E_CONFLICT', `当前状态 ${job.status} 不是待确认状态`);
      }
      const now = nowIso();
      const operator = String(body.operator || body.by || (user as any).username || user.id || 'admin').slice(0, 80);
      const note = String(body.note || '').slice(0, 500);
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE jobs SET status = 'FAILED', step = '人工确认未发布', message = ?, result_url = NULL, platform_post_id = NULL,
           error_code = 'E_CONFIRMED_NOT_PUBLISHED', error_message = ?, confirmed_at = ?, confirmed_by = ?, confirm_note = ?,
           lease_id = NULL, lease_expires_at = NULL, finished_at = ?, updated_at = ? WHERE id = ? AND owner_id = ?`
        ).bind(note || '运营确认未发布，可重新尝试', note || '运营确认未发布，可重新尝试', now, operator, note || null, now, now, jobId, ownerId),
        env.DB.prepare(`UPDATE plan_items SET status = 'FAILED', updated_at = ? WHERE job_id = ? AND owner_id = ?`).bind(now, jobId, ownerId),
        env.DB.prepare(
          `UPDATE schedule_slots SET status = 'FAILED', error = 'E_CONFIRMED_NOT_PUBLISHED', updated_at = ? WHERE owner_id = ? AND job_id = ? AND status IN ('PLANNED','RESERVED','SCHEDULED','FAILED')`
        ).bind(now, ownerId, jobId),
        // 人工已核对平台侧未留帖：清空该任务待确认提交记录中的链接/post id，避免阻断后续重试；保留历史行与审计。
        env.DB.prepare(
          `UPDATE job_submissions SET status = 'CONFIRMED_NOT_PUBLISHED', result_url = NULL, platform_post_id = NULL,
           error_code = 'E_CONFIRMED_NOT_PUBLISHED', error_message = ?, detail_json = COALESCE(detail_json, '{}')
           WHERE owner_id = ? AND job_id = ? AND status IN ('NEEDS_MANUAL','UNVERIFIED')`
        ).bind(note || '运营确认未发布', ownerId, jobId),
        env.DB.prepare(
          `INSERT INTO job_events (id, owner_id, job_id, level, step, message, detail_json, created_at) VALUES (?, ?, ?, 'WARN', '人工确认未发布', ?, ?, ?)`
        ).bind(newIdSafe('evt'), ownerId, jobId, note || '运营确认未发布，可重新尝试', JSON.stringify({ operator, note, clearedSubmissions: true }).slice(0, 2000), now),
      ]);
      await refreshBatch(env, job.batch_id);
      await notifyOwner(env, ownerId, 'job', job.device_id, { jobId, status: 'FAILED', manualNotPublished: true });
      return json({ ok: true, jobId, status: 'FAILED', retryable: true, note });
    }
    if (parts.length === 4 && parts[3] === 'retry' && method === 'POST') {
      const jobId = parts[2];
      const body = await readJson<any>(req).catch(() => ({} as any));
      const job = await env.DB.prepare(`SELECT * FROM jobs WHERE id = ? AND owner_id = ?`).bind(jobId, ownerId).first<any>();
      if (!job) return fail(404, 'E_NOT_FOUND', '任务不存在');
      if (!['FAILED', 'NEEDS_MANUAL', 'NEEDS_LOGIN', 'UNVERIFIED'].includes(job.status)) {
        return fail(409, 'E_CONFLICT', '当前状态不可重试');
      }
      if (job.status === 'NEEDS_MANUAL' || job.status === 'UNVERIFIED') {
        if (!body.confirm) {
          return fail(409, 'E_CONFLICT', '该任务可能已提交到平台，请先人工确认未发布后，再携带确认参数重试，避免重复发布');
        }
      }
      // 已经尝试多次且仍未确认的任务：必须先走 confirm-not-published，确认平台侧未留帖，才允许再次提交。
      if (Number(job.attempt || 0) >= 2 && job.error_code !== 'E_CONFIRMED_NOT_PUBLISHED') {
        return fail(409, 'E_PREFLIGHT_REQUIRED', '该任务已至少提交两次但仍未确认；请先在任务详情执行「确认未发布/可重试」并核对平台侧无重复帖，再重试');
      }
      // 重试前幂等检查：同一内容/账号/平台已有成功、覆盖或平台 post id 时禁止再次提交。
      if (job.platform_post_id) {
        return fail(409, 'E_DUPLICATE_PUBLISHED', '该任务已记录平台 post id，不能再次上传；请人工核对或使用确认已发布');
      }
      const duplicateJob = await env.DB.prepare(
        `SELECT id, result_url FROM jobs WHERE owner_id = ? AND content_id = ? AND account_id = ? AND platform = ? AND status = 'SUCCESS' AND id != ? LIMIT 1`
      )
        .bind(ownerId, job.content_id, job.account_id, job.platform, jobId)
        .first<any>();
      if (duplicateJob) {
        return fail(409, 'E_DUPLICATE_PUBLISHED', `同一内容/账号/平台已有成功任务 ${duplicateJob.id}，禁止再次上传`, { duplicate: duplicateJob });
      }
      const duplicateCoverage = await env.DB.prepare(
        `SELECT episode_key, job_id, result_url FROM publish_coverage WHERE owner_id = ? AND content_id = ? AND account_id = ? AND status = 'PUBLISHED' LIMIT 1`
      )
        .bind(ownerId, job.content_id, job.account_id)
        .first<any>();
      if (duplicateCoverage) {
        return fail(409, 'E_DUPLICATE_PUBLISHED', '同一内容/账号已有发布覆盖记录，禁止再次上传；如需重发请走显式重发流程', { coverage: duplicateCoverage });
      }
      // 历史提交记录去重：任何一次历史提交若记录了真实已发链接/平台 post id，都视为已发，禁止再次点击发布。
      const priorSubs = (await env.DB.prepare(
        `SELECT id, attempt, status, result_url, platform_post_id, error_code FROM job_submissions
         WHERE owner_id = ? AND job_id = ? ORDER BY attempt DESC, created_at DESC LIMIT 20`
      ).bind(ownerId, jobId).all<any>()).results || [];
      const priorPublished = priorSubs.find((s) => {
        if (String(s.status || '') === 'SUCCESS') return true;
        if (String(s.platform_post_id || '').trim()) return true;
        return platformUrlLooksPublished(job.platform, String(s.result_url || ''));
      });
      if (priorPublished) {
        return fail(409, 'E_DUPLICATE_PUBLISHED', `历史提交记录显示该任务可能已发布（attempt=${priorPublished.attempt || '?'}），禁止再次上传；请先核对平台并确认已发布/未发布`, { submission: priorPublished });
      }
      const account = await env.DB.prepare(`SELECT * FROM accounts WHERE id = ? AND owner_id = ?`).bind(job.account_id, ownerId).first<any>();
      if (!account) return fail(404, 'E_NOT_FOUND', '账号不存在');
      if (account.status !== 'ONLINE') return fail(409, 'E_ACCOUNT_NOT_ONLINE', '账号当前不在线，请先检测/重新登录');
      if (job.attempt >= 5) return fail(409, 'E_CONFLICT', '重试次数过多，请重新创建任务');
      const session = job.session_id
        ? await env.DB.prepare(`SELECT id, status FROM publish_sessions WHERE id = ? AND owner_id = ?`).bind(job.session_id, ownerId).first<any>()
        : null;
      if (session && ['STOPPED', 'CANCELLED', 'COMPLETED'].includes(String(session.status))) {
        return fail(409, 'E_SESSION_TERMINAL', `所属会话 ${session.status}，不能直接重试；请新建会话`);
      }
      const now = nowIso();
      const operator = String(body.operator || body.by || (user as any).username || user.id || 'admin').slice(0, 80);
      const reason = String(body.reason || body.note || '').slice(0, 500);
      const before = {
        status: job.status,
        attempt: Number(job.attempt || 0),
        resultUrl: job.result_url || '',
        platformPostId: job.platform_post_id || '',
      };
      const stmts = [
        env.DB.prepare(
          `UPDATE jobs SET status = 'PENDING', progress = 0, step = '等待重试', message = NULL, error_code = NULL, error_message = NULL,
           confirmed_at = NULL, confirmed_by = NULL, confirm_note = NULL,
           lease_id = NULL, lease_expires_at = NULL, not_before = ?, finished_at = NULL, updated_at = ? WHERE id = ? AND owner_id = ?`
        ).bind(addMs(5000), now, jobId, ownerId),
        env.DB.prepare(
          `UPDATE plan_items SET status = 'MATERIALIZED', updated_at = ? WHERE job_id = ? AND owner_id = ?`
        ).bind(now, jobId, ownerId),
        env.DB.prepare(
          `UPDATE schedule_slots SET status = 'RESERVED', error = NULL, updated_at = ? WHERE owner_id = ? AND job_id = ?`
        ).bind(now, ownerId, jobId),
        env.DB.prepare(
          `INSERT INTO job_events (id, owner_id, job_id, level, step, message, detail_json, created_at) VALUES (?, ?, ?, 'INFO', '重试请求', ?, ?, ?)`
        ).bind(
          newIdSafe('evt'), ownerId, jobId,
          reason || '运营重试任务', JSON.stringify({ operator, reason, before, after: { status: 'PENDING', attempt: before.attempt + 1, notBefore: addMs(5000) }, preflight: { checked: ['success-job', 'publish-coverage', 'platform-post-id', 'job-submissions'], submissionsChecked: priorSubs.length, result: 'no-duplicate-published' } }).slice(0, 2000), now
        ),
      ];
      if (session) {
        stmts.push(
          env.DB.prepare(
            `UPDATE publish_sessions SET status = 'RUNNING', finished_at = NULL, error = NULL, updated_at = ? WHERE id = ? AND owner_id = ? AND status IN ('RUNNING','PARTIAL','FAILED','PAUSED')`
          ).bind(now, job.session_id, ownerId)
        );
      }
      await env.DB.batch(stmts);
      await refreshBatch(env, job.batch_id);
      await notifyOwner(env, ownerId, 'job', job.device_id, { jobId, retried: true });
      return json({ ok: true, jobId, sessionRestored: Boolean(session), preflight: 'ok' });
    }
    if (parts.length === 4 && parts[3] === 'cancel' && method === 'POST') {
      const jobId = parts[2];
      const job = await env.DB.prepare(`SELECT * FROM jobs WHERE id = ? AND owner_id = ?`).bind(jobId, ownerId).first<any>();
      if (!job) return fail(404, 'E_NOT_FOUND', '任务不存在');
      if (job.status !== 'PENDING') {
        return fail(409, 'E_CONFLICT', '只有等待中的任务可以直接取消；执行中的任务需在扩展/本地环境处理，避免重复提交');
      }
      const now = nowIso();
      await env.DB.prepare(`UPDATE jobs SET status = 'CANCELLED', step = '已取消', message = '用户取消', finished_at = ?, updated_at = ? WHERE id = ?`)
        .bind(now, now, jobId)
        .run();
      await refreshBatch(env, job.batch_id);
      await notifyOwner(env, ownerId, 'job', job.device_id, { jobId });
      return json({ ok: true });
    }
    return fail(404, 'E_NOT_FOUND', '接口不存在');
  }

  if (resource === 'evidence' && parts.length === 3 && method === 'GET') {
    const row = await env.DB.prepare(`SELECT * FROM evidence WHERE id = ? AND owner_id = ?`).bind(parts[2], ownerId).first<any>();
    if (!row) return fail(404, 'E_NOT_FOUND', '证据不存在');
    const bin = atob(row.data_base64 || '');
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Response(bytes, {
      status: 200,
      headers: { 'content-type': row.mime || 'application/octet-stream', 'cache-control': 'private, max-age=3600' },
    });
  }

  return fail(404, 'E_NOT_FOUND', '接口不存在');
}

function normalizeBatchOptions(body: any) {
  const options = body.options && typeof body.options === 'object' ? body.options : body;
  const title = String(options.title || '').trim().slice(0, 300);
  const description = String(options.description || '').trim().slice(0, 10000);
  const tags = Array.isArray(options.tags)
    ? options.tags.map((t: any) => String(t).trim()).filter(Boolean).slice(0, 30)
    : String(options.tags || '')
        .split(/[,\s]+/)
        .map((t) => t.trim())
        .filter(Boolean)
        .slice(0, 30);
  const visibility = ['public', 'unlisted', 'private'].includes(options.visibility) ? options.visibility : 'public';
  const autoPublish = options.autoPublish === undefined ? true : Boolean(options.autoPublish);
  const name = String(body.name || options.name || '').trim().slice(0, 120);
  return { name, title, description, tags, visibility, autoPublish };
}

function batchView(b: any) {
  return {
    id: b.id,
    name: b.name,
    contentId: b.content_id,
    contentTitle: b.content_title || b.name,
    contentSize: Number(b.content_size || 0),
    status: b.status,
    totalJobs: Number(b.total_jobs || 0),
    successJobs: Number(b.success_jobs || 0),
    failedJobs: Number(b.failed_jobs || 0),
    needsManualJobs: Number(b.needs_manual_jobs || 0),
    options: parseJsonSafe(b.options_json, {}),
    createdAt: b.created_at,
    startedAt: b.started_at,
    finishedAt: b.finished_at,
    updatedAt: b.updated_at,
  };
}

function jobView(j: any) {
  let opts: any = {};
  try {
    opts = JSON.parse(String(j.options_json || '{}')) || {};
  } catch {
    opts = {};
  }
  return {
    id: j.id,
    batchId: j.batch_id,
    contentId: j.content_id,
    contentTitle: j.content_title || '',
    contentEpisode: null,
    accountId: j.account_id,
    accountLabel: j.account_label || j.account_target_name || '',
    accountTargetId: j.account_target_id || '',
    deviceId: j.device_id,
    platform: j.platform,
    language: j.content_language || '',
    dramaKey: j.content_drama_key || '',
    status: j.status,
    progress: Number(j.progress || 0),
    step: j.step || '',
    message: j.message || '',
    attempt: Number(j.attempt || 0),
    resultUrl: j.result_url || '',
    platformPostId: j.platform_post_id || '',
    lastSubmitAt: j.last_submit_at || null,
    queueWaitMs: Number(j.queue_wait_ms || 0),
    platformWaitMs: Number(j.platform_wait_ms || 0),
    media: parseJsonSafe(j.media_json, null),
    readback: parseJsonSafe(j.readback_json, null),
    baseline: parseJsonSafe(j.baseline_json, null),
    confirmedAt: j.confirmed_at || null,
    confirmedBy: j.confirmed_by || '',
    confirmNote: j.confirm_note || '',
    errorCode: j.error_code || '',
    errorMessage: j.error_message || '',
    publishAt: j.publish_at || null,
    planId: j.plan_id || null,
    sessionId: j.session_id || null,
    visibility: opts.visibility || '',
    nativeSchedule: Boolean(opts.nativeSchedule),
    slotTime: opts.slotTime || opts.publishTime || '',
    createdAt: j.created_at,
    startedAt: j.started_at,
    finishedAt: j.finished_at,
    updatedAt: j.updated_at,
  };
}

export async function resumeNeedsLoginJobs(env: Env, ownerId: string, accountId: string): Promise<number> {
  const rows = (await env.DB.prepare(
    `SELECT id, batch_id FROM jobs WHERE owner_id = ? AND account_id = ? AND status = 'NEEDS_LOGIN'`
  )
    .bind(ownerId, accountId)
    .all<any>()).results || [];
  if (rows.length === 0) return 0;
  const now = nowIso();
  const notBefore = addMs(5000 + Math.floor(Math.random() * 10000));
  for (const row of rows) {
    await env.DB.prepare(
      `UPDATE jobs SET status = 'PENDING', step = '等待重新登录后继续', message = NULL, error_code = NULL, error_message = NULL,
       not_before = ?, updated_at = ? WHERE id = ? AND status = 'NEEDS_LOGIN'`
    )
      .bind(notBefore, now, row.id)
      .run();
  }
  const batchIds = [...new Set(rows.map((r) => r.batch_id))];
  for (const batchId of batchIds) await refreshBatch(env, batchId);
  return rows.length;
}

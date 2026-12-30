/**
 * StreamX 云端控制面 Worker 入口。
 * - /api/auth/*  控制台登录会话
 * - /api/agent/* 本地 Agent 设备协议
 * - /api/*       控制台业务 API 与 WebSocket
 * - 其余请求由静态 Assets（官网/指南/下载/控制台 SPA）处理
 */
import type { Env } from './env';
import { ensureSchema } from './schema';
import { handleAuth } from './api-auth';
import { handleConsoleApi, refreshBatch } from './api-console';
import { handleAgentApi, recoverStale, serveRelayMedia } from './api-agent';
import { materializePlans } from './planner';
import { finalizeDoneSessions } from './sessions-engine';
import { sweepMissedAtTimeJobs, sweepMissedNativeJobs } from './schedule';
import { queueOfflineAccountChecks } from './account-health';
import { getCostGuard } from './cost-guard';
import { checkServiceGate, serviceUnavailable } from './service-gate';
import { json } from './util';

export { Room } from './room';

function withSecurityHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  if (!headers.has('x-content-type-options')) headers.set('x-content-type-options', 'nosniff');
  if (!headers.has('referrer-policy')) headers.set('referrer-policy', 'strict-origin-when-cross-origin');
  if (!headers.has('x-frame-options')) headers.set('x-frame-options', 'DENY');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export default {
  async fetch(req: Request, env: Env, _ctx?: ExecutionContext): Promise<Response> {
    const gate = await checkServiceGate(env);
    if (!gate.ok) return serviceUnavailable(gate);
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === '/api' || path.startsWith('/api/')) {
      const parts = path.split('/').filter(Boolean);
      try {
        let res: Response;
        if (parts[1] === 'media' && parts[2] === 'relay' && parts[3]) {
          res = await serveRelayMedia(req, env, decodeURIComponent(parts[3]));
        } else if (parts[1] === 'auth') {
          res = await handleAuth(req, env, url);
        } else if (parts[1] === 'agent') {
          res = await handleAgentApi(req, env, url, parts);
        } else {
          res = await handleConsoleApi(req, env, url, parts);
        }
        return withSecurityHeaders(res);
      } catch (error: any) {
        const status = Number(error?.status) || 500;
        const code = status === 413 ? 'E_BODY_TOO_LARGE' : status === 400 ? 'E_VALIDATION' : 'E_INTERNAL';
        if (status >= 500) console.error('[api] unhandled error', path, error);
        return withSecurityHeaders(
          json({ code, message: status >= 500 ? '服务暂时不可用，请稍后重试' : String(error?.message || '请求无效') }, status)
        );
      }
    }

    if (env.ASSETS) {
      try {
        const htmlRoutes: Record<string, string> = { '/guide': '/guide.html', '/download': '/download.html' };
        let assetReq = req;
        const mapped = htmlRoutes[path];
        if (mapped && req.method === 'GET') {
          const mappedUrl = new URL(url.toString());
          mappedUrl.pathname = mapped;
          assetReq = new Request(mappedUrl.toString(), req);
        }
        const res = await env.ASSETS.fetch(assetReq);
        return withSecurityHeaders(res);
      } catch (error) {
        console.warn('[assets] fetch failed', error);
      }
    }
    return new Response('StreamX', {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  },

  async scheduled(_event: ScheduledEvent, env: Env, _ctx: ExecutionContext): Promise<void> {
    const gate = await checkServiceGate(env);
    if (!gate.ok) {
      console.warn('[service-gate] ' + (gate.message || gate.reason));
      return;
    }
    await ensureSchema(env);
    const now = new Date().toISOString();
    const nowMs = Date.now();
    const guard = await getCostGuard(env);
    const heavyTick = new Date(nowMs).getUTCMinutes() % 5 === 0;
    const heavyEnabled = guard.heavyMaintenanceEnabled && heavyTick;
    const runId = `cron_${nowMs}_${Math.random().toString(36).slice(2, 8)}`;
    let materializedCount = 0;
    const tickErrors: string[] = [];
    await env.DB.prepare(`INSERT INTO cron_runs (id, started_at, status) VALUES (?, ?, 'RUNNING')`)
      .bind(runId, now)
      .run()
      .catch(() => undefined);

    // 过期会话、配对码、绑定会话；清理/保留期只在 5 分钟重任务 tick 且 cost_guard 允许时执行。
    if (heavyEnabled && guard.cleanupEnabled) {
      await env.DB.prepare(`DELETE FROM sessions WHERE expires_at <= ?`).bind(now).run().catch(() => undefined);
      await env.DB.prepare(`DELETE FROM pairing_codes WHERE expires_at <= ? AND created_at <= ?`)
        .bind(new Date(nowMs - 24 * 60 * 60 * 1000).toISOString(), now)
        .run()
        .catch(() => undefined);

      // 过期证据 / 旧事件 / 旧提交：先索引再按 row 限批，避免 ApexSlide 式整表扫描和长 DELETE。
      const evidenceCutoff = new Date(nowMs - guard.evidenceRetentionDays * 24 * 60 * 60 * 1000).toISOString();
      const eventCutoff = new Date(nowMs - guard.eventRetentionDays * 24 * 60 * 60 * 1000).toISOString();
      const submissionCutoff = new Date(nowMs - guard.jobSubmissionRetentionDays * 24 * 60 * 60 * 1000).toISOString();
      const limit = guard.maxCleanupRows;
      await env.DB.prepare(
        `DELETE FROM evidence WHERE id IN (SELECT id FROM evidence WHERE created_at <= ? LIMIT ?)`
      ).bind(evidenceCutoff, limit).run().catch(() => undefined);
      await env.DB.prepare(
        `DELETE FROM job_events WHERE id IN (SELECT id FROM job_events WHERE created_at <= ? LIMIT ?)`
      ).bind(eventCutoff, limit).run().catch(() => undefined);
      await env.DB.prepare(
        `DELETE FROM job_submissions WHERE id IN (SELECT id FROM job_submissions WHERE created_at <= ? LIMIT ?)`
      ).bind(submissionCutoff, limit).run().catch(() => undefined);
    }

    // 长时间离线的设备标记为 OFFLINE
    const offlineCutoff = new Date(nowMs - 90 * 1000).toISOString();
    await env.DB.prepare(
      `UPDATE devices SET status = 'OFFLINE', updated_at = ? WHERE status = 'ONLINE' AND (last_seen_at IS NULL OR last_seen_at <= ?)`
    )
      .bind(now, offlineCutoff)
      .run()
      .catch(() => undefined);

    // 离线设备上的账号标记为 OFFLINE（非人工状态）
    await env.DB.prepare(
      `UPDATE accounts SET status = 'OFFLINE', updated_at = ?
       WHERE status IN ('ONLINE','CHECKING')
         AND device_id IN (SELECT id FROM devices WHERE status = 'OFFLINE')`
    )
      .bind(now)
      .run()
      .catch(() => undefined);

    // v2.3 FIX-23.1：设备在线但账号 OFFLINE/CHECK_FAILED 时周期补检（5 分钟节流，真实 check，不伪造 ONLINE）
    if (heavyEnabled && guard.accountChecksEnabled) {
      try {
        const queued = await queueOfflineAccountChecks(env, { limit: guard.maxChecksPerSweep, minAgeMs: 5 * 60 * 1000 });
        if (queued) console.log(`[scheduled] account checks queued: ${queued}`);
      } catch (error: any) {
        tickErrors.push(`accountChecks: ${error?.message || error}`);
        console.warn('[scheduled] queueOfflineAccountChecks failed', error);
      }
    }

    // 处理租约过期的任务/绑定/检测
    const owners = (await env.DB.prepare(`SELECT DISTINCT id AS owner_id FROM users`).all<{ owner_id: string }>()).results || [];
    for (const row of owners) {
      if (row.owner_id) await recoverStale(env, row.owner_id);
    }

    // 发布计划滚动物化：把未来 24 小时内到上传时间的计划项生成批次与任务（幂等）
    try {
      const result = await materializePlans(env);
      materializedCount = Number(result.materialized) || 0;
      console.log(`[scheduled] materializePlans tick: materialized=${result.materialized} skipped=${result.skipped} missed=${result.missed}`);
    } catch (error: any) {
      tickErrors.push(`materialize: ${error?.message || error}`);
      console.warn('[scheduled] materializePlans failed', error);
    }

    // Phase 2：已过计划发布时间的 PENDING 原生排期任务不再领取，统一标记失败
    try {
      const swept = await sweepMissedNativeJobs(env);
      if (swept.failed > 0) console.log(`[scheduled] missed native jobs marked failed: ${swept.failed}`);
    } catch (error) {
      console.warn('[scheduled] sweepMissedNativeJobs failed', error);
    }

    // FIX-08：at_time 任务超过 15 分钟宽限仍未领取 → NEEDS_MANUAL / E_AT_TIME_LATE，不自动补发
    try {
      const sweptAt = await sweepMissedAtTimeJobs(env);
      if (sweptAt.missed > 0) console.log(`[scheduled] missed at_time jobs marked NEEDS_MANUAL/E_AT_TIME_LATE: ${sweptAt.missed}`);
    } catch (error) {
      tickErrors.push(`sweepAtTime: ${(error as any)?.message || error}`);
      console.warn('[scheduled] sweepMissedAtTimeJobs failed', error);
    }

    // v1.6：RUNNING 会话收尾（全部计划项终态后转 COMPLETED / PARTIAL / FAILED）
    try {
      await finalizeDoneSessions(env);
    } catch (error) {
      console.warn('[scheduled] finalizeDoneSessions failed', error);
    }

    // v2.3 FIX-23.12：对账残留 active batch；5 分钟 tick + 数量上限，避免每分钟扫全量批次。
    if (heavyEnabled && guard.batchReconcileEnabled) {
      try {
        const staleBatches = (await env.DB.prepare(
          `SELECT id FROM batches WHERE status IN ('QUEUED','RUNNING') ORDER BY updated_at ASC LIMIT ?`
        ).bind(guard.maxActiveBatches).all<{ id: string }>()).results || [];
        for (const b of staleBatches) await refreshBatch(env, b.id);
      } catch (error) {
        console.warn('[scheduled] refresh active batches failed', error);
      }
    }

    // 过期的 R2 中转文件清理（如启用）；与清理同为 5 分钟重任务，受成本护栏控制。
    if (env.RELAY && heavyEnabled && guard.cleanupEnabled) {
      try {
        const stale = (await env.DB.prepare(
          `SELECT id FROM contents WHERE relay_status IN ('UPLOADING','READY','FAILED') AND updated_at <= ? LIMIT 20`
        )
          .bind(new Date(nowMs - 24 * 60 * 60 * 1000).toISOString())
          .all<{ id: string }>()).results || [];
        for (const row of stale) {
          const listed = await env.RELAY.list({ prefix: `relay/${row.id}/` });
          for (const obj of listed.objects) await env.RELAY.delete(obj.key).catch(() => undefined);
          await env.DB.prepare(
            `UPDATE contents SET relay_status = 'DELETED', relay_chunks = 0, updated_at = ? WHERE id = ?`
          )
            .bind(now, row.id)
            .run()
            .catch(() => undefined);
        }
      } catch (error: any) {
        tickErrors.push(`relay: ${error?.message || error}`);
        console.warn('[scheduled] relay cleanup failed', error);
      }
    }

    // cron 心跳：记录每次 tick 终态（保留 7 天），供 overview/系统页健康展示与告警
    await env.DB.prepare(
      `UPDATE cron_runs SET finished_at = ?, status = ?, materialized = ?, failed = ?, error = ?, duration_ms = ? WHERE id = ?`
    )
      .bind(
        new Date().toISOString(),
        tickErrors.length ? 'ERROR' : 'OK',
        materializedCount,
        tickErrors.length,
        tickErrors.length ? tickErrors.join(' | ').slice(0, 500) : null,
        Date.now() - nowMs,
        runId
      )
      .run()
      .catch(() => undefined);
    if (heavyEnabled && guard.cleanupEnabled) {
      await env.DB.prepare(`DELETE FROM cron_runs WHERE started_at <= ?`)
        .bind(new Date(nowMs - 7 * 24 * 60 * 60 * 1000).toISOString())
        .run()
        .catch(() => undefined);
    }
  },
};

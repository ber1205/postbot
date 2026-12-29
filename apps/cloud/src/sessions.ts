/**
 * v1.6 发布会话：预演 → 确认（补发 0/1/2）→ 启动 → 暂停/恢复/停止 → 报告。
 * 会话启动后由 cron 仅对 RUNNING 会话物化任务；不自动生成、不自动补发。
 */
import { ensureSchema, newIdSafe } from './schema';
import { fail, json, nowIso, readJson, sha256Hex } from './util';
import {
  addDaysStr,
  applyMakeupGrants,
  applyQuotaTopup,
  buildMakeupInfo,
  buildQuotaToday,
  computeBacklog,
  localDateInTz,
  makeupGrantFor,
  syncLedger,
} from './quota-ledger';
import { zonedTimeToUtcMs } from './session-scheduler';
import { buildMaterialsReadiness } from './materials';
import {
  LANG_LABELS,
  buildSessionReport,
  clampInt,
  computePreviewCore,
  refreshLedger,
  summarizeSessionRow,
} from './sessions-engine';
import {
  STOP_IN_FLIGHT_STATUSES,
  STOP_JOB_STATUSES,
  buildPreviewCalendarView,
  buildSlotCalendarView,
  persistSessionSlots,
  planSessionSlots,
  releaseSessionSlots,
} from './schedule';

const ACTIVE_STATUSES = ['PREVIEWED', 'APPROVED', 'WAITING_QUOTA_DECISION', 'RUNNING', 'PAUSED'];

async function loadSession(env: any, ownerId: string, id: string): Promise<any | null> {
  return env.DB.prepare(`SELECT * FROM publish_sessions WHERE id = ? AND owner_id = ?`).bind(id, ownerId).first<any>();
}

async function addEvent(env: any, ownerId: string, sessionId: string, event: string, detail?: any): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO session_events (id, owner_id, session_id, event, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)`
  )
    .bind(newIdSafe('sev'), ownerId, sessionId, event, detail ? JSON.stringify(detail).slice(0, 4000) : null, nowIso())
    .run();
}

function errResp(status: number, code: string, message: string, details?: any) {
  return { error: { status, code, message, details } };
}

export async function getSessionDetail(env: any, ownerId: string, id: string): Promise<any | null> {
  const row = await loadSession(env, ownerId, id);
  if (!row) return null;
  let preview: any = {};
  try {
    preview = JSON.parse(String(row.preview_json || '{}'));
  } catch {
    preview = {};
  }
  let request: any = {};
  try {
    request = JSON.parse(String(row.request_json || '{}'));
  } catch {
    request = {};
  }
  const plans = (await env.DB.prepare(
    `SELECT id, name, language, mode, status, start_date, days, stats_json, created_at, updated_at FROM plans WHERE owner_id = ? AND session_id = ? ORDER BY language ASC, created_at ASC`
  )
    .bind(ownerId, id)
    .all<any>()).results || [];
  const events = (await env.DB.prepare(
    `SELECT event, detail_json, created_at FROM session_events WHERE owner_id = ? AND session_id = ? ORDER BY created_at ASC LIMIT 50`
  )
    .bind(ownerId, id)
    .all<any>()).results || [];
  const report = await buildSessionReport(env, ownerId, id);
  const inFlightRows = (await env.DB.prepare(
    `SELECT j.id, j.status, j.step, j.platform, j.account_id, j.cancel_requested, j.cancel_requested_at, j.updated_at, a.label AS account_label
     FROM jobs j LEFT JOIN accounts a ON a.id = j.account_id
     WHERE j.owner_id = ? AND j.session_id = ? AND j.status IN (${STOP_JOB_STATUSES.map(() => '?').join(',')})
     ORDER BY j.updated_at ASC`
  )
    .bind(ownerId, id, ...STOP_JOB_STATUSES)
    .all<any>()).results || [];
  const inFlight = inFlightRows.map((r: any) => ({
    id: r.id,
    status: r.status,
    step: r.step || '',
    platform: r.platform || '',
    accountId: r.account_id,
    accountLabel: r.account_label || r.account_id,
    cancelRequested: Number(r.cancel_requested || 0) === 1,
    cancelRequestedAt: r.cancel_requested_at || null,
    updatedAt: r.updated_at,
  }));
  return {
    session: { ...summarizeSessionRow(row), request, preview, plans, report },
    report,
    plans,
    inFlight,
    events: events.map((e: any) => ({ event: e.event, detail: e.detail_json ? JSON.parse(e.detail_json) : null, createdAt: e.created_at })),
  };
}

export async function createSession(env: any, ownerId: string, body: any): Promise<any> {
  await ensureSchema(env);
  const core = await computePreviewCore(env, ownerId, body);
  if (core.errors?.length) return errResp(400, 'E_VALIDATION', core.errors[0], { errors: core.errors });
  // v1.4 FIX-05：存在 blocker 时不创建会话（不静默少排）
  const blockers = core.preview?.blockers || [];
  if (blockers.length) {
    return errResp(409, blockers[0].code || 'E_BLOCKED', blockers[0].message || '存在阻断项，无法创建会话', { blockers });
  }
  const previewHash = body?.previewHash ? String(body.previewHash) : '';
  if (previewHash && core.preview?.previewHash && previewHash !== core.preview.previewHash) {
    return errResp(409, 'E_PREVIEW_STALE', '预演内容已变化，请重新预演后再确认', { currentHash: core.preview.previewHash });
  }
  const id = newIdSafe('ses');
  const now = nowIso();
  const reqStored = { ...core.request, makeupDramas: null };
  const defaultName = core.request.languages.map((l: any) => `${LANG_LABELS[l.code] || l.code}×${l.dramas}`).join(' / ');
  const name = core.request.name || `发布任务单 · ${defaultName}`;
  await env.DB.prepare(
    `INSERT INTO publish_sessions (id, owner_id, name, status, timezone, request_json, preview_json, report_json, makeup_choice, plan_ids_json, created_at, updated_at)
     VALUES (?, ?, ?, 'PREVIEWED', ?, ?, ?, '{}', NULL, '[]', ?, ?)`
  )
    .bind(id, ownerId, name, core.request.timezone, JSON.stringify(reqStored), JSON.stringify(core.preview).slice(0, 200000), now, now)
    .run();
  await addEvent(env, ownerId, id, 'session.created', { request: reqStored, totals: core.preview.totals });
  await refreshLedger(env, ownerId, core.request.today);
  return getSessionDetail(env, ownerId, id);
}

export async function approveSession(env: any, ownerId: string, id: string, body: any): Promise<any> {
  const row = await loadSession(env, ownerId, id);
  if (!row) return errResp(404, 'E_NOT_FOUND', '会话不存在');
  if (!['PREVIEWED', 'DRAFT', 'APPROVED'].includes(String(row.status))) {
    return errResp(409, 'E_STATE', `当前状态 ${row.status} 不能确认`);
  }
  let storedReq: any = {};
  try {
    storedReq = JSON.parse(String(row.request_json || '{}'));
  } catch {
    storedReq = {};
  }
  const merged = { ...storedReq, ...(body?.request && typeof body.request === 'object' ? body.request : {}) };
  // v1.4 FIX-12：缺省按 0 部直接确认，不再因“剩余额度未选择”阻断；仍可用 makeupDramas / makeupChoice 显式选择 0/1/2
  const rawChoice = body?.makeupDramas !== undefined ? body?.makeupDramas : body?.makeupChoice;
  const choice = clampInt(rawChoice ?? 0, 0, 2, 0);
  const core = await computePreviewCore(env, ownerId, { ...merged, makeupDramas: choice });
  if (core.errors?.length) return errResp(400, 'E_VALIDATION', core.errors[0], { errors: core.errors });
  const approveBlockers = core.preview?.blockers || [];
  if (approveBlockers.length) {
    return errResp(409, approveBlockers[0].code || 'E_BLOCKED', approveBlockers[0].message || '存在阻断项，无法确认', { blockers: approveBlockers });
  }

  const now = nowIso();
  const reqStored = { ...core.request, makeupDramas: choice };
  const decidedAt = now;
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  await env.DB.prepare(`DELETE FROM quota_makeup_requests WHERE owner_id = ? AND session_id = ?`).bind(ownerId, id).run();
  for (const bl of core.backlog.values()) {
    const grant = core.grants.get(bl.accountId) || 0;
    const decision = grant > 0 ? 'GRANTED' : choice > 0 ? 'CAPPED' : 'DECLINED';
    await env.DB.prepare(
      `INSERT INTO quota_makeup_requests (id, owner_id, session_id, account_id, requested_dramas, granted_dramas, decision, decided_at, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(newIdSafe('qmr'), ownerId, id, bl.accountId, bl.backlogDramas, grant, decision, decidedAt, expiresAt, now)
      .run();
  }
  await applyMakeupGrants(env, ownerId, core.request.today, choice, core.backlog);
  await env.DB.prepare(
    `UPDATE publish_sessions SET status = 'APPROVED', makeup_choice = ?, request_json = ?, preview_json = ?, approved_at = ?, updated_at = ?, error = NULL WHERE id = ? AND owner_id = ?`
  )
    .bind(choice, JSON.stringify(reqStored), JSON.stringify(core.preview).slice(0, 200000), now, now, id, ownerId)
    .run();
  await addEvent(env, ownerId, id, 'session.approved', { makeupDramas: choice, grants: [...core.grants.entries()].filter(([, v]) => v > 0) });
  await refreshLedger(env, ownerId, core.request.today);
  const detail = await getSessionDetail(env, ownerId, id);
  return { ...detail, makeup: core.preview.makeup };
}

export async function launchSession(env: any, ownerId: string, id: string): Promise<any> {
  const row = await loadSession(env, ownerId, id);
  if (!row) return errResp(404, 'E_NOT_FOUND', '会话不存在');
  if (String(row.status) !== 'APPROVED') return errResp(409, 'E_STATE', `当前状态 ${row.status} 不能启动（需先确认）`);
  let storedReq: any = {};
  try {
    storedReq = JSON.parse(String(row.request_json || '{}'));
  } catch {
    storedReq = {};
  }
  const choice = row.makeup_choice === null || row.makeup_choice === undefined ? 0 : clampInt(row.makeup_choice, 0, 2, 0);
  const core = await computePreviewCore(env, ownerId, { ...storedReq, makeupDramas: choice });
  if (core.errors?.length) return errResp(400, 'E_VALIDATION', core.errors[0]);
  const launchBlockers = core.preview?.blockers || [];
  if (launchBlockers.length) {
    return errResp(409, launchBlockers[0].code || 'E_BLOCKED', launchBlockers[0].message || '存在阻断项，无法启动', { blockers: launchBlockers });
  }
  const plan = core.plan;
  if (!plan.items.length) {
    return errResp(409, 'E_NO_TASKS', '没有可执行的发布任务（确认选题/素材/账号）', { blockers: core.preview.blockers, warnings: core.preview.warnings });
  }
  const now = nowIso();
  const existingPlans = (await env.DB.prepare(`SELECT id, language FROM plans WHERE owner_id = ? AND session_id = ?`).bind(ownerId, id).all<any>()).results || [];
  if (existingPlans.length) return errResp(409, 'E_STATE', '会话已生成计划，不能重复启动');

  // Phase 2：先为全部任务分配“账号 × 日期 × 时段序号”并检查跨会话时段冲突
  const slotDrafts = plan.items.map((it: any) => ({
    accountId: String(it.accountId),
    accountLabel: String(it.accountLabel || it.accountId),
    platform: String(it.platform),
    language: String(it.language),
    matrixLabel: String(it.matrixLabel || ''),
    slotDate: String(it.slotDate),
    slotTime: String(it.slotTime || ''),
    publishAt: String(it.publishAt),
    nativeSchedule: Boolean(it.options?.nativeSchedule),
    requiresOnline: !it.options?.nativeSchedule,
    dramaKey: String(it.dramaKey || ''),
    contentId: String(it.contentId || ''),
    contentTitle: String(it.contentTitle || ''),
    title: String(it.title || ''),
  }));
  const slotPlan = await planSessionSlots(env, ownerId, id, slotDrafts);
  if (slotPlan.conflicts.length) {
    const detail = slotPlan.conflicts
      .slice(0, 12)
      .map((c: any) => `${c.accountLabel} ${c.slotDate} #${c.slotIndex}（${c.publishAt.slice(11, 16)}，已有会话 ${c.existingSessionId} ${c.existingStatus}）`)
      .join('；');
    return errResp(409, 'E_SLOT_CONFLICT', `时段冲突：与进行中的会话占用了同一账号同一时段（${slotPlan.conflicts.length} 处）：${detail}`, {
      conflicts: slotPlan.conflicts.slice(0, 50),
    });
  }
  const slotQueue = new Map<string, any[]>();
  for (const s of slotPlan.slots) {
    const key = `${s.language}|${s.accountId}|${s.slotDate}|${s.publishAt}|${s.contentId}`;
    let arr = slotQueue.get(key);
    if (!arr) {
      arr = [];
      slotQueue.set(key, arr);
    }
    arr.push(s);
  }
  const slotByItem = new Map<string, any>();
  for (const item of plan.items) {
    const key = `${item.language}|${item.accountId}|${item.slotDate}|${item.publishAt}|${item.contentId}`;
    const arr = slotQueue.get(key);
    if (arr && arr.length) slotByItem.set(`${item.language}|${item.contentId}|${item.accountId}|${item.dramaKey}|${item.slotDate}|${item.slotTime}`, arr.shift());
  }

  const planIds: string[] = [];
  const langCodes = [...new Set(plan.items.map((it: any) => String(it.language)))];
  for (const code of langCodes) {
    const langItems = plan.items.filter((it: any) => String(it.language) === code);
    const langPlan = plan.languagePlans.find((l: any) => l.code === code);
    const planId = newIdSafe('pl');
    const planName = `${row.name} · ${LANG_LABELS[code] || code}`.slice(0, 120);
    const configStored = {
      v16: true,
      sessionId: id,
      timezone: core.request.timezone,
      timezonesByLanguage: core.request.timezonesByLanguage,
      startDate: core.request.startDate,
      planMode: true,
      planDays: core.request.planDays,
      dramasPerDay: core.request.dramasPerDay,
      previewHash: core.preview?.previewHash || null,
      makeupChoice: choice,
      language: code,
      request: core.request,
    };
    const statsStored = {
      language: code,
      days: langPlan?.daysUsed || 0,
      scheduledDramas: langPlan?.scheduledDramas || 0,
      perDramaMatrix: langPlan?.perDramaMatrix || 0,
      perDramaBound: langPlan?.perDramaBound || 0,
      matrixTasksScheduled: langPlan?.matrixTasksScheduled || 0,
      boundTasksScheduled: langItems.length,
      accountPlan: plan.accountPlans,
      bottleneck: plan.bottleneck,
    };
    await env.DB.prepare(
      `INSERT INTO plans (id, owner_id, name, language, mode, status, start_date, days, config_json, stats_json, idempotency_key, created_at, updated_at, session_id)
       VALUES (?, ?, ?, ?, 'v16_session', 'ACTIVE', ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        planId,
        ownerId,
        planName,
        code,
        core.request.startDate,
        Number(langPlan?.daysUsed) || Number(plan.days) || 1,
        JSON.stringify(configStored).slice(0, 20000),
        JSON.stringify(statsStored).slice(0, 20000),
        `session:${id}:${code}`,
        now,
        now,
        id
      )
      .run();

    const statements: any[] = [];
    for (const item of langItems) {
      const assetKey = String(item.sourceRef || item.contentId);
      const requestId = (await sha256Hex(`${id}|${code}|${assetKey}|${item.accountId}|${item.publishAt}`)).slice(0, 24);
      const itemId = `pi_${requestId.slice(0, 20)}`;
      const slot = slotByItem.get(`${code}|${item.contentId}|${item.accountId}|${item.dramaKey}|${item.slotDate}|${item.slotTime}`);
      if (slot) {
        slot.planId = planId;
        slot.planItemId = itemId;
      }
      const nativeSchedule = Boolean(item.options?.nativeSchedule);
      const scheduleMode = nativeSchedule ? 'native' : 'at_time';
      const itemTz = String(item.options?.timezone || core.request.timezone || 'Asia/Shanghai');
      const itemLocalDate = localDateInTz(itemTz, new Date(Date.parse(item.publishAt)));
      const planDayEndAt = new Date(zonedTimeToUtcMs(addDaysStr(itemLocalDate, 1), 0, itemTz)).toISOString();
      const options = {
        ...item.options,
        planDayEndAt,
        sessionId: id,
        planId,
        planItemId: itemId,
        requestId,
        accountLabel: item.accountLabel,
        matrixLabel: item.matrixLabel,
        quotaDate: item.slotDate,
        quotaKind: item.quotaKind,
        scheduleSlotId: slot?.id || null,
        scheduleSlotIndex: slot?.slotIndex || null,
      };
      statements.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO plan_items (id, plan_id, owner_id, content_id, account_id, device_id, platform, language, drama_key,
           slot_date, publish_at, upload_at, mode, native_schedule, title, options_json, request_id, status, quota_kind, schedule_slot_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SCHEDULED', ?, ?, ?, ?)`
        ).bind(
          itemId,
          planId,
          ownerId,
          item.contentId,
          item.accountId,
          item.deviceId,
          item.platform,
          code,
          item.dramaKey,
          item.slotDate,
          item.publishAt,
          item.uploadAt,
          scheduleMode,
          nativeSchedule ? 1 : 0,
          item.title,
          JSON.stringify(options).slice(0, 8000),
          requestId,
          item.quotaKind,
          slot?.id || null,
          now,
          now
        )
      );
      if (statements.length >= 40) await env.DB.batch(statements.splice(0, statements.length));
    }
    if (statements.length) await env.DB.batch(statements);
    planIds.push(planId);
  }

  await persistSessionSlots(env, ownerId, id, slotPlan.slots);

  const reqStored = { ...core.request, makeupDramas: choice };
  await env.DB.prepare(
    `UPDATE publish_sessions SET status = 'RUNNING', plan_ids_json = ?, request_json = ?, preview_json = ?, started_at = COALESCE(started_at, ?), updated_at = ?, error = NULL WHERE id = ? AND owner_id = ?`
  )
    .bind(JSON.stringify(planIds), JSON.stringify(reqStored), JSON.stringify(core.preview).slice(0, 200000), now, now, id, ownerId)
    .run();
  const scheduleInfo = core.preview.schedule || {};
  await addEvent(env, ownerId, id, 'session.launched', {
    planIds,
    boundTasks: plan.items.length,
    days: plan.days,
    slots: slotPlan.slots.length,
    nativeTasks: slotPlan.slots.filter((s: any) => s.nativeSchedule).length,
    atTimeTasks: slotPlan.slots.filter((s: any) => !s.nativeSchedule).length,
    nativePlatforms: scheduleInfo.nativePlatforms || [],
    atTimePlatforms: scheduleInfo.atTimePlatforms || [],
    truncated: scheduleInfo.truncated || [],
  });
  await refreshLedger(env, ownerId, core.request.today);
  // 立即物化一次（仅 RUNNING 会话；账号离线时留在 SCHEDULED，等 Agent 上线后由 cron 物化）
  try {
    const { materializePlans } = await import('./planner');
    await materializePlans(env, ownerId);
  } catch (error) {
    console.warn('[sessions] materialize after launch failed', error);
  }
  let materializedJobs = 0;
  try {
    const rowCount = await env.DB.prepare(
      `SELECT COUNT(*) AS c FROM jobs j JOIN plans p ON p.id = j.plan_id
       WHERE p.owner_id = ? AND p.session_id = ? AND p.status != 'CANCELLED'`
    )
      .bind(ownerId, id)
      .first<any>();
    materializedJobs = Number(rowCount?.c || 0);
  } catch {
    materializedJobs = 0;
  }
  const detail = await getSessionDetail(env, ownerId, id);
  return { ...detail, materializedJobs };
}

export async function pauseSession(env: any, ownerId: string, id: string): Promise<any> {
  const row = await loadSession(env, ownerId, id);
  if (!row) return errResp(404, 'E_NOT_FOUND', '会话不存在');
  if (String(row.status) !== 'RUNNING') return errResp(409, 'E_STATE', `当前状态 ${row.status} 不能暂停`);
  const now = nowIso();
  await env.DB.prepare(`UPDATE publish_sessions SET status = 'PAUSED', updated_at = ? WHERE id = ? AND owner_id = ?`).bind(now, id, ownerId).run();
  await addEvent(env, ownerId, id, 'session.paused', {});
  return getSessionDetail(env, ownerId, id);
}

export async function resumeSession(env: any, ownerId: string, id: string): Promise<any> {
  const row = await loadSession(env, ownerId, id);
  if (!row) return errResp(404, 'E_NOT_FOUND', '会话不存在');
  if (String(row.status) !== 'PAUSED') return errResp(409, 'E_STATE', `当前状态 ${row.status} 不能恢复`);
  const now = nowIso();
  await env.DB.prepare(`UPDATE publish_sessions SET status = 'RUNNING', error = NULL, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(now, id, ownerId).run();
  await addEvent(env, ownerId, id, 'session.resumed', {});
  try {
    const { materializePlans } = await import('./planner');
    await materializePlans(env, ownerId);
  } catch (error) {
    console.warn('[sessions] materialize after resume failed', error);
  }
  return getSessionDetail(env, ownerId, id);
}

export async function runSessionNow(env: any, ownerId: string, id: string): Promise<any> {
  const row = await loadSession(env, ownerId, id);
  if (!row) return errResp(404, 'E_NOT_FOUND', '会话不存在');
  if (String(row.status) !== 'RUNNING') return errResp(409, 'E_STATE', `当前状态 ${row.status} 不能立即执行`);
  // 立即发布应能拉入未来日期的计划项：先按长 horizon 物化本会话 SCHEDULED items，再转 PENDING。
  try {
    const { materializePlans } = await import('./planner');
    await materializePlans(env, ownerId, 365 * 24 * 60 * 60 * 1000);
  } catch (error) {
    console.warn('[sessions] run-now materialize failed', error);
  }
  const jobs = (await env.DB.prepare(
    `SELECT id, account_id, platform, options_json, created_at, publish_at
     FROM jobs WHERE session_id = ? AND owner_id = ? AND status = 'PENDING'
     ORDER BY created_at ASC, id ASC`
  ).bind(id, ownerId).all<any>()).results || [];
  if (!jobs.length) return errResp(409, 'E_NO_PENDING', '没有待执行的 PENDING 任务');

  const nowMs = Date.now();
  const now = nowIso();
  const tz = String(row.timezone || 'Europe/Madrid');
  const planDayEndAt = new Date(nowMs + 6 * 60 * 60 * 1000).toISOString();
  const byAccount = new Map<string, any[]>();
  for (const job of jobs) {
    const list = byAccount.get(job.account_id) || [];
    list.push(job);
    byAccount.set(job.account_id, list);
  }
  const accountIds = [...byAccount.keys()].sort();
  const stmts: any[] = [];
  const shifted: Array<{ id: string; publishAt: string }> = [];
  for (let ai = 0; ai < accountIds.length; ai += 1) {
    const list = (byAccount.get(accountIds[ai]) || []).sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')) || String(a.id).localeCompare(String(b.id)));
    for (let ji = 0; ji < list.length; ji += 1) {
      const job = list[ji];
      // 3 分钟/账号的队列错峰：第一账号立即，其余依次进入，避免 8 账号同时抢 Agent。
      const publishAt = new Date(nowMs + (ai * 3 + ji) * 60 * 1000).toISOString();
      const slotDate = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(publishAt));
      const slotTime = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(publishAt));
      shifted.push({ id: job.id, publishAt });
      stmts.push(env.DB.prepare(
        `UPDATE jobs SET publish_at = ?, not_before = ?, updated_at = ?,
           options_json = json_set(COALESCE(options_json, '{}'),
             '$.publishAt', ?, '$.uploadAt', ?, '$.scheduleMode', 'at_time',
             '$.nativeSchedule', json('false'), '$.requiresOnline', json('true'),
             '$.immediate', json('true'), '$.planDayEndAt', ?)
         WHERE id = ? AND owner_id = ? AND session_id = ? AND status = 'PENDING'`
      ).bind(publishAt, publishAt, now, publishAt, publishAt, planDayEndAt, job.id, ownerId, id));
      stmts.push(env.DB.prepare(
        `UPDATE plan_items SET status = 'MATERIALIZED', publish_at = ?, upload_at = ?, slot_date = ?, native_schedule = 0, updated_at = ?
         WHERE job_id = ? AND owner_id = ?`
      ).bind(publishAt, publishAt, slotDate, now, job.id, ownerId));
      stmts.push(env.DB.prepare(
        `UPDATE schedule_slots SET status = 'RESERVED', error = NULL, publish_at = ?, slot_date = ?, slot_time = ?, native_schedule = 0, updated_at = ?
         WHERE job_id = ? AND owner_id = ?`
      ).bind(publishAt, slotDate, slotTime, now, job.id, ownerId));
    }
  }
  await env.DB.batch(stmts);
  await env.DB.prepare(`UPDATE publish_sessions SET updated_at = ? WHERE id = ? AND owner_id = ?`).bind(now, id, ownerId).run();
  await addEvent(env, ownerId, id, 'session.run_now', {
    shifted: shifted.length,
    staggerMinutes: 3,
    firstAt: shifted[0]?.publishAt || '',
    lastAt: shifted[shifted.length - 1]?.publishAt || '',
    planDayEndAt,
  });
  return {
    shifted: shifted.length,
    staggerMinutes: 3,
    firstAt: shifted[0]?.publishAt || '',
    lastAt: shifted[shifted.length - 1]?.publishAt || '',
    planDayEndAt,
    graceMs: 4 * 60 * 60 * 1000,
  };
}

export async function stopSession(env: any, ownerId: string, id: string): Promise<any> {
  await ensureSchema(env);
  const row = await loadSession(env, ownerId, id);
  if (!row) return errResp(404, 'E_NOT_FOUND', '会话不存在');
  if (!ACTIVE_STATUSES.includes(String(row.status))) {
    return errResp(409, 'E_STATE', `当前状态 ${row.status} 不能停止`);
  }
  let planIds: string[] = [];
  try {
    const arr = JSON.parse(String(row.plan_ids_json || '[]'));
    planIds = Array.isArray(arr) ? arr.map(String) : [];
  } catch {
    planIds = [];
  }
  const now = nowIso();
  let pendingCancelled = 0;
  let inFlightMarked = 0;
  const stopPlaceholders = STOP_JOB_STATUSES.map(() => '?').join(',');
  const inFlightPlaceholders = STOP_IN_FLIGHT_STATUSES.map(() => '?').join(',');
  // 先按会话取消所有未领取任务（立即 CANCELLED）；给已领取/上传中任务写入 cancel_requested（不打断已开始上传）
  const sessionPending = await env.DB.prepare(
    `UPDATE jobs SET status = 'CANCELLED', step = '已停止（未领取）', message = '会话已停止', error_code = 'E_STOP_REQUESTED',
       error_message = '会话停止时任务尚未领取', cancel_requested = 1, cancel_requested_at = COALESCE(cancel_requested_at, ?),
       finished_at = ?, updated_at = ? WHERE owner_id = ? AND session_id = ? AND status = 'PENDING'`
  )
    .bind(now, now, now, ownerId, id)
    .run()
    .catch(() => null);
  pendingCancelled += Number(sessionPending?.meta?.changes || 0);
  const sessionInflight = await env.DB.prepare(
    `UPDATE jobs SET cancel_requested = 1, cancel_requested_at = COALESCE(cancel_requested_at, ?), updated_at = ?
     WHERE owner_id = ? AND session_id = ? AND status IN (${stopPlaceholders})`
  )
    .bind(now, now, ownerId, id, ...STOP_JOB_STATUSES)
    .run()
    .catch(() => null);
  inFlightMarked += Number(sessionInflight?.meta?.changes || 0);
  for (const planId of planIds) {
    const pRes = await env.DB.prepare(
      `UPDATE jobs SET status = 'CANCELLED', step = '已停止（未领取）', message = '会话已停止', error_code = 'E_STOP_REQUESTED',
         error_message = '会话停止时任务尚未领取', cancel_requested = 1, cancel_requested_at = COALESCE(cancel_requested_at, ?),
         finished_at = ?, updated_at = ? WHERE plan_id = ? AND owner_id = ? AND status = 'PENDING'`
    )
      .bind(now, now, now, planId, ownerId)
      .run();
    pendingCancelled += Number(pRes?.meta?.changes || 0);
    const fRes = await env.DB.prepare(
      `UPDATE jobs SET cancel_requested = 1, cancel_requested_at = COALESCE(cancel_requested_at, ?), updated_at = ?
       WHERE plan_id = ? AND owner_id = ? AND status IN (${stopPlaceholders})`
    )
      .bind(now, now, planId, ownerId, ...STOP_JOB_STATUSES)
      .run();
    inFlightMarked += Number(fRes?.meta?.changes || 0);
    await env.DB.prepare(
      `UPDATE plan_items SET status = 'CANCELLED', updated_at = ?
       WHERE plan_id = ? AND owner_id = ? AND status IN ('SCHEDULED','MATERIALIZED')
         AND (job_id IS NULL OR job_id NOT IN (SELECT id FROM jobs WHERE plan_id = ? AND owner_id = ? AND status IN (${inFlightPlaceholders})))`
    )
      .bind(now, planId, ownerId, planId, ownerId, ...STOP_IN_FLIGHT_STATUSES)
      .run();
    await env.DB.prepare(`UPDATE plans SET status = 'CANCELLED', updated_at = ? WHERE id = ? AND owner_id = ?`).bind(now, planId, ownerId).run();
  }
  await env.DB.prepare(`UPDATE quota_makeup_requests SET decision = CASE WHEN decision = 'PENDING' THEN 'EXPIRED' ELSE decision END WHERE owner_id = ? AND session_id = ?`).bind(ownerId, id).run();
  await env.DB.prepare(`UPDATE publish_sessions SET status = 'STOPPED', finished_at = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(now, now, id, ownerId).run();
  // 仅释放未成功排期的占位；已回读确认“已排期”的原生排期与正在上传任务的时段保留
  const slotRelease = await releaseSessionSlots(env, ownerId, id);
  const detailBefore = await getSessionDetail(env, ownerId, id);
  const inFlightIds = ((detailBefore?.inFlight || []) as any[]).map((j: any) => j.id);
  await addEvent(env, ownerId, id, 'session.stopped', {
    planIds,
    pendingCancelled,
    inFlightMarked,
    inFlightJobIds: inFlightIds,
    slotsReleased: slotRelease.released,
    nativeScheduledKept: slotRelease.keptScheduled,
  });
  const report = await buildSessionReport(env, ownerId, id);
  await env.DB.prepare(`UPDATE publish_sessions SET report_json = ? WHERE id = ? AND owner_id = ?`).bind(JSON.stringify(report || {}).slice(0, 100000), id, ownerId).run();
  await refreshLedger(env, ownerId, localDateInTz(String(row.timezone || 'Asia/Shanghai')));
  const detail = await getSessionDetail(env, ownerId, id);
  return { ...detail, stopSummary: { pendingCancelled, inFlightMarked, inFlightJobIds: inFlightIds } };
}

export async function quotaDecision(env: any, ownerId: string, id: string, body: any): Promise<any> {
  const row = await loadSession(env, ownerId, id);
  if (!row) return errResp(404, 'E_NOT_FOUND', '会话不存在');
  const raw = body?.dramas ?? body?.makeupDramas ?? body?.choice;
  if (raw === undefined || raw === null) return errResp(400, 'E_VALIDATION', '请选择补发 0 / 1 / 2 部剧');
  const choice = clampInt(raw, 0, 2, 0);
  const tz = String(row.timezone || 'Asia/Shanghai');
  const today = localDateInTz(tz);
  const backlog = await computeBacklog(env, ownerId, today);
  const now = nowIso();
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  const existing = (await env.DB.prepare(`SELECT * FROM quota_makeup_requests WHERE owner_id = ? AND session_id = ?`).bind(ownerId, id).all<any>()).results || [];
  if (!existing.length) {
    for (const bl of backlog.values()) {
      const grant = makeupGrantFor(bl.platform, choice, bl.backlogDramas);
      await env.DB.prepare(
        `INSERT INTO quota_makeup_requests (id, owner_id, session_id, account_id, requested_dramas, granted_dramas, decision, decided_at, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(newIdSafe('qmr'), ownerId, id, bl.accountId, bl.backlogDramas, grant, grant > 0 ? 'GRANTED' : 'DECLINED', now, expiresAt, now)
        .run();
    }
  } else {
    for (const req of existing) {
      const bl = backlog.get(String(req.account_id));
      const grant = bl ? makeupGrantFor(bl.platform, choice, bl.backlogDramas) : 0;
      await env.DB.prepare(
        `UPDATE quota_makeup_requests SET granted_dramas = ?, decision = ?, decided_at = ?, expires_at = ? WHERE id = ? AND owner_id = ?`
      )
        .bind(grant, grant > 0 ? 'GRANTED' : 'DECLINED', now, expiresAt, req.id, ownerId)
        .run();
    }
  }
  await applyMakeupGrants(env, ownerId, today, choice, backlog);
  if (String(row.status) === 'WAITING_QUOTA_DECISION') {
    await env.DB.prepare(`UPDATE publish_sessions SET status = 'APPROVED', makeup_choice = ?, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(choice, now, id, ownerId).run();
  }
  await addEvent(env, ownerId, id, 'session.quota_decision', { choice });
  await refreshLedger(env, ownerId, today);
  return getSessionDetail(env, ownerId, id);
}

export async function listSessions(env: any, ownerId: string): Promise<any> {
  const rows = (await env.DB.prepare(`SELECT * FROM publish_sessions WHERE owner_id = ? ORDER BY created_at DESC LIMIT 50`).bind(ownerId).all<any>()).results || [];
  return { sessions: rows.map(summarizeSessionRow) };
}

export async function ledgerView(env: any, ownerId: string, days = 14): Promise<any> {
  const today = localDateInTz('Asia/Shanghai');
  await syncLedger(env, ownerId, today);
  const since = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const rows = (await env.DB.prepare(
    `SELECT l.*, a.label AS account_label, a.platform AS platform
     FROM account_quota_ledger l LEFT JOIN accounts a ON a.id = l.account_id
     WHERE l.owner_id = ? AND l.local_date >= ? ORDER BY l.local_date DESC, a.platform ASC, a.label ASC LIMIT 500`
  )
    .bind(ownerId, since)
    .all<any>()).results || [];
  const backlog = await computeBacklog(env, ownerId, today);
  return {
    today,
    rows: rows.map((r: any) => ({
      date: r.local_date,
      accountId: r.account_id,
      accountLabel: r.account_label || r.account_id,
      platform: r.platform || '',
      baseDramas: Number(r.base_dramas) || 0,
      grantedDramas: Number(r.granted_dramas) || 0,
      maxDramas: Number(r.max_dramas) || 4,
      usedDramas: Number(r.used_dramas) || 0,
      usedClips: Number(r.used_clips) || 0,
      backlogDramas: Number(r.backlog_dramas) || 0,
      backlogClips: Number(r.backlog_clips) || 0,
      reservedDramas: Number(r.reserved_dramas) || 0,
      reservedClips: Number(r.reserved_clips) || 0,
    })),
    makeup: buildMakeupInfo(backlog),
  };
}

export async function handleSessions(req: Request, env: any, _url: URL, parts: string[], user: any): Promise<Response> {
  await ensureSchema(env);
  const ownerId = user.id;
  const method = req.method || 'GET';
  try {
    // POST /api/sessions/preview —— v1.4：纯只读预演（不写账本/矩阵/会话）
    if (parts.length === 3 && parts[2] === 'preview' && method === 'POST') {
      const body = await readJson(req);
      const core = await computePreviewCore(env, ownerId, body);
      if (core.errors?.length) return json({ ok: false, code: 'E_VALIDATION', message: core.errors[0], errors: core.errors }, 400);
      const p = core.preview;
      return json({
        ok: true,
        preview: p,
        request: core.request,
        timezone: core.request.timezone,
        timezonesByLanguage: core.request.timezonesByLanguage,
        plan: p.plan,
        planDays: core.request.planDays,
        dramasPerDay: core.request.dramasPerDay,
        previewHash: p.previewHash,
        dayPlans: p.dayPlans,
        requirements: p.requirements,
        allocationStats: p.allocationStats,
        conflicts: p.conflicts,
        matrixUpdates: p.matrixUpdates,
        quotaToday: p.quotaToday,
        blockers: p.blockers,
        warnings: p.warnings,
      });
    }
    // GET /api/sessions/quota/ledger
    if (parts.length === 4 && parts[2] === 'quota' && parts[3] === 'ledger' && method === 'GET') {
      return json({ ok: true, ...(await ledgerView(env, ownerId)) });
    }
    // GET /api/sessions
    if (parts.length === 2 && method === 'GET') {
      return json({ ok: true, ...(await listSessions(env, ownerId)) });
    }
    // POST /api/sessions
    if (parts.length === 2 && method === 'POST') {
      const body = await readJson(req);
      const res = await createSession(env, ownerId, body);
      if (res?.error) return fail(res.error.status, res.error.code, res.error.message, res.error.details);
      return json({ ok: true, ...res }, 201);
    }
    const id = String(parts[2] || '');
    if (!id) return fail(404, 'E_NOT_FOUND', '接口不存在');

    // GET /api/sessions/:id
    if (parts.length === 3 && method === 'GET') {
      const detail = await getSessionDetail(env, ownerId, id);
      if (!detail) return fail(404, 'E_NOT_FOUND', '会话不存在');
      return json({ ok: true, ...detail });
    }
    // GET /api/sessions/:id/report
    if (parts.length === 4 && parts[3] === 'report' && method === 'GET') {
      const report = await buildSessionReport(env, ownerId, id);
      if (!report) return fail(404, 'E_NOT_FOUND', '会话不存在');
      return json({ ok: true, report });
    }
    // GET /api/sessions/:id/schedule —— 排期日历（账号 × 日期 × 时段与状态）
    if (parts.length === 4 && parts[3] === 'schedule' && method === 'GET') {
      const row = await loadSession(env, ownerId, id);
      if (!row) return fail(404, 'E_NOT_FOUND', '会话不存在');
      const slots = (await env.DB.prepare(
        `SELECT COUNT(*) AS c FROM schedule_slots WHERE owner_id = ? AND session_id = ?`
      )
        .bind(ownerId, id)
        .first<any>()) || { c: 0 };
      if (Number(slots.c || 0) > 0) {
        return json({ ok: true, ...(await buildSlotCalendarView(env, ownerId, row)) });
      }
      let req: any = {};
      try {
        req = JSON.parse(String(row.request_json || '{}'));
      } catch {
        req = {};
      }
      const choice = row.makeup_choice === null || row.makeup_choice === undefined ? 0 : clampInt(row.makeup_choice, 0, 2, 0);
      const core = await computePreviewCore(env, ownerId, { ...req, makeupDramas: choice });
      if (core.errors?.length) return fail(400, 'E_VALIDATION', core.errors[0]);
      const view = await buildPreviewCalendarView(env, ownerId, row, core.plan.items, core.preview.schedule);
      return json({ ok: true, ...view });
    }

    const action = parts[3] || '';
    if (method === 'POST' && action === 'approve') {
      const body = await readJson(req);
      const res = await approveSession(env, ownerId, id, body);
      if (res?.error) return fail(res.error.status, res.error.code, res.error.message, res.error.details);
      return json({ ok: true, ...res });
    }
    if (method === 'POST' && action === 'launch') {
      const res = await launchSession(env, ownerId, id);
      if (res?.error) return fail(res.error.status, res.error.code, res.error.message, res.error.details);
      return json({ ok: true, ...res });
    }
    if (method === 'POST' && action === 'run-now') {
      const res = await runSessionNow(env, ownerId, id);
      if (res?.error) return fail(res.error.status, res.error.code, res.error.message, res.error.details);
      return json({ ok: true, ...res });
    }
    if (method === 'POST' && action === 'pause') {
      const res = await pauseSession(env, ownerId, id);
      if (res?.error) return fail(res.error.status, res.error.code, res.error.message, res.error.details);
      return json({ ok: true, ...res });
    }
    if (method === 'POST' && action === 'resume') {
      const res = await resumeSession(env, ownerId, id);
      if (res?.error) return fail(res.error.status, res.error.code, res.error.message, res.error.details);
      return json({ ok: true, ...res });
    }
    if (method === 'POST' && action === 'stop') {
      const res = await stopSession(env, ownerId, id);
      if (res?.error) return fail(res.error.status, res.error.code, res.error.message, res.error.details);
      return json({ ok: true, ...res });
    }
    if (method === 'POST' && action === 'quota-decision') {
      const body = await readJson(req);
      const res = await quotaDecision(env, ownerId, id, body);
      if (res?.error) return fail(res.error.status, res.error.code, res.error.message, res.error.details);
      return json({ ok: true, ...res });
    }
    return fail(404, 'E_NOT_FOUND', '接口不存在');
  } catch (error) {
    console.error('[sessions] handler error', error);
    return fail(500, 'E_SESSION_FAILED', error instanceof Error ? error.message : '会话接口失败');
  }
}

export async function handleMaterials(req: Request, env: any, url: URL, parts: string[], user: any): Promise<Response> {
  await ensureSchema(env);
  const ownerId = user.id;
  const method = req.method || 'GET';
  try {
    if (parts.length === 3 && parts[2] === 'readiness' && method === 'GET') {
      const language = url.searchParams.get('language') || '';
      return json({ ok: true, ...(await buildMaterialsReadiness(env, ownerId, { language: language || undefined })) });
    }
    return fail(404, 'E_NOT_FOUND', '接口不存在');
  } catch (error) {
    console.error('[materials] handler error', error);
    return fail(500, 'E_MATERIALS_FAILED', error instanceof Error ? error.message : '素材接口失败');
  }
}

export async function handleQuota(req: Request, env: any, url: URL, parts: string[], user: any): Promise<Response> {
  await ensureSchema(env);
  const ownerId = user.id;
  const method = req.method || 'GET';
  try {
    // GET /api/quota/today?language=th
    if (parts.length === 3 && parts[2] === 'today' && method === 'GET') {
      const language = (url.searchParams.get('language') || url.searchParams.get('languages') || 'th').split(',')[0].toLowerCase();
      const date = url.searchParams.get('date') || undefined;
      return json({ ok: true, ...(await buildQuotaToday(env, ownerId, date, { language })) });
    }
    // POST /api/quota/today/topup
    if (parts.length === 4 && parts[2] === 'today' && parts[3] === 'topup' && method === 'POST') {
      const body = await readJson(req);
      const res = await applyQuotaTopup(env, ownerId, body);
      if (res?.error) return fail(res.error.status, res.error.code, res.error.message, res.error.details);
      return json(res, res.idempotent ? 200 : 201);
    }
    return fail(404, 'E_NOT_FOUND', '接口不存在');
  } catch (error) {
    console.error('[quota] handler error', error);
    return fail(500, 'E_QUOTA_FAILED', error instanceof Error ? error.message : '额度接口失败');
  }
}

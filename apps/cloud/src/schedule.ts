/**
 * Phase 2：平台定时策略、排期日历、原生排期回读与额度占位。
 * 原则：
 * - 只有策略表标记 supports_native_schedule=1 且回读确认“已排期”的平台任务才算原生排期并占用未来日期额度；
 * - 未验证预约能力的平台按 at_time 到点执行（需电脑与 Agent 在线），不伪造原生预约；
 * - 原生排期超出平台上限（max_horizon_days − safety_margin_days）时截断并提示剩余任务。
 */
import type { Env } from './env';
import { ensureSchema, newIdSafe } from './schema';
import { fail, json, nowIso, readJson } from './util';
import { localDateInTz } from './quota-ledger';
import { zonedTimeToUtcMs } from './session-scheduler';

export const SCHEDULE_PLATFORMS = ['youtube', 'tiktok', 'instagram', 'facebook', 'x'];
export const PLATFORM_NAMES: Record<string, string> = {
  youtube: 'YouTube',
  tiktok: 'TikTok',
  instagram: 'Instagram',
  facebook: 'Facebook',
  x: 'X',
};

/** FIX-08：at_time 任务到点领取宽限 15 分钟；超时标记 NEEDS_MANUAL / E_AT_TIME_LATE，不再几小时后突然补发。 */
export const AT_TIME_GRACE_MS = 15 * 60 * 1000;
/** 立即发布/队列模式的可领取窗口；与 run-now 写入的 immediate 标记配套。 */
export const IMMEDIATE_GRACE_MS = 4 * 60 * 60 * 1000;
export const STOP_PRE_UPLOAD_STATUSES = ['ASSIGNED', 'OPENING'];
export const STOP_IN_FLIGHT_STATUSES = ['UPLOADING', 'FILLING', 'SUBMITTING', 'VERIFYING'];
export const STOP_JOB_STATUSES = [...STOP_PRE_UPLOAD_STATUSES, ...STOP_IN_FLIGHT_STATUSES];

export type StopAction = 'cancel_now' | 'cancel_before_upload' | 'finish_current' | 'none';
/** 停止语义：未领取立即取消；已领取未上传在上传前取消；已进入上传不打断，按真实结果回写。 */
export function stopActionForJobStatus(status: string): StopAction {
  const s = String(status || '').toUpperCase();
  if (s === 'PENDING') return 'cancel_now';
  if (STOP_PRE_UPLOAD_STATUSES.includes(s)) return 'cancel_before_upload';
  if (STOP_IN_FLIGHT_STATUSES.includes(s)) return 'finish_current';
  return 'none';
}

/** at_time 领取窗口：publish_at >= now - grace 且 now <= 计划日截止。native 排期不走此窗口。 */
export function isAtTimeClaimable(
  publishAt: string | null | undefined,
  nowMs: number,
  planDayEndMs?: number | null,
  graceMs: number = AT_TIME_GRACE_MS
): boolean {
  const raw = String(publishAt || '').trim();
  if (!raw) return true;
  const pubMs = Date.parse(raw);
  if (!Number.isFinite(pubMs)) return true;
  if (pubMs < nowMs - graceMs) return false;
  if (planDayEndMs != null && Number.isFinite(planDayEndMs) && nowMs > planDayEndMs) return false;
  return true;
}

/** 由 publishAt 与选项时区推算所属计划日（本地日）截止 UTC 毫秒。 */
export function planDayEndMsFor(publishAt: string | null | undefined, timezone?: string | null, explicitEnd?: string | null): number | null {
  const explicit = String(explicitEnd || '').trim();
  if (explicit) {
    const ms = Date.parse(explicit);
    if (Number.isFinite(ms)) return ms;
  }
  const raw = String(publishAt || '').trim();
  if (!raw) return null;
  const pubMs = Date.parse(raw);
  if (!Number.isFinite(pubMs)) return null;
  const tz = String(timezone || 'Asia/Shanghai');
  const localDate = localDateInTz(tz, new Date(pubMs));
  return zonedTimeToUtcMs(addDaysStr(localDate, 1), 0, tz);
}

export type PlatformPolicy = {
  platform: string;
  platformLabel: string;
  supportsNativeSchedule: boolean;
  maxHorizonDays: number | null;
  minLeadMinutes: number | null;
  safetyMarginDays: number;
  effectiveHorizonDays: number | null;
  verifiedAt: string | null;
  measured: boolean;
  notes: string;
  updatedAt: string | null;
};

export const DEFAULT_POLICY_SEED: Record<
  string,
  { supportsNativeSchedule: number; maxHorizonDays: number | null; minLeadMinutes: number | null; safetyMarginDays: number; notes: string }
> = {
  youtube: {
    supportsNativeSchedule: 1,
    maxHorizonDays: 14,
    minLeadMinutes: 15,
    safetyMarginDays: 1,
    notes: 'YouTube Studio 原生排期；上限为待实测保守默认值（14 天），实测后用 PUT 更新并标记 verified',
  },
  tiktok: {
    supportsNativeSchedule: 0,
    maxHorizonDays: null,
    minLeadMinutes: null,
    safetyMarginDays: 1,
    notes: '未验证预约能力：按 at_time 到点执行（需电脑与 Agent 在线），不伪造原生预约',
  },
  instagram: {
    supportsNativeSchedule: 0,
    maxHorizonDays: null,
    minLeadMinutes: null,
    safetyMarginDays: 1,
    notes: '未验证预约能力：按 at_time 到点执行（需电脑与 Agent 在线），不伪造原生预约',
  },
  facebook: {
    supportsNativeSchedule: 0,
    maxHorizonDays: null,
    minLeadMinutes: null,
    safetyMarginDays: 1,
    notes: '未验证预约能力：按 at_time 到点执行（需电脑与 Agent 在线），不伪造原生预约',
  },
  x: {
    supportsNativeSchedule: 0,
    maxHorizonDays: null,
    minLeadMinutes: null,
    safetyMarginDays: 1,
    notes: '未验证预约能力：按 at_time 到点执行（需电脑与 Agent 在线），不伪造原生预约',
  },
};

export function normalizePolicyRow(row: any): PlatformPolicy {
  const platform = String(row?.platform || '').toLowerCase();
  const supports = Number(row?.supports_native_schedule || 0) === 1;
  const maxRaw = row?.max_horizon_days;
  const maxHorizonDays = maxRaw === null || maxRaw === undefined || maxRaw === '' ? null : Number(maxRaw);
  const minLeadRaw = row?.min_lead_minutes;
  const minLeadMinutes = minLeadRaw === null || minLeadRaw === undefined || minLeadRaw === '' ? null : Number(minLeadRaw);
  const marginRaw = Number(row?.safety_margin_days);
  const safetyMarginDays = Number.isFinite(marginRaw) && marginRaw >= 0 ? Math.trunc(marginRaw) : 1;
  const effectiveHorizonDays =
    supports && maxHorizonDays !== null && Number.isFinite(maxHorizonDays) ? Math.max(0, Math.trunc(maxHorizonDays) - safetyMarginDays) : null;
  return {
    platform,
    platformLabel: PLATFORM_NAMES[platform] || platform,
    supportsNativeSchedule: supports,
    maxHorizonDays: maxHorizonDays !== null && Number.isFinite(maxHorizonDays) ? Math.trunc(maxHorizonDays) : null,
    minLeadMinutes: minLeadMinutes !== null && Number.isFinite(minLeadMinutes) ? Math.trunc(minLeadMinutes) : null,
    safetyMarginDays,
    effectiveHorizonDays,
    verifiedAt: row?.verified_at || null,
    measured: Boolean(row?.verified_at),
    notes: String(row?.notes || ''),
    updatedAt: row?.updated_at || null,
  };
}

export async function ensurePlatformPolicies(env: Env, ownerId: string): Promise<PlatformPolicy[]> {
  await ensureSchema(env);
  const ts = nowIso();
  for (const platform of SCHEDULE_PLATFORMS) {
    const seed = DEFAULT_POLICY_SEED[platform];
    await env.DB.prepare(
      `INSERT OR IGNORE INTO platform_schedule_policy
        (owner_id, platform, supports_native_schedule, max_horizon_days, min_lead_minutes, safety_margin_days, verified_at, notes, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`
    )
      .bind(ownerId, platform, seed.supportsNativeSchedule, seed.maxHorizonDays, seed.minLeadMinutes, seed.safetyMarginDays, seed.notes, ts)
      .run();
  }
  const rows = (await env.DB.prepare(`SELECT * FROM platform_schedule_policy WHERE owner_id = ?`).bind(ownerId).all<any>()).results || [];
  const byPlatform = new Map<string, PlatformPolicy>();
  for (const r of rows) {
    const pol = normalizePolicyRow(r);
    byPlatform.set(pol.platform, pol);
  }
  const ordered: PlatformPolicy[] = [];
  for (const p of SCHEDULE_PLATFORMS) {
    const pol = byPlatform.get(p);
    if (pol) ordered.push(pol);
  }
  for (const [p, pol] of byPlatform) {
    if (!SCHEDULE_PLATFORMS.includes(p)) ordered.push(pol);
  }
  return ordered;
}

export async function loadPlatformPolicies(env: Env, ownerId: string): Promise<Record<string, PlatformPolicy>> {
  const list = await ensurePlatformPolicies(env, ownerId);
  const map: Record<string, PlatformPolicy> = {};
  for (const p of list) map[p.platform] = p;
  return map;
}

export async function updatePlatformPolicy(env: Env, ownerId: string, body: any): Promise<any> {
  await ensurePlatformPolicies(env, ownerId);
  const entries = Array.isArray(body?.policies) ? body.policies : Array.isArray(body?.items) ? body.items : [body];
  if (!entries.length) return { error: { status: 400, code: 'E_VALIDATION', message: '请提供要更新的平台策略' } };
  const ts = nowIso();
  const touched: string[] = [];
  for (const raw of entries) {
    const platform = String(raw?.platform || '').toLowerCase();
    if (!SCHEDULE_PLATFORMS.includes(platform)) {
      return { error: { status: 400, code: 'E_VALIDATION', message: `未知平台：${platform || '(空)'}` } };
    }
    const curRow = await env.DB.prepare(`SELECT * FROM platform_schedule_policy WHERE owner_id = ? AND platform = ?`)
      .bind(ownerId, platform)
      .first<any>();
    const cur = normalizePolicyRow(curRow || { platform });
    const supportsNative =
      raw?.supportsNativeSchedule === undefined ? cur.supportsNativeSchedule : raw.supportsNativeSchedule === true || raw.supportsNativeSchedule === 1 || raw.supportsNativeSchedule === '1' || raw.supportsNativeSchedule === 'true';
    let maxHorizonDays = cur.maxHorizonDays;
    if (raw?.maxHorizonDays !== undefined) {
      maxHorizonDays = raw.maxHorizonDays === null || raw.maxHorizonDays === '' ? null : Math.trunc(Number(raw.maxHorizonDays));
    }
    let minLeadMinutes = cur.minLeadMinutes;
    if (raw?.minLeadMinutes !== undefined) {
      minLeadMinutes = raw.minLeadMinutes === null || raw.minLeadMinutes === '' ? null : Math.trunc(Number(raw.minLeadMinutes));
    }
    let safetyMarginDays = raw?.safetyMarginDays === undefined ? cur.safetyMarginDays : Math.trunc(Number(raw.safetyMarginDays));
    if (!Number.isFinite(safetyMarginDays) || safetyMarginDays < 0) safetyMarginDays = 1;
    if (supportsNative) {
      if (maxHorizonDays === null || !Number.isFinite(maxHorizonDays) || maxHorizonDays < 1 || maxHorizonDays > 400) {
        return { error: { status: 400, code: 'E_VALIDATION', message: `${PLATFORM_NAMES[platform] || platform}：开启原生排期需填写有效上限天数 maxHorizonDays（1~400）` } };
      }
      if (minLeadMinutes === null || !Number.isFinite(minLeadMinutes) || minLeadMinutes < 1 || minLeadMinutes > 1440) {
        return { error: { status: 400, code: 'E_VALIDATION', message: `${PLATFORM_NAMES[platform] || platform}：开启原生排期需填写有效最小提前分钟数 minLeadMinutes（1~1440）` } };
      }
      if (safetyMarginDays >= maxHorizonDays) {
        return { error: { status: 400, code: 'E_VALIDATION', message: `${PLATFORM_NAMES[platform] || platform}：安全余量天数 safetyMarginDays 必须小于上限天数 maxHorizonDays` } };
      }
    } else if (safetyMarginDays > 30) {
      safetyMarginDays = 30;
    }
    const verifiedAt = raw?.verifiedAt ? String(raw.verifiedAt).slice(0, 40) : raw?.verified === true ? ts : cur.verifiedAt;
    const notes = raw?.notes !== undefined ? String(raw.notes || '').slice(0, 500) : cur.notes;
    await env.DB.prepare(
      `INSERT INTO platform_schedule_policy
         (owner_id, platform, supports_native_schedule, max_horizon_days, min_lead_minutes, safety_margin_days, verified_at, notes, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_id, platform) DO UPDATE SET
         supports_native_schedule = excluded.supports_native_schedule,
         max_horizon_days = excluded.max_horizon_days,
         min_lead_minutes = excluded.min_lead_minutes,
         safety_margin_days = excluded.safety_margin_days,
         verified_at = excluded.verified_at,
         notes = excluded.notes,
         updated_at = excluded.updated_at`
    )
      .bind(
        ownerId,
        platform,
        supportsNative ? 1 : 0,
        supportsNative ? maxHorizonDays : null,
        supportsNative ? minLeadMinutes : null,
        safetyMarginDays,
        verifiedAt,
        notes,
        ts
      )
      .run();
    touched.push(platform);
  }
  const policies = await ensurePlatformPolicies(env, ownerId);
  return { policies, policy: policies.find((p) => p.platform === touched[0]) || null };
}

export async function handlePlatformPolicy(req: Request, env: any, ownerId: string): Promise<Response> {
  const method = req.method || 'GET';
  if (method === 'GET') {
    const policies = await ensurePlatformPolicies(env, ownerId);
    return json({
      ok: true,
      policies,
      platforms: SCHEDULE_PLATFORMS,
      rules: [
        '仅当策略开启 supportsNativeSchedule 且发布器回读确认为“已排期”时，任务才计入原生排期并占用对应未来日期额度；未确认前不占额、不标成功。',
        '未验证预约能力的平台按 at_time 到点执行（需电脑与 Agent 在线），不伪造原生排期。',
        '原生排期最晚可排日期 = 今天 + (maxHorizonDays − safetyMarginDays)；超出部分会被截断并提示剩余任务留待下一轮续排。',
      ],
    });
  }
  if (method === 'PUT' || method === 'POST') {
    const body = await readJson(req).catch(() => ({}));
    const res = await updatePlatformPolicy(env, ownerId, body);
    if (res.error) return fail(res.error.status, res.error.code, res.error.message, res.error.details);
    return json({ ok: true, policies: res.policies, policy: res.policy });
  }
  return fail(405, 'E_METHOD', '不支持的请求方法');
}

/* ---------- 排期时段（schedule_slots） ---------- */

export const SLOT_STATUSES = ['PLANNED', 'RESERVED', 'SCHEDULED', 'PUBLISHED', 'FAILED', 'RELEASED'];
const SLOT_OCCUPYING = ['PLANNED', 'RESERVED', 'SCHEDULED', 'PUBLISHED'];

export type SessionSlotDraft = {
  accountId: string;
  accountLabel?: string;
  platform: string;
  language?: string;
  matrixLabel?: string;
  slotDate: string;
  slotTime?: string;
  publishAt: string;
  nativeSchedule: boolean;
  requiresOnline?: boolean;
  dramaKey?: string;
  contentId?: string;
  contentTitle?: string;
  title?: string;
  planId?: string;
  planItemId?: string;
};

export type PreparedSlot = SessionSlotDraft & {
  id: string;
  slotIndex: number;
  existingSlotId: string | null;
};

/**
 * 为一个会话的全部排期项分配“账号 × 日期 × 时段序号”（同账号同日按 publishAt 排序 1..N），
 * 并检查与其他活跃会话的时段冲突；已释放/失败的旧时段可复用。
 */
export async function planSessionSlots(
  env: any,
  ownerId: string,
  sessionId: string,
  items: SessionSlotDraft[]
): Promise<{ slots: PreparedSlot[]; conflicts: any[] }> {
  const sorted = [...items].sort(
    (a, b) =>
      String(a.accountId).localeCompare(String(b.accountId)) ||
      String(a.slotDate).localeCompare(String(b.slotDate)) ||
      String(a.publishAt).localeCompare(String(b.publishAt)) ||
      String(a.contentId || '').localeCompare(String(b.contentId || ''))
  );
  const counters = new Map<string, number>();
  const drafted: Array<SessionSlotDraft & { slotIndex: number }> = [];
  for (const it of sorted) {
    const key = `${it.accountId}|${it.slotDate}`;
    const idx = (counters.get(key) || 0) + 1;
    counters.set(key, idx);
    drafted.push({ ...it, slotIndex: idx });
  }
  const existingRows = (await env.DB.prepare(
    `SELECT id, session_id, account_id, slot_date, slot_index, status FROM schedule_slots WHERE owner_id = ?`
  )
    .bind(ownerId)
    .all<any>()).results || [];
  const existingMap = new Map<string, any>();
  for (const r of existingRows) existingMap.set(`${r.account_id}|${r.slot_date}|${r.slot_index}`, r);

  const conflicts: any[] = [];
  const slots: PreparedSlot[] = drafted.map((s) => {
    const existing = existingMap.get(`${s.accountId}|${s.slotDate}|${s.slotIndex}`);
    let id = newIdSafe('slot');
    let existingSlotId: string | null = null;
    if (existing) {
      if (String(existing.session_id) === sessionId) {
        id = String(existing.id);
      } else if (SLOT_OCCUPYING.includes(String(existing.status))) {
        conflicts.push({
          accountId: s.accountId,
          accountLabel: s.accountLabel || s.accountId,
          slotDate: s.slotDate,
          slotIndex: s.slotIndex,
          publishAt: s.publishAt,
          existingSessionId: existing.session_id,
          existingStatus: existing.status,
        });
      } else {
        existingSlotId = String(existing.id);
        id = String(existing.id);
      }
    }
    return { ...s, id, existingSlotId };
  });
  return { slots, conflicts };
}

export async function persistSessionSlots(env: any, ownerId: string, sessionId: string, slots: PreparedSlot[]): Promise<void> {
  const ts = nowIso();
  const stmts: any[] = [];
  for (const s of slots) {
    if (s.existingSlotId) {
      stmts.push(
        env.DB.prepare(
          `UPDATE schedule_slots SET session_id = ?, plan_id = ?, plan_item_id = ?, job_id = NULL, account_id = ?, platform = ?, language = ?,
             matrix_label = ?, slot_date = ?, slot_index = ?, slot_time = ?, publish_at = ?, native_schedule = ?, status = 'PLANNED',
             drama_key = ?, content_id = ?, content_title = ?, title = ?, error = NULL, verified_at = NULL, scheduled_at = NULL, updated_at = ?
           WHERE id = ? AND owner_id = ?`
        ).bind(
          sessionId,
          s.planId || null,
          s.planItemId || null,
          s.accountId,
          s.platform,
          s.language || '',
          s.matrixLabel || '',
          s.slotDate,
          s.slotIndex,
          s.slotTime || null,
          s.publishAt,
          s.nativeSchedule ? 1 : 0,
          s.dramaKey || null,
          s.contentId || null,
          s.contentTitle || null,
          s.title || null,
          ts,
          s.existingSlotId,
          ownerId
        )
      );
    } else {
      stmts.push(
        env.DB.prepare(
          `INSERT OR REPLACE INTO schedule_slots
             (id, owner_id, session_id, plan_id, plan_item_id, job_id, account_id, platform, language, matrix_label,
              slot_date, slot_index, slot_time, publish_at, native_schedule, status, drama_key, content_id, content_title, title, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PLANNED', ?, ?, ?, ?, ?, ?)`
        ).bind(
          s.id,
          ownerId,
          sessionId,
          s.planId || null,
          s.planItemId || null,
          s.accountId,
          s.platform,
          s.language || '',
          s.matrixLabel || '',
          s.slotDate,
          s.slotIndex,
          s.slotTime || null,
          s.publishAt,
          s.nativeSchedule ? 1 : 0,
          s.dramaKey || null,
          s.contentId || null,
          s.contentTitle || null,
          s.title || null,
          ts,
          ts
        )
      );
    }
    if (stmts.length >= 40) await env.DB.batch(stmts.splice(0, stmts.length));
  }
  if (stmts.length) await env.DB.batch(stmts);

  const upd: any[] = [];
  for (const s of slots) {
    if (!s.planItemId) continue;
    upd.push(env.DB.prepare(`UPDATE plan_items SET schedule_slot_id = ? WHERE id = ? AND owner_id = ?`).bind(s.id, s.planItemId, ownerId));
    if (upd.length >= 40) await env.DB.batch(upd.splice(0, upd.length));
  }
  if (upd.length) await env.DB.batch(upd);
}

export async function releaseSessionSlots(
  env: any,
  ownerId: string,
  sessionId: string
): Promise<{ released: number; keptScheduled: number }> {
  const now = nowIso();
  const before = (await env.DB.prepare(
    `SELECT COUNT(*) AS c FROM schedule_slots WHERE owner_id = ? AND session_id = ? AND status = 'SCHEDULED'`
  )
    .bind(ownerId, sessionId)
    .first<any>()) || { c: 0 };
  const placeholders = STOP_IN_FLIGHT_STATUSES.map(() => '?').join(',');
  const res = await env.DB.prepare(
    `UPDATE schedule_slots SET status = 'RELEASED', error = COALESCE(error, '会话已停止'), updated_at = ?
     WHERE owner_id = ? AND session_id = ? AND status IN ('PLANNED','RESERVED','FAILED')
       AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id = schedule_slots.job_id AND j.status IN (${placeholders}))`
  )
    .bind(now, ownerId, sessionId, ...STOP_IN_FLIGHT_STATUSES)
    .run()
    .catch(() => null);
  return { released: Number(res?.meta?.changes || 0), keptScheduled: Number(before.c || 0) };
}

export async function markSlotsReserved(env: any, ownerId: string, jobId: string): Promise<void> {
  await env.DB.prepare(
    `UPDATE schedule_slots SET status = 'RESERVED', job_id = COALESCE(job_id, ?), updated_at = ?
     WHERE owner_id = ? AND status IN ('PLANNED','FAILED')
       AND plan_item_id IN (SELECT id FROM plan_items WHERE job_id = ? AND owner_id = ?)`
  )
    .bind(jobId, nowIso(), ownerId, jobId, ownerId)
    .run()
    .catch(() => undefined);
}

export function isScheduledVerified(body: any): boolean {
  if (body?.scheduleVerified === true || body?.scheduleVerified === 1 || body?.scheduleVerified === 'true') return true;
  const raw = String(body?.visibility ?? body?.scheduleVisibility ?? '').trim().toLowerCase();
  if (!raw) return false;
  return raw.includes('已排期') || raw.includes('scheduled') || raw.includes('定时发布') || raw.includes('排期');
}

/** 任务终态 → 更新排期时段状态；原生排期只有回读确认“已排期”才进入 SCHEDULED（占未来额度）。 */
export async function applyJobSlotOutcome(
  env: any,
  ownerId: string,
  job: any,
  planItemId: string | null,
  status: string,
  extra: { visibility?: string; scheduledAt?: string | null; scheduleVerified?: boolean } = {}
): Promise<void> {
  let slot: any = null;
  if (planItemId) {
    slot = await env.DB.prepare(`SELECT * FROM schedule_slots WHERE owner_id = ? AND plan_item_id = ?`).bind(ownerId, planItemId).first<any>();
  }
  if (!slot) {
    slot = await env.DB.prepare(`SELECT * FROM schedule_slots WHERE owner_id = ? AND job_id = ?`).bind(ownerId, job.id).first<any>();
  }
  if (!slot) return;
  const now = nowIso();
  const native = Number(slot.native_schedule || 0) === 1;
  let nextStatus = String(slot.status || 'PLANNED');
  let error: string | null = null;
  let verifiedAt: string | null = slot.verified_at || null;
  let scheduledAt: string | null = slot.scheduled_at || null;
  if (status === 'SUCCESS') {
    if (native) {
      if (isScheduledVerified(extra)) {
        nextStatus = 'SCHEDULED';
        verifiedAt = now;
        scheduledAt = extra.scheduledAt ? String(extra.scheduledAt) : slot.publish_at;
      } else {
        nextStatus = 'FAILED';
        error = 'E_SCHEDULE_NOT_VERIFIED：未回读确认已排期，不计入排期与额度';
      }
    } else {
      nextStatus = 'PUBLISHED';
      verifiedAt = now;
    }
  } else if (['FAILED', 'NEEDS_MANUAL', 'NEEDS_LOGIN', 'UNVERIFIED', 'CANCELLED'].includes(status)) {
    nextStatus = 'FAILED';
    error = status;
  } else if (nextStatus === 'PLANNED') {
    nextStatus = 'RESERVED';
  }
  const visibility = extra.visibility !== undefined ? String(extra.visibility || '').slice(0, 60) : null;
  await env.DB.prepare(
    `UPDATE schedule_slots SET status = ?, job_id = COALESCE(job_id, ?), verified_at = ?, scheduled_at = ?, visibility = COALESCE(?, visibility), error = ?, updated_at = ? WHERE id = ? AND owner_id = ?`
  )
    .bind(nextStatus, job.id, verifiedAt, scheduledAt, visibility, error, now, slot.id, ownerId)
    .run()
    .catch(() => undefined);
}

/** 已过发布时间的 PENDING 原生排期任务不再领取，统一标记失败（未发布即失败）。 */
export async function sweepMissedNativeJobs(env: any): Promise<{ failed: number }> {
  const now = nowIso();
  const rows = (await env.DB.prepare(
    `SELECT id, owner_id, batch_id FROM jobs
     WHERE status = 'PENDING' AND publish_at IS NOT NULL AND publish_at != '' AND publish_at < ?
       AND options_json LIKE '%"nativeSchedule":true%'
     LIMIT 100`
  )
    .bind(now)
    .all<any>()).results || [];
  let failed = 0;
  const batches = new Set<string>();
  for (const row of rows) {
    const res = await env.DB.prepare(
      `UPDATE jobs SET status = 'FAILED', step = '原生排期已过期', message = '已过计划发布时间，原生排期未执行',
         error_code = 'E_SCHEDULE_MISSED', error_message = '已过计划发布时间，原生排期未执行（未开机或未领取）',
         lease_id = NULL, lease_expires_at = NULL, finished_at = ?, updated_at = ?
       WHERE id = ? AND status = 'PENDING'`
    )
      .bind(now, now, row.id)
      .run()
      .catch(() => null);
    if (Number(res?.meta?.changes || 0) !== 1) continue;
    failed += 1;
    if (row.batch_id) batches.add(String(row.batch_id));
    await env.DB.prepare(`UPDATE plan_items SET status = 'FAILED', updated_at = ? WHERE job_id = ? AND owner_id = ?`)
      .bind(now, row.id, row.owner_id)
      .run()
      .catch(() => undefined);
    await env.DB.prepare(`UPDATE schedule_slots SET status = 'FAILED', error = 'E_SCHEDULE_MISSED', updated_at = ? WHERE job_id = ? AND owner_id = ? AND status IN ('PLANNED','RESERVED')`)
      .bind(now, row.id, row.owner_id)
      .run()
      .catch(() => undefined);
  }
  if (batches.size) {
    const { refreshBatch } = await import('./api-console');
    for (const batchId of batches) {
      await refreshBatch(env, batchId).catch(() => undefined);
    }
  }
  return { failed };
}

/** FIX-08：at_time 超宽限仍未领取 → NEEDS_MANUAL / E_AT_TIME_LATE，排期时段失败，绝不在几小时后突然补发。 */
export async function sweepMissedAtTimeJobs(
  env: any,
  opts: { graceMs?: number; nowMs?: number; limit?: number } = {}
): Promise<{ missed: number; jobIds: string[] }> {
  const graceMs = opts.graceMs ?? AT_TIME_GRACE_MS;
  const nowMs = opts.nowMs ?? Date.now();
  const now = new Date(nowMs).toISOString();
  // 先用最小宽限取超时候选，再按每行 immediate 策略分别判定，避免立即队列被 15 分钟扫掉。
  const cutoff = new Date(nowMs - Math.min(graceMs, IMMEDIATE_GRACE_MS)).toISOString();
  const limit = Math.max(1, Math.min(200, Number(opts.limit) || 100));
  const rows = (await env.DB.prepare(
    `SELECT id, owner_id, batch_id, publish_at, options_json FROM jobs
     WHERE status = 'PENDING'
       AND COALESCE(cancel_requested, 0) = 0
       AND publish_at IS NOT NULL AND publish_at != ''
       AND options_json NOT LIKE '%"nativeSchedule":true%'
       AND publish_at < ?
     ORDER BY publish_at ASC LIMIT ${limit}`
  )
    .bind(cutoff)
    .all<any>()).results || [];
  const jobIds: string[] = [];
  for (const row of rows) {
    const immediate = String(row.options_json || '').includes('"immediate":true');
    const rowGrace = opts.graceMs ?? (immediate ? IMMEDIATE_GRACE_MS : graceMs);
    if (Date.parse(row.publish_at) >= nowMs - rowGrace) continue;
    const minutes = Math.round(rowGrace / 60000);
    const res = await env.DB.prepare(
      `UPDATE jobs SET status = 'NEEDS_MANUAL', step = '已超过 at_time 宽限', message = '超过计划时间宽限仍未领取，已标记人工处理',
         error_code = 'E_AT_TIME_LATE', error_message = ?, 
         lease_id = NULL, lease_expires_at = NULL, finished_at = ?, updated_at = ?
       WHERE id = ? AND status = 'PENDING'`
    )
      .bind(`已超过 at_time 宽限（${minutes} 分钟）仍未领取，不再自动补发`, now, now, row.id)
      .run()
      .catch(() => null);
    if (Number(res?.meta?.changes || 0) !== 1) continue;
    jobIds.push(String(row.id));
    await env.DB.prepare(`UPDATE plan_items SET status = 'MISSED', updated_at = ? WHERE job_id = ? AND owner_id = ?`)
      .bind(now, row.id, row.owner_id)
      .run()
      .catch(() => undefined);
    await env.DB.prepare(
      `UPDATE schedule_slots SET status = 'FAILED', error = 'E_AT_TIME_LATE', updated_at = ?
       WHERE owner_id = ? AND (job_id = ? OR plan_item_id IN (SELECT id FROM plan_items WHERE job_id = ? AND owner_id = ?))
         AND status IN ('PLANNED','RESERVED')`
    )
      .bind(now, row.owner_id, row.id, row.id, row.owner_id)
      .run()
      .catch(() => undefined);
  }
  return { missed: jobIds.length, jobIds };
}

/* ---------- 排期日历视图 ---------- */

export type CalendarItem = {
  id?: string;
  accountId: string;
  accountLabel?: string;
  platform: string;
  language?: string;
  matrixLabel?: string;
  slotDate: string;
  slotIndex?: number;
  slotTime?: string;
  publishAt: string;
  nativeSchedule: boolean;
  status: string;
  dramaKey?: string | null;
  contentId?: string | null;
  contentTitle?: string | null;
  title?: string | null;
  error?: string | null;
  jobId?: string | null;
  planItemId?: string | null;
  scheduledAt?: string | null;
};

export function buildScheduleMatrix(opts: {
  session: any;
  timezone: string;
  today: string;
  policies: PlatformPolicy[];
  items: CalendarItem[];
  source: 'slots' | 'preview';
  scheduleInfo?: any;
}): any {
  const { session, timezone, today, policies, items, source, scheduleInfo } = opts;
  const policyMap: Record<string, PlatformPolicy> = {};
  for (const p of policies) policyMap[p.platform] = p;

  const byStatus: Record<string, number> = {};
  for (const it of items) {
    const st = String(it.status || 'PLANNED');
    byStatus[st] = (byStatus[st] || 0) + 1;
  }
  const dates = [...new Set(items.map((i) => i.slotDate))].sort();
  const accountMap = new Map<string, any>();
  for (const it of items) {
    const key = String(it.accountId);
    let acc = accountMap.get(key);
    if (!acc) {
      const pol = policyMap[String(it.platform || '').toLowerCase()];
      acc = {
        accountId: key,
        accountLabel: it.accountLabel || key,
        platform: it.platform,
        nativePlatform: Boolean(pol?.supportsNativeSchedule),
        supportsNativeSchedule: Boolean(pol?.supportsNativeSchedule),
        byDate: {} as Record<string, any[]>,
      };
      accountMap.set(key, acc);
    }
    const slot = {
      id: it.id || null,
      accountId: key,
      accountLabel: it.accountLabel || key,
      platform: it.platform,
      language: it.language || '',
      matrixLabel: it.matrixLabel || '',
      slotDate: it.slotDate,
      slotIndex: it.slotIndex ?? null,
      slotTime: it.slotTime || '',
      publishAt: it.publishAt,
      nativeSchedule: Boolean(it.nativeSchedule),
      requiresOnline: !it.nativeSchedule,
      status: it.status || 'PLANNED',
      dramaKey: it.dramaKey || '',
      contentId: it.contentId || '',
      contentTitle: it.contentTitle || '',
      title: it.title || '',
      error: it.error || null,
      jobId: it.jobId || null,
      planItemId: it.planItemId || null,
      scheduledAt: it.scheduledAt || null,
    };
    if (!acc.byDate[it.slotDate]) acc.byDate[it.slotDate] = [];
    acc.byDate[it.slotDate].push(slot);
  }
  const accounts = [...accountMap.values()]
    .map((a) => {
      for (const d of Object.keys(a.byDate)) {
        a.byDate[d].sort((x: any, y: any) => String(x.publishAt).localeCompare(String(y.publishAt)) || (Number(x.slotIndex) || 0) - (Number(y.slotIndex) || 0));
      }
      return a;
    })
    .sort((a, b) => String(a.platform).localeCompare(String(b.platform)) || String(a.accountLabel).localeCompare(String(b.accountLabel)));

  const horizonByPlatform: Record<string, any> = {};
  for (const p of policies) {
    if (!p.supportsNativeSchedule) continue;
    const lastNativeDate = p.effectiveHorizonDays === null ? null : addDaysStr(today, p.effectiveHorizonDays);
    horizonByPlatform[p.platform] = {
      platform: p.platform,
      platformLabel: p.platformLabel,
      supportsNativeSchedule: p.supportsNativeSchedule,
      maxHorizonDays: p.maxHorizonDays,
      safetyMarginDays: p.safetyMarginDays,
      minLeadMinutes: p.minLeadMinutes,
      effectiveHorizonDays: p.effectiveHorizonDays,
      lastNativeDate,
      verifiedAt: p.verifiedAt,
      measured: p.measured,
    };
  }
  const nativePlatforms = Object.keys(horizonByPlatform);
  const atTimePlatforms = policies.filter((p) => !p.supportsNativeSchedule).map((p) => p.platform);
  const nativeTasks = items.filter((i) => i.nativeSchedule).length;
  const truncated = Array.isArray(scheduleInfo?.truncated) ? scheduleInfo.truncated : [];
  const notices: string[] = [];
  for (const p of policies) {
    if (!p.supportsNativeSchedule) continue;
    const h = horizonByPlatform[p.platform];
    const over = dates.filter((d) => h.lastNativeDate && d > h.lastNativeDate);
    if (over.length) {
      notices.push(`${p.platformLabel} 原生排期上限为 ${h.maxHorizonDays} 天（安全余量 ${h.safetyMarginDays} 天，最晚到 ${h.lastNativeDate}），${over.join('、')} 超出上限已截断，剩余任务留待下一轮续排`);
    } else if (h.lastNativeDate) {
      notices.push(`${p.platformLabel} 原生排期最晚可排到 ${h.lastNativeDate}（上限 ${h.maxHorizonDays} 天 − 安全余量 ${h.safetyMarginDays} 天${p.measured ? '，已实测' : '，待实测'}）`);
    }
  }
  if (atTimePlatforms.length) {
    notices.push(`${atTimePlatforms.map((p) => PLATFORM_NAMES[p] || p).join(' / ')} 未验证预约能力：按 at_time 到点执行（需电脑与 Agent 在线），不伪造原生排期`);
  }
  for (const t of truncated) {
    if (Number(t.horizonTruncatedDramas) > 0) {
      notices.push(`${t.language} 超出原生排期上限被截断 ${t.horizonTruncatedDramas} 部（共剩余 ${t.remainingDramas} 部未排入，约 ${t.remainingBoundTasks} 条），留待下一轮续排`);
    } else if (Number(t.remainingDramas) > 0) {
      notices.push(`${t.language} 还有 ${t.remainingDramas} 部未排入（素材或额度不足），留待下一轮续排`);
    }
  }
  return {
    sessionId: session?.id || '',
    sessionName: session?.name || '',
    sessionStatus: session?.status || '',
    timezone,
    today,
    source,
    dates,
    accounts,
    policies: policies.map((p) => ({
      platform: p.platform,
      platformLabel: p.platformLabel,
      supportsNativeSchedule: p.supportsNativeSchedule,
      maxHorizonDays: p.maxHorizonDays,
      minLeadMinutes: p.minLeadMinutes,
      safetyMarginDays: p.safetyMarginDays,
      effectiveHorizonDays: p.effectiveHorizonDays,
      verifiedAt: p.verifiedAt,
      measured: p.measured,
      notes: p.notes,
    })),
    horizonByPlatform,
    nativePlatforms,
    atTimePlatforms,
    summary: {
      total: items.length,
      byStatus,
      nativeTasks,
      atTimeTasks: items.length - nativeTasks,
      scheduledNative: items.filter((i) => i.nativeSchedule && String(i.status) === 'SCHEDULED').length,
      requiresOnline: items.filter((i) => !i.nativeSchedule && ['PLANNED', 'RESERVED'].includes(String(i.status))).length,
      truncated: truncated.filter((t: any) => Number(t.remainingDramas) > 0),
    },
    notices,
  };
}

function addDaysStr(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map((v) => Number(v));
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const pad2 = (n: number) => String(n).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

/** 读取已启动会话的排期日历（来自 schedule_slots）。 */
export async function buildSlotCalendarView(env: any, ownerId: string, session: any): Promise<any> {
  const timezone = String(session?.timezone || 'Asia/Shanghai');
  const today = localDateInTz(timezone);
  const policies = await ensurePlatformPolicies(env, ownerId);
  const rows = (await env.DB.prepare(
    `SELECT * FROM schedule_slots WHERE owner_id = ? AND session_id = ? ORDER BY slot_date ASC, publish_at ASC, slot_index ASC`
  )
    .bind(ownerId, session.id)
    .all<any>()).results || [];
  const accountsMap = new Map<string, any>();
  const accRows = (await env.DB.prepare(`SELECT id, label, target_name FROM accounts WHERE owner_id = ?`).bind(ownerId).all<any>()).results || [];
  for (const a of accRows) accountsMap.set(String(a.id), a);
  let scheduleInfo: any = null;
  try {
    const preview = JSON.parse(String(session.preview_json || '{}'));
    scheduleInfo = preview?.schedule || null;
  } catch {
    scheduleInfo = null;
  }
  const items: CalendarItem[] = rows.map((r: any) => {
    const acc = accountsMap.get(String(r.account_id));
    return {
      id: r.id,
      accountId: String(r.account_id),
      accountLabel: acc ? String(acc.label || acc.target_name || r.account_id) : String(r.account_id),
      platform: String(r.platform || ''),
      language: String(r.language || ''),
      matrixLabel: String(r.matrix_label || ''),
      slotDate: String(r.slot_date),
      slotIndex: Number(r.slot_index) || 0,
      slotTime: String(r.slot_time || ''),
      publishAt: String(r.publish_at),
      nativeSchedule: Number(r.native_schedule || 0) === 1,
      status: String(r.status || 'PLANNED'),
      dramaKey: r.drama_key,
      contentId: r.content_id,
      contentTitle: r.content_title,
      title: r.title,
      error: r.error,
      jobId: r.job_id,
      planItemId: r.plan_item_id,
      scheduledAt: r.scheduled_at,
    };
  });
  return buildScheduleMatrix({ session, timezone, today, policies, items, source: 'slots', scheduleInfo });
}

/** 未启动会话：按最新预演结果生成不落库的计划日历。 */
export async function buildPreviewCalendarView(env: any, ownerId: string, session: any, planItems: any[], scheduleInfo?: any): Promise<any> {
  const timezone = String(session?.timezone || 'Asia/Shanghai');
  const today = localDateInTz(timezone);
  const policies = await ensurePlatformPolicies(env, ownerId);
  const accRows = (await env.DB.prepare(`SELECT id, label, target_name FROM accounts WHERE owner_id = ?`).bind(ownerId).all<any>()).results || [];
  const accMap = new Map<string, any>();
  for (const a of accRows) accMap.set(String(a.id), a);
  // 同一账号同日按 publishAt 分配时段序号（与启动时一致）
  const sorted = [...planItems].sort(
    (a, b) =>
      String(a.accountId).localeCompare(String(b.accountId)) ||
      String(a.slotDate).localeCompare(String(b.slotDate)) ||
      String(a.publishAt).localeCompare(String(b.publishAt))
  );
  const counters = new Map<string, number>();
  const items: CalendarItem[] = sorted.map((it: any) => {
    const key = `${it.accountId}|${it.slotDate}`;
    const idx = (counters.get(key) || 0) + 1;
    counters.set(key, idx);
    const acc = accMap.get(String(it.accountId));
    const native = Boolean(it.options?.nativeSchedule);
    return {
      id: null,
      accountId: String(it.accountId),
      accountLabel: String((acc && (acc.label || acc.target_name)) || it.accountLabel || it.accountId),
      platform: String(it.platform || ''),
      language: String(it.language || ''),
      matrixLabel: String(it.matrixLabel || ''),
      slotDate: String(it.slotDate),
      slotIndex: idx,
      slotTime: String(it.slotTime || ''),
      publishAt: String(it.publishAt),
      nativeSchedule: native,
      status: 'PLANNED',
      dramaKey: it.dramaKey,
      contentId: it.contentId,
      contentTitle: it.contentTitle,
      title: it.title,
      error: null,
      jobId: null,
      planItemId: null,
      scheduledAt: null,
    };
  });
  return buildScheduleMatrix({ session, timezone, today, policies, items, source: 'preview', scheduleInfo });
}

/**
 * v1.6 剧额度账本（account_quota_ledger）与“剩余额度”计算。
 * 规则（用户 2026-12-26 确认）：
 * - 普通 / FB 共享账号：每剧 2 条，每天基准 2 部剧（4 条），确认补发 +1 部（6 条）或 +2 部（8 条），封顶 4 部/8 条
 * - 共享 X（N3=B）：每剧 1 条，每天常态 4 部/4 条（base=4, max=4，不占补发额度）
 * - 剩余额度（N7）只统计“已排定但未完成”的条数：历史日期的 plan_items 未 SUCCESS 且未 CANCELLED
 */
import type { Env } from './env';
import { ensureSchema, newIdSafe } from './schema';
import { nowIso, sha256Hex } from './util';
import { SLOT_MINUTES, allocateDramaContents, zonedTimeToUtcMs } from './session-scheduler';

export function clipsPerDramaForPlatform(platform: string): number {
  return String(platform || '').toLowerCase() === 'x' ? 1 : 2;
}

export function baseDramasForPlatform(platform: string): number {
  return String(platform || '').toLowerCase() === 'x' ? 4 : 2;
}

export const MAX_DRAMAS_PER_ACCOUNT_DAY = 4;
export const MAX_MAKEUP_DRAMAS = 2;

export function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function localDateInTz(tz = 'Asia/Shanghai', at: Date = new Date()): string {
  try {
    const dtf = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    const parts: Record<string, string> = {};
    for (const p of dtf.formatToParts(at)) parts[p.type] = p.value;
    return `${parts.year}-${parts.month}-${parts.day}`;
  } catch {
    return at.toISOString().slice(0, 10);
  }
}

export function addDaysStr(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map((v) => Number(v));
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

export type BacklogAccount = {
  accountId: string;
  accountLabel: string;
  platform: string;
  clipsPerDrama: number;
  baseDramas: number;
  maxDramas: number;
  backlogDramas: number;
  backlogClips: number;
  byDate: Array<{ date: string; dramas: number; clips: number }>;
};

export async function loadAccountsMap(env: Env, ownerId: string): Promise<Map<string, any>> {
  const rows = (await env.DB.prepare(`SELECT * FROM accounts WHERE owner_id = ? AND enabled = 1`).bind(ownerId).all<any>()).results || [];
  return new Map(rows.map((r) => [String(r.id), r]));
}

/** 历史日期（< today）已排定但未完成的额度（N7）。 */
export async function computeBacklog(env: Env, ownerId: string, today: string, accountsMap?: Map<string, any>): Promise<Map<string, BacklogAccount>> {
  const accMap = accountsMap || (await loadAccountsMap(env, ownerId));
  // v1.4 FIX-12：未物化计划项（plan_items.job_id 为空/无对应 job）不计入欠账
  const rows = (await env.DB.prepare(
    `SELECT pi.account_id AS account_id, pi.slot_date AS slot_date, pi.drama_key AS drama_key, pi.content_id AS content_id
     FROM plan_items pi INNER JOIN jobs j ON j.id = pi.job_id
     WHERE pi.owner_id = ? AND pi.slot_date < ? AND pi.status != 'CANCELLED'
       AND j.status NOT IN ('SUCCESS','CANCELLED')
     ORDER BY pi.slot_date ASC LIMIT 5000`
  )
    .bind(ownerId, today)
    .all<any>()).results || [];

  const perAccount = new Map<string, { byDate: Map<string, Map<string, number>>; dramaMax: Map<string, number> }>();
  for (const row of rows) {
    const accountId = String(row.account_id || '');
    if (!accountId || !accMap.has(accountId)) continue;
    const date = String(row.slot_date || '');
    const dramaKey = String(row.drama_key || row.content_id || '');
    if (!date || !dramaKey) continue;
    let entry = perAccount.get(accountId);
    if (!entry) {
      entry = { byDate: new Map(), dramaMax: new Map() };
      perAccount.set(accountId, entry);
    }
    let dateMap = entry.byDate.get(date);
    if (!dateMap) {
      dateMap = new Map();
      entry.byDate.set(date, dateMap);
    }
    dateMap.set(dramaKey, (dateMap.get(dramaKey) || 0) + 1);
    entry.dramaMax.set(dramaKey, (entry.dramaMax.get(dramaKey) || 0) + 1);
  }

  const out = new Map<string, BacklogAccount>();
  for (const [accountId, entry] of perAccount.entries()) {
    const acc = accMap.get(accountId);
    const platform = String(acc.platform || '').toLowerCase();
    const cpa = clipsPerDramaForPlatform(platform);
    const backlogDramas = entry.dramaMax.size;
    if (!backlogDramas) continue;
    // v1.4 FIX-12：每部条数 = 部数 × cpa（每部欠账固定按该平台每剧条数计）
    const backlogClips = backlogDramas * cpa;
    const byDate = [...entry.byDate.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([date, dramas]) => {
        const dCount = dramas.size;
        return { date, dramas: dCount, clips: dCount * cpa };
      });
    out.set(accountId, {
      accountId,
      accountLabel: String(acc.label || acc.target_name || accountId),
      platform,
      clipsPerDrama: cpa,
      baseDramas: baseDramasForPlatform(platform),
      maxDramas: MAX_DRAMAS_PER_ACCOUNT_DAY,
      backlogDramas,
      backlogClips,
      byDate,
    });
  }
  return out;
}

/** 普通/FB 账号今天最多可补发的剧数（0~2），X 不补发（常态 4 部/天）。 */
export function makeupGrantFor(platform: string, choice: number, backlogDramas: number): number {
  if (String(platform || '').toLowerCase() === 'x') return 0;
  return Math.max(0, Math.min(choice, backlogDramas, MAX_MAKEUP_DRAMAS));
}

export function buildMakeupInfo(backlog: Map<string, BacklogAccount>): any {
  const list = [...backlog.values()].sort((a, b) => a.platform.localeCompare(b.platform) || a.accountLabel.localeCompare(b.accountLabel));
  const required = list.some((b) => b.platform !== 'x' && b.backlogDramas > 0);
  const options: any[] = [];
  for (const choice of [0, 1, 2]) {
    let extraClips = 0;
    let extraDramas = 0;
    let remainingClips = 0;
    const accounts: any[] = [];
    for (const b of list) {
      const grant = makeupGrantFor(b.platform, choice, b.backlogDramas);
      const clips = grant * b.clipsPerDrama;
      extraClips += clips;
      extraDramas += grant;
      remainingClips += Math.max(0, b.backlogClips - clips);
      accounts.push({
        accountId: b.accountId,
        accountLabel: b.accountLabel,
        platform: b.platform,
        backlogDramas: b.backlogDramas,
        backlogClips: b.backlogClips,
        grantedDramas: grant,
        grantedClips: clips,
        remainingClips: Math.max(0, b.backlogClips - clips),
      });
    }
    // v1.4 FIX-12：选项与上一档结果等价时自动禁用（如只能补 1 部 → 选项 2 与选项 1 等价）
    const signature = `${extraDramas}|${extraClips}|${remainingClips}|${accounts.map((a) => a.grantedDramas).join(',')}`;
    const duplicateOf = options.find((o) => o._signature === signature) || null;
    const option: any = {
      choice,
      extraDramas,
      extraClips,
      remainingClips,
      accounts,
      disabled: duplicateOf ? true : false,
      disabledReason: duplicateOf ? `与选项 ${duplicateOf.choice} 结果等价（最多仅能补发 ${extraDramas} 部），已自动禁用` : null,
    };
    option._signature = signature;
    options.push(option);
  }
  for (const o of options) delete o._signature;
  return {
    required,
    expiresInMinutes: 30,
    recommendedChoice: required ? 1 : 0,
    note: '剩余额度只统计历史日期已排定且已物化但未完成的条数（未物化不计欠账）；补发不会自动进行，默认按 0 部生效且不阻断；X 常态 4 部/4 条/天，不占用补发额度。',
    backlog: list,
    options,
  };
}

/** 把账本投影落表：今天所有账号 + 历史有剩余额度的日期。 */
export async function syncLedger(env: Env, ownerId: string, today?: string): Promise<{ today: string; rows: number }> {
  await ensureSchema(env);
  const dateToday = today || localDateInTz('Asia/Shanghai');
  const accMap = await loadAccountsMap(env, ownerId);
  const backlog = await computeBacklog(env, ownerId, dateToday, accMap);
  const ts = nowIso();

  // 过去日期的成功条数，用于 used 字段
  const usedRows = (await env.DB.prepare(
    `SELECT pi.account_id AS account_id, pi.slot_date AS slot_date, COUNT(*) AS clips,
            COUNT(DISTINCT COALESCE(pi.drama_key, pi.content_id)) AS dramas
     FROM plan_items pi JOIN jobs j ON j.id = pi.job_id
     WHERE pi.owner_id = ? AND pi.slot_date >= ? AND j.status = 'SUCCESS'
     GROUP BY pi.account_id, pi.slot_date`
  )
    .bind(ownerId, addDaysStr(dateToday, -30))
    .all<any>()).results || [];
  const usedMap = new Map<string, { clips: number; dramas: number }>();
  for (const r of usedRows) usedMap.set(`${r.account_id}|${r.slot_date}`, { clips: Number(r.clips) || 0, dramas: Number(r.dramas) || 0 });

  const existingToday = (await env.DB.prepare(`SELECT * FROM account_quota_ledger WHERE owner_id = ? AND local_date = ?`).bind(ownerId, dateToday).all<any>()).results || [];
  const grantMap = new Map<string, number>();
  for (const r of existingToday) grantMap.set(String(r.account_id), Number(r.granted_dramas) || 0);

  // Phase 2 额度占位：只有回读确认“已排期”的原生排期时段（status=SCHEDULED）才占用 slot_date 当天额度
  const reservedRows = (await env.DB.prepare(
    `SELECT account_id, slot_date, COUNT(*) AS clips, COUNT(DISTINCT COALESCE(drama_key, content_id, id)) AS dramas
     FROM schedule_slots WHERE owner_id = ? AND status = 'SCHEDULED' AND slot_date >= ?
     GROUP BY account_id, slot_date`
  )
    .bind(ownerId, dateToday)
    .all<any>()).results || [];
  const reservedMap = new Map<string, { dramas: number; clips: number }>();
  for (const r of reservedRows) reservedMap.set(`${r.account_id}|${r.slot_date}`, { dramas: Number(r.dramas) || 0, clips: Number(r.clips) || 0 });

  let written = 0;
  const upsert = async (
    accountId: string,
    date: string,
    baseDramas: number,
    grantedDramas: number,
    usedDramas: number,
    usedClips: number,
    backlogDramas: number,
    backlogClips: number,
    reservedDramas: number,
    reservedClips: number
  ) => {
    await env.DB.prepare(
      `INSERT INTO account_quota_ledger (id, owner_id, account_id, local_date, base_dramas, granted_dramas, max_dramas, used_dramas, used_clips, backlog_dramas, backlog_clips, reserved_dramas, reserved_clips, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_id, account_id, local_date) DO UPDATE SET
         base_dramas = excluded.base_dramas, granted_dramas = excluded.granted_dramas, max_dramas = excluded.max_dramas,
         used_dramas = excluded.used_dramas, used_clips = excluded.used_clips,
         backlog_dramas = excluded.backlog_dramas, backlog_clips = excluded.backlog_clips,
         reserved_dramas = excluded.reserved_dramas, reserved_clips = excluded.reserved_clips, updated_at = excluded.updated_at`
    )
      .bind(newIdSafe('qled'), ownerId, accountId, date, baseDramas, grantedDramas, MAX_DRAMAS_PER_ACCOUNT_DAY, usedDramas, usedClips, backlogDramas, backlogClips, reservedDramas, reservedClips, ts)
      .run();
    written += 1;
  };

  // 今天：每个启用账号一行
  for (const [accountId, acc] of accMap.entries()) {
    const platform = String(acc.platform || '').toLowerCase();
    const used = usedMap.get(`${accountId}|${dateToday}`) || { clips: 0, dramas: 0 };
    const grant = grantMap.get(accountId) || 0;
    const bl = backlog.get(accountId);
    const resv = reservedMap.get(`${accountId}|${dateToday}`) || { dramas: 0, clips: 0 };
    await upsert(accountId, dateToday, baseDramasForPlatform(platform), grant, used.dramas, used.clips, bl?.backlogDramas || 0, bl?.backlogClips || 0, resv.dramas, resv.clips);
  }
  // 历史日期：先清理再按当前剩余额度重投影，避免已取消/已完成的欠账残留
  await env.DB.prepare(`DELETE FROM account_quota_ledger WHERE owner_id = ? AND local_date < ?`).bind(ownerId, dateToday).run();
  for (const bl of backlog.values()) {
    for (const d of bl.byDate) {
      if (d.date >= dateToday) continue;
      const acc = accMap.get(bl.accountId);
      if (!acc) continue;
      const used = usedMap.get(`${bl.accountId}|${d.date}`) || { clips: 0, dramas: 0 };
      await upsert(bl.accountId, d.date, baseDramasForPlatform(bl.platform), 0, used.dramas, used.clips, d.dramas, d.clips, 0, 0);
    }
  }
  // 未来日期：按原生排期占位重投影（只保留已确认排期的占用）
  await env.DB.prepare(`DELETE FROM account_quota_ledger WHERE owner_id = ? AND local_date > ?`).bind(ownerId, dateToday).run();
  for (const r of reservedRows) {
    const date = String(r.slot_date || '');
    const accountId = String(r.account_id || '');
    if (date <= dateToday) continue;
    const acc = accMap.get(accountId);
    if (!acc) continue;
    const resv = reservedMap.get(`${accountId}|${date}`) || { dramas: 0, clips: 0 };
    await upsert(accountId, date, baseDramasForPlatform(String(acc.platform || '').toLowerCase()), 0, 0, 0, 0, 0, resv.dramas, resv.clips);
  }
  return { today: dateToday, rows: written };
}

/** 记录今天各账号的补发授权（来自用户选择 0/1/2），X 始终为 0。 */
export async function applyMakeupGrants(env: Env, ownerId: string, today: string, choice: number, backlog: Map<string, BacklogAccount>): Promise<Map<string, number>> {
  const accMap = await loadAccountsMap(env, ownerId);
  const ts = nowIso();
  const grants = new Map<string, number>();
  for (const [accountId, acc] of accMap.entries()) {
    const bl = backlog.get(accountId);
    const grant = bl ? makeupGrantFor(String(acc.platform || '').toLowerCase(), choice, bl.backlogDramas) : 0;
    grants.set(accountId, grant);
    const platform = String(acc.platform || '').toLowerCase();
    const existing = await env.DB.prepare(`SELECT * FROM account_quota_ledger WHERE owner_id = ? AND account_id = ? AND local_date = ?`)
      .bind(ownerId, accountId, today)
      .first<any>();
    if (existing) {
      await env.DB.prepare(`UPDATE account_quota_ledger SET granted_dramas = ?, updated_at = ? WHERE id = ?`).bind(grant, ts, existing.id).run();
    } else {
      await env.DB.prepare(
        `INSERT INTO account_quota_ledger (id, owner_id, account_id, local_date, base_dramas, granted_dramas, max_dramas, used_dramas, used_clips, backlog_dramas, backlog_clips, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`
      )
        .bind(newIdSafe('qled'), ownerId, accountId, today, baseDramasForPlatform(platform), grant, MAX_DRAMAS_PER_ACCOUNT_DAY, bl?.backlogDramas || 0, bl?.backlogClips || 0, ts)
        .run();
    }
  }
  return grants;
}

/* ---------- v1.4 FIX-12：今日额度视图与“今日加发” ---------- */

export const QUOTA_LANGUAGE_TZ: Record<string, string> = {
  th: 'Asia/Bangkok',
  ja: 'Asia/Tokyo',
  ar: 'Asia/Dubai',
  es: 'Europe/Madrid',
};
export const QUOTA_LANG_LABELS: Record<string, string> = { ja: '日语', es: '西语', ar: '阿语', th: '泰语' };
const SLOT_OCCUPYING = ['PLANNED', 'RESERVED', 'SCHEDULED', 'PUBLISHED'];

function hhmmToMinutes(value: any): number | null {
  const m = String(value || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(min) || h > 23 || min > 59) return null;
  return h * 60 + min;
}

function minutesToHHMM(minute: number): string {
  return `${pad2(Math.floor(minute / 60))}:${pad2(minute % 60)}`;
}

function localMinutesInTz(iso: any, tz: string): number | null {
  if (!iso) return null;
  const d = new Date(String(iso));
  if (Number.isNaN(d.getTime())) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d);
    let h = 0;
    let m = 0;
    for (const p of parts) {
      if (p.type === 'hour') h = Number(p.value);
      if (p.type === 'minute') m = Number(p.value);
    }
    return h * 60 + m;
  } catch {
    return null;
  }
}

type QuotaScopeAccount = {
  accountId: string;
  accountLabel: string;
  platform: string;
  matrixLabel: string;
  deviceId: string;
  targetType: string;
  targetId: string;
  targetName: string;
  cpa: number;
  baseDramas: number;
  maxDramas: number;
  maxClips: number;
  usedDramas: number;
  usedClips: number;
  pendingDramas: number;
  pendingClips: number;
  failedDramas: number;
  failedClips: number;
  occupiedDramas: number;
  occupiedClips: number;
  remainingDramas: number;
  remainingClips: number;
  freeSlots: string[];
  freeMinutes: number[];
  capacityRemainingDramas: number;
};

export type QuotaScope = {
  date: string;
  language: string;
  tz: string;
  accounts: QuotaScopeAccount[];
  todayItems: any[];
  todayDramaKeys: Set<string>;
  stock: { dramaCount: number; clipCount: number; dramas: Array<{ dramaKey: string; clips: number; contents: any[] }> };
};

async function loadReadyContentsForLanguage(env: Env, ownerId: string, language: string): Promise<Array<{ dramaKey: string; contents: any[] }>> {
  const rows =
    (await env.DB.prepare(
      `SELECT id, title, description, drama_key, source_ref, source, language, storage_state, purged_at, attribution_ready, dub_source, owner_sub_id, created_at
       FROM contents WHERE owner_id = ? AND lower(COALESCE(language, '')) = ?
       ORDER BY created_at ASC, id ASC LIMIT 4000`
    )
      .bind(ownerId, language)
      .all<any>()).results || [];
  const grouped = new Map<string, any[]>();
  for (const row of rows) {
    const state = String(row.storage_state ?? '').toUpperCase();
    if (state === 'PURGED' || row.purged_at) continue;
    if (state && state !== 'READY') continue;
    if (row.attribution_ready === 0 || row.attribution_ready === false) continue;
    if (['ja', 'es', 'ar'].includes(language) && String(row.dub_source || '').toLowerCase() !== 'verified') continue;
    if (String(row.source || '').toLowerCase() === 'apexslide' && row.owner_sub_id && String(row.owner_sub_id) !== 'op_001') continue;
    const dramaKey = String(row.drama_key || row.source_ref || row.id);
    let arr = grouped.get(dramaKey);
    if (!arr) {
      arr = [];
      grouped.set(dramaKey, arr);
    }
    arr.push({
      id: String(row.id),
      title: String(row.title || ''),
      description: String(row.description || ''),
      sourceRef: row.source_ref || null,
      attributionReady: true,
      createdAt: row.created_at || null,
    });
  }
  return [...grouped.entries()]
    .map(([dramaKey, contents]) => ({ dramaKey, contents }))
    .sort((a, b) => a.dramaKey.localeCompare(b.dramaKey));
}

async function computeQuotaScope(env: Env, ownerId: string, date: string, language: string, ctx?: any, now: Date = new Date()): Promise<QuotaScope> {
  const tz = QUOTA_LANGUAGE_TZ[language] || 'Asia/Shanghai';
  const accountsMap: Map<string, any> = ctx?.accountsMap || (await loadAccountsMap(env, ownerId));
  let seatsRaw: any[] = [];
  if (ctx?.seatsByLang?.[language]) {
    seatsRaw = ctx.seatsByLang[language];
  } else {
    const rows = (await env.DB.prepare(`SELECT * FROM account_matrix_slots WHERE owner_id = ? AND language = ?`).bind(ownerId, language).all<any>()).results || [];
    for (const row of rows) {
      const acc = row.account_id ? accountsMap.get(String(row.account_id)) : null;
      seatsRaw.push({
        seatId: row.id,
        language: row.language,
        platform: String(row.platform || '').toLowerCase(),
        matrixLabel: row.matrix_label,
        accountKey: row.account_key,
        clipsPerDrama: Number(row.clips_per_drama) || 2,
        state: String(row.state || ''),
        accountId: acc ? String(acc.id) : null,
        accountLabel: acc ? String(acc.label || acc.target_name || acc.id) : null,
        bound: !!acc && String(row.state || '') === 'ACTIVE',
      });
    }
  }
  const effectiveSeats = (seatsRaw || []).filter((s: any) => String(s.state || '') === 'ACTIVE' && s.accountId && accountsMap.has(String(s.accountId)) && s.bound !== false);
  const seenAcc = new Set<string>();
  const scopedSeats = effectiveSeats.filter((s: any) => {
    if (seenAcc.has(String(s.accountId))) return false;
    seenAcc.add(String(s.accountId));
    return true;
  });

  const todayItems =
    (await env.DB.prepare(
      `SELECT pi.account_id AS account_id, pi.drama_key AS drama_key, pi.content_id AS content_id, pi.quota_kind AS quota_kind,
              pi.status AS item_status, pi.publish_at AS publish_at, pi.platform AS platform, pi.language AS language, j.status AS job_status
       FROM plan_items pi LEFT JOIN jobs j ON j.id = pi.job_id
       WHERE pi.owner_id = ? AND pi.slot_date = ? AND pi.status != 'CANCELLED'
       ORDER BY pi.publish_at ASC`
    )
      .bind(ownerId, date)
      .all<any>()).results || [];
  const activeItems = todayItems.filter((r) => String(r.job_status || '') !== 'CANCELLED');
  const todayDramaKeys = new Set<string>(activeItems.map((r) => String(r.drama_key || r.content_id || '')).filter(Boolean));

  // 今日已占用时段：schedule_slots（非 CANCELLED/FAILED）+ plan_items.publish_at
  const slotRows =
    (await env.DB.prepare(`SELECT account_id, slot_index, slot_time, publish_at, status FROM schedule_slots WHERE owner_id = ? AND slot_date = ?`)
      .bind(ownerId, date)
      .all<any>()).results || [];
  const occupiedMinutesByAcc = new Map<string, Set<number>>();
  const maxIndexByAcc = new Map<string, number>();
  const addOccupied = (accountId: string, minute: number | null) => {
    if (minute === null || minute === undefined) return;
    let set = occupiedMinutesByAcc.get(accountId);
    if (!set) {
      set = new Set();
      occupiedMinutesByAcc.set(accountId, set);
    }
    set.add(minute);
  };
  for (const r of slotRows) {
    const status = String(r.status || '').toUpperCase();
    if (status === 'CANCELLED' || status === 'FAILED') continue;
    if (status && !SLOT_OCCUPYING.includes(status)) continue;
    const accountId = String(r.account_id || '');
    if (!accountId) continue;
    addOccupied(accountId, hhmmToMinutes(r.slot_time) ?? localMinutesInTz(r.publish_at, tz));
    maxIndexByAcc.set(accountId, Math.max(maxIndexByAcc.get(accountId) ?? -1, Number(r.slot_index) || 0));
  }
  for (const r of activeItems) {
    const accountId = String(r.account_id || '');
    if (!accountId) continue;
    addOccupied(accountId, localMinutesInTz(r.publish_at, tz));
  }

  const tzToday = localDateInTz(tz, now);
  const minTs = now.getTime() + 10 * 60000;
  const freeMinutesFor = (accountId: string): number[] => {
    if (date < tzToday) return [];
    const occupied = occupiedMinutesByAcc.get(accountId) || new Set<number>();
    return SLOT_MINUTES.filter((m) => {
      if (occupied.has(m)) return false;
      if (date === tzToday && zonedTimeToUtcMs(date, m, tz) < minTs) return false;
      return true;
    });
  };

  const accounts: QuotaScopeAccount[] = scopedSeats.map((seat: any) => {
    const acc = accountsMap.get(String(seat.accountId));
    const platform = String(acc?.platform || seat.platform || '').toLowerCase();
    const cpa = clipsPerDramaForPlatform(platform);
    const baseDramas = baseDramasForPlatform(platform);
    const maxDramas = MAX_DRAMAS_PER_ACCOUNT_DAY;
    const maxClips = maxDramas * cpa;
    const rows = activeItems.filter((r) => String(r.account_id) === String(seat.accountId));
    const usedRows = rows.filter((r) => String(r.job_status || '') === 'SUCCESS');
    const failedRows = rows.filter(
      (r) =>
        String(r.job_status || '') !== 'SUCCESS' &&
        (['FAILED', 'NEEDS_MANUAL', 'MISSED'].includes(String(r.job_status || '')) || ['FAILED', 'MISSED'].includes(String(r.item_status || '')))
    );
    const failedIds = new Set(failedRows.map((r) => `${r.content_id}|${r.publish_at}`));
    const pendingRows = rows.filter((r) => String(r.job_status || '') !== 'SUCCESS' && !failedIds.has(`${r.content_id}|${r.publish_at}`));
    const distinctDramas = (list: any[]) => new Set(list.map((r) => String(r.drama_key || r.content_id || '')).filter(Boolean)).size;
    const usedDramas = distinctDramas(usedRows);
    const pendingDramas = distinctDramas(pendingRows);
    const failedDramas = distinctDramas(failedRows);
    const occupiedDramas = distinctDramas(rows);
    const occupiedClips = rows.length;
    const freeMinutes = freeMinutesFor(String(seat.accountId));
    const remainingDramas = Math.max(0, maxDramas - occupiedDramas);
    return {
      accountId: String(seat.accountId),
      accountLabel: String(acc?.label || acc?.target_name || seat.accountLabel || seat.accountId),
      platform,
      matrixLabel: String(seat.matrixLabel || seat.matrix_label || ''),
      deviceId: String(acc?.device_id || seat.deviceId || ''),
      targetType: String(acc?.target_type || ''),
      targetId: String(acc?.target_id || ''),
      targetName: String(acc?.target_name || ''),
      cpa,
      baseDramas,
      maxDramas,
      maxClips,
      usedDramas,
      usedClips: usedRows.length,
      pendingDramas,
      pendingClips: pendingRows.length,
      failedDramas,
      failedClips: failedRows.length,
      occupiedDramas,
      occupiedClips,
      remainingDramas,
      remainingClips: Math.max(0, maxClips - occupiedClips),
      freeSlots: freeMinutes.map((m) => minutesToHHMM(m)),
      freeMinutes,
      capacityRemainingDramas: Math.max(0, Math.min(remainingDramas, Math.floor(freeMinutes.length / cpa))),
    };
  });

  const minClipsRequired = Math.max(language === 'th' ? 5 : 2, accounts.length ? Math.max(...accounts.map((a) => a.cpa)) : 2);
  const allDramas = await loadReadyContentsForLanguage(env, ownerId, language);
  const stockDramas = allDramas
    .filter((d) => d.contents.length >= minClipsRequired && !todayDramaKeys.has(d.dramaKey))
    .map((d) => ({ dramaKey: d.dramaKey, clips: d.contents.length, contents: d.contents }));
  return {
    date,
    language,
    tz,
    accounts,
    todayItems: activeItems,
    todayDramaKeys,
    stock: {
      dramaCount: stockDramas.length,
      clipCount: stockDramas.reduce((s, d) => s + d.clips, 0),
      dramas: stockDramas,
    },
  };
}

async function computeOptionHash(date: string, language: string, extraDramas: number, scope: QuotaScope): Promise<string> {
  return (
    await sha256Hex(
      JSON.stringify({
        date,
        language,
        extraDramas,
        accounts: scope.accounts.map((a) => [a.accountId, a.occupiedDramas, a.occupiedClips, a.freeMinutes.slice()]),
        stock: scope.stock.dramas.map((d) => d.dramaKey),
      })
    )
  ).slice(0, 32);
}

export function buildTopupOptions(scope: QuotaScope): any[] {
  return [1, 2].map((extraDramas) => {
    const blockers: Array<{ code: string; message: string; accountId?: string }> = [];
    if (!scope.accounts.length) {
      blockers.push({ code: 'E_NO_BOUND_ACCOUNT', message: `${QUOTA_LANG_LABELS[scope.language] || scope.language} 没有可用绑定账号` });
    }
    const perAccount: any[] = [];
    let totalExtraTasks = 0;
    let totalExtraClips = 0;
    for (const a of scope.accounts) {
      const canCapacity = a.capacityRemainingDramas;
      const granted = Math.min(extraDramas, canCapacity);
      if (canCapacity < extraDramas) {
        if (a.remainingDramas < extraDramas) {
          blockers.push({
            code: 'E_CAPACITY',
            message: `${a.accountLabel} 今日容量不足：已占用 ${a.occupiedDramas}/${a.maxDramas} 部，最多还能加发 ${a.remainingDramas} 部`,
            accountId: a.accountId,
          });
        } else {
          blockers.push({
            code: 'E_NO_FREE_SLOTS',
            message: `${a.accountLabel} 今日空闲时段不足：还剩 ${a.freeMinutes.length} 个时段，需要 ${extraDramas * a.cpa} 个`,
            accountId: a.accountId,
          });
        }
      }
      const extraClips = granted * a.cpa;
      totalExtraTasks += extraClips;
      totalExtraClips += extraClips;
      perAccount.push({
        accountId: a.accountId,
        accountLabel: a.accountLabel,
        platform: a.platform,
        cpa: a.cpa,
        extraDramas,
        grantedDramas: granted,
        extraClips,
        extraTasks: extraClips,
        freeSlots: a.freeMinutes.length,
      });
    }
    if (scope.stock.dramaCount < extraDramas) {
      blockers.push({
        code: 'E_INSUFFICIENT_STOCK',
        message: `未使用存量剧不足：需要 ${extraDramas} 部，当前可用 ${scope.stock.dramaCount} 部（READY 且今日未排）`,
      });
    }
    return {
      extraDramas,
      label: `每账号加发 ${extraDramas} 部`,
      available: blockers.length === 0,
      blockers,
      perAccount,
      totalExtraDramas: scope.accounts.length * extraDramas,
      totalExtraClips,
      totalExtraTasks,
      afterTotals: {
        occupiedDramas: scope.accounts.reduce((s, a) => s + a.occupiedDramas + extraDramas, 0),
        occupiedClips: scope.accounts.reduce((s, a) => s + a.occupiedClips + extraDramas * a.cpa, 0),
        tasks: scope.todayItems.length + totalExtraTasks,
      },
    };
  });
}

/** GET /api/quota/today 只读视图：今日已发/已排未发/失败占用/剩余容量/可加发 1/2 部/历史剩余(S1)/未使用存量(S2)。 */
export async function buildQuotaToday(env: Env, ownerId: string, today?: string, opts?: { context?: any; timezone?: string; language?: string }): Promise<any> {
  await ensureSchema(env);
  const date = today || localDateInTz('Asia/Shanghai');
  const language = String(opts?.language || 'th').toLowerCase();
  const now = new Date();
  const scoped = await computeQuotaScope(env, ownerId, date, language, opts?.context, now);
  const accountsMap: Map<string, any> = opts?.context?.accountsMap || (await loadAccountsMap(env, ownerId));
  const backlog = await computeBacklog(env, ownerId, date, accountsMap);
  const makeup = buildMakeupInfo(backlog);
  const tz = opts?.timezone || scoped.tz;
  const totals = scoped.accounts.reduce(
    (acc, a) => ({
      usedDramas: acc.usedDramas + a.usedDramas,
      usedClips: acc.usedClips + a.usedClips,
      pendingDramas: acc.pendingDramas + a.pendingDramas,
      pendingClips: acc.pendingClips + a.pendingClips,
      failedDramas: acc.failedDramas + a.failedDramas,
      failedClips: acc.failedClips + a.failedClips,
      occupiedDramas: acc.occupiedDramas + a.occupiedDramas,
      occupiedClips: acc.occupiedClips + a.occupiedClips,
      remainingDramas: acc.remainingDramas + a.remainingDramas,
      remainingClips: acc.remainingClips + a.remainingClips,
    }),
    {
      usedDramas: 0,
      usedClips: 0,
      pendingDramas: 0,
      pendingClips: 0,
      failedDramas: 0,
      failedClips: 0,
      occupiedDramas: 0,
      occupiedClips: 0,
      remainingDramas: 0,
      remainingClips: 0,
    }
  );
  const s1 = {
    totalDramas: [...backlog.values()].filter((b) => b.platform !== 'x').reduce((s, b) => s + b.backlogDramas, 0),
    totalClips: [...backlog.values()].reduce((s, b) => s + b.backlogClips, 0),
    accounts: makeup.backlog,
  };
  const topupOptions = buildTopupOptions(scoped);
  for (const option of topupOptions) {
    option.optionHash = await computeOptionHash(date, language, option.extraDramas, scoped);
  }
  const label = QUOTA_LANG_LABELS[language] || language;
  return {
    date,
    timezone: tz,
    language,
    languageLabel: label,
    generatedAt: nowIso(),
    accounts: scoped.accounts.map(({ freeMinutes, ...rest }) => ({
      ...rest,
      language,
      baseDramas: rest.baseDramas,
    })),
    totals: {
      ...totals,
      accountCount: scoped.accounts.length,
      baselineTasks: scoped.todayItems.length,
      maxDramasPerAccount: MAX_DRAMAS_PER_ACCOUNT_DAY,
    },
    topupOptions,
    stock: {
      language,
      dramaCount: scoped.stock.dramaCount,
      clipCount: scoped.stock.clipCount,
      dramas: scoped.stock.dramas.map((d) => ({ dramaKey: d.dramaKey, clips: d.clips })),
    },
    backlog: makeup,
    s1,
    notes: [
      `今日已发 ${totals.usedClips} 条 / 已排未发 ${totals.pendingClips} 条 / 失败占用 ${totals.failedClips} 条；剩余可发 ${totals.remainingClips} 条`,
      `普通/FB/IG/TikTok/YouTube 每部 2 条、每天最多 4 部（8 条）；X 每部 1 条、每天最多 4 部（4 条）`,
      '历史剩余（S1）仅统计历史日期已排且已物化但未完成的条数（每部 = 部数 × 每部条数），未物化不计欠账',
      '未使用存量（S2）为本语种 READY 且今日未排的剧，默认可用于加发',
    ],
  };
}

function isDateLike(value: any): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''));
}

/**
 * POST /api/quota/today/topup：今日加发 1/2 部（仅针对今天的已排计划）。
 * 校验容量/时段/存量/幂等；创建 quota_kind='topup' 的 plans/plan_items/jobs/schedule_slots。
 * 不自动改历史欠账；仅在调用方明确请求时写库。
 */
export async function applyQuotaTopup(env: Env, ownerId: string, body: any): Promise<any> {
  await ensureSchema(env);
  const fail = (status: number, code: string, message: string, details?: any) => ({ error: { status, code, message, details } });
  const today = localDateInTz('Asia/Shanghai');
  const date = body?.date ? String(body.date) : today;
  if (!isDateLike(date)) return fail(400, 'E_VALIDATION', 'date 需为 YYYY-MM-DD');
  if (date !== today) return fail(400, 'E_VALIDATION', `仅支持今天（${today}）加发，不能对 ${date} 加发`);
  const rawLanguage = body?.language || (Array.isArray(body?.languages) ? body.languages[0] : body?.languages) || '';
  const language = String(rawLanguage).toLowerCase();
  if (!QUOTA_LANG_LABELS[language]) return fail(400, 'E_VALIDATION', 'language 需为 ja / es / ar / th');
  const extraDramas = Math.trunc(Number(body?.extraDramas !== undefined ? body.extraDramas : body?.choice));
  if (![1, 2].includes(extraDramas)) return fail(400, 'E_VALIDATION', 'extraDramas 仅支持 1 或 2');

  const now = new Date();
  const scoped = await computeQuotaScope(env, ownerId, date, language, undefined, now);
  const options = buildTopupOptions(scoped);
  const option = options.find((o) => o.extraDramas === extraDramas);
  if (!option) return fail(400, 'E_VALIDATION', '无效的加发选项');
  const optionHash = await computeOptionHash(date, language, extraDramas, scoped);
  if (body?.previewHash && String(body.previewHash) !== optionHash) {
    return fail(409, 'E_PREVIEW_STALE', '今日额度已变化，请重新获取 /api/quota/today 后再确认加发', { currentHash: optionHash });
  }
  if (!option.available) {
    const first = option.blockers[0];
    return fail(409, first?.code || 'E_CAPACITY', first?.message || '当前无法加发', { blockers: option.blockers, option });
  }

  const idempotencyKey = String(body?.idempotencyKey || `auto:${optionHash}`).trim().slice(0, 160);
  const existing = await env.DB.prepare(`SELECT * FROM quota_topups WHERE owner_id = ? AND idempotency_key = ?`).bind(ownerId, idempotencyKey).first<any>();
  if (existing) {
    let topup: any = null;
    try {
      topup = JSON.parse(String(existing.response_json || '{}'));
    } catch {
      topup = null;
    }
    return { ok: true, idempotent: true, topup, optionHash, quota: await buildQuotaToday(env, ownerId, date, { language }) };
  }

  const tz = scoped.tz;
  // 选取存量剧（确定性轮转，顺序稳定）
  let seed = 0;
  for (let i = 0; i < `${date}|${language}|${extraDramas}`.length; i += 1) seed = (seed * 31 + `${date}|${language}|${extraDramas}`.charCodeAt(i)) >>> 0;
  const stockDramas = scoped.stock.dramas;
  const startIdx = stockDramas.length ? seed % stockDramas.length : 0;
  const pickedDramas: Array<{ dramaKey: string; clips: number; contents: any[] }> = [];
  for (let i = 0; i < stockDramas.length && pickedDramas.length < extraDramas; i += 1) {
    pickedDramas.push(stockDramas[(startIdx + i) % stockDramas.length]);
  }
  if (pickedDramas.length < extraDramas) {
    return fail(409, 'E_INSUFFICIENT_STOCK', `未使用存量剧不足：需要 ${extraDramas} 部，当前可用 ${stockDramas.length} 部`);
  }

  // 为每个账号准备空闲时段游标
  const freeCursor = new Map<string, number>();
  for (const a of scoped.accounts) freeCursor.set(a.accountId, 0);
  const allocSeats = scoped.accounts.map((a) => ({ accountId: a.accountId, clipsPerDrama: a.cpa }));
  const tasks: any[] = [];
  for (const drama of pickedDramas) {
    const alloc = allocateDramaContents(drama.contents, allocSeats, { seed: `topup|${date}|${language}|${drama.dramaKey}` });
    for (const a of scoped.accounts) {
      const picks = alloc.picks.get(a.accountId) || [];
      if (picks.length < a.cpa) {
        return fail(409, 'E_NO_MATERIALS', `${a.accountLabel} 在 ${drama.dramaKey} 可用素材不足（${picks.length}/${a.cpa}）`);
      }
      for (let k = 0; k < a.cpa; k += 1) {
        const cursor = freeCursor.get(a.accountId) || 0;
        const minute = a.freeMinutes[cursor];
        if (minute === undefined) {
          return fail(409, 'E_NO_FREE_SLOTS', `${a.accountLabel} 今日空闲时段不足，无法加发 ${extraDramas} 部`);
        }
        freeCursor.set(a.accountId, cursor + 1);
        const publishAt = new Date(zonedTimeToUtcMs(date, minute, tz)).toISOString();
        const content = picks[k];
        tasks.push({
          account: a,
          dramaKey: drama.dramaKey,
          contentId: content.id,
          contentTitle: content.title || '',
          contentDescription: content.description || '',
          sourceRef: content.sourceRef || null,
          slotDate: date,
          slotTime: minutesToHHMM(minute),
          publishAt,
          uploadAt: publishAt,
          slotIndex: cursor,
          title: content.title || drama.dramaKey,
        });
      }
    }
  }

  const ts = nowIso();
  const topupId = newIdSafe('qtu');
  const planId = newIdSafe('pl');
  const sessionRef = `topup:${topupId}`;
  const planName = `今日加发 ${date} ${QUOTA_LANG_LABELS[language]} +${extraDramas} 部`.slice(0, 120);
  await env.DB.prepare(
    `INSERT INTO plans (id, owner_id, name, language, mode, status, start_date, days, config_json, stats_json, idempotency_key, created_at, updated_at, session_id)
     VALUES (?, ?, ?, ?, 'topup', 'ACTIVE', ?, 1, ?, ?, ?, ?, ?, NULL)`
  )
    .bind(
      planId,
      ownerId,
      planName,
      language,
      date,
      JSON.stringify({ topup: true, topupId, date, language, extraDramas, optionHash, dramas: pickedDramas.map((d) => d.dramaKey) }).slice(0, 20000),
      JSON.stringify({ topup: true, extraDramas, tasks: tasks.length, perAccount: option.perAccount }).slice(0, 20000),
      `topup:${ownerId}:${idempotencyKey}`,
      ts,
      ts
    )
    .run();

  const batchIds = new Set<string>();
  const createdItems: any[] = [];
  for (const t of tasks) {
    const a = t.account;
    const assetKey = String(t.sourceRef || t.contentId);
    const requestId = (await sha256Hex(`${topupId}|${language}|${assetKey}|${a.accountId}|${t.publishAt}`)).slice(0, 24);
    const itemId = `pi_${requestId.slice(0, 20)}`;
    const jobId = `job_${(await sha256Hex(`job:${requestId}`)).slice(0, 20)}`;
    const batchId = `bat_${(await sha256Hex(`${planId}:${t.contentId}`)).slice(0, 20)}`;
    const options = {
      language,
      dramaKey: t.dramaKey,
      publishAt: t.publishAt,
      uploadAt: t.uploadAt,
      timezone: tz,
      scheduleMode: 'at_time',
      nativeSchedule: false,
      requiresOnline: true,
      platformSupportsNative: false,
      quotaKind: 'topup',
      attributionReady: true,
      sourceRef: t.sourceRef,
      title: t.title,
      description: t.contentDescription,
      visibility: 'public',
      autoPublish: true,
      topupId,
      planId,
      planItemId: itemId,
      requestId,
      accountLabel: a.accountLabel,
      matrixLabel: a.matrixLabel,
      quotaDate: date,
    };
    await env.DB.prepare(
      `INSERT INTO plan_items (id, plan_id, owner_id, content_id, account_id, device_id, platform, language, drama_key,
       slot_date, publish_at, upload_at, mode, native_schedule, title, options_json, request_id, status, quota_kind, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'at_time', 0, ?, ?, ?, 'SCHEDULED', 'topup', ?, ?)`
    )
      .bind(
        itemId,
        planId,
        ownerId,
        t.contentId,
        a.accountId,
        a.deviceId,
        a.platform,
        language,
        t.dramaKey,
        date,
        t.publishAt,
        t.uploadAt,
        t.title,
        JSON.stringify(options).slice(0, 8000),
        requestId,
        ts,
        ts
      )
      .run();
    if (!batchIds.has(batchId)) {
      batchIds.add(batchId);
      await env.DB.prepare(
        `INSERT OR IGNORE INTO batches (id, owner_id, name, content_id, status, options_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'QUEUED', ?, ?, ?)`
      )
        .bind(batchId, ownerId, `${planName} · ${t.contentTitle || t.contentId}`.slice(0, 120), t.contentId, JSON.stringify({ planId, topupId }), ts, ts)
        .run();
    }
    const expected = JSON.stringify({ targetId: a.targetId || '', targetName: a.targetName || '', label: a.accountLabel || '' });
    const traceId = `trc_${(await sha256Hex(`${planId}:${t.contentId}`)).slice(0, 18)}`;
    await env.DB.prepare(
      `INSERT OR IGNORE INTO jobs (id, owner_id, batch_id, content_id, account_id, device_id, platform, status, progress, step,
       priority, attempt, max_attempts, not_before, publish_at, plan_id, session_id, expected_identity_json, options_json,
       idempotency_key, trace_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, '等待设备接单', 100, 0, 2, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        jobId,
        ownerId,
        batchId,
        t.contentId,
        a.accountId,
        a.deviceId,
        a.platform,
        t.uploadAt,
        t.publishAt,
        planId,
        sessionRef,
        expected,
        JSON.stringify(options).slice(0, 8000),
        requestId,
        traceId,
        ts,
        ts
      )
      .run();
    await env.DB.prepare(`UPDATE plan_items SET job_id = ?, batch_id = ?, status = 'MATERIALIZED', updated_at = ? WHERE id = ?`).bind(jobId, batchId, ts, itemId).run();

    // 时段记录（slot_index 接续账号当天已有最大序号，避免 UNIQUE 冲突）
    const existingMax = (await env.DB.prepare(`SELECT COALESCE(MAX(slot_index), -1) AS m FROM schedule_slots WHERE owner_id = ? AND account_id = ? AND slot_date = ?`)
      .bind(ownerId, a.accountId, date)
      .first<any>()) || { m: -1 };
    const slotIndex = Math.max(Number(existingMax.m || -1) + 1, t.slotIndex);
    await env.DB.prepare(
      `INSERT OR IGNORE INTO schedule_slots (id, owner_id, session_id, plan_id, plan_item_id, job_id, account_id, platform, language, matrix_label,
       slot_date, slot_index, slot_time, publish_at, native_schedule, status, drama_key, content_id, content_title, title, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'SCHEDULED', ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        newIdSafe('slot'),
        ownerId,
        sessionRef,
        planId,
        itemId,
        jobId,
        a.accountId,
        a.platform,
        language,
        a.matrixLabel || '',
        date,
        slotIndex,
        t.slotTime,
        t.publishAt,
        t.dramaKey,
        t.contentId,
        t.contentTitle,
        t.title,
        ts,
        ts
      )
      .run();
    createdItems.push({
      itemId,
      jobId,
      accountId: a.accountId,
      accountLabel: a.accountLabel,
      platform: a.platform,
      dramaKey: t.dramaKey,
      contentId: t.contentId,
      slotDate: date,
      slotTime: t.slotTime,
      publishAt: t.publishAt,
    });
  }

  const topup = {
    topupId,
    planId,
    sessionRef,
    date,
    language,
    languageLabel: QUOTA_LANG_LABELS[language],
    timezone: tz,
    extraDramas,
    dramas: pickedDramas.map((d) => d.dramaKey),
    tasks: createdItems.length,
    tasksByAccount: option.perAccount,
    items: createdItems,
    optionHash,
    createdDramasTotal: option.totalExtraDramas,
    createdClipsTotal: option.totalExtraClips,
    previousTasks: scoped.todayItems.length,
    totalTasksAfter: scoped.todayItems.length + createdItems.length,
  };
  await env.DB.prepare(
    `INSERT INTO quota_topups (id, owner_id, idempotency_key, date, language, extra_dramas, plan_id, response_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(`${topupId}`, ownerId, idempotencyKey, date, language, extraDramas, planId, JSON.stringify(topup).slice(0, 60000), ts)
    .run();
  return { ok: true, idempotent: false, topup, optionHash, quota: await buildQuotaToday(env, ownerId, date, { language }) };
}

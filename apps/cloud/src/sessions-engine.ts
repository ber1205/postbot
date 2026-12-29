/**
 * v1.6 发布会话引擎：加载矩阵 / 账号 / 素材 / 剩余额度，调用排期器生成预演。
 */
import { ensureSchema } from './schema';
import { MATRIX_LANGUAGES } from './account-matrix';
import {
  buildMakeupInfo,
  buildQuotaToday,
  computeBacklog,
  loadAccountsMap,
  makeupGrantFor,
  localDateInTz,
  syncLedger,
} from './quota-ledger';
import { scheduleSessionV16, addDays } from './session-scheduler';
import { loadPlatformPolicies } from './schedule';
import { isValidFacebookPageRow } from './fb-target';
import { sha256Hex } from './util';

export const LANG_LABELS: Record<string, string> = { ja: '日语', es: '西语', ar: '阿语', th: '泰语' };
export const PLATFORM_LABELS: Record<string, string> = { x: 'X', instagram: 'Instagram', facebook: 'Facebook', youtube: 'YouTube', tiktok: 'TikTok' };

// v1.4 FIX-06：服务端按语种自动映射本地时区（前端不提供时区下拉；运营日仍按 Asia/Shanghai 日期标签）
export const LANGUAGE_TIMEZONE: Record<string, string> = {
  th: 'Asia/Bangkok',
  ja: 'Asia/Tokyo',
  ar: 'Asia/Dubai',
  es: 'Europe/Madrid',
};
export const TODAY_TZ = 'Asia/Shanghai';
export const SLOT_OCCUPYING_STATUSES = ['PLANNED', 'RESERVED', 'SCHEDULED', 'PUBLISHED'];

export function parseAccountLanguages(acc: any): string[] {
  try {
    const parsed = JSON.parse(String(acc?.languages_json || '[]'));
    return Array.isArray(parsed) ? parsed.map((x) => String(x).toLowerCase()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export function parseEpisode(...inputs: any[]): number | null {
  for (const raw of inputs) {
    const text = String(raw || '');
    if (!text) continue;
    const patterns = [
      /(?:^|[^a-z])ep(?:isode)?[\s._#-]*0*(\d{1,2})/i,
      /第\s*0*(\d{1,2})\s*集/,
      /(?:^|[^a-z])e0*(\d{1,2})(?:[^0-9]|$)/i,
    ];
    for (const re of patterns) {
      const m = text.match(re);
      if (m) {
        const n = Number(m[1]);
        if (Number.isFinite(n) && n > 0 && n < 999) return n;
      }
    }
  }
  return null;
}

export function clampInt(value: any, min: number, max: number, fallback = 0): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

export function isDateStr(value: any): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''));
}

export function validTz(value: any): string | null {
  const tz = String(value || '').trim();
  if (!tz) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return null;
  }
}

export function normalizeSessionRequest(body: any, now: Date): { request: any; warnings: string[]; errors: string[] } {
  const warnings: string[] = [];
  const errors: string[] = [];

  // v1.4 FIX-06：时区由服务端按语种自动映射；仅接受 timezonesByLanguage/timezones 覆盖（后端/测试用）
  const timezonesByLanguage: Record<string, string> = { ...LANGUAGE_TIMEZONE };
  const tzOverrideRaw = body?.timezonesByLanguage ?? body?.timezones;
  if (tzOverrideRaw && typeof tzOverrideRaw === 'object') {
    for (const [k, v] of Object.entries(tzOverrideRaw)) {
      const code = String(k || '').toLowerCase();
      const tz = validTz(v);
      if (MATRIX_LANGUAGES.includes(code) && tz) timezonesByLanguage[code] = tz;
    }
  } else if (body?.timezone !== undefined && body?.timezone !== null && String(body.timezone) !== '') {
    warnings.push('请求中的 timezone 已弃用：时区由服务端按语种自动映射（th=Asia/Bangkok、ja=Asia/Tokyo、ar=Asia/Dubai、es=Europe/Madrid）');
  }

  if (body?.clipsPerDrama !== undefined || body?.assetsPerDrama !== undefined || body?.perDramaClips !== undefined) {
    warnings.push('已忽略每剧素材数参数：候选素材按该剧实际 READY 全量使用，不再截断');
  }

  const today = localDateInTz(TODAY_TZ, now);
  let startDate = isDateStr(body?.startDate) ? String(body.startDate) : today;
  if (startDate < today) {
    warnings.push(`起始日期 ${startDate} 早于今天，已调整为 ${today}`);
    startDate = today;
  }

  const explicitPlan = body?.planDays !== undefined || body?.dramasPerDay !== undefined;
  let planDays = clampInt(body?.planDays ?? 1, 1, 14, 1);
  let dramasPerDay = clampInt(body?.dramasPerDay ?? 2, 1, 4, 2);

  type RawLang = { code: string; total?: number };
  const rawLangs: RawLang[] = [];
  let legacyShape = false;
  const pushLang = (codeRaw: any, totalRaw: any, hasTotal: boolean) => {
    const code = String(codeRaw || '').toLowerCase();
    if (!MATRIX_LANGUAGES.includes(code)) return;
    const totalNum = Number(totalRaw);
    const total = hasTotal && Number.isFinite(totalNum) ? Math.max(0, Math.floor(totalNum)) : undefined;
    let existing = rawLangs.find((x) => x.code === code);
    if (!existing) {
      existing = { code, total };
      rawLangs.push(existing);
    } else if (total !== undefined) {
      existing.total = (existing.total ?? 0) + total;
    }
  };
  const raw = body?.languages ?? body?.orders ?? body?.langs;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') {
        pushLang(item, undefined, false);
      } else if (item && typeof item === 'object') {
        const hasTotal =
          item.dramas !== undefined || item.dramasRequested !== undefined || item.count !== undefined || item.today !== undefined || item.n !== undefined;
        if (hasTotal) legacyShape = true;
        pushLang(item.code ?? item.language ?? item.lang, item.dramas ?? item.dramasRequested ?? item.count ?? item.today ?? item.n, hasTotal);
      }
    }
  } else if (raw && typeof raw === 'object') {
    legacyShape = true;
    for (const [k, v] of Object.entries(raw)) {
      if (v && typeof v === 'object') pushLang(k, (v as any).dramas ?? (v as any).count, true);
      else pushLang(k, v, true);
    }
  }

  let languages: Array<{ code: string; dramas: number }> = [];
  if (legacyShape && !explicitPlan) {
    const selected = rawLangs.filter((x) => (x.total ?? 0) > 0);
    const maxTotal = selected.length ? Math.max(...selected.map((x) => x.total || 0)) : 0;
    const perDay = clampInt(body?.dramasPerDay ?? 2, 1, 4, 2);
    planDays = Math.max(1, Math.min(14, Math.ceil(maxTotal / perDay)));
    dramasPerDay = perDay;
    if (selected.length) {
      warnings.push(`旧版请求格式（languages[].dramas=总剧数）已归一化为 ${planDays} 天 × 每天 ${perDay} 部`);
    }
    languages = selected.map((x) => ({ code: x.code, dramas: planDays * dramasPerDay }));
  } else {
    const codes = [...new Set(rawLangs.map((x) => x.code))];
    languages = codes.map((code) => ({ code, dramas: planDays * dramasPerDay }));
  }
  if (!languages.length) errors.push('请至少选择一个语种（ja / es / ar / th）');

  const selectedTimezones: Record<string, string> = {};
  for (const l of languages) selectedTimezones[l.code] = timezonesByLanguage[l.code] || TODAY_TZ;
  const primaryTz = languages.length ? selectedTimezones[languages[0].code] : TODAY_TZ;

  const accountIds = Array.isArray(body?.accountIds) ? body.accountIds.map((x: any) => String(x)).filter(Boolean) : [];
  const platforms = Array.isArray(body?.platforms)
    ? body.platforms.map((x: any) => String(x).toLowerCase()).filter((p: string) => ['x', 'instagram', 'facebook', 'youtube', 'tiktok'].includes(p))
    : [];
  return {
    request: {
      name: String(body?.name || '').trim().slice(0, 120),
      timezone: primaryTz,
      timezonesByLanguage: selectedTimezones,
      today,
      startDate,
      planMode: true,
      planDays,
      dramasPerDay,
      languages,
      accountIds,
      platforms,
    },
    warnings,
    errors,
  };
}

async function loadContext(env: any, ownerId: string) {
  const accountsMap = await loadAccountsMap(env, ownerId);
  const quotaRows = (await env.DB.prepare(
    `SELECT account_id, MAX(finished_at) AS last_at FROM jobs
     WHERE owner_id = ? AND platform = 'youtube' AND error_code = 'E_UPLOAD_LIMIT'
       AND finished_at IS NOT NULL AND finished_at >= datetime('now', '-24 hours') GROUP BY account_id`
  ).bind(ownerId).all<any>()).results || [];
  const youtubeQuotaAccounts = new Set(quotaRows.map((r) => String(r.account_id)));
  const seatRows = (await env.DB.prepare(`SELECT * FROM account_matrix_slots WHERE owner_id = ?`).bind(ownerId).all<any>()).results || [];
  const seatsByLang: Record<string, any[]> = {};
  for (const row of seatRows) {
    const acc = row.account_id ? accountsMap.get(String(row.account_id)) : null;
    const platform = String(row.platform || '').toLowerCase();
    const matrixState = String(row.state || '');
    const accLangs = parseAccountLanguages(acc);
    const accOnline = !!acc && String(acc.status || '').toUpperCase() === 'ONLINE';
    const fbTargetValid = platform !== 'facebook' || !acc ? true : isValidFacebookPageRow(acc);
    const quotaLimited = platform === 'youtube' && (
      (Boolean(acc?.quota_limited_until) && Date.parse(String(acc.quota_limited_until)) > Date.now()) ||
      (Boolean(acc) && youtubeQuotaAccounts.has(String(acc.id)))
    );
    let exclusionReason: string | null = null;
    if (!acc) exclusionReason = 'UNBOUND';
    else if (matrixState !== 'ACTIVE') exclusionReason = 'SEAT_NOT_ACTIVE';
    else if (!accOnline) exclusionReason = 'ACCOUNT_OFFLINE';
    else if (quotaLimited) exclusionReason = 'YOUTUBE_QUOTA_LIMITED';
    else if (accLangs.length > 0 && !accLangs.includes(String(row.language || '').toLowerCase())) exclusionReason = 'MISSING_LANGUAGE';
    else if (!fbTargetValid) exclusionReason = 'FB_INVALID_TARGET';
    const effectiveBound = exclusionReason === null;
    const seat = {
      seatId: row.id,
      language: row.language,
      platform,
      matrixLabel: row.matrix_label,
      accountKey: row.account_key,
      clipsPerDrama: Number(row.clips_per_drama) || 2,
      state: matrixState,
      screenshotRed: Number(row.screenshot_red || 0) === 1,
      accountId: acc ? String(acc.id) : null,
      accountLabel: acc ? String(acc.label || acc.target_name || acc.id) : null,
      accountStatus: acc ? String(acc.status || '') : null,
      deviceId: acc ? acc.device_id || null : null,
      targetType: acc ? String(acc.target_type || '') : '',
      targetId: acc ? String(acc.target_id || '') : '',
      languages: accLangs,
      fbTargetValid,
      quotaLimited,
      exclusionReason,
      hasAccount: !!acc,
      bound: effectiveBound, // v1.4 FIX-06：仅 ACTIVE + ONLINE + 语种覆盖 + FB 合法目标 的绑定席位进入排期
    };
    if (!seatsByLang[row.language]) seatsByLang[row.language] = [];
    seatsByLang[row.language].push(seat);
  }

  const contentRows = (await env.DB.prepare(`SELECT * FROM contents WHERE owner_id = ? ORDER BY created_at ASC, id ASC LIMIT 4000`).bind(ownerId).all<any>()).results || [];
  const dramasByLang: Record<string, Array<{ dramaKey: string; sourceRef: string | null; contents: any[] }>> = {};
  let purgedFiltered = 0;
  let nonReadyFiltered = 0;
  let unattributed = 0;
  let unverifiedFiltered = 0;
  let ownerMismatch = 0;
  let ungrouped = 0;
  for (const row of contentRows) {
    const storageState = String(row.storage_state ?? row.storageState ?? '').toUpperCase();
    const purgedAt = row.purged_at ?? row.purgedAt ?? null;
    if (storageState === 'PURGED' || purgedAt) {
      purgedFiltered += 1;
      continue;
    }
    if (storageState && storageState !== 'READY') {
      nonReadyFiltered += 1;
      continue;
    }
    const lang = String(row.language || '').toLowerCase();
    if (!MATRIX_LANGUAGES.includes(lang)) continue;
    const attributionReady = row.attribution_ready ?? row.attributionReady;
    if (attributionReady === 0 || attributionReady === false) {
      unattributed += 1;
      continue;
    }
    const dubSource = String(row.dub_source || '').toLowerCase();
    if (['ja', 'es', 'ar'].includes(lang) && dubSource !== 'verified') {
      unverifiedFiltered += 1;
      continue;
    }
    // 当前唯一生产 owner 为 op_001；其他 ApexSlide 账号的内容只能保留为历史，不能混入排期。
    if (String(row.source || '').toLowerCase() === 'apexslide' && row.owner_sub_id && String(row.owner_sub_id) !== 'op_001') {
      ownerMismatch += 1;
      continue;
    }
    if (!row.drama_key && !row.source_ref) ungrouped += 1;
    const dramaKey = String(row.drama_key || row.source_ref || row.id);
    if (!dramasByLang[lang]) dramasByLang[lang] = [];
    let drama = dramasByLang[lang].find((d) => d.dramaKey === dramaKey);
    if (!drama) {
      drama = { dramaKey, sourceRef: row.source_ref || null, contents: [] };
      dramasByLang[lang].push(drama);
    }
    drama.contents.push({
      id: String(row.id),
      title: String(row.title || ''),
      description: String(row.description || ''),
      sourceRef: row.source_ref || null,
      attributionReady: attributionReady !== 0 && attributionReady !== false,
      createdAt: row.created_at || null,
    });
  }
  for (const lang of Object.keys(dramasByLang)) {
    dramasByLang[lang].sort((a, b) => a.dramaKey.localeCompare(b.dramaKey));
  }

  // v1.9：发布覆盖按账号持久化，不再只回看 7 天。调度器把已成功内容视为硬跳过；
  // 需要重发时必须走显式确认，不会因为“最近没发”自动再次选中。
  const recentRows = (await env.DB.prepare(
    `SELECT account_id, content_id FROM jobs WHERE owner_id = ? AND status = 'SUCCESS'`
  )
    .bind(ownerId)
    .all<any>()).results || [];
  const recentSuccess = new Set<string>(recentRows.map((r) => `${r.account_id}|${r.content_id}`));

  return { accountsMap, seatRows, seatsByLang, dramasByLang, recentSuccess, youtubeQuotaAccounts, purgedFiltered, nonReadyFiltered, unattributed, unverifiedFiltered, ownerMismatch, ungrouped };
}

function daysBetween(startDate: string, date: string): number {
  const [y1, m1, d1] = startDate.split('-').map(Number);
  const [y2, m2, d2] = date.split('-').map(Number);
  if (![y1, m1, d1, y2, m2, d2].every((n) => Number.isFinite(n))) return 0;
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

export function computeLanguageRequirements(request: any, ctx: any): any[] {
  return request.languages.map((entry: any) => {
    const seats = (ctx.seatsByLang[entry.code] || []) as any[];
    const bound = seats.filter((s) => s.bound);
    const minRequired = Math.max(entry.code === 'th' ? 5 : 2, bound.length ? Math.max(...bound.map((s: any) => Number(s.clipsPerDrama) || 2)) : 0);
    const dramas = (ctx.dramasByLang[entry.code] || []) as any[];
    const usable = dramas.filter((d: any) => (d.contents || []).length >= minRequired);
    const available = usable.length;
    const planDays = request.planDays;
    const dramasPerDay = request.dramasPerDay;
    const required = entry.dramas;
    const maxPlanDays = dramasPerDay > 0 ? Math.floor(available / dramasPerDay) : 0;
    const maxDramasPerDay = available >= planDays ? Math.min(2, Math.floor(available / planDays)) : 0;
    const label = LANG_LABELS[entry.code] || entry.code;
    let suggestion = '';
    if (available === 0) suggestion = `${label} 当前没有可用素材（每剧至少 ${minRequired} 条 READY）`;
    else if (available < required) {
      const parts: string[] = [];
      if (maxPlanDays >= 1) parts.push(`${maxPlanDays} 天 × 每天 ${dramasPerDay} 部`);
      if (maxDramasPerDay >= 1) parts.push(`${planDays} 天 × 每天 ${maxDramasPerDay} 部`);
      suggestion = parts.length ? `最多可发 ${parts.join('，或 ')}` : `当前可用 ${available} 部，不足 1 天 × 每天 ${dramasPerDay} 部`;
    }
    return {
      language: entry.code,
      label,
      timezone: request.timezonesByLanguage?.[entry.code] || request.timezone,
      planDays,
      dramasPerDay,
      required,
      available,
      enough: available >= required,
      minClipsRequired: minRequired,
      usableDramas: usable.map((d: any) => ({ dramaKey: d.dramaKey, clips: (d.contents || []).length })),
      maxPlanDays,
      maxDramasPerDay,
      suggestion,
    };
  });
}

function buildDayPlans(request: any, ctx: any, result: any): any[] {
  const grouped = new Map<string, any>();
  for (const it of result.items || []) {
    const key = `${it.slotDate}|${it.language}|${it.dramaKey}`;
    let g = grouped.get(key);
    if (!g) {
      const drama = ((ctx.dramasByLang[it.language] || []) as any[]).find((d) => d.dramaKey === it.dramaKey);
      const clips = ((drama?.contents || []) as any[]).map((c) => ({
        contentId: c.id,
        title: c.title,
        episode: parseEpisode(c.title, c.description, it.dramaKey),
      }));
      const titleContent = clips[0]?.title || it.dramaKey;
      g = {
        dayIndex: daysBetween(request.startDate, it.slotDate),
        date: it.slotDate,
        language: it.language,
        languageLabel: LANG_LABELS[it.language] || it.language,
        timezone: request.timezonesByLanguage?.[it.language] || request.timezone,
        dramaKey: it.dramaKey,
        title: titleContent,
        clipCount: clips.length,
        clips,
        assignments: [],
        taskCount: 0,
      };
      grouped.set(key, g);
    }
    let a = g.assignments.find((x: any) => x.accountId === it.accountId);
    if (!a) {
      a = {
        accountId: it.accountId,
        accountLabel: it.accountLabel,
        platform: it.platform,
        matrixLabel: it.matrixLabel,
        clips: [],
        slotTimes: [],
      };
      g.assignments.push(a);
    }
    const cp = g.clips.find((c: any) => c.contentId === it.contentId);
    a.clips.push({
      contentId: it.contentId,
      episode: cp?.episode ?? parseEpisode(it.contentTitle, it.dramaKey),
      title: it.contentTitle,
    });
    if (!a.slotTimes.includes(it.slotTime)) a.slotTimes.push(it.slotTime);
    g.taskCount += 1;
  }
  return [...grouped.values()].sort(
    (a: any, b: any) => String(a.date).localeCompare(String(b.date)) || String(a.language).localeCompare(String(b.language)) || String(a.dramaKey).localeCompare(String(b.dramaKey))
  );
}

export async function findPreviewConflicts(env: any, ownerId: string, items: any[]): Promise<any[]> {
  if (!items.length) return [];
  const sorted = items
    .map((it, idx) => ({
      idx,
      accountId: String(it.accountId),
      accountLabel: String(it.accountLabel || it.accountId),
      platform: String(it.platform || ''),
      slotDate: String(it.slotDate),
      publishAt: String(it.publishAt),
      contentId: String(it.contentId || ''),
    }))
    .sort(
      (a, b) =>
        a.accountId.localeCompare(b.accountId) ||
        a.slotDate.localeCompare(b.slotDate) ||
        a.publishAt.localeCompare(b.publishAt) ||
        a.contentId.localeCompare(b.contentId) ||
        a.idx - b.idx
    );
  const counters = new Map<string, number>();
  const withSlots = sorted.map((d) => {
    const key = `${d.accountId}|${d.slotDate}`;
    const slotIndex = counters.get(key) || 0;
    counters.set(key, slotIndex + 1);
    return { ...d, slotIndex };
  });
  const dates = [...new Set(withSlots.map((d) => d.slotDate))];
  const ph = dates.map(() => '?').join(',');
  const stPh = SLOT_OCCUPYING_STATUSES.map(() => '?').join(',');
  const existing =
    (await env.DB.prepare(
      `SELECT id, session_id, account_id, slot_date, slot_index, status, publish_at, content_id
       FROM schedule_slots WHERE owner_id = ? AND slot_date IN (${ph}) AND status IN (${stPh})`
    )
      .bind(ownerId, ...dates, ...SLOT_OCCUPYING_STATUSES)
      .all<any>()).results || [];
  const map = new Map<string, any>();
  for (const r of existing) map.set(`${r.account_id}|${r.slot_date}|${Number(r.slot_index) || 0}`, r);
  const conflicts: any[] = [];
  for (const d of withSlots) {
    const ex = map.get(`${d.accountId}|${d.slotDate}|${d.slotIndex}`);
    if (ex) {
      conflicts.push({
        accountId: d.accountId,
        accountLabel: d.accountLabel,
        platform: d.platform,
        slotDate: d.slotDate,
        slotIndex: d.slotIndex,
        publishAt: d.publishAt,
        contentId: d.contentId,
        existingSessionId: ex.session_id || null,
        existingStatus: ex.status || null,
        existingContentId: ex.content_id || null,
      });
    }
  }
  return conflicts;
}

/** v1.4 FIX-06：语种/席位/素材门禁（纯函数，不写库；供预演与夹具单测共用）。 */
export function evaluateLanguageGates(request: any, ctx: any): { blockers: any[]; warnings: string[]; matrixUpdates: any[]; requirements: any[] } {
  const blockers: Array<{ code: string; message: string; language?: string; details?: any }> = [];
  const warnings: string[] = [];
  const matrixUpdates: any[] = [];
  const addBlocker = (code: string, message: string, language?: string, details?: any) => {
    if (blockers.some((b) => b.code === code && b.message === message && (b.language || '') === (language || ''))) return;
    blockers.push({ code, message, ...(language ? { language } : {}), ...(details ? { details } : {}) });
  };
  const requirements = computeLanguageRequirements(request, ctx);
  const reqByLang = new Map<string, any>(requirements.map((r) => [r.language, r]));
  for (const entry of request.languages || []) {
    const code = entry.code;
    const label = LANG_LABELS[code] || code;
    const seats = (ctx.seatsByLang?.[code] || []) as any[];
    const bound = seats.filter((s) => s.bound);
    const req = reqByLang.get(code);
    if (!seats.length) {
      addBlocker('E_SEAT_NOT_ACTIVE', `${label} 未找到矩阵席位（请先执行矩阵 seed/reconcile）`, code);
    }
    for (const s of seats) {
      const platformLabel = PLATFORM_LABELS[s.platform] || s.platform;
      if (s.exclusionReason === 'SEAT_NOT_ACTIVE') {
        matrixUpdates.push({ language: code, platform: s.platform, matrixLabel: s.matrixLabel, accountId: s.accountId, accountLabel: s.accountLabel, code: 'E_SEAT_NOT_ACTIVE' });
        addBlocker('E_SEAT_NOT_ACTIVE', `${s.accountLabel || s.accountKey || `${platformLabel}:${s.matrixLabel}`} 的 ${platformLabel}:${s.matrixLabel} 席位状态为 ${s.state}（非 ACTIVE），不能参与排期`, code, {
          seatId: s.seatId,
          platform: s.platform,
          matrixLabel: s.matrixLabel,
          accountId: s.accountId,
          state: s.state,
        });
      } else if (s.exclusionReason === 'MISSING_LANGUAGE') {
        matrixUpdates.push({ language: code, platform: s.platform, matrixLabel: s.matrixLabel, accountId: s.accountId, accountLabel: s.accountLabel, code: 'E_MISSING_LANGUAGE' });
        addBlocker('E_MISSING_LANGUAGE', `${s.accountLabel} 语言未覆盖 ${label}（账号语言：${(s.languages || []).join(',') || '空'}）`, code, {
          accountId: s.accountId,
          platform: s.platform,
          matrixLabel: s.matrixLabel,
        });
      } else if (s.exclusionReason === 'FB_INVALID_TARGET') {
        matrixUpdates.push({ language: code, platform: s.platform, matrixLabel: s.matrixLabel, accountId: s.accountId, accountLabel: s.accountLabel, code: 'E_FB_INVALID_TARGET' });
        addBlocker('E_FB_INVALID_TARGET', `${s.accountLabel} 的 Facebook 席位 ${s.matrixLabel} 目标非法（必须为公共主页 page/…，当前 ${s.targetType || '?'}/${s.targetId || '?'}）`, code, {
          accountId: s.accountId,
          platform: s.platform,
          matrixLabel: s.matrixLabel,
        });
      } else if (s.exclusionReason === 'ACCOUNT_OFFLINE') {
        warnings.push(`${s.accountLabel}（${platformLabel}:${s.matrixLabel}）当前非 ONLINE，暂不参与排期`);
      }
    }
    if (seats.length && !bound.length) {
      addBlocker('E_NO_BOUND_ACCOUNT', `${label} 没有任何可用绑定账号（需矩阵 ACTIVE + 账号 ONLINE + 语种覆盖 + FB 合法主页），无法生成发布任务`, code, {
        seats: seats.map((s) => ({ platform: s.platform, matrixLabel: s.matrixLabel, accountLabel: s.accountLabel, exclusionReason: s.exclusionReason })),
      });
    }
    if (req) {
      if (req.available === 0) {
        addBlocker('E_NO_MATERIALS', `${label} 没有可用素材（需该剧至少 ${req.minClipsRequired} 条 READY 素材，已过滤 PURGED/非 READY），需要先备料`, code, {
          minClipsRequired: req.minClipsRequired,
        });
      } else if (req.available < req.required) {
        addBlocker(
          'E_INSUFFICIENT_DRAMAS',
          `${label} 素材不足：${req.planDays} 天 × 每天 ${req.dramasPerDay} 部 = 需要 ${req.required} 部，当前 ${req.available} 部可用；${req.suggestion}`,
          code,
          {
            planDays: req.planDays,
            dramasPerDay: req.dramasPerDay,
            required: req.required,
            available: req.available,
            maxPlanDays: req.maxPlanDays,
            maxDramasPerDay: req.maxDramasPerDay,
            suggestion: req.suggestion,
          }
        );
      }
    }
  }
  return { blockers, warnings, matrixUpdates, requirements };
}

async function estimateScheduleDuration(env: any, ownerId: string, items: any[]): Promise<any> {
  const defaults: Record<string, number> = { tiktok: 2.2, x: 1.6, facebook: 2.6, instagram: 3.2, youtube: 2.0 };
  let byPlatform: Record<string, { avgMinutes: number; samples: number; source: string }> = {};
  try {
    const rows = (await env.DB.prepare(
      `SELECT platform, AVG((julianday(finished_at) - julianday(started_at)) * 1440) AS avg_min, COUNT(*) AS n
       FROM jobs WHERE owner_id = ? AND status = 'SUCCESS' AND started_at IS NOT NULL AND finished_at IS NOT NULL
         AND finished_at >= datetime('now', '-7 days') GROUP BY platform`
    ).bind(ownerId).all<any>()).results || [];
    for (const r of rows) {
      const avg = Number(r.avg_min);
      if (Number.isFinite(avg) && avg > 0) byPlatform[String(r.platform || '').toLowerCase()] = { avgMinutes: avg, samples: Number(r.n || 0), source: 'recent-success' };
    }
  } catch { /* estimate is advisory; fall back to defaults */ }
  let totalMinutes = 0;
  let totalTasks = 0;
  for (const it of items || []) {
    const p = String(it.platform || '').toLowerCase();
    if (!byPlatform[p]) byPlatform[p] = { avgMinutes: defaults[p] || 2.2, samples: 0, source: 'default' };
    totalMinutes += byPlatform[p].avgMinutes + 0.15;
    totalTasks += 1;
  }
  const rounded = Math.ceil(totalMinutes * 1.15 * 10) / 10;
  return {
    totalTasks,
    totalMinutes: rounded,
    byPlatform,
    singleAgent: true,
    method: 'recent-success（7d，按平台均值）+ 默认值；单 Agent 串行；含 15% 抖动余量',
    immediateGraceMinutes: 240,
    note: '这是执行耗时估算，不是“立即完成”承诺；单 Agent 一次只执行一条任务，口播/平台处理/回读等待均计入。',
  };
}

function buildPreview(core: any) {
  const { request, ctx, result, makeupInfo, chosenChoice, grants, optionsImpact, requestWarnings, makeupChoiceProvided } = core;
  const gates = core.gates || evaluateLanguageGates(request, ctx);
  const warnings: string[] = [...requestWarnings, ...result.warnings, ...(gates.warnings || [])];
  const blockers: Array<{ code: string; message: string; language?: string; details?: any }> = [...(gates.blockers || [])];
  const addBlocker = (code: string, message: string, language?: string, details?: any) => {
    if (blockers.some((b) => b.code === code && b.message === message && (b.language || '') === (language || ''))) return;
    blockers.push({ code, message, ...(language ? { language } : {}), ...(details ? { details } : {}) });
  };

  const perDramaTasks: Record<string, number> = {};
  const perDramaBound: Record<string, number> = {};
  const reqByLang = new Map<string, any>(((gates.requirements || []) as any[]).map((r) => [r.language, r]));
  const matrixUpdates: any[] = [...(gates.matrixUpdates || [])];

  const languages = request.languages.map((entry: any) => {
    const lp = result.languagePlans.find((l: any) => l.code === entry.code) || {
      code: entry.code,
      requestedDramas: entry.dramas,
      availableDramas: 0,
      scheduledDramas: 0,
      shortageDramas: entry.dramas,
      scheduledShortfall: entry.dramas,
      perDramaMatrix: 0,
      perDramaBound: 0,
      matrixTasksRequested: 0,
      matrixTasksScheduled: 0,
      boundTasksScheduled: 0,
      daysUsed: 0,
      daily: [],
      boundSeats: [],
    };
    const seats = (ctx.seatsByLang[entry.code] || []) as any[];
    const bound = seats.filter((s) => s.bound);
    const unbound = seats.filter((s) => !s.bound);
    const checkFailed = bound.filter((s) => String(s.accountStatus || '') === 'CHECK_FAILED');
    const red = seats.filter((s) => s.screenshotRed);
    const dramas = (ctx.dramasByLang[entry.code] || []) as any[];
    const label = LANG_LABELS[entry.code] || entry.code;
    const req = reqByLang.get(entry.code) || null;
    const seatInfo = {
      total: seats.length,
      bound: bound.length,
      unbound: unbound.length,
      checkFailed: checkFailed.length,
      red: red.length,
      unboundLabels: unbound.map((s) => `${PLATFORM_LABELS[s.platform] || s.platform}:${s.matrixLabel}`),
      checkFailedAccounts: checkFailed.map((s) => ({
        platform: s.platform,
        matrixLabel: s.matrixLabel,
        accountId: s.accountId,
        accountLabel: s.accountLabel,
      })),
      redLabels: red.map((s) => `${PLATFORM_LABELS[s.platform] || s.platform}:${s.matrixLabel}`),
    };
    perDramaTasks[entry.code] = lp.perDramaMatrix;
    perDramaBound[entry.code] = lp.perDramaBound;

    // 席位/素材门禁 blocker 已由 evaluateLanguageGates 统一产出（FIX-06）
    if (lp.scheduledShortfall > lp.shortageDramas) {
      const gap = lp.scheduledShortfall - lp.shortageDramas;
      if (request.planMode) {
        addBlocker('E_CAPACITY_SHORTFALL', `${label} 受账号日额度/时段限制，在 ${request.planDays} 天计划内还有 ${gap} 部剧无法排入（不会静默少排）`, entry.code, {
          planDays: request.planDays,
          dramasPerDay: request.dramasPerDay,
          unscheduled: gap,
        });
      } else {
        warnings.push(`${label} 受账号日额度/时段限制，还有 ${gap} 部剧未排入`);
      }
    }
    if (unbound.length) {
      warnings.push(`${label} 矩阵 ${seats.length} 席位中有 ${unbound.length} 个未参与排期：${seatInfo.unboundLabels.join('、')}（每剧矩阵 ${lp.perDramaMatrix} 条，可用 ${lp.perDramaBound} 条）`);
    }
    if (checkFailed.length) {
      warnings.push(`${label} 有 ${checkFailed.length} 个 CHECK_FAILED 席位：${checkFailed.map((s) => s.accountLabel || s.matrixLabel).join('、')}`);
    }
    return {
      ...lp,
      label,
      languageLabel: label,
      timezone: request.timezonesByLanguage?.[entry.code] || request.timezone,
      seats: seatInfo,
      requirements: req,
      availableDramaList: dramas.map((d) => ({ dramaKey: d.dramaKey, clips: d.contents.length })),
    };
  });

  // v1.4 FIX-06：时段冲突预检（与 planSessionSlots 同口径，不写库）
  const conflicts = core.conflicts || [];
  if (conflicts.length) {
    const detail = conflicts
      .slice(0, 12)
      .map((c: any) => `${c.accountLabel} ${c.slotDate} #${c.slotIndex}（已有会话 ${c.existingSessionId} ${c.existingStatus}）`)
      .join('；');
    addBlocker('E_SLOT_CONFLICT', `时段冲突：与已有会话占用了同一账号同一时段（${conflicts.length} 处）：${detail}`, undefined, {
      conflicts: conflicts.slice(0, 50),
    });
  }

  const accounts = result.accountPlans.map((a: any) => {
    const bl = core.backlog.get(a.accountId);
    return {
      ...a,
      grantedDramas: grants.get(a.accountId) || 0,
      backpackDramas: bl?.backlogDramas || 0,
      backlogDramas: bl?.backlogDramas || 0,
      backlogClips: bl?.backlogClips || 0,
      languages: a.languages.map((c: string) => LANG_LABELS[c] || c),
    };
  });
  const offlineAccounts = accounts.filter((a: any) => a.offline);
  if (offlineAccounts.length) {
    warnings.push(`${offlineAccounts.length} 个账号当前非 ONLINE（Agent 未运行），已不参与排期；会话启动后需 Agent 上线才会实际发布`);
  }
  const quotaLimitedYouTube = [...ctx.accountsMap.values()].filter(
    (a: any) => String(a.platform || '').toLowerCase() === 'youtube' && (
      (a.quota_limited_until && Date.parse(String(a.quota_limited_until)) > Date.now()) ||
      ctx.youtubeQuotaAccounts?.has(String(a.id))
    )
  );
  if (quotaLimitedYouTube.length) {
    warnings.push(
      `YouTube 账号 ${quotaLimitedYouTube.map((a: any) => a.label || a.target_name || a.id).join('、')} 当日上传限额/验证未恢复，本次计划已跳过该 YouTube 席位；其他平台继续`
    );
  }
  if (ctx.unattributed > 0) {
    warnings.push(`已过滤 ${ctx.unattributed} 条缺少推广归因链接的素材（attribution_ready=0），需先补齐`);
  }
  if (ctx.unverifiedFiltered > 0) {
    warnings.push(`已过滤 ${ctx.unverifiedFiltered} 条未通过实测配音的 ja/es/ar 素材（dub_source≠verified）`);
  }
  if (ctx.ownerMismatch > 0) {
    warnings.push(`已过滤 ${ctx.ownerMismatch} 条非 op_001 归属的 ApexSlide 历史素材（需同步/重新导入后使用）`);
  }
  if (ctx.purgedFiltered > 0) {
    warnings.push(`已过滤 ${ctx.purgedFiltered} 条 PURGED 素材（RC-04 修复）`);
  }
  if (ctx.nonReadyFiltered > 0) {
    warnings.push(`已过滤 ${ctx.nonReadyFiltered} 条非 READY 素材`);
  }
  if (ctx.ungrouped > 0) {
    warnings.push(`UNGROUPED_CONTENT：有 ${ctx.ungrouped} 条素材未归组（无 drama_key/source_ref），不会混入其他剧`);
  }
  const seatRowsTotal = ctx.seatRows.length;
  const seatRowsBound = ctx.seatRows.filter((r: any) => r.account_id && ctx.accountsMap.has(String(r.account_id))).length;
  warnings.push(`矩阵 ${seatRowsTotal} 席位 / 去重 ${new Set(ctx.seatRows.map((r: any) => r.account_key)).size} 账号，已绑定 ${seatRowsBound} 席位；每剧任务数 ja/es/ar/th = 17/15/13/13`);

  if (makeupInfo.required) {
    warnings.push(
      `检测到剩余额度（历史已排未完成）：${makeupInfo.backlog.reduce((s: number, b: any) => s + b.backlogClips, 0)} 条，` +
        `可选择补发 0 / 1 / 2 部剧；不选择默认 0 部且不阻断（X 常态 4 部/4 条/天，不占用补发）`
    );
    if (!makeupChoiceProvided) {
      warnings.push('预演默认按补发 0 部展示；确认时会直接按 0 部生效，仍可在确认时选择 0 / 1 / 2');
    }
  }

  if (!result.items.length && !blockers.length) {
    addBlocker('E_NO_TASKS', '没有生成任何发布任务（请检查语种/计划/素材/账号矩阵）');
  }

  const seen = new Set<string>();
  const dedupWarnings = warnings.filter((w) => {
    if (seen.has(w)) return false;
    seen.add(w);
    return true;
  });

  const makeupOut = {
    ...makeupInfo,
    options: makeupInfo.options.map((opt: any) => {
      const impact = optionsImpact?.[opt.choice] || null;
      return impact ? { ...opt, impact } : opt;
    }),
  };

  const dayPlans = buildDayPlans(request, ctx, result);

  return {
    generatedAt: new Date().toISOString(),
    timezone: request.timezone,
    timezonesByLanguage: request.timezonesByLanguage,
    today: request.today,
    startDate: request.startDate,
    plan: {
      planMode: true,
      planDays: request.planDays,
      dramasPerDay: request.dramasPerDay,
      previewHash: core.previewHash || null,
      totalDramasPerLanguage: request.planDays * request.dramasPerDay,
    },
    selectedMakeup: chosenChoice,
    makeupChoiceProvided,
    request: {
      name: request.name,
      timezone: request.timezone,
      timezonesByLanguage: request.timezonesByLanguage,
      startDate: request.startDate,
      planMode: true,
      planDays: request.planDays,
      dramasPerDay: request.dramasPerDay,
      languages: request.languages,
      accountIds: request.accountIds,
      platforms: request.platforms,
    },
    ruleSummary: result.ruleSummary,
    days: result.days,
    totals: result.totals,
    bottleneck: result.bottleneck,
    schedule: {
      ...(result.scheduleInfo || {}),
      policies: (core.policies || []).map((p: any) => ({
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
    },
    estimate: core.estimate || null,
    perDramaTasks,
    perDramaBound,
    languages,
    requirements: core.requirements || [],
    dayPlans,
    allocationStats: result.allocationStats || [],
    accounts,
    makeup: makeupOut,
    blockers,
    conflicts,
    matrixUpdates,
    warnings: dedupWarnings,
    quotaToday: core.quotaToday || null,
    previewHash: core.previewHash || null,
    itemsPreview: result.items.slice(0, 200).map((it: any) => ({
      language: it.language,
      platform: it.platform,
      matrixLabel: it.matrixLabel,
      accountId: it.accountId,
      accountLabel: it.accountLabel,
      dramaKey: it.dramaKey,
      contentId: it.contentId,
      contentTitle: it.contentTitle,
      episode: parseEpisode(it.contentTitle, it.dramaKey),
      slotDate: it.slotDate,
      slotTime: it.slotTime,
      publishAt: it.publishAt,
      uploadAt: it.uploadAt,
      timezone: it.options?.timezone || request.timezone,
      scheduleMode: it.options?.scheduleMode || 'at_time',
      nativeSchedule: Boolean(it.options?.nativeSchedule),
      requiresOnline: !it.options?.nativeSchedule,
      quotaKind: it.quotaKind,
      title: it.title,
    })),
  };
}

/** 预演核心：只读、不创建会话、不写账本/矩阵；用于预演、确认、启动前重算。 */
export async function computePreviewCore(env: any, ownerId: string, rawBody: any, opts?: { now?: Date }): Promise<any> {
  await ensureSchema(env);
  const now = opts?.now || new Date();
  const norm = normalizeSessionRequest(rawBody, now);
  if (norm.errors.length) return { errors: norm.errors, warnings: norm.warnings };
  const request = norm.request;
  const ctx = await loadContext(env, ownerId);
  const platformPolicies = await loadPlatformPolicies(env, ownerId);
  const backlog = await computeBacklog(env, ownerId, request.today, ctx.accountsMap);
  const makeupInfo = buildMakeupInfo(backlog);
  const gates = evaluateLanguageGates(request, ctx);
  const requirements = gates.requirements;
  const choiceRaw = rawBody?.makeupDramas;
  const makeupChoiceProvided = choiceRaw !== undefined && choiceRaw !== null && String(choiceRaw) !== '';
  const chosenChoice = makeupChoiceProvided ? clampInt(choiceRaw, 0, 2, 0) : 0;
  const extraWarnings = [...norm.warnings];
  if (chosenChoice > 0 && !makeupInfo.required) {
    extraWarnings.push('当前没有剩余额度，补发选择已按 0 部生效');
  }

  const grantsFor = (choice: number): Map<string, number> => {
    const map = new Map<string, number>();
    for (const [accountId, acc] of ctx.accountsMap.entries()) {
      const bl = backlog.get(accountId);
      map.set(accountId, makeupGrantFor(String(acc.platform || '').toLowerCase(), choice, bl?.backlogDramas || 0));
    }
    return map;
  };

  const runChoice = (choice: number) => {
    const grants = grantsFor(choice);
    const grantObj: Record<string, number> = {};
    for (const [accountId, n] of grants.entries()) grantObj[accountId] = n;
    const accountsObj: Record<string, any> = {};
    for (const [accountId, acc] of ctx.accountsMap.entries()) {
      accountsObj[accountId] = {
        label: String(acc.label || acc.target_name || accountId),
        platform: String(acc.platform || ''),
        deviceId: acc.device_id || null,
        status: String(acc.status || ''),
        quotaLimitedUntil: acc.quota_limited_until || null,
        quotaReason: acc.quota_reason || '',
      };
    }
    const input = {
      timezone: request.timezone,
      today: request.today,
      startDate: request.startDate,
      nowMs: now.getTime(),
      leadMinutes: 10,
      makeupChoice: choice,
      planMode: true,
      planDays: request.planDays,
      dramasPerDay: request.dramasPerDay,
      languages: request.languages.map((entry: any) => ({
        code: entry.code,
        requestedDramas: entry.dramas,
        timezone: request.timezonesByLanguage?.[entry.code] || request.timezone,
        seats: (ctx.seatsByLang[entry.code] || []).map((s: any) => ({
          seatId: s.seatId,
          platform: s.platform,
          matrixLabel: s.matrixLabel,
          accountKey: s.accountKey,
          clipsPerDrama: s.clipsPerDrama,
          bound: s.bound,
          accountId: s.accountId,
          accountLabel: s.accountLabel,
          accountStatus: s.accountStatus,
          deviceId: s.deviceId,
          state: s.state,
        })),
        // v1.4 FIX-09：候选素材 = 该剧全部 READY 素材（不再 slice 截断）
        dramas: (ctx.dramasByLang[entry.code] || []).map((d: any) => ({
          dramaKey: d.dramaKey,
          sourceRef: d.sourceRef,
          contents: d.contents.slice(),
        })),
      })),
      accounts: accountsObj,
      grants: grantObj,
      recentSuccess: ctx.recentSuccess,
      accountIds: request.accountIds,
      platforms: request.platforms,
      platformPolicies,
      nativeLeadMinutes: 60,
    };
    const result = scheduleSessionV16(input);
    return { grants, result };
  };

  const selected = runChoice(chosenChoice);
  let optionsImpact: Record<number, any> | null = null;
  if (makeupInfo.required) {
    optionsImpact = {};
    for (const c of [0, 1, 2]) {
      const run = c === chosenChoice ? selected : runChoice(c);
      optionsImpact[c] = {
        days: run.result.days,
        scheduledDramas: run.result.totals.scheduledDramas,
        matrixTasksScheduled: run.result.totals.matrixTasksScheduled,
        boundTasks: run.result.totals.boundTasks,
        baseItems: run.result.totals.baseItems,
        makeupItems: run.result.totals.makeupItems,
      };
    }
  }

  const conflicts = await findPreviewConflicts(env, ownerId, selected.result.items || []);
  let quotaToday: any = null;
  try {
    quotaToday = await buildQuotaToday(env, ownerId, request.today, {
      context: ctx,
      timezone: request.timezone,
      language: request.languages[0]?.code,
    });
  } catch {
    quotaToday = null;
  }
  const hashPayload = JSON.stringify({
    request: {
      timezone: request.timezone,
      timezonesByLanguage: request.timezonesByLanguage,
      startDate: request.startDate,
      planDays: request.planDays,
      dramasPerDay: request.dramasPerDay,
      languages: request.languages,
      accountIds: request.accountIds,
      platforms: request.platforms,
    },
    makeupDramas: chosenChoice,
    items: (selected.result.items || []).map((it: any) => [
      it.language,
      it.platform,
      it.accountId,
      it.slotDate,
      it.slotTime,
      it.dramaKey,
      it.contentId,
      it.publishAt,
    ]),
  });
  const previewHash = (await sha256Hex(hashPayload)).slice(0, 32);
  const estimate = await estimateScheduleDuration(env, ownerId, selected.result.items || []);

  const core = {
    request,
    ctx,
    backlog,
    makeupInfo,
    chosenChoice,
    makeupChoiceProvided,
    grants: selected.grants,
    result: selected.result,
    estimate,
    optionsImpact,
    requestWarnings: extraWarnings,
    policies: Object.values(platformPolicies),
    gates,
    requirements,
    conflicts,
    quotaToday,
    previewHash,
  };
  const preview = buildPreview(core);
  return {
    errors: [],
    errorsList: [],
    warnings: preview.warnings,
    blockers: preview.blockers,
    request,
    preview,
    plan: selected.result,
    backlog,
    grants: selected.grants,
  };
}

/** 账本投影（预演/确认/启动/停止后调用，保证剩余额度基于最新已排未完成）。 */
export async function refreshLedger(env: any, ownerId: string, today?: string): Promise<any> {
  return syncLedger(env, ownerId, today);
}

/** 会话报告：按计划项与任务实时统计。 */
export async function buildSessionReport(env: any, ownerId: string, sessionId: string): Promise<any> {
  const row = await env.DB.prepare(`SELECT * FROM publish_sessions WHERE id = ? AND owner_id = ?`).bind(sessionId, ownerId).first<any>();
  if (!row) return null;
  const planIds: string[] = (() => {
    try {
      const arr = JSON.parse(String(row.plan_ids_json || '[]'));
      return Array.isArray(arr) ? arr.map(String) : [];
    } catch {
      return [];
    }
  })();
  let items: any[] = [];
  if (planIds.length) {
    const placeholders = planIds.map(() => '?').join(',');
    items = (await env.DB.prepare(
      `SELECT pi.id, pi.language, pi.platform, pi.account_id, pi.drama_key, pi.content_id, pi.slot_date, pi.publish_at, pi.quota_kind, pi.status AS item_status,
              j.status AS job_status, j.step AS job_step, j.message AS job_message, j.finished_at AS job_finished
       FROM plan_items pi LEFT JOIN jobs j ON j.id = pi.job_id
       WHERE pi.owner_id = ? AND pi.plan_id IN (${placeholders})
       ORDER BY pi.slot_date ASC, pi.publish_at ASC`
    )
      .bind(ownerId, ...planIds)
      .all<any>()).results || [];
  }
  const accountRows = (await env.DB.prepare(`SELECT id, label, target_name, platform FROM accounts WHERE owner_id = ?`).bind(ownerId).all<any>()).results || [];
  const accMap = new Map(accountRows.map((a) => [String(a.id), String(a.label || a.target_name || a.id)]));

  const summarize = (list: any[]) => {
    const out = { total: list.length, success: 0, pending: 0, running: 0, failed: 0, cancelled: 0, missed: 0, other: 0 };
    for (const it of list) {
      const js = String(it.job_status || '');
      const is = String(it.item_status || '');
      if (js === 'SUCCESS') out.success += 1;
      else if (is === 'CANCELLED' || js === 'CANCELLED') out.cancelled += 1;
      else if (is === 'MISSED') out.missed += 1;
      else if (js === 'RUNNING' || js === 'CLAIMED') out.running += 1;
      else if (js === 'FAILED' || js === 'NEEDS_MANUAL' || is === 'FAILED') out.failed += 1;
      else if (!js || js === 'PENDING' || is === 'SCHEDULED' || is === 'MATERIALIZED') out.pending += 1;
      else out.other += 1;
    }
    return out;
  };

  const byLangCodes = [...new Set(items.map((it) => String(it.language || '')))].filter(Boolean);
  const byLanguages = byLangCodes.map((code) => ({
    code,
    label: LANG_LABELS[code] || code,
    ...summarize(items.filter((it) => String(it.language || '') === code)),
  }));
  const accIds = [...new Set(items.map((it) => String(it.account_id || '')))].filter(Boolean);
  const byAccounts = accIds.map((accountId) => {
    const list = items.filter((it) => String(it.account_id || '') === accountId);
    return {
      accountId,
      accountLabel: accMap.get(accountId) || accountId,
      platform: String(list[0]?.platform || ''),
      base: list.filter((it) => String(it.quota_kind || 'base') === 'base').length,
      makeup: list.filter((it) => String(it.quota_kind || 'base') === 'makeup').length,
      ...summarize(list),
    };
  });
  const dates = [...new Set(items.map((it) => String(it.slot_date || '')))].filter(Boolean).sort();
  const byDates = dates.map((date) => {
    const list = items.filter((it) => String(it.slot_date || '') === date);
    const times = [...new Set(list.map((it) => (it.publish_at ? String(it.publish_at).slice(11, 16) : '')))].filter(Boolean).sort();
    return { date, firstPublishAtUtc: times[0] || null, lastPublishAtUtc: times[times.length - 1] || null, ...summarize(list) };
  });

  const totals = summarize(items);
  const status = String(row.status || '');
  const finished = ['COMPLETED', 'PARTIAL', 'STOPPED', 'FAILED', 'CANCELLED'].includes(status);
  const report = {
    generatedAt: new Date().toISOString(),
    sessionId,
    status,
    name: row.name,
    timezone: row.timezone,
    makeupChoice: row.makeup_choice === null || row.makeup_choice === undefined ? null : Number(row.makeup_choice),
    createdAt: row.created_at,
    approvedAt: row.approved_at || null,
    startedAt: row.started_at || null,
    finishedAt: row.finished_at || null,
    totals,
    byLanguages,
    byAccounts,
    byDates,
    finished,
  };
  return report;
}

export function summarizeSessionRow(row: any): any {
  let preview: any = {};
  try {
    preview = JSON.parse(String(row.preview_json || '{}'));
  } catch {
    preview = {};
  }
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    timezone: row.timezone,
    makeupChoice: row.makeup_choice === null || row.makeup_choice === undefined ? null : Number(row.makeup_choice),
    totals: preview.totals || null,
    days: preview.days ?? null,
    bottleneck: preview.bottleneck || null,
    request: preview.request || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    approvedAt: row.approved_at || null,
    startedAt: row.started_at || null,
    finishedAt: row.finished_at || null,
    error: row.error || null,
  };
}

/**
 * 会话自动收尾（cron 调用）：RUNNING 会话全部计划项进入终态后转 COMPLETED / PARTIAL / FAILED。
 */
export async function finalizeDoneSessions(env: any): Promise<number> {
  const rows = (await env.DB.prepare(
    `SELECT ps.id AS id, ps.owner_id AS owner_id, COUNT(pi.id) AS total,
            SUM(CASE WHEN pi.status IN ('SCHEDULED','MATERIALIZED') THEN 1 ELSE 0 END) AS pending,
            SUM(CASE WHEN pi.status = 'SUCCESS' THEN 1 ELSE 0 END) AS success
     FROM publish_sessions ps
     JOIN plans p ON p.session_id = ps.id AND p.status != 'CANCELLED'
     JOIN plan_items pi ON pi.plan_id = p.id
     WHERE ps.status = 'RUNNING'
       AND NOT EXISTS (
         SELECT 1 FROM jobs j
         WHERE j.session_id = ps.id
           AND j.status IN ('PENDING','ASSIGNED','OPENING','UPLOADING','FILLING','SUBMITTING','VERIFYING')
       )
     GROUP BY ps.id`
  )
    .bind()
    .all<any>()).results || [];
  const now = new Date().toISOString();
  let changed = 0;
  for (const row of rows) {
    const total = Number(row.total) || 0;
    const pending = Number(row.pending) || 0;
    const success = Number(row.success) || 0;
    if (!total || pending > 0) continue;
    const next = success === total ? 'COMPLETED' : success > 0 ? 'PARTIAL' : 'FAILED';
    await env.DB.prepare(
      `UPDATE publish_sessions SET status = ?, finished_at = ?, updated_at = ? WHERE id = ? AND owner_id = ? AND status = 'RUNNING'`
    )
      .bind(next, now, now, row.id, row.owner_id)
      .run();
    await env.DB.prepare(
      `INSERT INTO session_events (id, owner_id, session_id, event, detail_json, created_at) VALUES (?, ?, ?, 'session.finished', ?, ?)`
    )
      .bind(`sev_${Math.random().toString(36).slice(2, 12)}`, row.owner_id, row.id, JSON.stringify({ status: next, total, success }), now)
      .run()
      .catch(() => undefined);
    changed += 1;
  }
  return changed;
}

export { addDays };

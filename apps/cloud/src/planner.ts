/**
 * 发布计划（plans / plan_items）：
 * - 生成跨平台多账号的交叉分散排期（每账号每日 3–5 条、同账号最小间隔 90 分钟、标题/封面微调）
 * - 全矩阵（full_matrix）与交叉分发（cross）两种模式
 * - Cron 滚动把未来 24 小时内的计划项物化为批次与任务（幂等）
 * - 原生定时：YouTube（通过 options.publishAt/nativeSchedule 下发）；其余平台按发布时间执行（需开机）
 */
import type { Env } from './env';
import { parseJsonSafe, type SessionUser } from './context';
import { ensureSchema, newIdSafe } from './schema';
import { addMs, clampInt, fail, json, nowIso, readJson, sha256Hex } from './util';
import { refreshBatch } from './api-console';

export const LANGUAGE_PRIORITY = ['ja', 'th', 'ar', 'es'];
export const LANGUAGE_LABELS: Record<string, string> = {
  ja: '日语',
  th: '泰语',
  ar: '阿拉伯语',
  es: '西班牙语',
  en: '英语',
};
const ALL_LANGS = ['ja', 'th', 'ar', 'es', 'en'];
const PLATFORM_ORDER = ['tiktok', 'instagram', 'facebook', 'youtube', 'x'];
/** 当前已实现原生定时的平台（YouTube Studio 排期） */
export const NATIVE_SCHEDULE_PLATFORMS = ['youtube'];

const TITLE_VARIANTS: Record<string, string[]> = {
  ja: ['', '｜おすすめ', '｜話題作', '｜必見'],
  th: ['', '｜แนะนำ', '｜มาแรง', '｜ห้ามพลาด'],
  ar: ['', '｜مميز', '｜الأكثر مشاهدة', '｜جديد'],
  es: ['', '｜Recomendado', '｜Imperdible', '｜Nuevo'],
  en: ['', '｜Featured', '｜Must Watch', '｜New'],
  default: ['', '｜推荐', '｜热门', '｜必看'],
};

export function nativeSupported(platform: string): boolean {
  return NATIVE_SCHEDULE_PLATFORMS.includes(String(platform || '').toLowerCase());
}

export function normalizeLanguages(input: unknown): string[] {
  let raw: any[] = [];
  if (Array.isArray(input)) raw = input;
  else if (typeof input === 'string') raw = input.split(/[,\s]+/);
  const out: string[] = [];
  for (const item of raw) {
    const code = String(item || '').trim().toLowerCase();
    if (ALL_LANGS.includes(code) && !out.includes(code)) out.push(code);
  }
  return out;
}

export function parseAccountLanguages(row: any): string[] {
  return normalizeLanguages(parseJsonSafe(row?.languages_json, []));
}

/* ---------- 时间工具（不依赖第三方库） ---------- */

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function tzOffsetMs(date: Date, tz: string): number {
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    const parts: Record<string, string> = {};
    for (const p of dtf.formatToParts(date)) parts[p.type] = p.value;
    const hour = Number(parts.hour) === 24 ? 0 : Number(parts.hour);
    const asUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), hour, Number(parts.minute), Number(parts.second));
    return asUtc - date.getTime();
  } catch {
    return 0;
  }
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function zonedTimeToUtc(dateStr: string, minutesOfDay: number, tz: string): Date {
  const [y, m, d] = dateStr.split('-').map((v) => Number(v));
  const hh = Math.floor(minutesOfDay / 60);
  const mm = Math.floor(minutesOfDay % 60);
  const guess = Date.UTC(y, m - 1, d, hh, mm, 0);
  const offset = tzOffsetMs(new Date(guess), tz);
  let result = guess - offset;
  // 夏令时边界再校准一次
  const offset2 = tzOffsetMs(new Date(result), tz);
  if (offset2 !== offset) result = guess - offset2;
  return new Date(result);
}

function todayInTz(tz: string): string {
  try {
    const dtf = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    const parts: Record<string, string> = {};
    for (const p of dtf.formatToParts(new Date())) parts[p.type] = p.value;
    return `${parts.year}-${parts.month}-${parts.day}`;
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map((v) => Number(v));
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function parseHHMM(value: unknown, fallback: number): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim());
  if (!m) return fallback;
  const hh = clampInt(m[1], 0, 23, 9);
  const mm = clampInt(m[2], 0, 59, 0);
  return hh * 60 + mm;
}

function hash32(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/* ---------- 计划构建 ---------- */

interface PlanConfig {
  language: string;
  mode: 'full_matrix' | 'cross';
  timezone: string;
  startDate: string;
  days: number;
  minPerDay: number;
  maxPerDay: number;
  minGapMinutes: number;
  startTime: string;
  endTime: string;
  leadMinutes: number;
  dailyDramas: number;
  assetsPerDrama: number;
  copiesPerContent: number;
  allowMissingPromo: boolean;
  accountIds: string[];
  contentIds: string[];
}

interface PlanTaskItem {
  contentId: string;
  contentTitle: string;
  dramaKey: string;
  accountId: string;
  accountLabel: string;
  platform: string;
  deviceId: string;
  slotDate: string;
  publishAt: string;
  uploadAt: string;
  nativeSchedule: boolean;
  scheduleMode: 'native' | 'at_time';
  title: string;
  titleVariant: number;
  coverVariant: number;
  language: string;
  options: Record<string, any>;
}

function normalizeConfig(body: any, now: Date): PlanConfig {
  const timezone = isValidTimeZone(String(body.timezone || '')) ? String(body.timezone) : 'Asia/Shanghai';
  const language = String(body.language || '').trim().toLowerCase();
  const minPerDay = clampInt(body.minPerDay, 1, 9, 3);
  const maxPerDay = clampInt(body.maxPerDay, minPerDay, 12, Math.max(minPerDay, 5));
  const startDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.startDate || ''))
    ? String(body.startDate)
    : todayInTz(timezone);
  return {
    language: ALL_LANGS.includes(language) ? language : '',
    mode: body.mode === 'cross' ? 'cross' : 'full_matrix',
    timezone,
    startDate,
    days: body.days === undefined || body.days === null || body.days === '' ? 0 : clampInt(body.days, 1, 31, 0),
    minPerDay,
    maxPerDay,
    minGapMinutes: clampInt(body.minGapMinutes, 30, 720, 90),
    startTime: /^\d{1,2}:\d{2}$/.test(String(body.startTime || '')) ? String(body.startTime) : '09:00',
    endTime: /^\d{1,2}:\d{2}$/.test(String(body.endTime || '')) ? String(body.endTime) : '22:30',
    leadMinutes: clampInt(body.leadMinutes, 0, 720, 90),
    dailyDramas: clampInt(body.dailyDramas, 1, 6, 2),
    assetsPerDrama: clampInt(body.assetsPerDrama, 1, 12, 5),
    copiesPerContent: clampInt(body.copiesPerContent, 1, 12, 2),
    allowMissingPromo: Boolean(body.allowMissingPromo),
    accountIds: [...new Set((Array.isArray(body.accountIds) ? body.accountIds : []).map(String).filter(Boolean))],
    contentIds: [...new Set((Array.isArray(body.contentIds) ? body.contentIds : []).map(String).filter(Boolean))],
  };
}

function interleaveAccounts(rows: any[]): any[] {
  const groups: Record<string, any[]> = {};
  for (const row of rows) {
    const p = String(row.platform || 'other').toLowerCase();
    (groups[p] = groups[p] || []).push(row);
  }
  for (const key of Object.keys(groups)) {
    groups[key].sort((a, b) => String(a.label || a.target_name || a.id).localeCompare(String(b.label || b.target_name || b.id)));
  }
  const order = [...PLATFORM_ORDER.filter((p) => groups[p]), ...Object.keys(groups).filter((p) => !PLATFORM_ORDER.includes(p)).sort()];
  const out: any[] = [];
  let added = true;
  let idx = 0;
  while (added) {
    added = false;
    for (const p of order) {
      const g = groups[p];
      if (g && idx < g.length) {
        out.push(g[idx]);
        added = true;
      }
    }
    idx += 1;
  }
  return out;
}

function rotate<T>(list: T[], offset: number): T[] {
  if (!list.length) return [];
  const k = ((offset % list.length) + list.length) % list.length;
  return [...list.slice(k), ...list.slice(0, k)];
}

function groupContents(rows: any[]): any[] {
  return [...rows].sort((a, b) => {
    const ka = `${a.drama_key || a.id}`;
    const kb = `${b.drama_key || b.id}`;
    if (ka !== kb) return ka.localeCompare(kb);
    return String(a.created_at || '').localeCompare(String(b.created_at || '')) || String(a.id).localeCompare(String(b.id));
  });
}

interface BuildResult {
  errors: { status: number; code: string; message: string }[];
  warnings: string[];
  config: PlanConfig;
  items: PlanTaskItem[];
  summary: Record<string, any> | null;
  contents: any[];
  accounts: any[];
}

export async function buildPlan(env: Env, ownerId: string, rawBody: any, planIdHint: string): Promise<BuildResult> {
  const now = new Date();
  const config = normalizeConfig(rawBody, now);
  const errors: BuildResult['errors'] = [];
  const warnings: string[] = [];

  if (!config.accountIds.length) {
    errors.push({ status: 400, code: 'E_VALIDATION', message: '请选择参与排期的账号' });
  }
  if (!config.language) {
    errors.push({ status: 400, code: 'E_VALIDATION', message: '请选择内容语言' });
  }
  if (!config.contentIds.length && !rawBody.autoSelect) {
    // 未指定素材时允许自动按语言/剧集挑选
  }

  // 账号预检
  let accounts: any[] = [];
  if (config.accountIds.length) {
    const rows = (await env.DB.prepare(
      `SELECT * FROM accounts WHERE owner_id = ? AND id IN (${config.accountIds.map(() => '?').join(',')})`
    )
      .bind(ownerId, ...config.accountIds)
      .all<any>()).results || [];
    if (rows.length !== config.accountIds.length) {
      errors.push({ status: 400, code: 'E_VALIDATION', message: '包含不存在或无权访问的账号' });
    }
    const offline = rows.filter((a) => !Number(a.enabled) || a.status !== 'ONLINE');
    if (offline.length) {
      errors.push({
        status: 409,
        code: 'E_ACCOUNT_NOT_ONLINE',
        message: `以下账号当前不在线，请先检测或重新登录：${offline.map((a) => a.label || a.id).join('、')}`,
      });
    }
    if (config.language) {
      const noTag = rows.filter((a) => parseAccountLanguages(a).length === 0);
      const mismatch = rows.filter((a) => {
        const langs = parseAccountLanguages(a);
        return langs.length > 0 && !langs.includes(config.language);
      });
      if (noTag.length) {
        errors.push({
          status: 409,
          code: 'E_ACCOUNT_LANGUAGE',
          message: `以下账号尚未设置语言标签，请先在账号页勾选语言：${noTag.map((a) => a.label || a.id).join('、')}`,
        });
      }
      if (mismatch.length) {
        errors.push({
          status: 409,
          code: 'E_ACCOUNT_LANGUAGE',
          message: `以下账号未包含「${LANGUAGE_LABELS[config.language] || config.language}」标签：${mismatch
            .map((a) => `${a.label || a.id}(${parseAccountLanguages(a).join('/')})`)
            .join('、')}`,
        });
      }
    }
    accounts = interleaveAccounts(rows);
  }

  // 素材选择与预检
  let contents: any[] = [];
  if (config.contentIds.length) {
    contents = (await env.DB.prepare(
      `SELECT * FROM contents WHERE owner_id = ? AND id IN (${config.contentIds.map(() => '?').join(',')})`
    )
      .bind(ownerId, ...config.contentIds)
      .all<any>()).results || [];
    if (contents.length !== config.contentIds.length) {
      errors.push({ status: 400, code: 'E_VALIDATION', message: '包含不存在或无权访问的素材' });
    }
  } else {
    const all = (await env.DB.prepare(`SELECT * FROM contents WHERE owner_id = ? ORDER BY updated_at DESC LIMIT 500`).bind(ownerId).all<any>()).results || [];
    let pool = all;
    if (config.language) {
      const matched = all.filter((c) => String(c.language || '').toLowerCase() === config.language);
      if (matched.length) pool = matched;
      else if (all.some((c) => c.language)) pool = [];
    }
    pool = groupContents(pool);
    const dramas: any[][] = [];
    const seen: Record<string, number> = {};
    for (const row of pool) {
      const key = String(row.drama_key || row.id);
      if (seen[key] === undefined) {
        seen[key] = dramas.length;
        dramas.push([]);
      }
      dramas[seen[key]].push(row);
    }
    const picked: any[] = [];
    for (const drama of dramas.slice(0, config.dailyDramas)) {
      picked.push(...drama.slice(0, config.assetsPerDrama));
    }
    contents = picked;
  }
  contents = groupContents(contents);

  if (!contents.length) {
    errors.push({
      status: 400,
      code: 'E_NO_CONTENTS',
      message: config.language
        ? `没有找到「${LANGUAGE_LABELS[config.language] || config.language}」可用素材，请先导入或上传`
        : '没有可用素材，请先导入或上传',
    });
  }
  const missingPromo = contents.filter((c) => c.source === 'apexslide' && Number(c.attribution_ready) === 0);
  if (missingPromo.length && !config.allowMissingPromo) {
    errors.push({
      status: 409,
      code: 'E_PROMO_MISSING',
      message: `以下素材缺少推广链接（未就绪），请补齐推广链接后再排期：${missingPromo
        .map((c) => c.title || c.id)
        .slice(0, 8)
        .join('、')}`,
    });
  } else if (missingPromo.length) {
    warnings.push(`有 ${missingPromo.length} 条素材推广链接未就绪（已按允许缺失继续）`);
  }

  const startMin = parseHHMM(config.startTime, 9 * 60);
  const endMin = parseHHMM(config.endTime, 22 * 60 + 30);
  const windowMin = endMin - startMin;
  if (windowMin < config.minGapMinutes) {
    errors.push({ status: 400, code: 'E_VALIDATION', message: '每日发布窗口小于最小间隔，请调整时间范围' });
  }

  // 计算天数与分配
  let daysUsed = config.days;
  let targetPerAccountDay = 0;
  let dailyPool: any[] = contents;
  if (config.mode === 'full_matrix') {
    const requiredDays = contents.length ? Math.ceil(contents.length / config.maxPerDay) : 1;
    if (config.days && config.days < requiredDays) {
      errors.push({
        status: 400,
        code: 'E_DAYS_TOO_SMALL',
        message: `每个账号每日最多 ${config.maxPerDay} 条，当前 ${contents.length} 条素材至少需要 ${requiredDays} 天，请增加天数`,
      });
    }
    daysUsed = Math.max(config.days || requiredDays, requiredDays);
  } else {
    dailyPool = contents.slice(0, Math.max(1, Math.min(contents.length, config.dailyDramas * config.assetsPerDrama)));
    daysUsed = config.days || 1;
    const poolSize = dailyPool.length || 1;
    targetPerAccountDay = accounts.length
      ? clampInt(Math.ceil((poolSize * config.copiesPerContent) / accounts.length), config.minPerDay, config.maxPerDay)
      : 0;
    if (accounts.length && targetPerAccountDay > poolSize) targetPerAccountDay = poolSize;
  }

  // 逐天、逐账号生成内容与时间
  const items: PlanTaskItem[] = [];
  const perAccountDay: Record<string, Record<string, number>> = {};
  const perDayCounts: Record<string, number> = {};
  const planSeed = `${planIdHint}|${config.language}|${config.mode}`;

  if (!errors.length) {
    for (let d = 0; d < daysUsed; d += 1) {
      const date = addDays(config.startDate, d);
      for (let a = 0; a < accounts.length; a += 1) {
        const account = accounts[a];
        let dayContents: any[] = [];
        if (config.mode === 'full_matrix') {
          const step = Math.max(1, Math.floor(contents.length / Math.max(1, accounts.length)));
          const ordered = rotate(contents, a * step);
          const base = Math.floor(contents.length / daysUsed);
          const extra = contents.length % daysUsed;
          const startIdx = d * base + Math.min(d, extra);
          const count = base + (d < extra ? 1 : 0);
          dayContents = ordered.slice(startIdx, startIdx + count);
        } else {
          const pool = rotate(dailyPool, (a * Math.max(1, Math.floor(dailyPool.length / Math.max(1, accounts.length)))) % Math.max(1, dailyPool.length));
          const target = Math.min(targetPerAccountDay, pool.length);
          dayContents = pool.slice(0, target);
        }
        if (!dayContents.length) continue;

        const n = dayContents.length;
        const maxSlots = Math.floor(windowMin / config.minGapMinutes) + 1;
        if (n > maxSlots) {
          errors.push({
            status: 400,
            code: 'E_TIME_WINDOW',
            message: `${LANGUAGE_LABELS[config.language] || config.language} ${date} 账号「${account.label || account.id}」安排 ${n} 条，但窗口仅能容纳 ${maxSlots} 条（最小间隔 ${config.minGapMinutes} 分钟），请扩大时间窗口或减少每日条数`,
          });
          break;
        }
        const maxOffset = Math.max(0, windowMin - (n - 1) * config.minGapMinutes);
        const offset = Math.min(maxOffset, (a * 11 + (hash32(String(account.id)) % 19)) % Math.max(1, config.minGapMinutes));
        const avail = windowMin - offset;
        const jitterMax = n > 1 ? 10 : 0;
        const usable = Math.max(0, avail - jitterMax);
        const stepBase = n > 1 ? Math.min(config.minGapMinutes + 20, Math.floor(usable / (n - 1))) : 0;
        if (n > 1 && stepBase < config.minGapMinutes) {
          errors.push({
            status: 400,
            code: 'E_TIME_WINDOW',
            message: `${date} 账号「${account.label || account.id}」可用时间窗口不足，无法满足同账号最小间隔 ${config.minGapMinutes} 分钟`,
          });
          break;
        }
        const jitterSpan = n > 1 ? Math.max(0, Math.min(jitterMax, stepBase - config.minGapMinutes)) : 0;
        perAccountDay[account.id] = perAccountDay[account.id] || {};
        perAccountDay[account.id][date] = n;
        perDayCounts[date] = (perDayCounts[date] || 0) + n;

        for (let j = 0; j < n; j += 1) {
          const content = dayContents[j];
          const jitter = jitterSpan > 0 ? hash32(`${planSeed}|${account.id}|${date}|${j}`) % (jitterSpan + 1) : 0;
          const minute = startMin + offset + j * stepBase + jitter;
          const publishDate = zonedTimeToUtc(date, minute, config.timezone);
          const publishAt = publishDate.toISOString();
          const native = nativeSupported(account.platform);
          let uploadMs = native ? publishDate.getTime() - config.leadMinutes * 60000 : publishDate.getTime();
          if (native && uploadMs < now.getTime() + 60000) {
            uploadMs = Math.max(now.getTime() + 60000, publishDate.getTime() - 15 * 60000);
          }
          const variants = TITLE_VARIANTS[config.language] || TITLE_VARIANTS.default;
          const variantIndex = hash32(`${planSeed}|${content.id}|${account.id}|${publishAt}`) % variants.length;
          const baseTitle = String(content.title || '视频').trim();
          const suffix = variants[variantIndex] || '';
          const title = `${baseTitle}${suffix}`.slice(0, 95);
          const coverVariant = variantIndex;
          const options: Record<string, any> = {
            planId: planIdHint,
            title,
            description: content.description || '',
            tags: [],
            visibility: 'public',
            autoPublish: true,
            publishAt,
            uploadAt: new Date(uploadMs).toISOString(),
            timezone: config.timezone,
            nativeSchedule: native,
            scheduleMode: native ? 'native' : 'at_time',
            titleVariant: variantIndex,
            coverVariant,
            language: config.language,
            dramaKey: content.drama_key || '',
            sourceRef: content.source_ref || '',
          };
          items.push({
            contentId: content.id,
            contentTitle: baseTitle,
            dramaKey: String(content.drama_key || ''),
            accountId: account.id,
            accountLabel: account.label || account.target_name || account.id,
            platform: account.platform,
            deviceId: account.device_id,
            slotDate: date,
            publishAt,
            uploadAt: options.uploadAt,
            nativeSchedule: native,
            scheduleMode: native ? 'native' : 'at_time',
            title,
            titleVariant: variantIndex,
            coverVariant,
            language: config.language,
            options,
          });
          if (publishDate.getTime() < now.getTime()) {
            warnings.push(`部分发布时间早于当前时间（${date}），到点后会立即执行`);
          }
        }
      }
      if (errors.length) break;
    }
  }

  // 同账号最小间隔复核（含跨天）
  if (!errors.length && items.length) {
    const byAccount: Record<string, PlanTaskItem[]> = {};
    for (const item of items) (byAccount[item.accountId] = byAccount[item.accountId] || []).push(item);
    for (const [accId, list] of Object.entries(byAccount)) {
      list.sort((x, y) => x.publishAt.localeCompare(y.publishAt));
      for (let i = 1; i < list.length; i += 1) {
        const gapMin = (Date.parse(list[i].publishAt) - Date.parse(list[i - 1].publishAt)) / 60000;
        if (gapMin < config.minGapMinutes) {
          errors.push({
            status: 400,
            code: 'E_TIME_WINDOW',
            message: `账号「${list[i].accountLabel}」跨天间隔不足 ${config.minGapMinutes} 分钟（${list[i - 1].publishAt} → ${list[i].publishAt}），请缩短每日窗口或增加间隔`,
          });
          break;
        }
      }
      if (errors.length) break;
      for (const item of list) {
        if ((perAccountDay[accId]?.[item.slotDate] || 0) > config.maxPerDay) {
          errors.push({ status: 400, code: 'E_TIME_WINDOW', message: `账号「${item.accountLabel}」单日任务超过上限 ${config.maxPerDay}` });
          break;
        }
      }
      if (errors.length) break;
    }
  }

  const summary = errors.length
    ? null
    : {
        language: config.language,
        languageLabel: LANGUAGE_LABELS[config.language] || config.language,
        mode: config.mode,
        timezone: config.timezone,
        startDate: config.startDate,
        days: daysUsed,
        endDate: addDays(config.startDate, Math.max(0, daysUsed - 1)),
        contentCount: contents.length,
        accountCount: accounts.length,
        taskCount: items.length,
        nativeTasks: items.filter((i) => i.nativeSchedule).length,
        atTimeTasks: items.filter((i) => !i.nativeSchedule).length,
        perDay: Object.entries(perDayCounts).map(([date, count]) => ({ date, count })),
        perAccountDay,
        platforms: accounts.reduce((acc: Record<string, number>, a: any) => {
          acc[a.platform] = (acc[a.platform] || 0) + 1;
          return acc;
        }, {}),
        targetPerAccountDay: config.mode === 'cross' ? targetPerAccountDay : undefined,
        minGapMinutes: config.minGapMinutes,
        maxPerDay: config.maxPerDay,
        minPerDay: config.minPerDay,
      };

  return { errors, warnings: [...new Set(warnings)].slice(0, 10), config, items, summary, contents, accounts };
}

/* ---------- 对外视图 ---------- */

function planView(row: any, counts?: Record<string, number>) {
  const stats = parseJsonSafe(row.stats_json, {});
  return {
    id: row.id,
    name: row.name,
    language: row.language,
    languageLabel: LANGUAGE_LABELS[row.language] || row.language,
    mode: row.mode,
    status: row.status,
    startDate: row.start_date,
    days: Number(row.days) || 1,
    config: parseJsonSafe(row.config_json, {}),
    stats,
    counts: counts || {},
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function planCounts(env: Env, ownerId: string, planId?: string): Promise<Record<string, Record<string, number>>> {
  const sql = `SELECT pi.plan_id AS plan_id, COALESCE(j.status, pi.status) AS st, COUNT(*) AS c
    FROM plan_items pi LEFT JOIN jobs j ON j.id = pi.job_id
    WHERE pi.owner_id = ? ${planId ? 'AND pi.plan_id = ?' : ''}
    GROUP BY pi.plan_id, st`;
  const binds: any[] = [ownerId];
  if (planId) binds.push(planId);
  const rows = (await env.DB.prepare(sql).bind(...binds).all<any>()).results || [];
  const out: Record<string, Record<string, number>> = {};
  for (const r of rows) {
    out[r.plan_id] = out[r.plan_id] || {};
    out[r.plan_id][r.st] = Number(r.c) || 0;
  }
  return out;
}

async function planDetail(env: Env, ownerId: string, planId: string): Promise<any | null> {
  const plan = await env.DB.prepare(`SELECT * FROM plans WHERE id = ? AND owner_id = ?`).bind(planId, ownerId).first<any>();
  if (!plan) return null;
  const items = (await env.DB.prepare(
    `SELECT pi.*, COALESCE(j.status, pi.status) AS live_status, j.result_url AS result_url, j.error_code AS error_code,
            j.error_message AS error_message, j.step AS job_step, a.label AS live_account_label,
            c.title AS live_content_title
     FROM plan_items pi
     LEFT JOIN jobs j ON j.id = pi.job_id
     LEFT JOIN accounts a ON a.id = pi.account_id
     LEFT JOIN contents c ON c.id = pi.content_id
     WHERE pi.plan_id = ? AND pi.owner_id = ?
     ORDER BY pi.publish_at ASC, pi.account_id ASC LIMIT 1000`
  )
    .bind(planId, ownerId)
    .all<any>()).results || [];
  const counts: Record<string, number> = {};
  for (const it of items) counts[it.live_status] = (counts[it.live_status] || 0) + 1;
  return {
    plan: planView(plan, counts),
    items: items.map((it) => ({
      id: it.id,
      planId: it.plan_id,
      contentId: it.content_id,
      contentTitle: it.live_content_title || it.title || '',
      dramaKey: it.drama_key || '',
      accountId: it.account_id,
      accountLabel: it.live_account_label || it.account_id,
      platform: it.platform,
      deviceId: it.device_id,
      slotDate: it.slot_date,
      publishAt: it.publish_at,
      uploadAt: it.upload_at,
      mode: it.mode,
      nativeSchedule: Number(it.native_schedule) === 1,
      title: it.title || '',
      status: it.live_status,
      jobId: it.job_id || null,
      batchId: it.batch_id || null,
      resultUrl: it.result_url || '',
      errorCode: it.error_code || '',
      errorMessage: it.error_message || '',
      jobStep: it.job_step || '',
      options: parseJsonSafe(it.options_json, {}),
      createdAt: it.created_at,
      updatedAt: it.updated_at,
    })),
  };
}

/* ---------- 计划 API ---------- */

export async function handlePlans(
  req: Request,
  env: Env,
  url: URL,
  parts: string[],
  user: SessionUser
): Promise<Response> {
  await ensureSchema(env);
  const ownerId = user.id;
  const method = req.method || 'GET';

  // GET /api/plans/capabilities
  if (parts.length === 3 && parts[2] === 'capabilities' && method === 'GET') {
    return json({
      ok: true,
      languages: [
        ...LANGUAGE_PRIORITY.map((code, i) => ({ code, label: LANGUAGE_LABELS[code], priority: i + 1 })),
        { code: 'en', label: LANGUAGE_LABELS.en, priority: 99 },
      ],
      nativePlatforms: NATIVE_SCHEDULE_PLATFORMS,
      defaults: {
        mode: 'full_matrix',
        minPerDay: 3,
        maxPerDay: 5,
        minGapMinutes: 90,
        startTime: '09:00',
        endTime: '22:30',
        leadMinutes: 90,
        timezone: 'Asia/Shanghai',
        dailyDramas: 2,
        assetsPerDrama: 5,
        copiesPerContent: 2,
      },
    });
  }

  // POST /api/plans/preview
  if (parts.length === 3 && parts[2] === 'preview' && method === 'POST') {
    const body = await readJson<any>(req);
    const built = await buildPlan(env, ownerId, body, 'preview');
    if (built.errors.length) {
      const e = built.errors[0];
      return fail(e.status, e.code, e.message, { errors: built.errors });
    }
    return json({
      ok: true,
      preview: {
        summary: built.summary,
        warnings: built.warnings,
        items: built.items.slice(0, 500),
      },
    });
  }

  // GET /api/plans
  if (parts.length === 2 && method === 'GET') {
    const rows = (await env.DB.prepare(`SELECT * FROM plans WHERE owner_id = ? ORDER BY created_at DESC LIMIT 100`).bind(ownerId).all<any>()).results || [];
    const counts = await planCounts(env, ownerId);
    return json({ ok: true, plans: rows.map((r) => planView(r, counts[r.id] || {})) });
  }

  // POST /api/plans
  if (parts.length === 2 && method === 'POST') {
    const body = await readJson<any>(req);
    const rawIdem = String(body.idempotencyKey || '').trim();
    const idem = /^[A-Za-z0-9_-]{1,64}$/.test(rawIdem) ? rawIdem : '';
    const planId = idem ? `plan_${(await sha256Hex(`${ownerId}:idem:${idem}`)).slice(0, 20)}` : newIdSafe('plan');
    if (idem) {
      const existing = await env.DB.prepare(`SELECT * FROM plans WHERE id = ? AND owner_id = ?`).bind(planId, ownerId).first<any>();
      if (existing) {
        const detail = await planDetail(env, ownerId, existing.id);
        return json({ ok: true, duplicate: true, ...detail });
      }
    }
    const built = await buildPlan(env, ownerId, body, planId);
    if (built.errors.length) {
      const e = built.errors[0];
      return fail(e.status, e.code, e.message, { errors: built.errors });
    }
    const name = String(body.name || '').trim().slice(0, 120) || `${built.summary?.languageLabel || ''}发布计划 ${built.config.startDate}`;
    const now = nowIso();
    const configStored = {
      ...built.config,
      endDate: built.summary?.endDate,
      contentIds: built.contents.map((c) => c.id),
      accountIds: built.accounts.map((a) => a.id),
    };
    const statsStored = built.summary || {};
    await env.DB.prepare(
      `INSERT INTO plans (id, owner_id, name, language, mode, status, start_date, days, config_json, stats_json, idempotency_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        planId,
        ownerId,
        name,
        built.config.language,
        built.config.mode,
        built.config.startDate,
        Number(built.summary?.days) || 1,
        JSON.stringify(configStored).slice(0, 20000),
        JSON.stringify(statsStored).slice(0, 20000),
        idem || null,
        now,
        now
      )
      .run();

    // 生成计划项（request_id 幂等键：plan_id|asset_key|account_id|publish_at_utc）
    const contentById = new Map(built.contents.map((c) => [c.id, c]));
    const statements: any[] = [];
    for (const item of built.items) {
      const content = contentById.get(item.contentId);
      const assetKey = String(content?.source_ref || content?.id || item.contentId);
      const requestId = (await sha256Hex(`${planId}|${assetKey}|${item.accountId}|${item.publishAt}`)).slice(0, 24);
      const itemId = `pi_${requestId.slice(0, 20)}`;
      const options = { ...item.options, planId, planItemId: itemId, requestId };
      statements.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO plan_items (id, plan_id, owner_id, content_id, account_id, device_id, platform, language, drama_key,
           slot_date, publish_at, upload_at, mode, native_schedule, title, options_json, request_id, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SCHEDULED', ?, ?)`
        ).bind(
          itemId,
          planId,
          ownerId,
          item.contentId,
          item.accountId,
          item.deviceId,
          item.platform,
          item.language || null,
          item.dramaKey || null,
          item.slotDate,
          item.publishAt,
          item.uploadAt,
          item.nativeSchedule ? 'native' : 'at_time',
          item.nativeSchedule ? 1 : 0,
          item.title,
          JSON.stringify(options).slice(0, 8000),
          requestId,
          now,
          now
        )
      );
      if (statements.length >= 40) {
        await env.DB.batch(statements.splice(0, statements.length));
      }
    }
    if (statements.length) await env.DB.batch(statements);

    const detail = await planDetail(env, ownerId, planId);
    return json({ ok: true, ...detail }, 201);
  }

  // 其余需要 planId
  const planId = parts[2] || '';
  if (!planId) return fail(404, 'E_NOT_FOUND', '接口不存在');

  // GET /api/plans/:id
  if (parts.length === 3 && method === 'GET') {
    const detail = await planDetail(env, ownerId, planId);
    if (!detail) return fail(404, 'E_NOT_FOUND', '计划不存在');
    return json({ ok: true, ...detail });
  }

  // POST /api/plans/:id/materialize
  if (parts.length === 4 && parts[3] === 'materialize' && method === 'POST') {
    const plan = await env.DB.prepare(`SELECT * FROM plans WHERE id = ? AND owner_id = ?`).bind(planId, ownerId).first<any>();
    if (!plan) return fail(404, 'E_NOT_FOUND', '计划不存在');
    const res = await materializePlans(env, ownerId);
    const detail = await planDetail(env, ownerId, planId);
    return json({ ok: true, materialized: res.materialized, ...detail });
  }

  // POST /api/plans/:id/cancel
  if (parts.length === 4 && parts[3] === 'cancel' && method === 'POST') {
    const plan = await env.DB.prepare(`SELECT * FROM plans WHERE id = ? AND owner_id = ?`).bind(planId, ownerId).first<any>();
    if (!plan) return fail(404, 'E_NOT_FOUND', '计划不存在');
    const now = nowIso();
    const pendingJobs = (await env.DB.prepare(
      `SELECT id, batch_id FROM jobs WHERE plan_id = ? AND owner_id = ? AND status = 'PENDING'`
    )
      .bind(planId, ownerId)
      .all<any>()).results || [];
    await env.DB.prepare(
      `UPDATE jobs SET status = 'CANCELLED', step = '已取消', message = '计划已取消', finished_at = ?, updated_at = ?
       WHERE plan_id = ? AND owner_id = ? AND status = 'PENDING'`
    )
      .bind(now, now, planId, ownerId)
      .run();
    await env.DB.prepare(
      `UPDATE plan_items SET status = 'CANCELLED', updated_at = ? WHERE plan_id = ? AND owner_id = ? AND status IN ('SCHEDULED','MATERIALIZED')`
    )
      .bind(now, planId, ownerId)
      .run();
    await env.DB.prepare(`UPDATE plans SET status = 'CANCELLED', updated_at = ? WHERE id = ? AND owner_id = ?`)
      .bind(now, planId, ownerId)
      .run();
    for (const batchId of [...new Set(pendingJobs.map((j) => j.batch_id))]) {
      await refreshBatch(env, batchId);
    }
    const detail = await planDetail(env, ownerId, planId);
    return json({ ok: true, ...detail });
  }

  return fail(404, 'E_NOT_FOUND', '接口不存在');
}

/* ---------- Cron 滚动物化 ---------- */

export async function materializePlans(env: Env, ownerId?: string, horizonMs = 24 * 60 * 60 * 1000): Promise<{ materialized: number; skipped: number }> {
  const now = nowIso();
  const horizon = addMs(horizonMs);
  const binds: any[] = [horizon];
  let ownerSql = '';
  if (ownerId) {
    ownerSql = 'AND pi.owner_id = ?';
    binds.push(ownerId);
  }
  const items = (await env.DB.prepare(
    `SELECT pi.*, p.name AS plan_name
     FROM plan_items pi JOIN plans p ON p.id = pi.plan_id
     WHERE pi.status = 'SCHEDULED' AND p.status = 'ACTIVE' AND pi.upload_at <= ? ${ownerSql}
     ORDER BY pi.upload_at ASC, pi.publish_at ASC LIMIT 150`
  )
    .bind(...binds)
    .all<any>()).results || [];

  let materialized = 0;
  let skipped = 0;
  const touchedBatches = new Set<string>();
  for (const item of items) {
    try {
      const account = await env.DB.prepare(`SELECT * FROM accounts WHERE id = ? AND owner_id = ?`).bind(item.account_id, item.owner_id).first<any>();
      if (!account || !Number(account.enabled) || account.status !== 'ONLINE') {
        skipped += 1;
        continue;
      }
      const content = await env.DB.prepare(`SELECT id, title FROM contents WHERE id = ? AND owner_id = ?`).bind(item.content_id, item.owner_id).first<any>();
      if (!content) {
        await env.DB.prepare(`UPDATE plan_items SET status = 'FAILED', updated_at = ? WHERE id = ?`).bind(now, item.id).run();
        skipped += 1;
        continue;
      }
      const existingJob = await env.DB.prepare(`SELECT id, batch_id FROM jobs WHERE idempotency_key = ?`).bind(item.request_id).first<any>();
      if (existingJob) {
        await env.DB.prepare(
          `UPDATE plan_items SET status = 'MATERIALIZED', job_id = ?, batch_id = ?, updated_at = ? WHERE id = ?`
        )
          .bind(existingJob.id, existingJob.batch_id, now, item.id)
          .run();
        skipped += 1;
        continue;
      }
      const batchId = `bat_${(await sha256Hex(`${item.plan_id}:${item.content_id}`)).slice(0, 20)}`;
      const existingBatch = await env.DB.prepare(`SELECT id FROM batches WHERE id = ? AND owner_id = ?`).bind(batchId, item.owner_id).first<any>();
      if (!existingBatch) {
        await env.DB.prepare(
          `INSERT OR IGNORE INTO batches (id, owner_id, name, content_id, status, options_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'QUEUED', ?, ?, ?)`
        )
          .bind(
            batchId,
            item.owner_id,
            `${item.plan_name || '发布计划'} · ${content.title || item.content_id}`.slice(0, 120),
            item.content_id,
            JSON.stringify({ planId: item.plan_id, planName: item.plan_name || '' }),
            now,
            now
          )
          .run();
      }
      const jobId = `job_${(await sha256Hex(`job:${item.request_id}`)).slice(0, 20)}`;
      const expected = JSON.stringify({
        targetId: account.target_id || '',
        targetName: account.target_name || '',
        label: account.label || '',
      });
      const notBefore = item.upload_at && item.upload_at > now ? item.upload_at : now;
      const traceId = `trc_${(await sha256Hex(`${item.plan_id}:${item.content_id}`)).slice(0, 18)}`;
      await env.DB.prepare(
        `INSERT OR IGNORE INTO jobs (id, owner_id, batch_id, content_id, account_id, device_id, platform, status, progress, step,
         priority, attempt, max_attempts, not_before, publish_at, plan_id, expected_identity_json, options_json,
         idempotency_key, trace_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, '等待设备接单', 100, 0, 2, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          jobId,
          item.owner_id,
          batchId,
          item.content_id,
          item.account_id,
          item.device_id,
          item.platform,
          notBefore,
          item.publish_at,
          item.plan_id,
          expected,
          item.options_json,
          item.request_id,
          traceId,
          now,
          now
        )
        .run();
      await env.DB.prepare(
        `UPDATE plan_items SET status = 'MATERIALIZED', job_id = ?, batch_id = ?, updated_at = ? WHERE id = ? AND status = 'SCHEDULED'`
      )
        .bind(jobId, batchId, now, item.id)
        .run();
      touchedBatches.add(batchId);
      materialized += 1;
    } catch (error) {
      console.warn('[plans] materialize item failed', item.id, error);
      skipped += 1;
    }
  }
  for (const batchId of touchedBatches) {
    await refreshBatch(env, batchId).catch(() => undefined);
  }
  return { materialized, skipped };
}

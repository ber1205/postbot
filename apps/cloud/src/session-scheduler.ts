/**
 * v1.6 会话排期器（纯函数，无 DB 依赖，便于单测）。
 * 规则：
 * - 每剧每账号：普通 / FB 共享 2 条不同短片；共享 X 1 条
 * - 普通账号每天基准 2 部剧（4 条），补发 +1/+2 部（6/8 条），封顶 4 部/8 条
 * - X（N3=B）每天常态 4 部/4 条，不占补发额度
 * - 每语种每天基准 ≤2 部剧；补发日 ≤4 部剧
 * - 同账号最小间隔 120 分钟；窗口 09:00–23:30，固定时段 09:00,11:00,...,23:00
 */

export const MIN_GAP_MINUTES = 120;
export const SLOT_MINUTES = [540, 660, 780, 900, 1020, 1140, 1260, 1380];
export const MAX_DRAMAS_PER_ACCOUNT_DAY = 4;
export const LANGUAGE_BASE_DRAMAS = 2;
export const LANGUAGE_MAX_DRAMAS = 4;

export type SchedulerSeat = {
  seatId?: string;
  platform: string;
  matrixLabel: string;
  accountKey: string;
  clipsPerDrama: number;
  bound: boolean;
  accountId?: string;
  accountLabel?: string;
  accountStatus?: string;
  deviceId?: string;
  state?: string;
};

export type SchedulerContent = {
  id: string;
  title: string;
  description?: string;
  sourceRef?: string;
  attributionReady?: boolean;
  createdAt?: string;
};

export type SchedulerDrama = {
  dramaKey: string;
  sourceRef?: string;
  contents: SchedulerContent[];
};

export type SchedulerLanguage = {
  code: string;
  requestedDramas: number;
  seats: SchedulerSeat[];
  dramas: SchedulerDrama[];
  timezone?: string;
};

export type SchedulerInput = {
  timezone: string;
  today: string;
  startDate: string;
  nowMs: number;
  leadMinutes: number;
  clipsPerDrama?: number;
  makeupChoice: number;
  languages: SchedulerLanguage[];
  accounts: Record<string, { label: string; platform: string; deviceId?: string; status?: string }>;
  grants: Record<string, number>;
  recentSuccess: Set<string>;
  accountIds?: string[];
  platforms?: string[];
  platformPolicies?: Record<string, { platform?: string; supportsNativeSchedule: boolean; maxHorizonDays: number | null; minLeadMinutes: number | null; safetyMarginDays: number }>;
  nativeLeadMinutes?: number;
  // v1.4 FIX-11：按天计划（planMode=true 时严格在 planDays 天内按 dramasPerDay 排）
  planMode?: boolean;
  planDays?: number;
  dramasPerDay?: number;
};

export type SessionTaskItem = {
  language: string;
  platform: string;
  matrixLabel: string;
  accountId: string;
  accountLabel: string;
  deviceId: string | null;
  dramaKey: string;
  sourceRef: string | null;
  contentId: string;
  contentTitle: string;
  contentDescription: string;
  attributionReady: boolean;
  quotaKind: 'base' | 'makeup';
  slotDate: string;
  slotTime: string;
  publishAt: string;
  uploadAt: string;
  title: string;
  options: Record<string, any>;
};

export function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map((v) => Number(v));
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

export function minutesToHHMM(minutes: number): string {
  return `${pad2(Math.floor(minutes / 60))}:${pad2(minutes % 60)}`;
}

function tzOffsetMs(utcMs: number, tz: string): number {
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
  for (const p of dtf.formatToParts(new Date(utcMs))) parts[p.type] = p.value;
  const hour = Number(parts.hour) === 24 ? 0 : Number(parts.hour);
  const localAsUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), hour, Number(parts.minute), Number(parts.second));
  return localAsUtc - utcMs;
}

export function zonedTimeToUtcMs(dateStr: string, minutes: number, tz: string): number {
  const [y, m, d] = dateStr.split('-').map((v) => Number(v));
  const guess = Date.UTC(y, m - 1, d, Math.floor(minutes / 60), minutes % 60, 0, 0);
  let off = tzOffsetMs(guess, tz);
  let ts = guess - off;
  off = tzOffsetMs(ts, tz);
  ts = guess - off;
  return ts;
}

function isX(platform: string): boolean {
  return String(platform || '').toLowerCase() === 'x';
}

function baseDramasFor(platform: string): number {
  return isX(platform) ? 4 : 2;
}

function clipsPerDramaFor(platform: string): number {
  return isX(platform) ? 1 : 2;
}

const TITLE_SUFFIX: Record<string, string[]> = {
  ja: ['#ショートドラマ', '#ドラマ', '#見逃し注意', '#スカッと', '#神展開'],
  th: ['#ละครสั้น', '#ดราม่า', '#คลิปไวรัล', '#ดูจนจบ', '#ห้ามพลาด'],
  ar: ['#دراما_قصيرة', '#قصة_قصيرة', '#اكشن', '#تشويق', '#لا_يفوتك'],
  es: ['#drama', '#corto', '#historia', '#imperdible', '#final'],
};

function titleFor(language: string, baseTitle: string, seed: string): string {
  const variants = TITLE_SUFFIX[language] || ['#shorts'];
  let h = 0;
  for (let i = 0; i < seed.length; i += 1) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  const suffix = variants[h % variants.length];
  const clean = String(baseTitle || '').trim();
  return clean ? `${clean} ${suffix}` : suffix;
}

type Assignment = {
  dayIdx: number;
  date: string;
  langIndex: number;
  language: string;
  dramaIndex: number;
  drama: SchedulerDrama;
};

/* ---------- v1.4 FIX-10：全量素材确定性均衡分配器 ---------- */

export type AllocationSeat = { accountId: string; clipsPerDrama?: number };

export type AllocationState = {
  contents: SchedulerContent[];
  counts: number[];
  usedPairs: Set<string>;
  rotation: number;
  recentHas?: (accountId: string, contentId: string) => boolean;
  totalAssignments: number;
  pairAssignments: number;
  pairReuseCount: number;
  withinAccountDuplicate: number;
  recentSuccessSoftHits: number;
  duplicatePairs: Array<{ a: string; b: string; count: number }>;
  pairCounter: Map<string, number>;
};

export function hashAllocationSeed(str: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

export function createAllocationState(
  contents: SchedulerContent[],
  opts?: { seed?: string | number; recentHas?: (accountId: string, contentId: string) => boolean }
): AllocationState {
  const list = (contents || []).filter((c) => c && c.id);
  const seedNum = typeof opts?.seed === 'number' ? opts.seed : hashAllocationSeed(String(opts?.seed ?? 'seed'));
  const rotation = list.length ? ((seedNum % list.length) + list.length) % list.length : 0;
  return {
    contents: list,
    counts: list.map(() => 0),
    usedPairs: new Set(),
    rotation,
    recentHas: opts?.recentHas,
    totalAssignments: 0,
    pairAssignments: 0,
    pairReuseCount: 0,
    withinAccountDuplicate: 0,
    recentSuccessSoftHits: 0,
    duplicatePairs: [],
    pairCounter: new Map(),
  };
}

function allocRotatedRank(state: AllocationState, idx: number): number {
  const n = state.contents.length;
  return n ? (idx - state.rotation + n) % n : 0;
}

function allocRecent(state: AllocationState, accountId: string, idx: number): number {
  if (!state.recentHas) return 0;
  return state.recentHas(accountId, state.contents[idx].id) ? 1 : 0;
}

/**
 * 为同一部剧的一批席位分配素材（FIX-10）。
 * - 候选池 = 该剧全部 READY 素材（无截断）
 * - 同一账号取 cpa 条互不重复（cpa=2 普通/FB/IG/TT/YT，cpa=1 X）
 * - 双条账号优先并尽量使用未出现过的配对；组合数不足时才允许重复并计入 pairReuseCount
 * - 使用次数均衡：先比较分配后最大使用次数、再比较使用次数之和，recentSuccess 仅作软偏好
 * - 返回 picks: Map<accountId, SchedulerContent[]>，并累计到 state 统计
 */
export function allocateForSeats(state: AllocationState, seatsIn: AllocationSeat[]): Map<string, SchedulerContent[]> {
  const n = state.contents.length;
  const picks = new Map<string, SchedulerContent[]>();
  if (!n) return picks;
  const uniq = new Map<string, number>();
  for (const s of seatsIn || []) {
    const id = String(s.accountId || '');
    if (!id || uniq.has(id)) continue;
    const cpa = Math.max(1, Math.min(n, Math.trunc(Number(s.clipsPerDrama) || 1)));
    uniq.set(id, cpa);
  }
  const accounts = [...uniq.entries()]
    .map(([accountId, cpa]) => ({ accountId, cpa }))
    .sort((a, b) => {
      const aDual = a.cpa > 1 ? 0 : 1;
      const bDual = b.cpa > 1 ? 0 : 1;
      if (aDual !== bDual) return aDual - bDual;
      return a.accountId.localeCompare(b.accountId);
    });

  for (const acc of accounts) {
    const { accountId, cpa } = acc;
    const chosen: number[] = [];
    // v1.9：同一账号已成功发布过的内容默认硬跳过，避免重复投放；
    // 如需重发，必须走显式重发流程，而不是依赖调度器的软偏好。
    const candidates = Array.from({ length: n }, (_, i) => i).filter(
      (i) => !state.recentHas || !state.recentHas(accountId, state.contents[i].id)
    );
    const pairN = candidates.length;
    if (cpa === 1) {
      let best = -1;
      let bestKey: number[] | null = null;
      for (const i of candidates) {
        const key = [state.counts[i], allocRecent(state, accountId, i), allocRotatedRank(state, i)];
        if (!bestKey || cmpTuple(key, bestKey) < 0) {
          bestKey = key;
          best = i;
        }
      }
      if (best >= 0) chosen.push(best);
    } else if (cpa === 2 && pairN >= 2) {
      const hasUnusedPair = state.usedPairs.size < (pairN * (pairN - 1)) / 2;
      let bestPair: [number, number] | null = null;
      let bestKey: number[] | null = null;
      for (let ci = 0; ci < pairN; ci += 1) {
        for (let cj = ci + 1; cj < pairN; cj += 1) {
          const i = candidates[ci];
          const j = candidates[cj];
          const pairKey = `${i}-${j}`;
          const used = state.usedPairs.has(pairKey);
          if (used && hasUnusedPair) continue;
          const maxAfter = Math.max(state.counts[i] + 1, state.counts[j] + 1);
          const sumAfter = state.counts[i] + state.counts[j];
          const recent = allocRecent(state, accountId, i) + allocRecent(state, accountId, j);
          const r1 = allocRotatedRank(state, i);
          const r2 = allocRotatedRank(state, j);
          const rankA = Math.min(r1, r2);
          const rankB = Math.max(r1, r2);
          const key = [maxAfter, sumAfter, recent, rankA, rankB];
          if (!bestKey || cmpTuple(key, bestKey) < 0) {
            bestKey = key;
            bestPair = [i, j];
          }
        }
      }
      if (bestPair) chosen.push(bestPair[0], bestPair[1]);
    } else {
      // 通用 cpa（>2 或候选不足）：逐个选最少使用且账号内不重复
      const taken = new Set<number>();
      const take = Math.min(cpa, candidates.length);
      for (let k = 0; k < take; k += 1) {
        let best = -1;
        let bestKey: number[] | null = null;
        for (const i of candidates) {
          if (taken.has(i)) continue;
          const key = [state.counts[i], allocRecent(state, accountId, i), allocRotatedRank(state, i)];
          if (!bestKey || cmpTuple(key, bestKey) < 0) {
            bestKey = key;
            best = i;
          }
        }
        if (best >= 0) {
          taken.add(best);
          chosen.push(best);
        }
      }
    }

    // 统计与状态更新
    if (chosen.length >= 2) {
      const pairKey = `${Math.min(chosen[0], chosen[1])}-${Math.max(chosen[0], chosen[1])}`;
      const prevCount = state.pairCounter.get(pairKey) || 0;
      state.pairCounter.set(pairKey, prevCount + 1);
      if (prevCount > 0) {
        state.pairReuseCount += 1;
        const ex = state.duplicatePairs.find((d) => d.a === state.contents[chosen[0]].id && d.b === state.contents[chosen[1]].id);
        if (ex) ex.count += 1;
        else state.duplicatePairs.push({ a: state.contents[chosen[0]].id, b: state.contents[chosen[1]].id, count: prevCount + 1 });
      } else {
        state.usedPairs.add(pairKey);
      }
      state.pairAssignments += 1;
    }
    for (const idx of chosen) {
      state.counts[idx] += 1;
      if (state.recentHas && state.recentHas(accountId, state.contents[idx].id)) state.recentSuccessSoftHits += 1;
    }
    state.totalAssignments += chosen.length;
    picks.set(accountId, chosen.map((idx) => state.contents[idx]));
  }
  return picks;
}

function cmpTuple(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export function allocationStatsOf(state: AllocationState): any {
  const counts = state.counts.slice();
  const minCount = counts.length ? Math.min(...counts) : 0;
  const maxCount = counts.length ? Math.max(...counts) : 0;
  const coveredCount = counts.filter((c) => c > 0).length;
  return {
    clipCount: state.contents.length,
    totalAssignments: state.totalAssignments,
    usage: state.contents.map((c, i) => ({ contentId: c.id, title: c.title, count: counts[i] })),
    usageCounts: counts,
    minCount,
    maxCount,
    spread: maxCount - minCount,
    coveredCount,
    allCovered: counts.length > 0 && coveredCount === counts.length,
    pairAssignments: state.pairAssignments,
    uniquePairs: state.usedPairs.size,
    duplicatePairs: state.duplicatePairs,
    pairReuseCount: state.pairReuseCount,
    withinAccountDuplicate: state.withinAccountDuplicate,
    recentSuccessSoftHits: state.recentSuccessSoftHits,
  };
}

/** 单次调用便捷封装（供夹具单测直接使用）。 */
export function allocateDramaContents(
  contents: SchedulerContent[],
  seats: AllocationSeat[],
  opts?: { seed?: string | number; recentSuccess?: Set<string>; recentHas?: (accountId: string, contentId: string) => boolean }
): { picks: Map<string, SchedulerContent[]>; stats: any } {
  const recentHas =
    opts?.recentHas || (opts?.recentSuccess ? (accountId: string, contentId: string) => opts.recentSuccess!.has(`${accountId}|${contentId}`) : undefined);
  const state = createAllocationState(contents, { seed: opts?.seed, recentHas });
  const picks = allocateForSeats(state, seats);
  return { picks, stats: allocationStatsOf(state) };
}

export function scheduleSessionV16(input: SchedulerInput): any {
  const tz = input.timezone;
  const warnings: string[] = [];
  const accountFilter = input.accountIds && input.accountIds.length ? new Set(input.accountIds) : null;
  const platformFilter = input.platforms && input.platforms.length ? new Set(input.platforms.map((p) => p.toLowerCase())) : null;

  // Phase 2：原生排期只对策略表启用的平台生效；上限 = maxHorizonDays − safetyMarginDays
  const nativeLeadMs = Math.max(10, Number(input.nativeLeadMinutes ?? 60) || 60) * 60000;
  const policyOf = (platform: string) => (input.platformPolicies || {})[String(platform || '').toLowerCase()] || null;
  const policyHorizon = (platform: string): { enabled: boolean; maxHorizonDays: number | null; safetyMarginDays: number; minLeadMinutes: number | null; effectiveHorizonDays: number | null; lastNativeDate: string | null } => {
    const p = policyOf(platform);
    if (!p || !p.supportsNativeSchedule) {
      return { enabled: false, maxHorizonDays: null, safetyMarginDays: 0, minLeadMinutes: null, effectiveHorizonDays: null, lastNativeDate: null };
    }
    const maxH = p.maxHorizonDays === null || p.maxHorizonDays === undefined ? null : Number(p.maxHorizonDays);
    const margin = Math.max(0, Number(p.safetyMarginDays) || 0);
    if (maxH === null || !Number.isFinite(maxH) || maxH < 1) {
      return { enabled: false, maxHorizonDays: null, safetyMarginDays: margin, minLeadMinutes: p.minLeadMinutes ?? null, effectiveHorizonDays: null, lastNativeDate: null };
    }
    const eff = Math.max(0, Math.trunc(maxH) - margin);
    return {
      enabled: true,
      maxHorizonDays: Math.trunc(maxH),
      safetyMarginDays: margin,
      minLeadMinutes: p.minLeadMinutes === null || p.minLeadMinutes === undefined ? 15 : Number(p.minLeadMinutes),
      effectiveHorizonDays: eff,
      lastNativeDate: addDays(input.today, eff),
    };
  };

  const seatsInScope = (seat: SchedulerSeat): boolean => {
    if (seat.bound && platformFilter && !platformFilter.has(String(seat.platform).toLowerCase())) return false;
    if (accountFilter && seat.bound && seat.accountId && !accountFilter.has(seat.accountId)) return false;
    return true;
  };

  const slotsForDate = (date: string, tzForDate: string = tz): number[] => {
    if (date < input.today) return [];
    if (date === input.today) {
      const minTs = input.nowMs + input.leadMinutes * 60000;
      return SLOT_MINUTES.filter((m) => zonedTimeToUtcMs(date, m, tzForDate) >= minTs);
    }
    return SLOT_MINUTES.slice();
  };

  const grantFor = (accountId: string): number => Math.max(0, Number(input.grants[accountId] || 0));

  const planMode = Boolean(input.planMode);
  const planDays = Math.max(1, Math.min(90, Math.trunc(Number(input.planDays) || 0) || 1));
  const dramasPerDay = Math.max(1, Math.min(4, Math.trunc(Number(input.dramasPerDay) || 0) || LANGUAGE_BASE_DRAMAS));

  type LangState = {
    index: number;
    code: string;
    tz: string;
    requested: number;
    perDayCap: number;
    langGrantMax: number;
    perDramaMatrix: number;
    perDramaBound: number;
    boundSeats: SchedulerSeat[];
    queue: SchedulerDrama[];
    available: number;
    scheduled: number;
    assignments: Assignment[];
  };

  const langStates: LangState[] = [];
  const uniqueAccountIds = new Set<string>();

  input.languages.forEach((lang, langIndex) => {
    const seatsAll = lang.seats || [];
    const inScope = seatsAll.filter(seatsInScope);
    const boundSeats = inScope.filter((s) => s.bound && s.accountId && input.accounts[s.accountId]);
    for (const s of boundSeats) uniqueAccountIds.add(String(s.accountId));
    const perDramaMatrix = seatsAll.reduce((sum, s) => sum + (Number(s.clipsPerDrama) || 2), 0);
    const perDramaBound = boundSeats.reduce((sum, s) => sum + (Number(s.clipsPerDrama) || 2), 0);
    const minClipsRequired = Math.max(String(lang.code || '').toLowerCase() === 'th' ? 5 : 2, boundSeats.length ? Math.max(...boundSeats.map((s) => Number(s.clipsPerDrama) || 2)) : 1);
    const usable = (lang.dramas || []).filter((d) => Array.isArray(d.contents) && d.contents.length >= minClipsRequired);
    const take = Math.max(0, Math.min(Number(lang.requestedDramas) || 0, usable.length));
    const queue = usable.slice(0, take);
    // v1.4 FIX-12：授权作用域按语种/席位自身计算，不再使用全局 maxGrant
    const langGrantMax = boundSeats.reduce((m, s) => Math.max(m, grantFor(String(s.accountId))), 0);
    langStates.push({
      index: langIndex,
      code: lang.code,
      tz: String(lang.timezone || tz),
      requested: Number(lang.requestedDramas) || 0,
      perDayCap: planMode ? dramasPerDay : LANGUAGE_BASE_DRAMAS,
      langGrantMax,
      perDramaMatrix,
      perDramaBound,
      boundSeats,
      queue,
      available: usable.length,
      scheduled: 0,
      assignments: [],
    });
  });

  const languageCapFor = (st: LangState, dayIdx: number): number => {
    const base = st.perDayCap;
    if (dayIdx === 0 && st.langGrantMax > 0) {
      const grant = planMode ? Math.min(st.langGrantMax, MAX_DRAMAS_PER_ACCOUNT_DAY - base) : st.langGrantMax;
      return Math.min(LANGUAGE_MAX_DRAMAS, Math.max(base, base + grant));
    }
    return base;
  };

  const dayUsage = new Map<string, Map<string, { clips: number; dramas: number }>>();
  const getUsage = (date: string, accountId: string) => {
    let m = dayUsage.get(date);
    if (!m) {
      m = new Map();
      dayUsage.set(date, m);
    }
    let u = m.get(accountId);
    if (!u) {
      u = { clips: 0, dramas: 0 };
      m.set(accountId, u);
    }
    return u;
  };

  const accountCapClips = (date: string, dayIdx: number, accountId: string, platform: string, slotsCount: number): number => {
    const cpa = clipsPerDramaFor(platform);
    const extra = dayIdx === 0 ? grantFor(accountId) : 0;
    const capDramas = Math.min(MAX_DRAMAS_PER_ACCOUNT_DAY, baseDramasFor(platform) + extra);
    return Math.min(capDramas * cpa, slotsCount);
  };

  const allAssignments: Assignment[] = [];
  let lastUsedDayIdx = -1;
  // v1.4 FIX-11：planMode 严格限制在 planDays 天内；旧会话模式最多 90 天自动铺排
  const maxDays = planMode ? planDays : 90;

  for (let dayIdx = 0; dayIdx < maxDays; dayIdx += 1) {
    const date = addDays(input.startDate, dayIdx);
    const dayLangCount = new Map<number, number>();
    let anyRemaining = false;

    for (const st of langStates) {
      if (st.queue.length > 0) anyRemaining = true;
    }
    if (!anyRemaining) break;

    for (const st of langStates) {
      const langCap = languageCapFor(st, dayIdx);
      const slots = slotsForDate(date, st.tz);
      while (st.queue.length > 0) {
        const usedLang = dayLangCount.get(st.index) || 0;
        if (usedLang >= langCap) break;
        if (st.boundSeats.length === 0) break;
        const drama = st.queue[0];
        const uniqueSeats = new Map<string, SchedulerSeat>();
        for (const s of st.boundSeats) {
          if (!uniqueSeats.has(String(s.accountId))) uniqueSeats.set(String(s.accountId), s);
        }
        let fits = true;
        for (const seat of uniqueSeats.values()) {
          const accountId = String(seat.accountId);
          const cpa = Number(seat.clipsPerDrama) || clipsPerDramaFor(seat.platform);
          const used = getUsage(date, accountId);
          const cap = accountCapClips(date, dayIdx, accountId, seat.platform, slots.length);
          if (used.clips + cpa > cap) {
            fits = false;
            break;
          }
          // 原生平台超出可排上限（maxHorizonDays − safetyMarginDays）后不再排入该剧，留待下一轮续排
          const hz = policyHorizon(seat.platform);
          if (hz.enabled && hz.lastNativeDate && date > hz.lastNativeDate) {
            fits = false;
            break;
          }
        }
        if (!fits) break;
        st.queue.shift();
        dayLangCount.set(st.index, usedLang + 1);
        const assignment: Assignment = {
          dayIdx,
          date,
          langIndex: st.index,
          language: st.code,
          dramaIndex: st.scheduled,
          drama,
        };
        st.scheduled += 1;
        st.assignments.push(assignment);
        allAssignments.push(assignment);
        lastUsedDayIdx = Math.max(lastUsedDayIdx, dayIdx);
        for (const seat of uniqueSeats.values()) {
          const accountId = String(seat.accountId);
          const cpa = Number(seat.clipsPerDrama) || clipsPerDramaFor(seat.platform);
          const used = getUsage(date, accountId);
          used.clips += cpa;
          used.dramas += 1;
        }
      }
    }
  }

  // 每个账号每天的基础额度（用于区分 base / makeup 额度）
  const baseDramasByAccount = new Map<string, number>();
  for (const st of langStates) {
    for (const seat of st.boundSeats) {
      const accountId = String(seat.accountId);
      if (!baseDramasByAccount.has(accountId)) baseDramasByAccount.set(accountId, baseDramasFor(seat.platform));
    }
  }

  // 每个账号每天已排的戏剧序号（用于 quotaKind 判断）
  const accountDayDramaSeq = new Map<string, number>();
  const assignmentAccountQuotaKind = new Map<string, 'base' | 'makeup'>();

  // 为每个 assignment 生成 seat 任务草稿
  type Draft = {
    date: string;
    dayIdx: number;
    langIndex: number;
    lang: string;
    platform: string;
    matrixLabel: string;
    accountId: string;
    accountLabel: string;
    deviceId: string | null;
    dramaKey: string;
    sourceRef: string | null;
    content: SchedulerContent;
    contentIndex: number;
    quotaKind: 'base' | 'makeup';
    order: number;
    dramaSeq: number;
    tz: string;
  };
  const draftsByDate = new Map<string, Draft[]>();

  // v1.4 FIX-10：每个 (语种, 剧) 共享一份分配状态（跨天累计 usage / 配对去重 / 确定游标）
  const allocStates = new Map<string, AllocationState>();
  const allocMeta: Array<{ key: string; language: string; dramaKey: string; state: AllocationState }> = [];

  for (const st of langStates) {
    for (const a of st.assignments) {
      const date = a.date;
      const contents = a.drama.contents.filter((c) => c && c.id);
      if (!contents.length) {
        warnings.push(`${a.language} ${a.drama.dramaKey} 无可用短片，已跳过 ${a.language} 席位`);
        continue;
      }
      const allocKey = `${st.index}|${a.drama.dramaKey}`;
      let allocState = allocStates.get(allocKey);
      if (!allocState) {
        allocState = createAllocationState(contents, {
          seed: hashAllocationSeed(`${st.code}|${a.drama.dramaKey}|${input.startDate}`),
          recentHas: (accountId, contentId) => input.recentSuccess.has(`${accountId}|${contentId}`),
        });
        allocStates.set(allocKey, allocState);
        allocMeta.push({ key: allocKey, language: st.code, dramaKey: a.drama.dramaKey, state: allocState });
      }

      const uniqueSeatsForAlloc = new Map<string, SchedulerSeat>();
      for (const s of st.boundSeats) {
        if (!uniqueSeatsForAlloc.has(String(s.accountId))) uniqueSeatsForAlloc.set(String(s.accountId), s);
      }
      const picks = allocateForSeats(
        allocState,
        [...uniqueSeatsForAlloc.values()].map((seat) => ({
          accountId: String(seat.accountId),
          clipsPerDrama: Number(seat.clipsPerDrama) || clipsPerDramaFor(seat.platform),
        }))
      );

      for (const seat of st.boundSeats) {
        const accountId = String(seat.accountId);
        const accInfo = input.accounts[accountId] || { label: accountId, platform: seat.platform };
        const cpa = Number(seat.clipsPerDrama) || clipsPerDramaFor(seat.platform);
        const seqKey = `${date}|${accountId}`;
        const seq = (accountDayDramaSeq.get(seqKey) || 0) + 1;
        accountDayDramaSeq.set(seqKey, seq);
        const baseDramas = baseDramasByAccount.get(accountId) || baseDramasFor(seat.platform);
        const quotaKind: 'base' | 'makeup' = isX(seat.platform) || seq <= baseDramas ? 'base' : 'makeup';
        assignmentAccountQuotaKind.set(`${date}|${seat.accountKey}|${a.langIndex}|${a.dramaIndex}`, quotaKind);

        const picked = picks.get(accountId) || [];
        if (!picked.length) {
          warnings.push(`${accInfo.label || accountId} 在 ${a.drama.dramaKey} 无可用短片（cpa=${cpa}）`);
          continue;
        }
        if (picked.length < cpa) {
          warnings.push(`${accInfo.label || accountId} 可用素材不足（${picked.length}/${cpa}），已按可用数量分配`);
        }
        for (let k = 0; k < picked.length; k += 1) {
          const content = picked[k];
          const draft: Draft = {
            date,
            dayIdx: a.dayIdx,
            langIndex: a.langIndex,
            lang: a.language,
            platform: seat.platform,
            matrixLabel: seat.matrixLabel,
            accountId,
            accountLabel: String(accInfo.label || seat.accountLabel || accountId),
            deviceId: accInfo.deviceId || seat.deviceId || null,
            dramaKey: a.drama.dramaKey,
            sourceRef: a.drama.sourceRef || content.sourceRef || null,
            content,
            contentIndex: k,
            quotaKind,
            order: a.dramaIndex,
            dramaSeq: a.dramaIndex,
            tz: st.tz,
          };
          let arr = draftsByDate.get(date);
          if (!arr) {
            arr = [];
            draftsByDate.set(date, arr);
          }
          arr.push(draft);
        }
      }
    }
  }

  // 账号日计划（先按日期生成任务时间）
  const accountDaily = new Map<string, Map<string, { date: string; dramas: Set<string>; clips: number; slots: string[] }>>();
  const items: SessionTaskItem[] = [];

  for (const date of [...draftsByDate.keys()].sort()) {
    const drafts = draftsByDate.get(date) || [];
    const byAccount = new Map<string, Draft[]>();
    for (const d of drafts) {
      let arr = byAccount.get(d.accountId);
      if (!arr) {
        arr = [];
        byAccount.set(d.accountId, arr);
      }
      arr.push(d);
    }
    for (const [accountId, list] of byAccount.entries()) {
      list.sort((a, b) => a.langIndex - b.langIndex || a.order - b.order || a.contentIndex - b.contentIndex);
      let ad = accountDaily.get(accountId);
      if (!ad) {
        ad = new Map();
        accountDaily.set(accountId, ad);
      }
      list.forEach((d, i) => {
        const draftTz = d.tz || tz;
        const grid = slotsForDate(date, draftTz);
        const minute = grid[i];
        if (minute === undefined) {
          warnings.push(`${d.accountLabel} ${date} 可用时段不足（${grid.length} 个），第 ${i + 1} 条未能排入`);
          return;
        }
        const pubMs = zonedTimeToUtcMs(date, minute, draftTz);
        const publishAt = new Date(pubMs).toISOString();
        const slotTime = minutesToHHMM(minute);
        const seed = `${d.accountId}|${d.dramaKey}|${d.content.id}|${date}`;
        const title = titleFor(d.lang, d.content.title, seed);
        // 原生排期判定：平台策略启用 + 日期在上限内 + 距离发布有足够提前量（可先上传并设排期）；否则诚实地按 at_time 到点执行
        const hz = policyHorizon(d.platform);
        const minLeadMs = Math.max(1, Number(hz.minLeadMinutes ?? 15) || 15) * 60000;
        const withinHorizon = hz.enabled && !!hz.lastNativeDate && date <= hz.lastNativeDate;
        const nativeSchedule = Boolean(withinHorizon && pubMs >= input.nowMs + Math.max(minLeadMs, nativeLeadMs));
        const uploadAt = nativeSchedule ? new Date(pubMs - nativeLeadMs).toISOString() : publishAt;
        items.push({
          language: d.lang,
          platform: d.platform,
          matrixLabel: d.matrixLabel,
          accountId,
          accountLabel: d.accountLabel,
          deviceId: d.deviceId,
          dramaKey: d.dramaKey,
          sourceRef: d.sourceRef,
          contentId: d.content.id,
          contentTitle: d.content.title,
          contentDescription: d.content.description || '',
          attributionReady: d.content.attributionReady !== false,
          quotaKind: d.quotaKind,
          slotDate: date,
          slotTime,
          publishAt,
          uploadAt,
          title,
          options: {
            language: d.lang,
            dramaKey: d.dramaKey,
            publishAt,
            uploadAt,
            timezone: draftTz,
            scheduleMode: nativeSchedule ? 'native' : 'at_time',
            nativeSchedule,
            requiresOnline: !nativeSchedule,
            platformSupportsNative: hz.enabled,
            quotaKind: d.quotaKind,
            attributionReady: d.content.attributionReady !== false,
            sourceRef: d.sourceRef || d.content.sourceRef || null,
            title,
            description: d.content.description || '',
            visibility: 'public',
            autoPublish: true,
          },
        });
        let dayRow = ad!.get(date);
        if (!dayRow) {
          dayRow = { date, dramas: new Set(), clips: 0, slots: [] };
          ad!.set(date, dayRow);
        }
        dayRow.dramas.add(d.dramaKey);
        dayRow.clips += 1;
        dayRow.slots.push(slotTime);
      });
    }
  }

  // 账号计划汇总
  const accountPlans = [...uniqueAccountIds].sort().map((accountId) => {
    const anySeat = langStates.flatMap((s) => s.boundSeats).find((s) => String(s.accountId) === accountId);
    const platform = String(anySeat?.platform || input.accounts[accountId]?.platform || '');
    const cpa = clipsPerDramaFor(platform);
    const baseDramas = baseDramasFor(platform);
    const extra = grantFor(accountId);
    const ad = accountDaily.get(accountId) || new Map();
    const days = [...ad.values()].sort((a, b) => a.date.localeCompare(b.date)).map((d) => ({
      date: d.date,
      dramas: d.dramas.size,
      clips: d.clips,
      slots: d.slots,
      firstSlot: d.slots[0] || null,
      lastSlot: d.slots[d.slots.length - 1] || null,
    }));
    const totalClips = days.reduce((s, d) => s + d.clips, 0);
    const dailyBaseClips = baseDramas * cpa;
    const demandDays = totalClips > 0 ? Math.ceil(totalClips / dailyBaseClips) : 0;
    const langs = new Set(langStates.filter((st) => st.boundSeats.some((s) => String(s.accountId) === accountId)).map((st) => st.code));
    return {
      accountId,
      accountLabel: String(input.accounts[accountId]?.label || anySeat?.accountLabel || accountId),
      platform,
      clipsPerDrama: cpa,
      shared: langs.size > 1,
      languages: [...langs],
      baseDramas,
      grantedDramas: Math.min(extra, Math.max(0, MAX_DRAMAS_PER_ACCOUNT_DAY - baseDramas)),
      maxDramas: MAX_DRAMAS_PER_ACCOUNT_DAY,
      dailyBaseClips,
      totalClips,
      totalDramas: days.reduce((s, d) => s + d.dramas, 0),
      daysUsed: days.length,
      demandDays,
      days,
      offline: String(input.accounts[accountId]?.status || '') !== 'ONLINE',
      status: String(input.accounts[accountId]?.status || 'UNKNOWN'),
    };
  });

  const languagePlans = langStates.map((st) => {
    const dates = [...new Set(st.assignments.map((a) => a.date))].sort();
    const daily = dates.map((date) => {
      const dayAssignments = st.assignments.filter((a) => a.date === date);
      const boundTasksForDate = items.filter((it) => it.language === st.code && it.slotDate === date).length;
      const hours = [...new Set(items.filter((it) => it.language === st.code && it.slotDate === date).map((it) => it.slotTime))].sort();
      return {
        date,
        dramas: dayAssignments.map((a) => a.drama.dramaKey),
        matrixTasks: dayAssignments.length * st.perDramaMatrix,
        boundTasks: boundTasksForDate,
        slots: hours,
      };
    });
    return {
      code: st.code,
      requestedDramas: st.requested,
      availableDramas: st.available,
      scheduledDramas: st.scheduled,
      shortageDramas: Math.max(0, st.requested - st.available),
      scheduledShortfall: Math.max(0, st.requested - st.scheduled),
      perDramaMatrix: st.perDramaMatrix,
      perDramaBound: st.perDramaBound,
      matrixTasksRequested: st.requested * st.perDramaMatrix,
      matrixTasksScheduled: st.scheduled * st.perDramaMatrix,
      boundTasksScheduled: items.filter((it) => it.language === st.code).length,
      daysUsed: dates.length,
      daily,
    };
  });

  const days = lastUsedDayIdx >= 0 ? lastUsedDayIdx + 1 : 0;
  const requestedDramas = langStates.reduce((s, st) => s + st.requested, 0);
  const scheduledDramas = langStates.reduce((s, st) => s + st.scheduled, 0);
  const driversAccounts = accountPlans.filter((a) => a.demandDays === days && days > 0).map((a) => ({
    accountId: a.accountId,
    accountLabel: a.accountLabel,
    platform: a.platform,
    totalClips: a.totalClips,
    dailyBaseClips: a.dailyBaseClips,
    demandDays: a.demandDays,
  }));
  const driversLanguages = languagePlans.filter((l) => l.daysUsed === days && days > 0 && l.daysUsed > 0).map((l) => l.code);

  // Phase 2：排期能力汇总（原生 / 需在线 / 超限截断剩余）
  const platformSet = new Set<string>();
  for (const st of langStates) for (const s of st.boundSeats) platformSet.add(String(s.platform || '').toLowerCase());
  const horizonByPlatform: Record<string, any> = {};
  for (const p of platformSet) {
    const hz = policyHorizon(p);
    horizonByPlatform[p] = {
      platform: p,
      supportsNativeSchedule: hz.enabled,
      maxHorizonDays: hz.maxHorizonDays,
      safetyMarginDays: hz.safetyMarginDays,
      minLeadMinutes: hz.minLeadMinutes,
      effectiveHorizonDays: hz.effectiveHorizonDays,
      lastNativeDate: hz.lastNativeDate,
    };
  }
  const nativePlatforms = Object.keys(horizonByPlatform).filter((p) => horizonByPlatform[p].supportsNativeSchedule);
  const atTimePlatforms = Object.keys(horizonByPlatform).filter((p) => !horizonByPlatform[p].supportsNativeSchedule);
  const nativeTasks = items.filter((i) => Boolean(i.options?.nativeSchedule)).length;
  const truncated = languagePlans
    .filter((lp) => lp.requestedDramas > lp.scheduledDramas)
    .map((lp) => {
      const remainingDramas = lp.requestedDramas - lp.scheduledDramas;
      const horizonTruncatedDramas = Math.max(0, remainingDramas - lp.shortageDramas);
      const avgBoundPerDrama = lp.scheduledDramas > 0 ? Math.round(lp.boundTasksScheduled / lp.scheduledDramas) : Number(lp.perDramaBound || 0);
      return {
        language: lp.code,
        requestedDramas: lp.requestedDramas,
        scheduledDramas: lp.scheduledDramas,
        remainingDramas,
        horizonTruncatedDramas,
        remainingBoundTasks: avgBoundPerDrama * remainingDramas,
      };
    });
  const platformNames: Record<string, string> = { youtube: 'YouTube', tiktok: 'TikTok', instagram: 'Instagram', facebook: 'Facebook', x: 'X' };
  for (const p of nativePlatforms) {
    const h = horizonByPlatform[p];
    if (h.effectiveHorizonDays !== null) {
      warnings.push(
        `${platformNames[p] || p} 原生排期：最晚可排到 ${h.lastNativeDate}（上限 ${h.maxHorizonDays} 天 − 安全余量 ${h.safetyMarginDays} 天，至少提前 ${h.minLeadMinutes} 分钟）；排期任务会先上传并设置平台排期，关机也到点发布`
      );
    }
  }
  if (atTimePlatforms.length) {
    warnings.push(
      `非原生平台（${atTimePlatforms.map((p) => platformNames[p] || p).join('、')}）按 at_time 到点执行：需要电脑与 Agent 在线，未验证预约能力前不伪造原生排期`
    );
  }
  const nativeCapablePlatforms = new Set(nativePlatforms);
  const nearTermAtTime = items.filter((i) => nativeCapablePlatforms.has(String(i.platform || '').toLowerCase()) && !i.options?.nativeSchedule).length;
  if (nearTermAtTime > 0) {
    warnings.push(`临近时段（不足 ${Math.round(nativeLeadMs / 60000)} 分钟）的 ${nearTermAtTime} 条任务改为 at_time 到点执行，需要电脑在线`);
  }
  const horizonTruncatedTotal = truncated.reduce((s, t) => s + t.horizonTruncatedDramas, 0);
  if (horizonTruncatedTotal > 0) {
    const parts = truncated.filter((t) => t.horizonTruncatedDramas > 0).map((t) => `${t.language} 截断 ${t.horizonTruncatedDramas} 部 / 剩余约 ${t.remainingBoundTasks} 条`);
    warnings.push(`超出原生排期上限已截断：${parts.join('、')}，剩余任务留待下一轮续排`);
  }
  const allocationStats = allocMeta.map((m) => ({
    language: m.language,
    dramaKey: m.dramaKey,
    ...allocationStatsOf(m.state),
  }));
  for (const a of allocationStats) {
    if (a.pairReuseCount > 0) {
      warnings.push(
        `${a.language} ${a.dramaKey} 素材组合不足（${a.clipCount} 条素材，配对重复 ${a.pairReuseCount} 次），已允许配对复用并保持使用次数均衡`
      );
    }
    if (a.clipCount === 0 || !a.allCovered) {
      if (a.clipCount > 0) warnings.push(`${a.language} ${a.dramaKey} 计划内未覆盖全部素材（${a.coveredCount}/${a.clipCount}）`);
    }
  }
  const softHits = allocationStats.reduce((s, a) => s + (Number(a.recentSuccessSoftHits) || 0), 0);
  if (softHits > 0) warnings.push(`近期已成功素材软偏好命中 ${softHits} 次（仅作平局裁决，未缩小素材池）`);

  const scheduleInfo = {
    timezone: tz,
    timezoneByLanguage: Object.fromEntries(langStates.map((st) => [st.code, st.tz])),
    today: input.today,
    startDate: input.startDate,
    planMode,
    planDays: planMode ? planDays : null,
    dramasPerDay: planMode ? dramasPerDay : null,
    nativePlatforms,
    atTimePlatforms,
    horizonByPlatform,
    nativeLeadMinutes: Math.round(nativeLeadMs / 60000),
    nativeTasks,
    atTimeTasks: items.length - nativeTasks,
    nearTermAtTime,
    truncated,
    remaining: {
      dramas: truncated.reduce((s, t) => s + t.remainingDramas, 0),
      horizonTruncatedDramas: horizonTruncatedTotal,
      boundTasks: truncated.reduce((s, t) => s + t.remainingBoundTasks, 0),
    },
  };

  return {
    days,
    emptyFirstDay: days > 0 && lastUsedDayIdx >= 0 && allAssignments.every((a) => a.dayIdx >= 1),
    items,
    languagePlans,
    accountPlans,
    totals: {
      days,
      requestedDramas,
      scheduledDramas,
      matrixTasksRequested: langStates.reduce((s, st) => s + st.requested * st.perDramaMatrix, 0),
      matrixTasksScheduled: langStates.reduce((s, st) => s + st.scheduled * st.perDramaMatrix, 0),
      boundTasks: items.length,
      baseItems: items.filter((i) => i.quotaKind === 'base').length,
      makeupItems: items.filter((i) => i.quotaKind === 'makeup').length,
    },
    bottleneck: { days, accounts: driversAccounts, languages: driversLanguages },
    allocationStats,
    scheduleInfo,
    warnings,
    ruleSummary: {
      clipsPerDrama: { normalAndFacebook: 2, sharedX: 1 },
      dailyDramasPerAccount: { normalBase: 2, makeupChoices: [0, 1, 2], normalMax: 4, xBase: 4, xMax: 4 },
      clipsPerAccountDay: { normal: [2, 4, 6, 8], x: [1, 2, 3, 4] },
      minGapMinutes: MIN_GAP_MINUTES,
      window: '09:00-23:30',
      slotGrid: SLOT_MINUTES.map(minutesToHHMM),
      languageDailyDramas: { base: LANGUAGE_BASE_DRAMAS, max: LANGUAGE_MAX_DRAMAS },
      makeupNotAutomatic: true,
    },
  };
}

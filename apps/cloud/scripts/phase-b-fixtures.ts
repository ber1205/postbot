/**
 * Phase B 夹具单测（Gate B ①②③④⑤ 的纯函数/夹具级验证）。
 * 运行：esbuild 打包后用 node 执行（见 scripts/run-phase-b-fixtures 或手动命令）。
 */
import { allocateDramaContents, scheduleSessionV16 } from '../src/session-scheduler';
import { evaluateLanguageGates, findPreviewConflicts, normalizeSessionRequest } from '../src/sessions-engine';
import { buildMakeupInfo, buildTopupOptions, computeBacklog } from '../src/quota-ledger';

let passed = 0;
let failed = 0;
const failures: string[] = [];
function check(name: string, cond: any, detail?: any) {
  if (cond) {
    passed += 1;
    console.log(`  PASS ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  FAIL ${name}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ''}`);
  }
}
function section(title: string) {
  console.log(`\n== ${title} ==`);
}

const mkContents = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `c${i + 1}`, title: `ep${i + 1}` }));
const thSeats = () => [
  { accountId: 'acc_tt1', clipsPerDrama: 2 },
  { accountId: 'acc_tt2', clipsPerDrama: 2 },
  { accountId: 'acc_tt3', clipsPerDrama: 2 },
  { accountId: 'acc_fb', clipsPerDrama: 2 },
  { accountId: 'acc_ig', clipsPerDrama: 2 },
  { accountId: 'acc_yt', clipsPerDrama: 2 },
  { accountId: 'acc_x', clipsPerDrama: 1 },
];

function pairsFromPicks(picks: Map<string, any[]>) {
  const pairs: string[] = [];
  for (const [accountId, arr] of picks.entries()) {
    if ((arr || []).length >= 2) {
      const ids = arr.slice(0, 2).map((c) => String(c.id)).sort();
      pairs.push(`${ids[0]}+${ids[1]}`);
    }
  }
  return pairs;
}

/* ---------- Gate B ①：6 条素材全量分配无截断、覆盖 6/6、极差 ≤1、6 双条账号配对唯一 ---------- */
section('Gate B① 均衡分配器（6 条素材 / 6 双条 + X）');
{
  const contents = mkContents(6);
  const seats = thSeats();
  const one = allocateDramaContents(contents, seats, { seed: 'th|drama|2026-12-28' });
  const st = one.stats;
  check('分配条数 = 13', st.totalAssignments === 13, st.totalAssignments);
  check('素材池全量 6 条（无截断）', st.clipCount === 6 && st.usage.length === 6, st.usage);
  check('覆盖 6/6', st.coveredCount === 6 && st.allCovered === true, st.usageCounts);
  check('极差 ≤1', st.spread <= 1, { spread: st.spread, counts: st.usageCounts });
  check('6 双条账号 6 种唯一配对', st.uniquePairs === 6 && st.pairReuseCount === 0, { unique: st.uniquePairs, reuse: st.pairReuseCount });
  const pairs = pairsFromPicks(one.picks);
  check('实际配对互不重复', pairs.length === 6 && new Set(pairs).size === 6, pairs);
  let withinDup = false;
  for (const [, arr] of one.picks.entries()) {
    const ids = arr.map((c) => c.id);
    if (new Set(ids).size !== ids.length) withinDup = true;
  }
  check('同账号内不重复', !withinDup);
  check('每个双条账号 2 条、X 1 条', one.picks.get('acc_fb')!.length === 2 && one.picks.get('acc_x')!.length === 1);
}

section('Gate B① 均衡分配器（5 条泰语 READY / 4 条 / 2 条边界）');
{
  const r5 = allocateDramaContents(mkContents(5), thSeats(), { seed: 'th|drama|2026-12-28' });
  const sorted5 = r5.stats.usageCounts.slice().sort((a: number, b: number) => b - a);
  check('5 条素材：13 次 = 3/3/3/2/2', r5.stats.clipCount === 5 && JSON.stringify(sorted5) === JSON.stringify([3, 3, 3, 2, 2]), sorted5);
  check('5 条素材：覆盖 5/5、极差 1、6 唯一配对', r5.stats.coveredCount === 5 && r5.stats.spread === 1 && r5.stats.uniquePairs === 6, r5.stats);

  const r4 = allocateDramaContents(mkContents(4), thSeats(), { seed: 'th|drama|2026-12-28' });
  const sorted4 = r4.stats.usageCounts.slice().sort((a: number, b: number) => b - a);
  check('4 条素材：13 次 = 4/3/3/3', r4.stats.clipCount === 4 && JSON.stringify(sorted4) === JSON.stringify([4, 3, 3, 3]), sorted4);
  check('4 条素材：6 唯一配对（C(4,2)=6）', r4.stats.uniquePairs === 6 && r4.stats.pairReuseCount === 0, r4.stats);

  const r2 = allocateDramaContents(mkContents(2), thSeats(), { seed: 'th|drama|2026-12-28' });
  check('2 条素材：配对复用被记录且不崩溃', r2.stats.uniquePairs === 1 && r2.stats.pairReuseCount === 5, r2.stats);
  check('2 条素材：覆盖 2/2、极差 1', r2.stats.coveredCount === 2 && r2.stats.spread === 1, r2.stats.usageCounts);
  check('跨种子确定性一致', JSON.stringify(allocateDramaContents(mkContents(6), thSeats(), { seed: 'fixed' }).stats.usageCounts) === JSON.stringify(allocateDramaContents(mkContents(6), thSeats(), { seed: 'fixed' }).stats.usageCounts));
}

/* ---------- Gate B ②：调度器 1 天 × 1 部 泰语 ---------- */
function thSchedulerInput(contents = mkContents(5), overrides: any = {}) {
  const accounts: Record<string, any> = {};
  for (const s of thSeats()) accounts[s.accountId] = { label: s.accountId, platform: s.accountId === 'acc_x' ? 'x' : 'tiktok', status: 'ONLINE' };
  return {
    timezone: 'Asia/Bangkok',
    today: '2026-12-28',
    startDate: '2026-12-28',
    nowMs: Date.parse('2026-12-28T00:30:00Z'), // 曼谷 07:30，所有 09:00-23:00 时段可用
    leadMinutes: 10,
    makeupChoice: 0,
    planMode: true,
    planDays: 1,
    dramasPerDay: 1,
    languages: [
      {
        code: 'th',
        requestedDramas: 1,
        timezone: 'Asia/Bangkok',
        seats: thSeats().map((s) => ({
          seatId: `seat_${s.accountId}`,
          platform: s.accountId === 'acc_x' ? 'x' : s.accountId === 'acc_fb' ? 'facebook' : s.accountId === 'acc_ig' ? 'instagram' : s.accountId === 'acc_yt' ? 'youtube' : 'tiktok',
          matrixLabel: s.accountId,
          accountKey: s.accountId,
          clipsPerDrama: s.clipsPerDrama,
          bound: true,
          accountId: s.accountId,
          accountLabel: s.accountId,
        })),
        dramas: [{ dramaKey: 'drama_th_kiss', sourceRef: 'src1', contents }],
      },
    ],
    accounts,
    grants: {},
    recentSuccess: new Set<string>(),
    platforms: [],
    platformPolicies: {},
    ...overrides,
  };
}
function bangkokHHMM(iso: string): string {
  const d = new Date(iso);
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d);
  let h = '';
  let m = '';
  for (const p of parts) {
    if (p.type === 'hour') h = p.value;
    if (p.type === 'minute') m = p.value;
  }
  return `${h}:${m}`;
}
section('Gate B② 调度器：1 天 × 1 部 泰语（5 条 READY）');
{
  const result: any = scheduleSessionV16(thSchedulerInput() as any);
  check('任务总数 = 13', result.items.length === 13, result.items.length);
  const dualCounts: Record<string, number> = {};
  for (const it of result.items) dualCounts[it.accountId] = (dualCounts[it.accountId] || 0) + 1;
  check('普通 6 账号各 2 条、X 1 条', Object.values(dualCounts).filter((n) => n === 2).length === 6 && dualCounts['acc_x'] === 1, dualCounts);
  const alloc = result.allocationStats[0];
  const sorted = alloc.usageCounts.slice().sort((a: number, b: number) => b - a);
  check('素材使用次数 3/3/3/2/2（极差 1）', alloc.clipCount === 5 && JSON.stringify(sorted) === JSON.stringify([3, 3, 3, 2, 2]) && alloc.spread === 1, sorted);
  check('覆盖 5/5', alloc.coveredCount === 5 && alloc.allCovered === true, alloc.usage);
  const pairMap = new Map<string, string>();
  for (const it of result.items) {
    const cur = pairMap.get(it.accountId) || '';
    pairMap.set(it.accountId, cur ? `${cur}+${it.contentId}` : it.contentId);
  }
  const pairKeys = [...pairMap.entries()].filter(([, v]) => v.includes('+')).map(([, v]) => v.split('+').sort().join('+'));
  check('6 个双条账号 6 种唯一配对', pairKeys.length === 6 && new Set(pairKeys).size === 6, pairKeys);
  check('自动曼谷时区写入每个任务', result.items.every((it: any) => it.options.timezone === 'Asia/Bangkok' && result.scheduleInfo.timezone === 'Asia/Bangkok'));
  check('publishAt 与本地时段一致（Asia/Bangkok）', result.items.every((it: any) => bangkokHHMM(it.publishAt) === it.slotTime), result.items.slice(0, 3).map((it: any) => [it.slotTime, bangkokHHMM(it.publishAt)]));
  check('语言计划无缺口', result.languagePlans[0].scheduledDramas === 1 && result.languagePlans[0].shortageDramas === 0 && result.languagePlans[0].scheduledShortfall === 0, result.languagePlans[0]);

  const six: any = scheduleSessionV16(thSchedulerInput(mkContents(6)) as any);
  const alloc6 = six.allocationStats[0];
  const sorted6 = alloc6.usageCounts.slice().sort((a: number, b: number) => b - a);
  check('Gate B①：6 条素材经调度器全量覆盖 6/6、极差 1、13 条', six.items.length === 13 && alloc6.clipCount === 6 && alloc6.coveredCount === 6 && alloc6.spread === 1 && JSON.stringify(sorted6) === JSON.stringify([3, 2, 2, 2, 2, 2]), { sorted6, n: six.items.length });
}

section('Gate B③ 调度器：可用剧不足时不静默少排');
{
  const r2d: any = scheduleSessionV16(thSchedulerInput(mkContents(5), { planDays: 2, dramasPerDay: 1, languages: [{ ...thSchedulerInput().languages[0], requestedDramas: 2 }] }) as any);
  check('2 天 × 1 部但仅 1 部可用：请求 2 实排 1', r2d.totals.requestedDramas === 2 && r2d.totals.scheduledDramas === 1 && r2d.languagePlans[0].shortageDramas === 1, r2d.languagePlans[0]);
}

/* ---------- 请求归一化 + 门禁 blockers ---------- */
section('FIX-06/09/11 请求归一化');
{
  const norm = normalizeSessionRequest({ languages: ['th'], planDays: 1, dramasPerDay: 1, timezone: 'America/New_York', clipsPerDrama: 5 }, new Date('2026-12-27T20:00:00Z'));
  const req = norm.request;
  check('泰语自动时区 Asia/Bangkok（忽略客户端 timezone）', req.timezone === 'Asia/Bangkok' && req.timezonesByLanguage.th === 'Asia/Bangkok', req.timezonesByLanguage);
  check('planDays / dramasPerDay 归一化', req.planMode === true && req.planDays === 1 && req.dramasPerDay === 1 && req.languages[0].code === 'th' && req.languages[0].dramas === 1, req);
  check('不再输出 clipsPerDrama', req.clipsPerDrama === undefined);
  check('旧 clipsPerDrama 产生提示', norm.warnings.some((w) => w.includes('每剧素材数')));
  check('忽略客户端 timezone 有提示', norm.warnings.some((w) => w.includes('timezone')));
  check('运营日 today 仍为 Asia/Shanghai 日期标签', req.today === '2026-12-28', req.today);

  const legacy = normalizeSessionRequest({ languages: [{ language: 'th', dramas: 3 }] }, new Date('2026-12-27T20:00:00Z'));
  check('旧格式 3 部 → 2 天 × 2 部（归一化并提示）', legacy.request.planDays === 2 && legacy.request.dramasPerDay === 2 && legacy.request.languages[0].dramas === 4, legacy.request);
  check('旧格式转换有提示', legacy.warnings.some((w) => w.includes('归一化')));
}

function ctxFor(seats: any[], dramas: any[] = [{ dramaKey: 'd1', contents: mkContents(5) }]) {
  return {
    seatsByLang: { th: seats },
    dramasByLang: { th: dramas },
    accountsMap: new Map(),
    seatRows: seats,
  };
}
function baseSeat(overrides: any = {}) {
  return {
    seatId: 's1',
    platform: 'tiktok',
    matrixLabel: 'tiktok1',
    accountKey: 'tt:1',
    clipsPerDrama: 2,
    state: 'ACTIVE',
    accountId: 'acc_1',
    accountLabel: '账号1',
    languages: ['th'],
    targetType: '',
    targetId: '',
    bound: true,
    exclusionReason: null,
    ...overrides,
  };
}
section('Gate B④ 预演门禁 blockers');
{
  const req2d = normalizeSessionRequest({ languages: ['th'], planDays: 2, dramasPerDay: 1 }, new Date('2026-12-27T20:00:00Z')).request;
  const g1 = evaluateLanguageGates(req2d, ctxFor([baseSeat()], [{ dramaKey: 'd1', contents: mkContents(5) }]));
  const b1 = g1.blockers.find((b) => b.code === 'E_INSUFFICIENT_DRAMAS');
  check('2 天×1 部仅 1 部可用 → E_INSUFFICIENT_DRAMAS + 最大值建议', !!b1 && b1.details?.required === 2 && b1.details?.available === 1 && b1.details?.maxPlanDays === 1 && String(b1.message).includes('1 天 × 每天 1 部'), b1);

  const req1d2 = normalizeSessionRequest({ languages: ['th'], planDays: 1, dramasPerDay: 2 }, new Date('2026-12-27T20:00:00Z')).request;
  const g2 = evaluateLanguageGates(req1d2, ctxFor([baseSeat()], [{ dramaKey: 'd1', contents: mkContents(5) }]));
  const b2 = g2.blockers.find((b) => b.code === 'E_INSUFFICIENT_DRAMAS');
  check('1 天×2 部仅 1 部可用 → E_INSUFFICIENT_DRAMAS + 最多 1 天×1 部建议', !!b2 && b2.details?.required === 2 && b2.details?.available === 1 && b2.details?.maxDramasPerDay === 1 && String(b2.message).includes('1 天 × 每天 1 部'), b2);

  const reqOk = normalizeSessionRequest({ languages: ['th'], planDays: 1, dramasPerDay: 1 }, new Date('2026-12-27T20:00:00Z')).request;
  const gNone = evaluateLanguageGates(reqOk, ctxFor([baseSeat()], [{ dramaKey: 'd1', contents: mkContents(5) }]));
  check('素材不足/缺语种/矩阵非 ACTIVE/FB 非法/冲突之外：正常场景无 blocker', gNone.blockers.length === 0, gNone.blockers);

  const gMat = evaluateLanguageGates(reqOk, ctxFor([baseSeat()], []));
  check('素材不足（0 部）→ E_NO_MATERIALS', gMat.blockers.some((b) => b.code === 'E_NO_MATERIALS'), gMat.blockers);

  const gSeat = evaluateLanguageGates(reqOk, ctxFor([baseSeat({ state: 'PENDING_REVIEW', bound: false, exclusionReason: 'SEAT_NOT_ACTIVE' }), baseSeat({ seatId: 's2', accountId: 'acc_2' })]));
  check('矩阵非 ACTIVE → E_SEAT_NOT_ACTIVE', gSeat.blockers.some((b) => b.code === 'E_SEAT_NOT_ACTIVE'), gSeat.blockers);

  const gLang = evaluateLanguageGates(reqOk, ctxFor([baseSeat({ languages: ['ja'], bound: false, exclusionReason: 'MISSING_LANGUAGE' })], [{ dramaKey: 'd1', contents: mkContents(5) }]));
  check('缺语种 → E_MISSING_LANGUAGE', gLang.blockers.some((b) => b.code === 'E_MISSING_LANGUAGE'), gLang.blockers);

  const gFb = evaluateLanguageGates(reqOk, ctxFor([baseSeat({ platform: 'facebook', targetType: 'page', targetId: 'me', bound: false, exclusionReason: 'FB_INVALID_TARGET' })]));
  check('FB 目标非法 → E_FB_INVALID_TARGET', gFb.blockers.some((b) => b.code === 'E_FB_INVALID_TARGET'), gFb.blockers);

  const gNoBound = evaluateLanguageGates(reqOk, ctxFor([baseSeat({ bound: false, exclusionReason: 'ACCOUNT_OFFLINE' })], [{ dramaKey: 'd1', contents: mkContents(5) }]));
  check('全部席位不可用 → E_NO_BOUND_ACCOUNT + 离线仅 warning', gNoBound.blockers.some((b) => b.code === 'E_NO_BOUND_ACCOUNT') && gNoBound.warnings.some((w) => w.includes('非 ONLINE')), gNoBound);
}
section('Gate B④ 时段冲突预检');
{
  const fakeEnv = {
    DB: {
      prepare(sql: string) {
        const rows = sql.includes('schedule_slots')
          ? [{ id: 'slot_1', session_id: 'ses_old', account_id: 'acc_1', slot_date: '2026-12-28', slot_index: 0, status: 'SCHEDULED', publish_at: '2026-12-28T02:00:00.000Z', content_id: 'c1' }]
          : [];
        return {
          bind() {
            return this;
          },
          async all() {
            return { results: rows };
          },
        };
      },
    },
  };
  const items = [
    { accountId: 'acc_1', accountLabel: '账号1', platform: 'tiktok', slotDate: '2026-12-28', publishAt: '2026-12-28T02:00:00.000Z', contentId: 'c9' },
    { accountId: 'acc_2', accountLabel: '账号2', platform: 'tiktok', slotDate: '2026-12-28', publishAt: '2026-12-28T02:00:00.000Z', contentId: 'c8' },
  ];
  const conflicts = await findPreviewConflicts(fakeEnv as any, 'owner1', items);
  check('同账号同日期 slotIndex 0 冲突被检出', conflicts.length === 1 && conflicts[0].accountId === 'acc_1' && conflicts[0].existingSessionId === 'ses_old' && conflicts[0].slotIndex === 0, conflicts);
}

/* ---------- Gate B ⑤ 账本夹具 ---------- */
section('Gate B⑤ 账本：未物化不计欠账、每部条数 = 部数 × cpa、选项等价禁用');
{
  const accountsRows = [
    { id: 'acc_tt', label: 'TT1', platform: 'tiktok' },
    { id: 'acc_x', label: 'X1', platform: 'x' },
  ];
  const backlogRows = [
    // acc_tt: 历史 1 天 1 部（2 条）→ 欠账 1 部 2 条
    { account_id: 'acc_tt', slot_date: '2026-12-25', drama_key: 'd1', content_id: 'c1' },
    { account_id: 'acc_tt', slot_date: '2026-12-25', drama_key: 'd1', content_id: 'c2' },
    // acc_x: 历史 1 天 1 部（1 条）→ 欠账 1 部 1 条
    { account_id: 'acc_x', slot_date: '2026-12-25', drama_key: 'dx', content_id: 'cx' },
  ];
  let planItemsSql = '';
  let accountsSql = '';
  const fakeEnv = {
    DB: {
      prepare(sql: string) {
        if (sql.includes('FROM plan_items')) planItemsSql = sql;
        if (sql.includes('FROM accounts')) accountsSql = sql;
        return {
          bind() {
            return this;
          },
          async all() {
            if (sql.includes('FROM plan_items')) return { results: backlogRows };
            if (sql.includes('FROM accounts')) return { results: accountsRows };
            return { results: [] };
          },
        };
      },
    },
  };
  const backlog = await computeBacklog(fakeEnv as any, 'owner1', '2026-12-28');
  check('未物化不计欠账：查询使用 INNER JOIN jobs 且排除 SUCCESS/CANCELLED', planItemsSql.includes('INNER JOIN jobs') && !planItemsSql.includes('LEFT JOIN jobs') && planItemsSql.includes("NOT IN ('SUCCESS','CANCELLED')") && !planItemsSql.includes('IS NULL'), planItemsSql);
  const tt = backlog.get('acc_tt');
  const x = backlog.get('acc_x');
  check('普通账号：1 部 → 2 条（部数×cpa=1×2）', tt?.backlogDramas === 1 && tt?.backlogClips === 2 && tt?.clipsPerDrama === 2, tt);
  check('X 账号：1 部 → 1 条（部数×cpa=1×1）', x?.backlogDramas === 1 && x?.backlogClips === 1 && x?.clipsPerDrama === 1, x);

  const makeup1 = buildMakeupInfo(backlog as any);
  const opt1 = makeup1.options.find((o: any) => o.choice === 1);
  const opt2 = makeup1.options.find((o: any) => o.choice === 2);
  check('补发选项 1：普通 +1 部 2 条（X 不补发）', opt1.extraDramas === 1 && opt1.extraClips === 2 && opt1.remainingClips === 1, opt1);
  check('选项 1/2 等价时自动禁用 2', opt2.disabled === true && String(opt2.disabledReason || '').includes('选项 1') && opt1.disabled === false, opt2);

  const backlog2 = new Map(backlog as any);
  backlog2.set('acc_tt2', {
    accountId: 'acc_tt2',
    accountLabel: 'TT2',
    platform: 'tiktok',
    clipsPerDrama: 2,
    baseDramas: 2,
    maxDramas: 4,
    backlogDramas: 2,
    backlogClips: 4,
    byDate: [],
  });
  const makeup2 = buildMakeupInfo(backlog2 as any);
  const opt2b = makeup2.options.find((o: any) => o.choice === 2);
  check('有账号可补 2 部时选项 2 不被禁用', opt2b.disabled === false && opt2b.extraDramas === 3, opt2b);
}

section('Gate B⑤ 今日额度：今天 2 部基准 + 加 1/2 部');
{
  const mkAcc = (id: string, platform: string) => ({
    accountId: id,
    accountLabel: id,
    platform,
    cpa: platform === 'x' ? 1 : 2,
    maxDramas: 4,
    occupiedDramas: 2,
    occupiedClips: platform === 'x' ? 2 : 4,
    remainingDramas: 2,
    freeMinutes: platform === 'x' ? [600, 720, 840, 960, 1080, 1200] : [600, 720, 840, 960],
    capacityRemainingDramas: 2,
  });
  const scope: any = {
    date: '2026-12-28',
    language: 'th',
    tz: 'Asia/Bangkok',
    accounts: [mkAcc('tt1', 'tiktok'), mkAcc('tt2', 'tiktok'), mkAcc('tt3', 'tiktok'), mkAcc('fb', 'facebook'), mkAcc('ig', 'instagram'), mkAcc('yt', 'youtube'), mkAcc('x', 'x')],
    todayItems: Array.from({ length: 26 }, (_, i) => ({ i })),
    todayDramaKeys: new Set(['d1', 'd2']),
    stock: { dramaCount: 3, clipCount: 15, dramas: [{ dramaKey: 'd3', clips: 5 }, { dramaKey: 'd4', clips: 5 }, { dramaKey: 'd5', clips: 5 }] },
  };
  const opts = buildTopupOptions(scope);
  const o1 = opts.find((o) => o.extraDramas === 1);
  const o2 = opts.find((o) => o.extraDramas === 2);
  check('基准 26 任务；加 1 部可用且 +13 任务（6×2 + X×1）→ 合计 39', o1.available === true && o1.totalExtraTasks === 13 && o1.totalExtraClips === 13 && o1.afterTotals.tasks === 39 && o1.afterTotals.occupiedClips === 39, o1);
  check('加 2 部可用且 +26 任务 → 合计 52', o2.available === true && o2.totalExtraTasks === 26 && o2.afterTotals.tasks === 52 && o2.afterTotals.occupiedClips === 52, o2);
  check('普通每账号 +2 条、X +1 条（加 1 部）', o1.perAccount.filter((a: any) => a.cpa === 2).every((a: any) => a.extraClips === 2) && o1.perAccount.find((a: any) => a.platform === 'x').extraClips === 1, o1.perAccount);

  const scopeCap: any = JSON.parse(JSON.stringify(scope));
  scopeCap.accounts[0].remainingDramas = 0;
  scopeCap.accounts[0].capacityRemainingDramas = 0;
  const oCap = buildTopupOptions(scopeCap).find((o) => o.extraDramas === 1);
  check('账号容量不足 → 加 1 部不可用且有 E_CAPACITY', oCap.available === false && oCap.blockers.some((b: any) => b.code === 'E_CAPACITY'), oCap.blockers);

  const scopeStock: any = JSON.parse(JSON.stringify(scope));
  scopeStock.stock.dramaCount = 1;
  const oStock = buildTopupOptions(scopeStock).find((o) => o.extraDramas === 2);
  check('存量不足 → 加 2 部不可用且有 E_INSUFFICIENT_STOCK', oStock.available === false && oStock.blockers.some((b: any) => b.code === 'E_INSUFFICIENT_STOCK'), oStock.blockers);

  const scopeNoBase: any = JSON.parse(JSON.stringify(scope));
  scopeNoBase.todayItems = [];
  const oNoBase = buildTopupOptions(scopeNoBase).find((o) => o.extraDramas === 1);
  check('今天无基准计划 → 加发不可用 E_NO_BASELINE_TODAY', oNoBase.available === false && oNoBase.blockers.some((b: any) => b.code === 'E_NO_BASELINE_TODAY'), oNoBase.blockers);
}

console.log(`\n==== Phase B fixtures: ${passed} passed, ${failed} failed ====`);
if (failed) {
  console.log('FAILED:', failures.join(', '));
  process.exit(1);
}

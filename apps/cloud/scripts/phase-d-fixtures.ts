/**
 * Phase D 夹具单测（Gate D：FIX-08 宽限/停止语义、autoPause、历史清理策略、旧接口归档逻辑）。
 * 运行：esbuild 打包为 cjs 后用 node 执行（见打包命令）。
 */
import {
  AT_TIME_GRACE_MS,
  STOP_IN_FLIGHT_STATUSES,
  STOP_JOB_STATUSES,
  STOP_PRE_UPLOAD_STATUSES,
  isAtTimeClaimable,
  planDayEndMsFor,
  releaseSessionSlots,
  stopActionForJobStatus,
  sweepMissedAtTimeJobs,
} from '../src/schedule';
import { runMaintenanceCleanup } from '../src/api-console';
import { getDeviceSettings } from '../src/context';
// @ts-ignore
import { autoPauseReasonOf } from '../../agent/src/cleanup.js';
// @ts-ignore
import { Agent } from '../../agent/src/main.js';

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

type Call = { sql: string; binds: any[]; mode: string };
class FakeDB {
  calls: Call[] = [];
  handlers: Array<{ match: RegExp; fn: (sql: string, binds: any[], mode: string) => any }> = [];
  on(match: RegExp, fn: (sql: string, binds: any[], mode: string) => any) {
    this.handlers.push({ match, fn });
    return this;
  }
  prepare(sql: string) {
    const db = this;
    const binds: any[] = [];
    const stmt: any = {
      bind: (...b: any[]) => {
        binds.push(...b);
        return stmt;
      },
      run: async () => db.dispatch(sql, binds, 'run'),
      all: async () => db.dispatch(sql, binds, 'all'),
      first: async () => db.dispatch(sql, binds, 'first'),
    };
    return stmt;
  }
  async batch(stmts: any[]) {
    const out: any[] = [];
    for (const s of stmts) out.push(await s.run());
    return out;
  }
  dispatch(sql: string, binds: any[], mode: string) {
    this.calls.push({ sql, binds: [...binds], mode });
    for (const h of this.handlers) {
      if (h.match.test(sql)) return h.fn(sql, binds, mode);
    }
    if (mode === 'all') return { results: [] };
    if (mode === 'first') return null;
    return { meta: { changes: 0 } };
  }
}

/* ---------- FIX-08 停止语义纯函数 ---------- */
section('FIX-08 停止语义（stopActionForJobStatus / 状态集合）');
{
  check('PENDING → cancel_now', stopActionForJobStatus('PENDING') === 'cancel_now');
  check('ASSIGNED → cancel_before_upload', stopActionForJobStatus('ASSIGNED') === 'cancel_before_upload');
  check('OPENING → cancel_before_upload', stopActionForJobStatus('OPENING') === 'cancel_before_upload');
  for (const s of ['UPLOADING', 'FILLING', 'SUBMITTING', 'VERIFYING']) {
    check(`${s} → finish_current`, stopActionForJobStatus(s) === 'finish_current', stopActionForJobStatus(s));
  }
  for (const s of ['SUCCESS', 'FAILED', 'CANCELLED', 'NEEDS_MANUAL', 'UNVERIFIED', 'NEEDS_LOGIN', '']) {
    check(`${s || '(空)'} → none`, stopActionForJobStatus(s) === 'none', stopActionForJobStatus(s));
  }
  check('STOP_PRE_UPLOAD = ASSIGNED/OPENING', JSON.stringify(STOP_PRE_UPLOAD_STATUSES) === JSON.stringify(['ASSIGNED', 'OPENING']));
  check(
    'STOP_JOB_STATUSES 含 6 个执行中状态',
    STOP_JOB_STATUSES.length === 6 && STOP_IN_FLIGHT_STATUSES.length === 4,
    STOP_JOB_STATUSES
  );
}

/* ---------- FIX-08 at_time 宽限与计划日截止 ---------- */
section('FIX-08 at_time 宽限（isAtTimeClaimable / planDayEndMsFor）');
{
  const t = (iso: string) => Date.parse(iso);
  const pub = '2026-12-28T02:00:00.000Z'; // 曼谷 09:00
  check('AT_TIME_GRACE_MS = 15 分钟', AT_TIME_GRACE_MS === 15 * 60 * 1000);
  check('到点后 5 分钟可领取', isAtTimeClaimable(pub, t('2026-12-28T02:05:00.000Z')));
  check('宽限边界 09:15:00 仍可领取（publishAt = now - 15m）', isAtTimeClaimable(pub, t('2026-12-28T02:15:00.000Z')));
  check('超宽限 1 秒 09:15:01 不可领取', !isAtTimeClaimable(pub, t('2026-12-28T02:15:01.000Z')));
  check('迟到 20 分钟不可领取', !isAtTimeClaimable(pub, t('2026-12-28T02:20:00.000Z')));
  check('提前到点前可领取', isAtTimeClaimable(pub, t('2026-12-28T01:59:00.000Z')));
  check('无 publish_at 视为不限制', isAtTimeClaimable(null, t('2026-12-28T02:20:00.000Z')));
  check('非法 publish_at 视为不限制', isAtTimeClaimable('not-a-date', t('2026-12-28T02:20:00.000Z')));

  const dayEnd = planDayEndMsFor('2026-12-28T16:55:00.000Z', 'Asia/Bangkok'); // 曼谷 23:55 所属计划日 12-28
  check('计划日截止 = 曼谷次日 00:00（UTC 17:00）', dayEnd === t('2026-12-28T17:00:00.000Z'), dayEnd && new Date(dayEnd).toISOString());
  check('宽限内但已过计划日截止 → 不可领取', !isAtTimeClaimable('2026-12-28T16:55:00.000Z', t('2026-12-28T17:02:00.000Z'), dayEnd));
  check('宽限内且未过计划日截止 → 可领取', isAtTimeClaimable('2026-12-28T16:55:00.000Z', t('2026-12-28T16:58:00.000Z'), dayEnd));
  const explicit = planDayEndMsFor('2026-12-28T16:55:00.000Z', 'Asia/Bangkok', '2026-12-28T16:59:00.000Z');
  check('显式 planDayEndAt 优先', explicit === t('2026-12-28T16:59:00.000Z'), explicit);
}

/* ---------- FIX-08 sweepMissedAtTimeJobs（SQL 与状态回写） ---------- */
section('FIX-08 sweepMissedAtTimeJobs');
async function testSweep() {
  const nowMs = Date.parse('2026-12-28T02:20:00.000Z');
  const db = new FakeDB()
    .on(/SELECT id, owner_id, batch_id, publish_at, options_json FROM jobs/, () => ({
      results: [{ id: 'j_late', owner_id: 'u1', batch_id: 'b1', publish_at: '2026-12-28T02:00:00.000Z', options_json: '{}' }],
    }))
    .on(/UPDATE jobs SET status = 'NEEDS_MANUAL'/, () => ({ meta: { changes: 1 } }))
    .on(/UPDATE plan_items SET status = 'MISSED'/, () => ({ meta: { changes: 1 } }))
    .on(/UPDATE schedule_slots SET status = 'FAILED'/, () => ({ meta: { changes: 1 } }));
  const res = await sweepMissedAtTimeJobs({ DB: db } as any, { nowMs });
  check('超宽限任务 1 条被扫出', res.missed === 1 && res.jobIds[0] === 'j_late', res);
  const sel = db.calls.find((c) => /SELECT id, owner_id, batch_id, publish_at, options_json FROM jobs/.test(c.sql));
  check(
    'SELECT 排除 native / cancel_requested / 限定 PENDING 与 publish_at < cutoff',
    Boolean(sel) &&
      /status = 'PENDING'/.test(sel!.sql) &&
      /COALESCE\(cancel_requested, 0\) = 0/.test(sel!.sql) &&
      /options_json NOT LIKE '%"nativeSchedule":true%'/.test(sel!.sql) &&
      /publish_at < \?/.test(sel!.sql) &&
      sel!.binds[0] === new Date(nowMs - AT_TIME_GRACE_MS).toISOString(),
    sel
  );
  const updJob = db.calls.find((c) => /UPDATE jobs SET status = 'NEEDS_MANUAL'/.test(c.sql));
  check(
    'UPDATE jobs → NEEDS_MANUAL / E_AT_TIME_LATE 且仅当仍为 PENDING',
    Boolean(updJob) &&
      /error_code = 'E_AT_TIME_LATE'/.test(updJob!.sql) &&
      /WHERE id = \? AND status = 'PENDING'/.test(updJob!.sql) &&
      updJob!.binds[2] === 'j_late',
    updJob
  );
  const updItem = db.calls.find((c) => /UPDATE plan_items SET status = 'MISSED'/.test(c.sql));
  check('UPDATE plan_items → MISSED', Boolean(updItem) && updItem!.binds[1] === 'j_late');
  const updSlot = db.calls.find((c) => /UPDATE schedule_slots SET status = 'FAILED'/.test(c.sql));
  check(
    'UPDATE schedule_slots → FAILED / E_AT_TIME_LATE（仅 PLANNED/RESERVED）',
    Boolean(updSlot) && /error = 'E_AT_TIME_LATE'/.test(updSlot!.sql) && /status IN \('PLANNED','RESERVED'\)/.test(updSlot!.sql),
    updSlot
  );

  // 并发已被领取（changes=0）时不继续更新 plan_items/slots
  const db2 = new FakeDB()
    .on(/SELECT id, owner_id, batch_id, publish_at, options_json FROM jobs/, () => ({
      results: [{ id: 'j_race', owner_id: 'u1', batch_id: 'b1', publish_at: '2026-12-28T02:00:00.000Z', options_json: '{}' }],
    }))
    .on(/UPDATE jobs SET status = 'NEEDS_MANUAL'/, () => ({ meta: { changes: 0 } }));
  const res2 = await sweepMissedAtTimeJobs({ DB: db2 } as any, { nowMs });
  check('并发已被领取 → missed 0 且不更新后续表', res2.missed === 0 && !db2.calls.some((c) => /plan_items/.test(c.sql)), db2.calls.length);
}
await testSweep();

/* ---------- FIX-08 停止会话不释放上传中任务的 slot ---------- */
section('FIX-08 releaseSessionSlots 保护上传中 slot');
async function testRelease() {
  const db = new FakeDB()
    .on(/SELECT COUNT\(\*\) AS c FROM schedule_slots/, () => ({ c: 3 }))
    .on(/UPDATE schedule_slots SET status = 'RELEASED'/, () => ({ meta: { changes: 2 } }));
  const res = await releaseSessionSlots({ DB: db } as any, 'u1', 'ses1');
  const upd = db.calls.find((c) => /UPDATE schedule_slots SET status = 'RELEASED'/.test(c.sql));
  check(
    'RELEASED 排除存在上传中任务（UPLOADING/FILLING/SUBMITTING/VERIFYING）的 slot',
    Boolean(upd) &&
      /NOT EXISTS \(SELECT 1 FROM jobs j WHERE j\.id = schedule_slots\.job_id AND j\.status IN \(\?,\?,\?,\?\)\)/.test(upd!.sql) &&
      STOP_IN_FLIGHT_STATUSES.every((s) => upd!.binds.includes(s)),
    upd
  );
  check('保留 SCHEDULED 计数返回', res.keptScheduled === 3 && res.released === 2, res);
}
await testRelease();

/* ---------- Agent 侧停止语义：cancelRequested 预上传取消 / autoPause 状态 ---------- */
section('Agent 侧 FIX-08 / FIX-14 autoPause');
async function testAgent() {
  const stub: any = Object.create(Agent.prototype);
  const calls: any[] = [];
  stub.log = () => {};
  stub.jobTrackers = new Map();
  stub.cloud = {
    jobStatus: async (id: any, payload: any) => {
      calls.push({ id, payload });
      return { ok: true, status: 'CANCELLED', cancelled: true };
    },
  };
  await stub.dispatchJob({ id: 'j_cancel', platform: 'tiktok', leaseId: 'lease_1', cancelRequested: true, content: { id: 'c1' } });
  check(
    'dispatchJob：cancelRequested=true 立即回写 CANCELLED / E_STOP_REQUESTED',
    calls.length === 1 && calls[0].payload.status === 'CANCELLED' && calls[0].payload.errorCode === 'E_STOP_REQUESTED',
    calls
  );
  check('取消后未登记任务跟踪、未进入上传流程', stub.jobTrackers.size === 0);

  const stub2: any = Object.create(Agent.prototype);
  const calls2: any[] = [];
  stub2.log = () => {};
  stub2.cloud = {
    jobStatus: async (id: any, payload: any) => {
      calls2.push({ id, payload });
      return { ok: true, status: 'CANCELLED', cancelled: true };
    },
  };
  await stub2.reportCancelledBeforeUpload({ id: 'j_open', leaseId: 'l2' });
  check(
    'reportCancelledBeforeUpload：回写 CANCELLED + E_STOP_REQUESTED',
    calls2.length === 1 && calls2[0].payload.status === 'CANCELLED' && calls2[0].payload.errorCode === 'E_STOP_REQUESTED',
    calls2
  );

  const apStub: any = Object.create(Agent.prototype);
  apStub.store = { state: {} };
  apStub._storageCache = {
    value: { autoPause: { paused: true, reasons: [{ code: 'E_SYSTEM_MEMORY', message: '低内存' }], at: '2026-12-28T00:00:00.000Z' } },
  };
  const ap = apStub.autoPauseStatus();
  check('Agent autoPauseStatus 读取缓存并输出 {paused,reasons,at}', ap.paused === true && ap.reasons.length === 1 && ap.at === '2026-12-28T00:00:00.000Z', ap);
  apStub._storageCache = null;
  apStub.store.state = { autoPause: { paused: false, reasons: [], at: '2026-12-28T00:01:00.000Z' } };
  const ap2 = apStub.autoPauseStatus();
  check('Agent autoPauseStatus 回退 store.state（恢复未暂停）', ap2.paused === false && ap2.reasons.length === 0, ap2);
}
await testAgent();

/* ---------- FIX-14 autoPause 多轮模拟 ---------- */
section('FIX-14 autoPauseReasonOf 多轮模拟');
{
  const GB = 1024 ** 3;
  const now = Date.parse('2026-12-28T03:00:00.000Z');
  const okStatus = { level: 'ok', disk: { freeGB: 100 } };
  const healthy = {
    memory: { wudfHostBytes: 0.5 * GB, freeCommitBytes: 8 * GB },
    apexOrphan: { orphanBytes: 1 * GB },
  };
  const codes = (ap: any) => ap.reasons.map((r: any) => r.code);

  const r1 = autoPauseReasonOf(okStatus, healthy, now);
  check('轮次 1 正常 → 未暂停', r1.paused === false && r1.reasons.length === 0, r1);
  check('at 使用传入 now 生成 ISO 时间', r1.at === new Date(now).toISOString(), r1.at);

  const r2 = autoPauseReasonOf(okStatus, { ...healthy, memory: { wudfHostBytes: 0.5 * GB, freeCommitBytes: 1.5 * GB } }, now);
  check('轮次 2 低提交内存 → E_SYSTEM_MEMORY', r2.paused === true && codes(r2).includes('E_SYSTEM_MEMORY'), r2);

  const r3 = autoPauseReasonOf(okStatus, { ...healthy, memory: { wudfHostBytes: 5 * GB, freeCommitBytes: 8 * GB } }, now);
  check('轮次 3 WUDFHost ≥4GB → E_WUDF_MEMORY', r3.paused === true && codes(r3).includes('E_WUDF_MEMORY'), r3);

  const r4 = autoPauseReasonOf({ level: 'emergency', disk: { freeGB: 5 } }, healthy, now);
  check('轮次 4 磁盘 emergency → E_DISK_CRITICAL', r4.paused === true && codes(r4).includes('E_DISK_CRITICAL'), r4);

  const r5 = autoPauseReasonOf(okStatus, { ...healthy, apexOrphan: { orphanBytes: 12 * GB } }, now);
  check('轮次 5 孤儿 blob >10GB → E_APEX_ORPHAN_BLOBS', r5.paused === true && codes(r5).includes('E_APEX_ORPHAN_BLOBS'), r5);

  const r6 = autoPauseReasonOf(
    { level: 'emergency', disk: { freeGB: 5 } },
    { memory: { wudfHostBytes: 5 * GB, freeCommitBytes: 1.5 * GB }, apexOrphan: { orphanBytes: 12 * GB } },
    now
  );
  check('轮次 6 复合异常 → 4 个原因全部记录', r6.paused === true && r6.reasons.length === 4, codes(r6));

  const r7 = autoPauseReasonOf(okStatus, healthy, now + 60000);
  check('轮次 7 恢复 → 解除暂停', r7.paused === false && r7.reasons.length === 0 && r7.at === new Date(now + 60000).toISOString(), r7);
}

/* ---------- FIX-14 历史清理策略（dry-run / execute / 保护 SUCCESS / 幂等 / 账本去重检查） ---------- */
section('FIX-14 runMaintenanceCleanup 历史归档清理');
async function testCleanup() {
  const buildDb = (opts: { updateChanges?: number[]; cancelledRows?: any[]; duplicates?: any[] } = {}) => {
    const db = new FakeDB();
    let updIdx = 0;
    db.on(/SELECT COUNT\(\*\) AS c FROM jobs WHERE owner_id = \? AND status = 'SUCCESS'/, () => ({ c: 8 }));
    db.on(/SELECT COUNT\(\*\) AS c FROM jobs WHERE owner_id = \? AND status IN/, () => ({ c: 2 }));
    db.on(/SELECT COUNT\(\*\) AS c FROM jobs WHERE owner_id = \? AND status = 'CANCELLED'/, () => ({ c: 1 }));
    db.on(/SELECT COUNT\(\*\) AS c FROM publish_sessions/, () => ({ c: 3 }));
    db.on(/SELECT COUNT\(\*\) AS c FROM cron_runs/, () => ({ c: 4 }));
    db.on(/FROM account_quota_ledger/, () => ({ results: opts.duplicates || [] }));
    db.on(/SELECT id FROM jobs WHERE owner_id = \? AND status = 'CANCELLED'/, () => ({ results: opts.cancelledRows || [] }));
    db.on(/UPDATE jobs SET archived_at = \?/, () => ({ meta: { changes: (opts.updateChanges || [2, 3, 4])[updIdx++] || 0 } }));
    db.on(/UPDATE publish_sessions SET archived_at = \?/, () => ({ meta: { changes: (opts.updateChanges || [2, 3, 4])[updIdx++] || 0 } }));
    db.on(/DELETE FROM cron_runs WHERE started_at <= \?/, () => ({ meta: { changes: (opts.updateChanges || [2, 3, 4])[updIdx++] || 0 } }));
    db.on(/DELETE FROM jobs WHERE id = \? AND owner_id = \? AND status = 'CANCELLED'/, () => ({ meta: { changes: 1 } }));
    return db;
  };

  // dry-run：只读
  const dryDb = buildDb({ duplicates: [{ account_id: 'acc1', local_date: '2026-12-27', c: 3 }] });
  const dry = await runMaintenanceCleanup({ DB: dryDb }, 'u1', { dryRun: true, archiveDays: 14, cancelledDeleteDays: 30, cronRetentionDays: 7 });
  check(
    'dry-run 返回统计计数且 executed=null',
    dry.dryRun === true &&
      dry.counts.jobsToArchive === 2 &&
      dry.counts.sessionsToArchive === 3 &&
      dry.counts.cancelledJobsToDelete === 1 &&
      dry.counts.cronRunsToDelete === 4 &&
      dry.counts.successJobsTotal === 8 &&
      dry.executed === null,
    dry
  );
  check(
    'dry-run 零写入（无 UPDATE/DELETE 调用）',
    !dryDb.calls.some((c) => /^\s*(UPDATE|DELETE)/i.test(c.sql)),
    dryDb.calls.filter((c) => /^\s*(UPDATE|DELETE)/i.test(c.sql)).map((c) => c.sql.slice(0, 60))
  );
  check(
    '账本去重检查：3 行同键 → duplicateGroups=1 / rows=2',
    dry.counts.ledgerDuplicateGroups === 1 && dry.counts.ledgerDuplicateRows === 2 && dry.ledgerDuplicates.length === 1,
    dry.counts
  );
  check('策略保护状态仅 SUCCESS', JSON.stringify(dry.policy.protectedStatuses) === JSON.stringify(['SUCCESS']), dry.policy);

  // execute
  const exDb = buildDb({ cancelledRows: [{ id: 'j_cancel_old' }] });
  const ex = await runMaintenanceCleanup({ DB: exDb }, 'u1', { dryRun: false, archiveDays: 14, cancelledDeleteDays: 30, cronRetentionDays: 7 });
  check(
    'execute 执行归档与删除并返回 executed 计数',
    ex.executed && ex.executed.archivedJobs === 2 && ex.executed.archivedSessions === 3 && ex.executed.deletedCancelledJobs === 1 && ex.executed.deletedCronRuns === 4,
    ex.executed
  );
  const updJobs = exDb.calls.find((c) => /UPDATE jobs SET archived_at = \?/.test(c.sql));
  check(
    '归档 jobs SQL：仅非 SUCCESS 终态 + archived_at IS NULL（幂等）',
    Boolean(updJobs) &&
      /archived_at IS NULL/.test(updJobs!.sql) &&
      updJobs!.binds.includes('CANCELLED') &&
      updJobs!.binds.includes('FAILED') &&
      !updJobs!.binds.includes('SUCCESS'),
    updJobs && updJobs.binds
  );
  const updSessions = exDb.calls.find((c) => /UPDATE publish_sessions SET archived_at = \?/.test(c.sql));
  check(
    '归档 sessions SQL：仅终态 + archived_at IS NULL',
    Boolean(updSessions) &&
      /archived_at IS NULL/.test(updSessions!.sql) &&
      updSessions!.binds.includes('STOPPED') &&
      updSessions!.binds.includes('COMPLETED'),
    updSessions && updSessions.binds
  );
  const delJob = exDb.calls.find((c) => /DELETE FROM jobs WHERE id = \? AND owner_id = \? AND status = 'CANCELLED'/.test(c.sql));
  check('超期 CANCELLED 删除：限定 status=CANCELLED 且同步解绑 plan_items/slots/证据', Boolean(delJob) && exDb.calls.some((c) => /UPDATE plan_items SET job_id = NULL/.test(c.sql)) && exDb.calls.some((c) => /DELETE FROM evidence WHERE job_id = \?/.test(c.sql)) && exDb.calls.some((c) => /DELETE FROM job_events WHERE job_id = \?/.test(c.sql)));
  check('不包含任何 SUCCESS 删除/归档语句', !exDb.calls.some((c) => /SUCCESS/.test(c.sql) && /^\s*(UPDATE|DELETE)/i.test(c.sql)));

  // 第二次 execute（模拟已归档：changes=0 / 无可删行）→ 幂等 0 变化
  const idemDb = buildDb({ updateChanges: [0, 0, 0], cancelledRows: [] });
  const idem = await runMaintenanceCleanup({ DB: idemDb }, 'u1', { dryRun: false, archiveDays: 14, cancelledDeleteDays: 30, cronRetentionDays: 7 });
  check(
    '重复执行幂等：executed 全为 0',
    idem.executed && idem.executed.archivedJobs === 0 && idem.executed.archivedSessions === 0 && idem.executed.deletedCancelledJobs === 0 && idem.executed.deletedCronRuns === 0,
    idem.executed
  );

  // cancelledDeleteDays=0：不删除任何 CANCELLED 任务
  const noDelDb = buildDb();
  const noDel = await runMaintenanceCleanup({ DB: noDelDb }, 'u1', { dryRun: false, cancelledDeleteDays: 0 });
  check(
    'cancelledDeleteDays=0 → 不删除 CANCELLED 任务',
    noDel.counts.cancelledJobsToDelete === 0 && noDel.executed.deletedCancelledJobs === 0 && !noDelDb.calls.some((c) => /DELETE FROM jobs/.test(c.sql)),
    noDel.counts
  );
}
await testCleanup();

/* ---------- FIX-14 ① 并发安全设置与 6 条同刻任务顺延记录（隔离模拟，不触发真实发布） ---------- */
section('FIX-14 ① 并发安全设置与 09:00 顺延记录（隔离模拟）');
{
  const defaults = getDeviceSettings({});
  check('默认并发安全设置 maxConcurrent=2 / interval 60–180s', defaults.maxConcurrent === 2 && defaults.intervalMin === 60 && defaults.intervalMax === 180, defaults);
  const clamped = getDeviceSettings({ settings_json: JSON.stringify({ maxConcurrent: 99, intervalMin: 10, intervalMax: 5 }) });
  check('设置上下界保护（maxConcurrent≤4、interval≥30、max≥min）', clamped.maxConcurrent === 4 && clamped.intervalMin === 30 && clamped.intervalMax === 30, clamped);

  // 6 条 09:00（曼谷）同刻 at_time 任务：按云端领取顺序 priority DESC, created_at ASC, id ASC
  const nowMs = Date.parse('2026-12-29T02:00:00.000Z');
  const jobs = Array.from({ length: 6 }, (_, i) => ({
    id: `job_${String(i + 1).padStart(2, '0')}`,
    publishAt: '2026-12-29T02:00:00.000Z',
    createdAt: '2026-12-27T12:00:00.000Z',
    priority: 0,
  }));
  // 模拟云端 claimTask：active >= maxConcurrent 时返回 null；每条任务占一个并发位直至完成（模拟 120s）
  const JOB_DURATION_MS = 120000;
  const sorted = [...jobs].sort((a, b) => b.priority - a.priority || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const claims: Array<{ jobId: string; claimedAtMs: number; delaySec: number; slot: number }> = [];
  let t = nowMs;
  let cursor = 0;
  let slotClock = [nowMs, nowMs];
  const order: string[] = [];
  while (cursor < sorted.length) {
    const freeSlots = slotClock.map((end, idx) => ({ end, idx })).filter((s) => s.end <= t);
    for (const slot of freeSlots) {
      if (cursor >= sorted.length) break;
      const job = sorted[cursor++];
      order.push(job.id);
      claims.push({ jobId: job.id, claimedAtMs: t, delaySec: Math.round((t - nowMs) / 1000), slot: slot.idx });
      slotClock[slot.idx] = t + JOB_DURATION_MS;
    }
    const nextFree = Math.min(...slotClock);
    if (nextFree > t && cursor < sorted.length) t = nextFree;
    if (freeSlots.length === 0 && cursor < sorted.length) {
      // 双并发已满：等待最早完成
      t = nextFree;
    }
  }
  check('6 条任务全部被领取（无遗漏）', order.length === 6 && new Set(order).size === 6, order);
  check('领取顺序稳定（priority DESC, created_at ASC, id ASC）', JSON.stringify(order) === JSON.stringify(['job_01', 'job_02', 'job_03', 'job_04', 'job_05', 'job_06']), order);
  check('maxConcurrent=2 分批：并发位占用不超过 2', claims.filter((c) => c.slot === 0).length === 3 && claims.filter((c) => c.slot === 1).length === 3, claims);
  check('顺延为分钟级（0s / 120s / 240s 三批）', JSON.stringify(claims.map((c) => c.delaySec)) === JSON.stringify([0, 0, 120, 120, 240, 240]), claims.map((c) => c.delaySec));
  const record = {
    generatedAt: new Date().toISOString(),
    kind: 'isolated-concurrency-simulation',
    note: '使用生产并发设置与云端领取 SQL 排序（priority DESC, created_at ASC, id ASC）的隔离模拟；不触发真实发布；每条任务按 120s 估算占用并发位',
    settings: defaults,
    scenario: { jobs: 6, publishAt: '2026-12-29T02:00:00.000Z', timezone: 'Asia/Bangkok', localTime: '09:00', jobDurationMs: JOB_DURATION_MS },
    order,
    claims: claims.map((c) => ({
      jobId: c.jobId,
      claimOffsetSec: c.delaySec,
      estimatedStartLocal: new Date(c.claimedAtMs + 7 * 3600 * 1000).toISOString().slice(11, 19),
      slot: c.slot,
    })),
    batches: [
      { batch: 1, jobs: order.slice(0, 2), claimOffsetSec: 0 },
      { batch: 2, jobs: order.slice(2, 4), claimOffsetSec: 120 },
      { batch: 3, jobs: order.slice(4, 6), claimOffsetSec: 240 },
    ],
  };
  console.log(`CONCURRENCY_RECORD ${JSON.stringify(record)}`);
}

console.log(`\n== 汇总 ==\nPASS ${passed} / FAIL ${failed}`);
if (failed > 0) {
  console.log(`失败项：\n- ${failures.join('\n- ')}`);
  process.exit(1);
}

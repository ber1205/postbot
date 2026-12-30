/**
 * StreamX 成本护栏（2026-12）。
 * 目标：保留 Workers Paid 包含额度，防止 cron/清理/证据/批次对账因数据增长或 Agent 离线而失控。
 * 这里只存运行开关与上限，不改业务成功判定。
 */

export interface CostGuard {
  heavyMaintenanceEnabled: boolean;
  cleanupEnabled: boolean;
  batchReconcileEnabled: boolean;
  accountChecksEnabled: boolean;
  evidenceRetentionDays: number;
  eventRetentionDays: number;
  jobSubmissionRetentionDays: number;
  maxCleanupRows: number;
  maxActiveBatches: number;
  maxChecksPerSweep: number;
  reason: string;
  updatedAt: string;
  updatedBy: string;
}

const OWNER_ID = '__system__';
const KEY = 'cost_guard';

export const DEFAULT_COST_GUARD: CostGuard = {
  heavyMaintenanceEnabled: true,
  cleanupEnabled: true,
  batchReconcileEnabled: true,
  accountChecksEnabled: true,
  evidenceRetentionDays: 7,
  eventRetentionDays: 7,
  jobSubmissionRetentionDays: 30,
  maxCleanupRows: 500,
  maxActiveBatches: 20,
  maxChecksPerSweep: 30,
  reason: '',
  updatedAt: '',
  updatedBy: '',
};

function bool(v: any, fallback: boolean): boolean {
  if (v === undefined || v === null) return fallback;
  if (typeof v === 'boolean') return v;
  return !['0', 'false', 'off', 'no'].includes(String(v).trim().toLowerCase());
}

function bounded(v: any, fallback: number, min: number, max: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
}

export function normalizeCostGuard(raw: any): CostGuard {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    heavyMaintenanceEnabled: bool(src.heavyMaintenanceEnabled, DEFAULT_COST_GUARD.heavyMaintenanceEnabled),
    cleanupEnabled: bool(src.cleanupEnabled, DEFAULT_COST_GUARD.cleanupEnabled),
    batchReconcileEnabled: bool(src.batchReconcileEnabled, DEFAULT_COST_GUARD.batchReconcileEnabled),
    accountChecksEnabled: bool(src.accountChecksEnabled, DEFAULT_COST_GUARD.accountChecksEnabled),
    evidenceRetentionDays: bounded(src.evidenceRetentionDays, DEFAULT_COST_GUARD.evidenceRetentionDays, 1, 30),
    eventRetentionDays: bounded(src.eventRetentionDays, DEFAULT_COST_GUARD.eventRetentionDays, 1, 30),
    jobSubmissionRetentionDays: bounded(src.jobSubmissionRetentionDays, DEFAULT_COST_GUARD.jobSubmissionRetentionDays, 1, 180),
    maxCleanupRows: bounded(src.maxCleanupRows, DEFAULT_COST_GUARD.maxCleanupRows, 20, 5000),
    maxActiveBatches: bounded(src.maxActiveBatches, DEFAULT_COST_GUARD.maxActiveBatches, 1, 80),
    maxChecksPerSweep: bounded(src.maxChecksPerSweep, DEFAULT_COST_GUARD.maxChecksPerSweep, 1, 80),
    reason: String(src.reason || '').slice(0, 300),
    updatedAt: String(src.updatedAt || ''),
    updatedBy: String(src.updatedBy || ''),
  };
}

export async function getCostGuard(env: any): Promise<CostGuard> {
  try {
    const row = await env.DB.prepare(
      `SELECT value_json FROM settings WHERE owner_id = ? AND key = ? LIMIT 1`
    ).bind(OWNER_ID, KEY).first<any>();
    if (!row) return { ...DEFAULT_COST_GUARD };
    const parsed = JSON.parse(String(row.value_json || '{}'));
    return normalizeCostGuard(parsed);
  } catch (error) {
    console.warn('[cost-guard] read failed; using defaults', error);
    return { ...DEFAULT_COST_GUARD };
  }
}

export async function setCostGuard(
  env: any,
  patch: Record<string, any>,
  operator = 'admin'
): Promise<CostGuard> {
  const current = await getCostGuard(env);
  const next = normalizeCostGuard({ ...current, ...patch, updatedAt: new Date().toISOString(), updatedBy: operator });
  await env.DB.prepare(
    `INSERT INTO settings (owner_id, key, value_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(owner_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  )
    .bind(OWNER_ID, KEY, JSON.stringify(next), new Date().toISOString())
    .run();
  return next;
}

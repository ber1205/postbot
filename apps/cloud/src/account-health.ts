import { newIdSafe } from './schema';
import { nowIso } from './util';

/**
 * 为设备 ONLINE 但账号 OFFLINE/CHECK_FAILED 的账号幂等排队检查。
 * 只排队真实 account_checks，不直接把账号伪造成 ONLINE。
 */
export async function queueOfflineAccountChecks(
  env: any,
  opts: { ownerId?: string; deviceId?: string; limit?: number; minAgeMs?: number } = {}
): Promise<number> {
  const now = nowIso();
  const cutoff = new Date(Date.now() - Math.max(0, Number(opts.minAgeMs) || 5 * 60 * 1000)).toISOString();
  const limit = Math.max(1, Math.min(80, Number(opts.limit) || 30));
  const where: string[] = [
    'a.enabled = 1',
    "a.status IN ('OFFLINE','CHECK_FAILED')",
    "d.status = 'ONLINE'",
    "NOT EXISTS (SELECT 1 FROM account_checks c WHERE c.account_id = a.id AND c.status IN ('PENDING','RUNNING'))",
    "COALESCE(a.last_check_at, '') <= ?",
  ];
  const binds: any[] = [cutoff];
  if (opts.ownerId) {
    where.push('a.owner_id = ?');
    binds.push(opts.ownerId);
  }
  if (opts.deviceId) {
    where.push('a.device_id = ?');
    binds.push(opts.deviceId);
  }
  const rows = (await env.DB.prepare(
    `SELECT a.id, a.owner_id, a.device_id, a.platform
     FROM accounts a JOIN devices d ON d.id = a.device_id
     WHERE ${where.join(' AND ')}
     ORDER BY COALESCE(a.last_check_at, '') ASC, a.created_at ASC
     LIMIT ${limit}`
  ).bind(...binds).all<any>()).results || [];
  if (!rows.length) return 0;
  const stmts: any[] = [];
  for (const a of rows) {
    const checkId = newIdSafe('chk');
    stmts.push(
      env.DB.prepare(
        `INSERT INTO account_checks (id, owner_id, account_id, device_id, platform, status, requested_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?)`
      ).bind(checkId, a.owner_id, a.id, a.device_id, a.platform, now, now)
    );
    stmts.push(
      env.DB.prepare(`UPDATE accounts SET status = 'CHECKING', updated_at = ? WHERE id = ? AND status IN ('OFFLINE','CHECK_FAILED')`).bind(now, a.id)
    );
  }
  await env.DB.batch(stmts);
  return rows.length;
}

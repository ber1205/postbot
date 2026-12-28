/**
 * v1.9 内容供应链账本：
 * - 供应订单（补货需求）
 * - 发布覆盖（episode × account，硬去重）
 * - 清理历史（本地清理/释放/ack）
 *
 * 这里只保存“需求与事实”，视频文件仍在本地。
 */
import type { Env } from './env';
import { ensureSchema, newIdSafe } from './schema';
import { nowIso } from './util';

function parseJson<T = any>(raw: any, fallback: T): T {
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return (v === null || v === undefined ? fallback : v) as T;
  } catch {
    return fallback;
  }
}

function parseEpisodeNo(value: any): number | null {
  const s = String(value || '');
  const m = s.match(/第\s*(\d{1,4})\s*集/) || s.match(/(?:^|[^\d])(\d{1,4})\s*[-_.]\s*第?\d{0,4}\s*集?/);
  const n = m ? Number(m[1]) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function episodeKeyForContent(content: any): string {
  const source = String(content?.apex_source || content?.source || 'content').trim().toLowerCase();
  const baseId = String(content?.apex_base_id || content?.source_ref || '').trim();
  const episode =
    parseEpisodeNo(content?.title) ||
    parseEpisodeNo(content?.filename) ||
    null;
  if (source === 'apexslide' && baseId && episode) return `apex:${source}:${baseId}:${episode}`;
  if (baseId && episode) return `${source}:${baseId}:${episode}`;
  return `content:${String(content?.id || '')}`;
}

export function assetKeyForContent(content: any): string {
  return String(content?.source_ref || content?.id || '');
}

export async function createSupplyOrder(env: Env, ownerId: string, body: any, deviceId?: string): Promise<any> {
  await ensureSchema(env);
  const language = String(body?.language || '').trim().toLowerCase();
  const category = String(body?.category || '').trim().toLowerCase();
  if (!['ja', 'ar', 'es', 'th'].includes(language)) return { error: { status: 400, code: 'E_VALIDATION', message: 'language 需为 ja / ar / es / th' } };
  if (!['ja', 'ar', 'es', 'th'].includes(category)) return { error: { status: 400, code: 'E_VALIDATION', message: 'category 需为 ja / ar / es / th' } };
  if (category !== language) return { error: { status: 400, code: 'E_VALIDATION', message: '内容分类与目标语种不一致' } };
  const targetCount = Math.max(1, Math.min(200, Math.trunc(Number(body?.targetCount) || 0)));
  const targetDays = Math.max(1, Math.min(7, Math.trunc(Number(body?.targetDays) || 1)));
  const idempotencyKey = String(body?.idempotencyKey || `supply:${ownerId}:${language}:${category}:${Date.now()}`).trim().slice(0, 180);
  const existing = await env.DB.prepare(`SELECT * FROM supply_orders WHERE owner_id = ? AND idempotency_key = ?`)
    .bind(ownerId, idempotencyKey)
    .first<any>();
  if (existing) return { ok: true, order: supplyOrderView(existing), idempotent: true };
  const id = newIdSafe('sup');
  const ts = nowIso();
  const targetAccounts = Array.isArray(body?.targetAccounts) ? body.targetAccounts.map(String).slice(0, 80) : [];
  const budget = {
    maxBytes: Math.max(0, Number(body?.maxBytes) || 0),
    allowAppOnly: body?.allowAppOnly !== false,
    allowPlatform: body?.allowPlatform !== false,
    requirePromo: body?.requirePromo !== false,
  };
  await env.DB.prepare(
    `INSERT INTO supply_orders
      (id, owner_id, device_id, language, category, mode, target_count, target_days, target_accounts_json, status, budget_json, idempotency_key, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'REQUESTED', ?, ?, ?, ?)`
  )
    .bind(
      id,
      ownerId,
      String(deviceId || body?.deviceId || '') || null,
      language,
      category,
      String(body?.mode || 'auto').slice(0, 20),
      targetCount,
      targetDays,
      JSON.stringify(targetAccounts),
      JSON.stringify(budget),
      idempotencyKey,
      ts,
      ts
    )
    .run();
  const row = await env.DB.prepare(`SELECT * FROM supply_orders WHERE id = ?`).bind(id).first<any>();
  return { ok: true, order: supplyOrderView(row), idempotent: false };
}

export function supplyOrderView(row: any): any {
  if (!row) return null;
  return {
    id: row.id,
    ownerId: row.owner_id,
    deviceId: row.device_id || null,
    language: row.language,
    category: row.category,
    mode: row.mode,
    targetCount: Number(row.target_count) || 0,
    targetDays: Number(row.target_days) || 1,
    targetAccounts: parseJson(row.target_accounts_json, []),
    status: row.status,
    budget: parseJson(row.budget_json, {}),
    idempotencyKey: row.idempotency_key,
    error: row.error || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listSupplyOrders(env: Env, ownerId: string, limit = 50): Promise<any[]> {
  await ensureSchema(env);
  const rows = (await env.DB.prepare(`SELECT * FROM supply_orders WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?`)
    .bind(ownerId, Math.max(1, Math.min(200, limit)))
    .all<any>()).results || [];
  return rows.map(supplyOrderView);
}

export async function recordPublishCoverage(env: Env, ownerId: string, job: any, status: string, resultUrl?: string): Promise<void> {
  if (String(status || '').toUpperCase() !== 'SUCCESS') return;
  if (!job?.content_id || !job?.account_id) return;
  const content = await env.DB.prepare(`SELECT * FROM contents WHERE id = ? AND owner_id = ?`).bind(job.content_id, ownerId).first<any>();
  if (!content) return;
  const episodeKey = episodeKeyForContent(content);
  const ts = nowIso();
  await env.DB.prepare(
    `INSERT INTO publish_coverage
      (id, owner_id, episode_key, content_id, account_id, platform, status, job_id, result_url, published_at, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'PUBLISHED', ?, ?, ?, 'publisher', ?, ?)
     ON CONFLICT(owner_id, episode_key, account_id) DO UPDATE SET
       content_id = excluded.content_id,
       platform = excluded.platform,
       status = 'PUBLISHED',
       job_id = excluded.job_id,
       result_url = COALESCE(excluded.result_url, publish_coverage.result_url),
       published_at = excluded.published_at,
       updated_at = excluded.updated_at`
  )
    .bind(
      newIdSafe('cov'),
      ownerId,
      episodeKey,
      String(job.content_id),
      String(job.account_id),
      String(job.platform || ''),
      String(job.id || '') || null,
      resultUrl ? String(resultUrl).slice(0, 500) : null,
      ts,
      ts,
      ts
    )
    .run();
}

export async function listPublishCoverage(env: Env, ownerId: string, opts?: { language?: string; limit?: number }): Promise<any[]> {
  await ensureSchema(env);
  const limit = Math.max(1, Math.min(5000, Number(opts?.limit) || 500));
  const rows = (await env.DB.prepare(
    `SELECT pc.*, c.language AS language, c.title AS content_title, c.drama_key AS drama_key,
            a.label AS account_label, a.target_name AS account_target
     FROM publish_coverage pc
     LEFT JOIN contents c ON c.id = pc.content_id
     LEFT JOIN accounts a ON a.id = pc.account_id
     WHERE pc.owner_id = ?
       AND (? = '' OR LOWER(COALESCE(c.language, '')) = ?)
     ORDER BY pc.published_at DESC
     LIMIT ?`
  )
    .bind(ownerId, String(opts?.language || '').toLowerCase(), String(opts?.language || '').toLowerCase(), limit)
    .all<any>()).results || [];
  return rows.map((r) => ({
    id: r.id,
    episodeKey: r.episode_key,
    contentId: r.content_id,
    language: r.language || '',
    title: r.content_title || '',
    dramaKey: r.drama_key || '',
    accountId: r.account_id,
    accountLabel: r.account_label || r.account_target || r.account_id,
    platform: r.platform || '',
    status: r.status,
    jobId: r.job_id || null,
    resultUrl: r.result_url || null,
    publishedAt: r.published_at,
  }));
}

export async function listCleanupLedger(env: Env, ownerId: string, limit = 200): Promise<any[]> {
  await ensureSchema(env);
  const rows = (await env.DB.prepare(`SELECT * FROM cleanup_ledger WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?`)
    .bind(ownerId, Math.max(1, Math.min(500, limit)))
    .all<any>()).results || [];
  return rows.map((r) => ({
    id: r.id,
    contentId: r.content_id,
    episodeKey: r.episode_key,
    assetKey: r.asset_key,
    state: r.state,
    reason: r.reason,
    targetAccounts: parseJson(r.target_accounts_json, []),
    ack: parseJson(r.ack_json, null),
    diskFreedBytes: Number(r.disk_freed_bytes) || 0,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

export async function recordCleanupLedger(env: Env, ownerId: string, body: any): Promise<any> {
  await ensureSchema(env);
  const contentId = String(body?.contentId || '').trim();
  if (!contentId) return { error: { status: 400, code: 'E_VALIDATION', message: '缺少 contentId' } };
  const content = await env.DB.prepare(`SELECT * FROM contents WHERE id = ? AND owner_id = ?`).bind(contentId, ownerId).first<any>();
  const ts = nowIso();
  const id = newIdSafe('cln');
  const state = String(body?.state || 'CLEANED').toUpperCase().slice(0, 30);
  await env.DB.prepare(
    `INSERT INTO cleanup_ledger
      (id, owner_id, content_id, episode_key, asset_key, state, reason, target_accounts_json, ack_json, disk_freed_bytes, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id,
      ownerId,
      contentId,
      content ? episodeKeyForContent(content) : String(body?.episodeKey || ''),
      content ? assetKeyForContent(content) : String(body?.assetKey || ''),
      state,
      String(body?.reason || '').slice(0, 120),
      JSON.stringify(Array.isArray(body?.targetAccounts) ? body.targetAccounts : []),
      body?.ack ? JSON.stringify(body.ack) : null,
      Math.max(0, Number(body?.diskFreedBytes) || 0),
      ts,
      ts
    )
    .run();
  return { ok: true, id };
}

export { parseEpisodeNo };

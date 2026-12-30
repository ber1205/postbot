import type { Env } from './env';
import { nowIso, sha256Hex, randomToken, toHex } from './util';

const PASSWORD_ITERATIONS = 200;

export async function hashPassword(password: string, salt?: string, iterations = PASSWORD_ITERATIONS): Promise<string> {
  const useSalt = salt || toHex(crypto.getRandomValues(new Uint8Array(16)).buffer);
  let data = new TextEncoder().encode(`streamx:v1:${useSalt}:${password}`);
  for (let i = 0; i < iterations; i++) {
    const input = new Uint8Array(data.length + 1);
    input.set(data);
    input[data.length] = i & 0xff;
    data = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  }
  return `sha256i$${iterations}$${useSalt}$${toHex(data.buffer)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = String(stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'sha256i') return false;
  const iterations = Number(parts[1]) || PASSWORD_ITERATIONS;
  const candidate = await hashPassword(password, parts[2], iterations);
  // 常量时间比较
  if (candidate.length !== stored.length) return false;
  let diff = 0;
  for (let i = 0; i < candidate.length; i++) diff |= candidate.charCodeAt(i) ^ stored.charCodeAt(i);
  return diff === 0;
}

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'admin',
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_exp ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS pairing_codes (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  code_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  used_by_device TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  platform TEXT,
  agent_version TEXT,
  extension_version TEXT,
  status TEXT NOT NULL DEFAULT 'OFFLINE',
  last_seen_at TEXT,
  settings_json TEXT NOT NULL DEFAULT '{}',
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  info_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_devices_owner ON devices(owner_id);

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  label TEXT,
  target_type TEXT NOT NULL DEFAULT 'account',
  target_id TEXT,
  target_name TEXT,
  status TEXT NOT NULL DEFAULT 'UNKNOWN',
  enabled INTEGER NOT NULL DEFAULT 1,
  env_id TEXT,
  last_check_at TEXT,
  last_online_at TEXT,
  last_job_at TEXT,
  next_allowed_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_accounts_owner ON accounts(owner_id, platform);
CREATE INDEX IF NOT EXISTS idx_accounts_device ON accounts(device_id, status);
CREATE INDEX IF NOT EXISTS idx_accounts_device_platform_target ON accounts(device_id, platform, target_id);

CREATE TABLE IF NOT EXISTS account_matrix_slots (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  language TEXT NOT NULL,
  platform TEXT NOT NULL,
  matrix_label TEXT NOT NULL,
  account_id TEXT,
  account_key TEXT NOT NULL,
  clips_per_drama INTEGER NOT NULL DEFAULT 2,
  state TEXT NOT NULL DEFAULT 'UNBOUND',
  screenshot_red INTEGER NOT NULL DEFAULT 0,
  account_label TEXT,
  account_status TEXT,
  review_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(owner_id, language, platform, matrix_label)
);
CREATE INDEX IF NOT EXISTS idx_account_matrix_owner ON account_matrix_slots(owner_id, language, platform);

CREATE TABLE IF NOT EXISTS publish_sessions (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'PREVIEWED',
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  request_json TEXT NOT NULL DEFAULT '{}',
  preview_json TEXT NOT NULL DEFAULT '{}',
  report_json TEXT NOT NULL DEFAULT '{}',
  makeup_choice INTEGER,
  plan_ids_json TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  approved_at TEXT,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_publish_sessions_owner ON publish_sessions(owner_id, created_at);

CREATE TABLE IF NOT EXISTS session_events (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  event TEXT NOT NULL,
  detail_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_events_session ON session_events(session_id, created_at);

CREATE TABLE IF NOT EXISTS account_quota_ledger (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  local_date TEXT NOT NULL,
  base_dramas INTEGER NOT NULL DEFAULT 2,
  granted_dramas INTEGER NOT NULL DEFAULT 0,
  max_dramas INTEGER NOT NULL DEFAULT 4,
  used_dramas INTEGER NOT NULL DEFAULT 0,
  used_clips INTEGER NOT NULL DEFAULT 0,
  backlog_dramas INTEGER NOT NULL DEFAULT 0,
  backlog_clips INTEGER NOT NULL DEFAULT 0,
  reserved_dramas INTEGER NOT NULL DEFAULT 0,
  reserved_clips INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  UNIQUE(owner_id, account_id, local_date)
);
CREATE INDEX IF NOT EXISTS idx_quota_ledger_owner ON account_quota_ledger(owner_id, local_date);

CREATE TABLE IF NOT EXISTS quota_makeup_requests (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  requested_dramas INTEGER NOT NULL DEFAULT 0,
  granted_dramas INTEGER NOT NULL DEFAULT 0,
  decision TEXT NOT NULL DEFAULT 'PENDING',
  decided_at TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_makeup_requests_session ON quota_makeup_requests(session_id);

CREATE TABLE IF NOT EXISTS platform_schedule_policy (
  owner_id TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL,
  supports_native_schedule INTEGER NOT NULL DEFAULT 0,
  max_horizon_days INTEGER,
  min_lead_minutes INTEGER,
  safety_margin_days INTEGER NOT NULL DEFAULT 1,
  verified_at TEXT,
  notes TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, platform)
);

CREATE TABLE IF NOT EXISTS schedule_slots (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  plan_id TEXT,
  plan_item_id TEXT,
  job_id TEXT,
  account_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  language TEXT,
  matrix_label TEXT,
  slot_date TEXT NOT NULL,
  slot_index INTEGER NOT NULL,
  slot_time TEXT,
  publish_at TEXT NOT NULL,
  native_schedule INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'PLANNED',
  drama_key TEXT,
  content_id TEXT,
  content_title TEXT,
  title TEXT,
  error TEXT,
  verified_at TEXT,
  scheduled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(owner_id, account_id, slot_date, slot_index)
);
CREATE INDEX IF NOT EXISTS idx_schedule_slots_session ON schedule_slots(session_id, slot_date);
CREATE INDEX IF NOT EXISTS idx_schedule_slots_owner_date ON schedule_slots(owner_id, slot_date);

CREATE TABLE IF NOT EXISTS bind_sessions (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  account_id TEXT,
  platform TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'BIND',
  label TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING',
  env_id TEXT,
  detected_id TEXT,
  detected_name TEXT,
  targets_json TEXT,
  error TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  confirmed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_bind_device_status ON bind_sessions(device_id, status);
CREATE INDEX IF NOT EXISTS idx_bind_owner_created ON bind_sessions(owner_id, created_at);

CREATE TABLE IF NOT EXISTS contents (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  filename TEXT,
  mime TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  hash TEXT NOT NULL,
  duration_ms INTEGER,
  cover_mime TEXT,
  relay_status TEXT NOT NULL DEFAULT 'NONE',
  relay_chunks INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_contents_owner ON contents(owner_id, created_at);
CREATE INDEX IF NOT EXISTS idx_contents_device_hash ON contents(device_id, hash);

CREATE TABLE IF NOT EXISTS batches (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  content_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED',
  total_jobs INTEGER NOT NULL DEFAULT 0,
  success_jobs INTEGER NOT NULL DEFAULT 0,
  failed_jobs INTEGER NOT NULL DEFAULT 0,
  needs_manual_jobs INTEGER NOT NULL DEFAULT 0,
  options_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_batches_owner ON batches(owner_id, created_at);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  content_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  progress INTEGER NOT NULL DEFAULT 0,
  step TEXT,
  message TEXT,
  priority INTEGER NOT NULL DEFAULT 100,
  attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  lease_id TEXT,
  lease_expires_at TEXT,
  not_before TEXT,
  started_at TEXT,
  finished_at TEXT,
  result_url TEXT,
  error_code TEXT,
  error_message TEXT,
  expected_identity_json TEXT,
  options_json TEXT NOT NULL DEFAULT '{}',
  idempotency_key TEXT NOT NULL UNIQUE,
  trace_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_device_status ON jobs(device_id, status, not_before);
CREATE INDEX IF NOT EXISTS idx_jobs_account_status ON jobs(account_id, status);
CREATE INDEX IF NOT EXISTS idx_jobs_batch ON jobs(batch_id, status);
CREATE INDEX IF NOT EXISTS idx_jobs_owner ON jobs(owner_id, created_at);

CREATE TABLE IF NOT EXISTS job_events (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  level TEXT NOT NULL,
  step TEXT,
  message TEXT NOT NULL,
  detail_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_job_events_job ON job_events(job_id, created_at);

CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  type TEXT NOT NULL,
  mime TEXT,
  data_base64 TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_evidence_job ON evidence(job_id, created_at);

CREATE TABLE IF NOT EXISTS account_checks (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  lease_expires_at TEXT,
  result_json TEXT,
  error_code TEXT,
  error_message TEXT,
  requested_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_checks_device_status ON account_checks(device_id, status);
CREATE INDEX IF NOT EXISTS idx_checks_account ON account_checks(account_id, requested_at);

CREATE TABLE IF NOT EXISTS settings (
  owner_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(owner_id, key)
);

CREATE TABLE IF NOT EXISTS relay_uploads (
  content_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  size INTEGER NOT NULL,
  chunks INTEGER NOT NULL,
  hash TEXT,
  status TEXT NOT NULL DEFAULT 'UPLOADING',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'full_matrix',
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  start_date TEXT NOT NULL,
  days INTEGER NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL DEFAULT '{}',
  stats_json TEXT NOT NULL DEFAULT '{}',
  idempotency_key TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_plans_owner ON plans(owner_id, created_at);

CREATE TABLE IF NOT EXISTS plan_items (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  content_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  language TEXT,
  drama_key TEXT,
  slot_date TEXT NOT NULL,
  publish_at TEXT NOT NULL,
  upload_at TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'B',
  native_schedule INTEGER NOT NULL DEFAULT 0,
  title TEXT,
  options_json TEXT NOT NULL DEFAULT '{}',
  request_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'SCHEDULED',
  job_id TEXT,
  batch_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_plan_items_plan ON plan_items(plan_id, publish_at);
CREATE INDEX IF NOT EXISTS idx_plan_items_due ON plan_items(status, upload_at);

CREATE TABLE IF NOT EXISTS publish_records (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  device_id TEXT,
  batch_id TEXT,
  job_id TEXT NOT NULL UNIQUE,
  plan_id TEXT,
  content_id TEXT,
  account_id TEXT,
  platform TEXT,
  language TEXT,
  drama_key TEXT,
  title TEXT,
  copy_text TEXT,
  promo_go_url TEXT,
  promo_landing_url TEXT,
  cover_key TEXT,
  result_url TEXT,
  status TEXT NOT NULL,
  error_code TEXT,
  error_message TEXT,
  publish_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_publish_records_owner ON publish_records(owner_id, finished_at);
CREATE INDEX IF NOT EXISTS idx_publish_records_content ON publish_records(content_id);

CREATE TABLE IF NOT EXISTS quota_topups (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  date TEXT NOT NULL,
  language TEXT NOT NULL,
  extra_dramas INTEGER NOT NULL DEFAULT 1,
  plan_id TEXT,
  response_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE(owner_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_quota_topups_owner_date ON quota_topups(owner_id, date);

CREATE TABLE IF NOT EXISTS cron_runs (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL DEFAULT 'RUNNING',
  materialized INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  duration_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_cron_runs_started ON cron_runs(started_at);

CREATE TABLE IF NOT EXISTS supply_orders (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  device_id TEXT,
  language TEXT NOT NULL,
  category TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'auto',
  target_count INTEGER NOT NULL DEFAULT 0,
  target_days INTEGER NOT NULL DEFAULT 1,
  target_accounts_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'REQUESTED',
  budget_json TEXT NOT NULL DEFAULT '{}',
  idempotency_key TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(owner_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_supply_orders_owner ON supply_orders(owner_id, created_at);

CREATE TABLE IF NOT EXISTS supply_items (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  episode_key TEXT NOT NULL,
  asset_key TEXT,
  drama_key TEXT,
  series_no INTEGER,
  status TEXT NOT NULL DEFAULT 'REQUESTED',
  apex_job_id TEXT,
  content_id TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(owner_id, order_id, episode_key)
);
CREATE INDEX IF NOT EXISTS idx_supply_items_order ON supply_items(order_id, status);

CREATE TABLE IF NOT EXISTS content_cycles (
  owner_id TEXT NOT NULL,
  episode_key TEXT NOT NULL,
  asset_key TEXT,
  language TEXT,
  category TEXT,
  download_state TEXT NOT NULL DEFAULT 'REQUESTED',
  local_state TEXT NOT NULL DEFAULT 'UNKNOWN',
  content_id TEXT,
  cleanup_state TEXT NOT NULL DEFAULT 'NONE',
  updated_at TEXT NOT NULL,
  PRIMARY KEY(owner_id, episode_key)
);
CREATE INDEX IF NOT EXISTS idx_content_cycles_content ON content_cycles(owner_id, content_id);

CREATE TABLE IF NOT EXISTS publish_coverage (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  episode_key TEXT NOT NULL,
  content_id TEXT,
  account_id TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'PUBLISHED',
  job_id TEXT,
  result_url TEXT,
  published_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'publisher',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(owner_id, episode_key, account_id)
);
CREATE INDEX IF NOT EXISTS idx_publish_coverage_owner ON publish_coverage(owner_id, episode_key);

CREATE TABLE IF NOT EXISTS cleanup_ledger (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  content_id TEXT,
  episode_key TEXT,
  asset_key TEXT,
  state TEXT NOT NULL DEFAULT 'PENDING',
  reason TEXT,
  target_accounts_json TEXT NOT NULL DEFAULT '[]',
  ack_json TEXT,
  disk_freed_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cleanup_ledger_owner ON cleanup_ledger(owner_id, created_at);

CREATE TABLE IF NOT EXISTS job_submissions (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 0,
  account_id TEXT,
  platform TEXT,
  status TEXT,
  result_url TEXT,
  platform_post_id TEXT,
  error_code TEXT,
  error_message TEXT,
  submitted_at TEXT,
  finished_at TEXT,
  detail_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_job_submissions_job ON job_submissions(job_id, attempt);
CREATE INDEX IF NOT EXISTS idx_job_submissions_owner ON job_submissions(owner_id, created_at);

-- v1.5 成本护栏：清理按 created_at、租约回收、批次对账、R2 清理的索引补齐。
CREATE INDEX IF NOT EXISTS idx_job_events_created ON job_events(created_at);
CREATE INDEX IF NOT EXISTS idx_evidence_created ON evidence(created_at);
CREATE INDEX IF NOT EXISTS idx_job_submissions_created ON job_submissions(created_at);
CREATE INDEX IF NOT EXISTS idx_jobs_owner_status_lease ON jobs(owner_id, status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_jobs_owner_status_success ON jobs(owner_id, status, account_id, content_id);
CREATE INDEX IF NOT EXISTS idx_jobs_owner_platform_error_finished ON jobs(owner_id, platform, error_code, finished_at);
CREATE INDEX IF NOT EXISTS idx_jobs_status_publish ON jobs(status, publish_at);
CREATE INDEX IF NOT EXISTS idx_checks_owner_status_lease ON account_checks(owner_id, status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_bind_owner_status_expires ON bind_sessions(owner_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_batches_status_updated ON batches(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_contents_relay_updated ON contents(relay_status, updated_at);
`;

// 注意：不能缓存跨请求的 Promise（Workers 会报“promise created by a request that has since ended”），
// 只缓存“已完成”布尔标记；冷启动并发请求各自执行幂等 DDL。
let schemaReady = false;

export async function ensureSchema(env: Env): Promise<void> {
  if (schemaReady) return;
  await initSchema(env);
  schemaReady = true;
}

async function initSchema(env: Env): Promise<void> {
  // D1 exec 支持多语句 DDL
  try {
    await env.DB.exec(SCHEMA_SQL);
  } catch (error) {
    // 某些 D1 版本 exec 对大 SQL 敏感，逐条执行兜底
    const statements = SCHEMA_SQL.split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const stmt of statements) {
      try {
        await env.DB.prepare(stmt).run();
      } catch (inner) {
        console.warn('[schema] statement failed', stmt.slice(0, 80), inner);
      }
    }
  }

  // 增量字段（已有库升级用，重复执行安全）
  await ensureColumn(env, 'accounts', 'languages_json', "TEXT NOT NULL DEFAULT '[]'");
  await ensureColumn(env, 'contents', 'source', 'TEXT');
  await ensureColumn(env, 'contents', 'source_ref', 'TEXT');
  await ensureColumn(env, 'contents', 'language', 'TEXT');
  await ensureColumn(env, 'contents', 'drama_key', 'TEXT');
  await ensureColumn(env, 'contents', 'cover_path', 'TEXT');
  await ensureColumn(env, 'contents', 'promo_go_url', 'TEXT');
  await ensureColumn(env, 'contents', 'promo_landing_url', 'TEXT');
  await ensureColumn(env, 'contents', 'owner_sub_id', 'TEXT');
  await ensureColumn(env, 'contents', 'dub_source', 'TEXT');
  await ensureColumn(env, 'contents', 'apex_source', 'TEXT');
  await ensureColumn(env, 'contents', 'apex_base_id', 'TEXT');
  await ensureColumn(env, 'contents', 'storage_state', "TEXT NOT NULL DEFAULT 'READY'");
  await ensureColumn(env, 'contents', 'purged_at', 'TEXT');
  await ensureColumn(env, 'contents', 'attribution_ready', 'INTEGER NOT NULL DEFAULT 1');
  await ensureColumn(env, 'jobs', 'publish_at', 'TEXT');
  await ensureColumn(env, 'jobs', 'plan_id', 'TEXT');
  await ensureColumn(env, 'plans', 'session_id', 'TEXT');
  await ensureColumn(env, 'jobs', 'session_id', 'TEXT');
  await ensureColumn(env, 'plan_items', 'quota_kind', "TEXT NOT NULL DEFAULT 'base'");
  await ensureColumn(env, 'plan_items', 'schedule_slot_id', 'TEXT');
  await ensureColumn(env, 'account_quota_ledger', 'reserved_dramas', 'INTEGER NOT NULL DEFAULT 0');
  await ensureColumn(env, 'account_quota_ledger', 'reserved_clips', 'INTEGER NOT NULL DEFAULT 0');
  await ensureColumn(env, 'schedule_slots', 'visibility', 'TEXT');
  await ensureColumn(env, 'jobs', 'cancel_requested', 'INTEGER NOT NULL DEFAULT 0');
  await ensureColumn(env, 'jobs', 'cancel_requested_at', 'TEXT');
  await ensureColumn(env, 'jobs', 'archived_at', 'TEXT');
  await ensureColumn(env, 'publish_sessions', 'archived_at', 'TEXT');
  await ensureColumn(env, 'jobs', 'last_submit_at', 'TEXT');
  await ensureColumn(env, 'jobs', 'platform_post_id', 'TEXT');
  await ensureColumn(env, 'jobs', 'media_json', 'TEXT');
  await ensureColumn(env, 'jobs', 'readback_json', 'TEXT');
  await ensureColumn(env, 'jobs', 'baseline_json', 'TEXT');
  await ensureColumn(env, 'jobs', 'confirmed_at', 'TEXT');
  await ensureColumn(env, 'jobs', 'confirmed_by', 'TEXT');
  await ensureColumn(env, 'jobs', 'confirm_note', 'TEXT');
  await ensureColumn(env, 'jobs', 'queue_wait_ms', 'INTEGER NOT NULL DEFAULT 0');
  await ensureColumn(env, 'jobs', 'platform_wait_ms', 'INTEGER NOT NULL DEFAULT 0');
  await ensureColumn(env, 'devices', 'last_account_check_sweep_at', 'TEXT');
  await ensureColumn(env, 'devices', 'extension_build_hash', 'TEXT');
  await ensureColumn(env, 'accounts', 'quota_limited_until', 'TEXT');
  await ensureColumn(env, 'accounts', 'quota_reason', 'TEXT');
  await ensureColumn(env, 'accounts', 'quota_platform', 'TEXT');
  await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_plans_session ON plans(session_id)`).run().catch(() => undefined);
  await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_schedule_slots_item ON schedule_slots(plan_item_id)`).run().catch(() => undefined);
  await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_jobs_session ON jobs(session_id)`).run().catch(() => undefined);
  await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_jobs_plan ON jobs(plan_id, publish_at)`).run().catch(() => undefined);
  await env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_plan_items_owner ON plan_items(owner_id, publish_at)`).run().catch(() => undefined);

  const ts = nowIso();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (1, ?)`
  )
    .bind(ts)
    .run();

  const existing = await env.DB.prepare(`SELECT id, password_hash FROM users WHERE username = ?`)
    .bind('admin')
    .first<{ id: string; password_hash: string }>();
  if (!existing) {
    const hash = await hashPassword('admin2026');
    await env.DB.prepare(
      `INSERT OR IGNORE INTO users (id, username, password_hash, role, created_at, updated_at)
       VALUES (?, ?, ?, 'admin', ?, ?)`
    )
      .bind(newIdSafe('usr'), 'admin', hash, ts, ts)
      .run();
  }

  // 确保默认管理员 owner 下的设置存在
  const admin = await env.DB.prepare(`SELECT id FROM users WHERE username = ?`).bind('admin').first<{ id: string }>();
  if (admin) {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO settings (owner_id, key, value_json, updated_at) VALUES (?, 'defaults', ?, ?)`
    )
      .bind(
        admin.id,
        JSON.stringify({ maxConcurrent: 2, intervalMin: 60, intervalMax: 180, relayEnabled: false }),
        ts
      )
      .run();
  }
}

async function ensureColumn(env: Env, table: string, column: string, ddl: string): Promise<void> {
  try {
    const info = await env.DB.prepare(`PRAGMA table_info(${table})`).all<any>();
    const cols = (info.results || []).map((r: any) => String(r.name));
    if (cols.includes(column)) return;
    await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`).run();
  } catch (error) {
    console.warn(`[schema] ensureColumn ${table}.${column} failed`, error);
  }
}

export function newIdSafe(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
}

export async function hashToken(token: string): Promise<string> {
  return sha256Hex(`streamx-token:${token}`);
}

export async function issueSessionToken(): Promise<{ token: string; tokenHash: string }> {
  const token = randomToken(32);
  return { token, tokenHash: await hashToken(token) };
}

export async function issueDeviceToken(): Promise<{ token: string; tokenHash: string }> {
  const token = randomToken(32);
  return { token, tokenHash: await hashToken(token) };
}

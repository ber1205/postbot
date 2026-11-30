/**
 * PostBot Local 控制面数据库（Phase 0）
 * 使用 Node 内置 node:sqlite，单文件存储，WAL 模式。
 */
import { DatabaseSync } from 'node:sqlite';
import { cpSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';

export const nowIso = () => new Date().toISOString();
export const uuid = () => randomUUID();
export const sha256 = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex');

/** 程序自带的旧数据目录（升级前位置） */
const LEGACY_DATA_DIR = fileURLToPath(new URL('../data/', import.meta.url));

function ensureWritable(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true });
    const probe = join(dir, '.postbot-write-test');
    writeFileSync(probe, '');
    unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

function withSep(dir: string): string {
  return dir.endsWith(sep) ? dir : `${dir}${sep}`;
}

function resolveDataDir(): string {
  if (process.env.POSTBOT_DATA_DIR) {
    return withSep(process.env.POSTBOT_DATA_DIR.replace(/[\\/]+$/, ''));
  }
  const candidates: string[] = [];
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    candidates.push(`${process.env.LOCALAPPDATA}${sep}PostBot-Local${sep}data`);
  }
  candidates.push(LEGACY_DATA_DIR);
  for (const dir of candidates) {
    if (ensureWritable(dir)) return withSep(dir);
  }
  console.warn('[db] 用户目录不可写，回退到程序目录 data');
  return LEGACY_DATA_DIR;
}

/**
 * 数据默认放在用户目录，不随程序解压目录变化。
 * 首次升级时把旧的 apps/control/data 迁移过去，避免登录态丢失。
 */
export const DATA_DIR = resolveDataDir();
if (
  DATA_DIR !== LEGACY_DATA_DIR &&
  !existsSync(join(DATA_DIR, 'postbot.db')) &&
  existsSync(join(LEGACY_DATA_DIR, 'postbot.db'))
) {
  try {
    cpSync(LEGACY_DATA_DIR, DATA_DIR, { recursive: true });
  } catch (error) {
    console.warn('[db] 迁移旧数据目录失败，继续使用新目录', error);
  }
}

export const VIDEO_DIR = `${DATA_DIR}videos`;
export const COVER_DIR = `${DATA_DIR}covers`;
export const EVIDENCE_DIR = `${DATA_DIR}evidence`;
export const CHECK_EVIDENCE_DIR = `${DATA_DIR}checks`;

export const PLATFORMS = ['youtube', 'facebook', 'instagram', 'tiktok'] as const;

/** 每个平台的默认发布目标类型 */
const TARGET_TYPE: Record<string, string> = {
  youtube: 'channel',
  facebook: 'page',
  instagram: 'account',
  tiktok: 'account',
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS profile (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  user_data_dir TEXT NOT NULL,
  browser_path TEXT,
  status TEXT NOT NULL DEFAULT 'OFFLINE',
  concurrency INTEGER NOT NULL DEFAULT 1,
  daily_limit INTEGER NOT NULL DEFAULT 10,
  proxy_url TEXT,
  last_check_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_account (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  display_name TEXT,
  target_type TEXT NOT NULL DEFAULT 'account',
  target_id TEXT,
  target_name TEXT,
  status TEXT NOT NULL DEFAULT 'UNKNOWN',
  last_check_at TEXT,
  last_online_at TEXT,
  last_check_id TEXT,
  last_check_status TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(profile_id, platform, target_type, target_id)
);

CREATE TABLE IF NOT EXISTS content (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT,
  video_path TEXT NOT NULL,
  cover_path TEXT,
  video_size INTEGER NOT NULL,
  duration_ms INTEGER,
  video_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'READY',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS content_variant (
  id TEXT PRIMARY KEY,
  content_id TEXT NOT NULL REFERENCES content(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  title TEXT,
  description TEXT,
  cover_path TEXT,
  visibility TEXT,
  extra_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(content_id, platform)
);

CREATE TABLE IF NOT EXISTS batch (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'DRAFT',
  total_jobs INTEGER NOT NULL DEFAULT 0,
  success_jobs INTEGER NOT NULL DEFAULT 0,
  failed_jobs INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS job (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES batch(id) ON DELETE CASCADE,
  content_id TEXT NOT NULL REFERENCES content(id),
  platform TEXT NOT NULL,
  profile_id TEXT NOT NULL REFERENCES profile(id),
  platform_account_id TEXT REFERENCES platform_account(id),
  status TEXT NOT NULL DEFAULT 'PENDING',
  priority INTEGER NOT NULL DEFAULT 100,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  scheduled_at TEXT,
  assigned_at TEXT,
  started_at TEXT,
  finished_at TEXT,
  result_url TEXT,
  error_code TEXT,
  error_message TEXT,
  idempotency_key TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_job_status ON job(status, priority, created_at);
CREATE INDEX IF NOT EXISTS idx_job_profile ON job(profile_id, status);
CREATE INDEX IF NOT EXISTS idx_job_batch ON job(batch_id, status);
CREATE INDEX IF NOT EXISTS idx_job_account ON job(platform_account_id, status);

CREATE TABLE IF NOT EXISTS job_log (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES job(id) ON DELETE CASCADE,
  level TEXT NOT NULL,
  step TEXT,
  message TEXT NOT NULL,
  detail_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES job(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  path TEXT NOT NULL,
  mime TEXT,
  size INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_session (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE,
  instance_id TEXT,
  token_hash TEXT NOT NULL,
  extension_version TEXT,
  capabilities_json TEXT,
  last_seen_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(profile_id)
);

CREATE TABLE IF NOT EXISTS account_check (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES platform_account(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 2,
  next_attempt_at TEXT,
  requested_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  result_json TEXT,
  error_code TEXT,
  error_message TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_check_profile_status ON account_check(profile_id, status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_check_account ON account_check(account_id, requested_at);

CREATE TABLE IF NOT EXISTS check_evidence (
  id TEXT PRIMARY KEY,
  check_id TEXT NOT NULL REFERENCES account_check(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  path TEXT NOT NULL,
  mime TEXT,
  size INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_setting (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export type DB = DatabaseSync;

export function openDb(): DB {
  mkdirSync(VIDEO_DIR, { recursive: true });
  mkdirSync(COVER_DIR, { recursive: true });
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  mkdirSync(CHECK_EVIDENCE_DIR, { recursive: true });

  const db = new DatabaseSync(`${DATA_DIR}postbot.db`);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  db.exec(
    `INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (1, '${nowIso()}');`
  );
  migrate(db);
  seed(db);
  return db;
}

/** 兼容已有数据库：按需补充新列 */
function migrate(db: DB) {
  const ensureColumn = (table: string, column: string, ddl: string) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as any[];
    if (!cols.some((c) => c.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    }
  };
  ensureColumn('platform_account', 'last_online_at', 'TEXT');
  ensureColumn('platform_account', 'last_check_id', 'TEXT');
  ensureColumn('platform_account', 'last_check_status', 'TEXT');
  ensureColumn('agent_session', 'instance_id', 'TEXT');
  db.exec(
    `INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (2, '${nowIso()}');`
  );
}

/** 种子数据：Profile A/B，每个 Profile 4 个平台账号，默认 dev token。 */
function seed(db: DB) {
  const ts = nowIso();
  const profiles = [
    { id: 'A', name: 'A', dir: 'profiles/A' },
    { id: 'B', name: 'B', dir: 'profiles/B' },
  ];

  const insertProfile = db.prepare(
    `INSERT OR IGNORE INTO profile
     (id, name, user_data_dir, status, concurrency, daily_limit, created_at, updated_at)
     VALUES (?, ?, ?, 'OFFLINE', 1, 10, ?, ?)`
  );
  const insertAccount = db.prepare(
    `INSERT OR IGNORE INTO platform_account
     (id, profile_id, platform, target_type, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'UNKNOWN', ?, ?)`
  );
  const insertSetting = db.prepare(
    `INSERT OR IGNORE INTO app_setting (key, value_json, updated_at) VALUES (?, ?, ?)`
  );

  for (const p of profiles) {
    insertProfile.run(p.id, p.name, p.dir, ts, ts);
    for (const platform of PLATFORMS) {
      // 使用确定性 ID，避免每次启动重复插入（SQLite 中 NULL 不参与唯一性比较）
      insertAccount.run(`${p.id}-${platform}`, p.id, platform, TARGET_TYPE[platform] ?? 'account', ts, ts);
    }
    insertSetting.run(`agent_token:${p.id}`, JSON.stringify(`dev-token-${p.id}`), ts);
  }
}

export function getSetting(db: DB, key: string): any {
  const row = db.prepare('SELECT value_json FROM app_setting WHERE key = ?').get(key) as
    | { value_json: string }
    | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.value_json);
  } catch {
    return null;
  }
}

export function setSetting(db: DB, key: string, value: any) {
  db.prepare(
    `INSERT INTO app_setting (key, value_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  ).run(key, JSON.stringify(value), nowIso());
}

export const TERMINAL_STATUSES = [
  'SUCCESS',
  'FAILED',
  'NEEDS_MANUAL',
  'NEEDS_LOGIN',
  'UNVERIFIED',
  'CANCELLED',
];

export const ACTIVE_STATUSES = [
  'ASSIGNED',
  'OPENING',
  'UPLOADING',
  'FILLING',
  'SUBMITTING',
  'VERIFYING',
];

/** 任务终态后刷新批次统计与状态 */
export function refreshBatch(db: DB, batchId: string) {
  const stat = db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'SUCCESS' THEN 1 ELSE 0 END) AS success,
         SUM(CASE WHEN status IN ('FAILED','NEEDS_MANUAL','NEEDS_LOGIN','UNVERIFIED','CANCELLED') THEN 1 ELSE 0 END) AS failed,
         SUM(CASE WHEN status IN ('PENDING','ASSIGNED','OPENING','UPLOADING','FILLING','SUBMITTING','VERIFYING') THEN 1 ELSE 0 END) AS pending
       FROM job WHERE batch_id = ?`
    )
    .get(batchId) as any;

  const total = Number(stat?.total ?? 0);
  const success = Number(stat?.success ?? 0);
  const failed = Number(stat?.failed ?? 0);
  const pending = Number(stat?.pending ?? 0);

  const batch = db.prepare('SELECT status FROM batch WHERE id = ?').get(batchId) as any;
  let status = batch?.status ?? 'QUEUED';
  if (status !== 'DRAFT' && status !== 'PAUSED' && status !== 'CANCELLED') {
    if (total > 0 && pending === 0) {
      status = failed === 0 ? 'COMPLETED' : success === 0 ? 'FAILED' : 'PARTIAL_FAILED';
    } else if (status === 'QUEUED') {
      status = 'RUNNING';
    }
  }

  db.prepare(
    `UPDATE batch SET total_jobs = ?, success_jobs = ?, failed_jobs = ?, status = ?,
       started_at = COALESCE(started_at, CASE WHEN ? = 'RUNNING' THEN ? ELSE NULL END),
       finished_at = CASE WHEN ? IN ('COMPLETED','PARTIAL_FAILED','FAILED','CANCELLED') THEN ? ELSE finished_at END
     WHERE id = ?`
  ).run(total, success, failed, status, status, nowIso(), status, nowIso(), batchId);
}

export function addLog(
  db: DB,
  jobId: string,
  level: string,
  step: string | null,
  message: string,
  detail?: any
) {
  db.prepare(
    `INSERT INTO job_log (id, job_id, level, step, message, detail_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(uuid(), jobId, level, step, message, detail ? JSON.stringify(detail) : null, nowIso());
}

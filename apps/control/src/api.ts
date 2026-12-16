/**
 * 控制面业务 API（Profile / 账号 / 内容 / 批次 / 任务）。
 */
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { extname } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DB } from './db.ts';
import {
  CHECK_EVIDENCE_DIR,
  COVER_DIR,
  EVIDENCE_DIR,
  PLATFORMS,
  TERMINAL_STATUSES,
  VIDEO_DIR,
  addLog,
  nowIso,
  refreshBatch,
  setSetting,
  sha256,
  todayStartIso,
  uuid,
} from './db.ts';
import {
  parseMultipart,
  queryInt,
  readBody,
  readJson,
  sendError,
  sendJson,
  sendNoContent,
} from './http.ts';
import { closeProfileBrowser, launchProfileBrowser, syncBrowserStatus } from './browser.ts';

const MAX_VIDEO_BYTES = 256 * 1024 * 1024;
const VIDEO_EXT = new Set(['.mp4', '.mov', '.webm', '.m4v']);
const COVER_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const PROFILE_ID_RE = /^[A-Za-z0-9_-]{1,16}$/;
const TARGET_TYPE: Record<string, string> = {
  youtube: 'channel',
  facebook: 'page',
  instagram: 'account',
  tiktok: 'account',
};
const ACCOUNT_STATUSES = ['UNKNOWN', 'CHECKING', 'ONLINE', 'NEEDS_LOGIN', 'CHECK_FAILED', 'OFFLINE'];
const VIDEO_MIME_EXT: Record<string, string> = {
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'video/x-m4v': '.m4v',
};
const IMAGE_MIME_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
};

function safeExt(filename: string, allowed: Set<string>, fallback: string) {
  const ext = extname(filename || '').toLowerCase();
  return allowed.has(ext) ? ext : fallback;
}

function isPlatform(value: unknown): value is (typeof PLATFORMS)[number] {
  return typeof value === 'string' && (PLATFORMS as readonly string[]).includes(value);
}

function intInRange(value: unknown, min: number, max: number): number | null {
  const num = Number(value);
  if (!Number.isInteger(num) || num < min || num > max) return null;
  return num;
}

function removeFileQuietly(path: string | null | undefined) {
  if (!path) return;
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch (error) {
    console.warn('[api] 删除文件失败', path, error);
  }
}

export async function handleApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  db: DB
): Promise<boolean> {
  const method = req.method || 'GET';
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]

  if (parts[1] === 'profiles') return handleProfiles(req, res, url, db, parts, method);
  if (parts[1] === 'accounts') return handleAccounts(req, res, url, db, parts, method);
  if (parts[1] === 'contents') return handleContents(req, res, url, db, parts, method);
  if (parts[1] === 'batches') return handleBatches(req, res, url, db, parts, method);
  if (parts[1] === 'jobs') return handleJobs(req, res, url, db, parts, method);
  if (parts[1] === 'evidence') return handleEvidenceFile(res, db, parts, method, 'evidence');
  if (parts[1] === 'check-evidence') {
    return handleEvidenceFile(res, db, parts, method, 'check_evidence');
  }

  sendError(res, 404, 'E_NOT_FOUND', `未找到接口 ${method} ${url.pathname}`);
  return true;
}

// ---------------- Profile ----------------

async function handleProfiles(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  db: DB,
  parts: string[],
  method: string
): Promise<boolean> {
  if (parts.length === 2 && method === 'GET') {
    // 让界面状态与真实浏览器进程保持一致（含控制面重启、手动关闭浏览器等情况）
    try {
      await syncBrowserStatus(db);
    } catch (error) {
      console.warn('[api] syncBrowserStatus failed', error);
    }
    const todayStart = todayStartIso();
    const rows = db
      .prepare(
        `SELECT p.*,
                (SELECT COUNT(*) FROM platform_account a WHERE a.profile_id = p.id) AS account_count,
                (SELECT COUNT(*) FROM job j WHERE j.profile_id = p.id AND j.status IN ('PENDING','ASSIGNED','OPENING','UPLOADING','FILLING','SUBMITTING','VERIFYING')) AS pending_jobs,
                (SELECT COUNT(*) FROM job j WHERE j.profile_id = p.id AND j.started_at IS NOT NULL AND j.started_at >= ? AND j.status != 'CANCELLED') AS today_sent
         FROM profile p ORDER BY p.created_at, p.id`
      )
      .all(todayStart);
    const result = (rows as any[]).map((row) => {
      const tokenRow = db
        .prepare('SELECT value_json FROM app_setting WHERE key = ?')
        .get(`agent_token:${row.id}`) as any;
      let token: string | null = null;
      if (tokenRow) {
        try {
          token = JSON.parse(tokenRow.value_json);
        } catch {
          token = null;
        }
      }
      const session = db
        .prepare('SELECT instance_id, extension_version, last_seen_at FROM agent_session WHERE profile_id = ?')
        .get(row.id) as any;
      const lastSeen = session?.last_seen_at ? Date.parse(session.last_seen_at) : 0;
      return {
        ...row,
        token,
        agent_online: Boolean(lastSeen && Date.now() - lastSeen < 90_000),
        agent_last_seen: session?.last_seen_at ?? null,
        agent_instance: session?.instance_id ?? null,
        extension_version: session?.extension_version ?? null,
      };
    });
    sendJson(res, 200, { items: result });
    return true;
  }

  const id = parts[2];
  if (parts.length === 3 && method === 'GET') {
    const row = db.prepare('SELECT * FROM profile WHERE id = ?').get(id);
    if (!row) {
      sendError(res, 404, 'E_PROFILE_NOT_FOUND', 'Profile 不存在', { id });
      return true;
    }
    sendJson(res, 200, row);
    return true;
  }

  if (parts.length === 3 && method === 'PATCH') {
    const existing = db.prepare('SELECT * FROM profile WHERE id = ?').get(id) as any;
    if (!existing) {
      sendError(res, 404, 'E_PROFILE_NOT_FOUND', 'Profile 不存在', { id });
      return true;
    }
    const body = await readJson(req).catch(() => ({}));
    const sets: string[] = [];
    const values: any[] = [];

    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (!name) {
        sendError(res, 400, 'E_BAD_NAME', 'Profile 名称不能为空');
        return true;
      }
      if (name.length > 40) {
        sendError(res, 400, 'E_BAD_NAME', 'Profile 名称不能超过 40 个字符');
        return true;
      }
      const dup = db
        .prepare('SELECT id FROM profile WHERE name = ? AND id != ?')
        .get(name, id) as any;
      if (dup) {
        sendError(res, 409, 'E_PROFILE_NAME_TAKEN', `名称「${name}」已被其他 Profile 使用`, {
          id: dup.id,
        });
        return true;
      }
      sets.push('name = ?');
      values.push(name);
    }
    if (body.status !== undefined) {
      const status = String(body.status).toUpperCase();
      if (!['OFFLINE', 'DISABLED'].includes(status)) {
        sendError(res, 400, 'E_BAD_STATUS', 'status 仅支持 OFFLINE 或 DISABLED');
        return true;
      }
      sets.push('status = ?');
      values.push(status);
    }
    if (body.concurrency !== undefined) {
      const concurrency = intInRange(body.concurrency, 1, 5);
      if (concurrency === null) {
        sendError(res, 400, 'E_BAD_CONCURRENCY', '并发数需为 1-5 的整数');
        return true;
      }
      sets.push('concurrency = ?');
      values.push(concurrency);
    }
    if (body.daily_limit !== undefined) {
      const dailyLimit = intInRange(body.daily_limit, 0, 1000);
      if (dailyLimit === null) {
        sendError(res, 400, 'E_BAD_DAILY_LIMIT', '每日上限需为 0-1000 的整数（0 表示不限制）');
        return true;
      }
      sets.push('daily_limit = ?');
      values.push(dailyLimit);
    }
    if (body.browser_path !== undefined) {
      sets.push('browser_path = ?');
      values.push(body.browser_path ? String(body.browser_path) : null);
    }
    if (body.proxy_url !== undefined) {
      sets.push('proxy_url = ?');
      values.push(body.proxy_url ? String(body.proxy_url) : null);
    }

    if (!sets.length) {
      sendError(res, 400, 'E_NO_FIELDS', '没有可更新字段');
      return true;
    }
    values.push(nowIso(), id);
    db.prepare(`UPDATE profile SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...values);
    sendJson(res, 200, db.prepare('SELECT * FROM profile WHERE id = ?').get(id));
    return true;
  }

  // POST /api/profiles/:id/launch | close
  if (parts.length === 4 && method === 'POST' && (parts[3] === 'launch' || parts[3] === 'close')) {
    try {
      if (parts[3] === 'launch') {
        const result = await launchProfileBrowser(db, id);
        sendJson(res, 200, { ok: true, id, ...result });
      } else {
        const result = await closeProfileBrowser(db, id);
        sendJson(res, 200, { ok: true, id, ...result });
      }
    } catch (error: any) {
      sendError(res, error?.status || 500, error?.code || 'E_BROWSER', error?.message || '浏览器操作失败');
    }
    return true;
  }

  if (parts.length === 2 && method === 'POST') {
    const body = await readJson(req).catch(() => ({}));
    const ts = nowIso();

    let id: string;
    if (body.id !== undefined && String(body.id).trim() !== '') {
      id = String(body.id).trim();
      if (!PROFILE_ID_RE.test(id)) {
        sendError(res, 400, 'E_BAD_PROFILE_ID', 'Profile 标识仅支持 1-16 位字母、数字、下划线或短横线');
        return true;
      }
    } else {
      id = `P${uuid().slice(0, 8)}`;
    }
    if (db.prepare('SELECT id FROM profile WHERE id = ?').get(id)) {
      sendError(res, 409, 'E_PROFILE_EXISTS', `Profile「${id}」已存在`, { id });
      return true;
    }

    const name = String(body.name ?? id).trim() || id;
    if (name.length > 40) {
      sendError(res, 400, 'E_BAD_NAME', 'Profile 名称不能超过 40 个字符');
      return true;
    }
    if (db.prepare('SELECT id FROM profile WHERE name = ?').get(name)) {
      sendError(res, 409, 'E_PROFILE_NAME_TAKEN', `名称「${name}」已被使用`);
      return true;
    }

    const concurrency = body.concurrency === undefined ? 1 : intInRange(body.concurrency, 1, 5);
    if (concurrency === null) {
      sendError(res, 400, 'E_BAD_CONCURRENCY', '并发数需为 1-5 的整数');
      return true;
    }
    const dailyLimit = body.dailyLimit === undefined ? 0 : intInRange(body.dailyLimit, 0, 1000);
    if (dailyLimit === null) {
      sendError(res, 400, 'E_BAD_DAILY_LIMIT', '每日上限需为 0-1000 的整数（0 表示不限制）');
      return true;
    }

    try {
      db.exec('BEGIN');
      db.prepare(
        `INSERT INTO profile (id, name, user_data_dir, browser_path, status, concurrency, daily_limit, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'OFFLINE', ?, ?, ?, ?)`
      ).run(
        id,
        name,
        body.userDataDir || `profiles/${id}`,
        body.browserPath || null,
        concurrency,
        dailyLimit,
        ts,
        ts
      );
      db.prepare(
        `INSERT OR IGNORE INTO app_setting (key, value_json, updated_at) VALUES (?, ?, ?)`
      ).run(`agent_token:${id}`, JSON.stringify(`dev-token-${id}`), ts);
      // 新 Profile 自动创建 4 个平台账号，避免创建后无法创建发布任务
      const insertAccount = db.prepare(
        `INSERT OR IGNORE INTO platform_account
         (id, profile_id, platform, target_type, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'UNKNOWN', ?, ?)`
      );
      for (const platform of PLATFORMS) {
        insertAccount.run(`${id}-${platform}`, id, platform, TARGET_TYPE[platform] ?? 'account', ts, ts);
      }
      db.exec('COMMIT');
    } catch (error: any) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      const message = String(error?.message || '');
      if (message.includes('UNIQUE')) {
        sendError(res, 409, 'E_PROFILE_EXISTS', 'Profile 标识或名称已存在');
      } else {
        sendError(res, 500, 'E_PROFILE_CREATE_FAILED', '创建 Profile 失败');
      }
      return true;
    }

    sendJson(res, 201, db.prepare('SELECT * FROM profile WHERE id = ?').get(id));
    return true;
  }

  sendError(res, 405, 'E_METHOD_NOT_ALLOWED', '不支持的方法');
  return true;
}

// ---------------- Account ----------------

/** 回收长时间无人领取/执行的检测，避免账号永久停在 CHECKING */
export function recoverOrphanChecks(db: DB) {
  const ts = nowIso();
  const recover = (rows: any[], message: string) => {
    for (const row of rows) {
      db.prepare(
        `UPDATE account_check SET status = 'FAILED', finished_at = ?, error_code = 'E_CHECK_ORPHAN',
           error_message = ?, updated_at = ? WHERE id = ? AND status IN ('PENDING','RUNNING')`
      ).run(ts, message, ts, row.id);
      db.prepare(
        `UPDATE platform_account SET status = 'CHECK_FAILED', last_check_at = ?,
           last_check_status = 'FAILED', last_error = ?, updated_at = ?
         WHERE id = ? AND last_check_id = ?`
      ).run(ts, message, ts, row.account_id, row.id);
    }
  };

  // PENDING 使用 updated_at 判断，避免尚未到重试时间的 INCONCLUSIVE 检测被误回收
  recover(
    db
      .prepare(
        `SELECT id, account_id FROM account_check
         WHERE status = 'PENDING' AND updated_at < ?`
      )
      .all(new Date(Date.now() - 120_000).toISOString()) as any[],
    'Agent 未响应，检测已取消'
  );
  recover(
    db
      .prepare(
        `SELECT id, account_id FROM account_check
         WHERE status = 'RUNNING' AND started_at < ?`
      )
      .all(new Date(Date.now() - 300_000).toISOString()) as any[],
    '检测超时，已取消'
  );
}

async function handleAccounts(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  db: DB,
  parts: string[],
  method: string
): Promise<boolean> {
  if (parts.length === 2 && method === 'GET') {
    recoverOrphanChecks(db);
    const profileId = url.searchParams.get('profileId');
    const rows = profileId
      ? db
          .prepare('SELECT * FROM platform_account WHERE profile_id = ? ORDER BY platform')
          .all(profileId)
      : db.prepare('SELECT * FROM platform_account ORDER BY profile_id, platform').all();
    sendJson(res, 200, { items: rows });
    return true;
  }

  if (parts.length === 2 && method === 'POST') {
    const body = await readJson(req).catch(() => ({}));
    if (!body.profileId || !body.platform) {
      sendError(res, 400, 'E_BAD_REQUEST', 'profileId 与 platform 必填');
      return true;
    }
    if (!isPlatform(body.platform)) {
      sendError(res, 400, 'E_BAD_PLATFORM', `不支持的平台 ${body.platform}`);
      return true;
    }
    if (!db.prepare('SELECT id FROM profile WHERE id = ?').get(body.profileId)) {
      sendError(res, 404, 'E_PROFILE_NOT_FOUND', 'Profile 不存在', { profileId: body.profileId });
      return true;
    }
    const dupPlatform = db
      .prepare('SELECT id FROM platform_account WHERE profile_id = ? AND platform = ? LIMIT 1')
      .get(body.profileId, body.platform) as any;
    if (dupPlatform) {
      sendError(res, 409, 'E_ACCOUNT_EXISTS', '该 Profile 已存在相同平台的账号', {
        id: dupPlatform.id,
      });
      return true;
    }
    const id = body.id ? String(body.id) : uuid();
    if (db.prepare('SELECT id FROM platform_account WHERE id = ?').get(id)) {
      sendError(res, 409, 'E_ACCOUNT_EXISTS', '账号 ID 已存在', { id });
      return true;
    }
    db.prepare(
      `INSERT INTO platform_account
       (id, profile_id, platform, display_name, target_type, target_id, target_name, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'UNKNOWN', ?, ?)`
    ).run(
      id,
      body.profileId,
      body.platform,
      body.displayName ?? null,
      body.targetType || TARGET_TYPE[body.platform] || 'account',
      body.targetId ?? null,
      body.targetName ?? null,
      nowIso(),
      nowIso()
    );
    sendJson(res, 201, db.prepare('SELECT * FROM platform_account WHERE id = ?').get(id));
    return true;
  }

  const id = parts[2];
  if (parts.length === 3 && method === 'GET') {
    const row = db.prepare('SELECT * FROM platform_account WHERE id = ?').get(id);
    if (!row) {
      sendError(res, 404, 'E_ACCOUNT_NOT_FOUND', '账号不存在', { id });
      return true;
    }
    sendJson(res, 200, row);
    return true;
  }

  if (parts.length === 3 && method === 'PATCH') {
    const existing = db.prepare('SELECT * FROM platform_account WHERE id = ?').get(id);
    if (!existing) {
      sendError(res, 404, 'E_ACCOUNT_NOT_FOUND', '账号不存在', { id });
      return true;
    }
    const body = await readJson(req).catch(() => ({}));
    const sets: string[] = [];
    const values: any[] = [];
    for (const key of ['display_name', 'target_type', 'target_id', 'target_name']) {
      if (body[key] !== undefined) {
        sets.push(`${key} = ?`);
        values.push(body[key]);
      }
    }
    if (body.status !== undefined) {
      const status = String(body.status).toUpperCase();
      if (!ACCOUNT_STATUSES.includes(status)) {
        sendError(res, 400, 'E_BAD_STATUS', `非法账号状态 ${body.status}`);
        return true;
      }
      sets.push('status = ?');
      values.push(status);
    }
    if (!sets.length) {
      sendError(res, 400, 'E_NO_FIELDS', '没有可更新字段');
      return true;
    }
    values.push(nowIso(), id);
    db.prepare(
      `UPDATE platform_account SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`
    ).run(...values);
    sendJson(res, 200, db.prepare('SELECT * FROM platform_account WHERE id = ?').get(id));
    return true;
  }

  if (parts.length === 4 && parts[3] === 'check' && method === 'POST') {
    recoverOrphanChecks(db);
    const row = db.prepare('SELECT * FROM platform_account WHERE id = ?').get(id) as any;
    if (!row) {
      sendError(res, 404, 'E_ACCOUNT_NOT_FOUND', '账号不存在', { id });
      return true;
    }
    const profile = db.prepare('SELECT status FROM profile WHERE id = ?').get(row.profile_id) as any;
    if (profile?.status === 'DISABLED') {
      sendError(res, 409, 'E_PROFILE_DISABLED', '该 Profile 已被禁用，无法检测');
      return true;
    }

    // 已有进行中的检测时直接复用，避免连续点击造成检测风暴
    const active = db
      .prepare(
        `SELECT * FROM account_check WHERE account_id = ? AND status IN ('PENDING','RUNNING')
         ORDER BY requested_at DESC LIMIT 1`
      )
      .get(id) as any;
    if (active) {
      sendJson(res, 200, { ok: true, checkId: active.id, status: 'CHECKING', existing: true });
      return true;
    }

    const checkId = uuid();
    const ts = nowIso();
    db.prepare(
      `INSERT INTO account_check
       (id, account_id, profile_id, platform, status, attempt, max_attempts, requested_at, updated_at)
       VALUES (?, ?, ?, ?, 'PENDING', 0, 2, ?, ?)`
    ).run(checkId, id, row.profile_id, row.platform, ts, ts);
    db.prepare(
      `UPDATE platform_account SET status = 'CHECKING', last_check_id = ?, last_check_status = 'PENDING',
         last_error = NULL, updated_at = ? WHERE id = ?`
    ).run(checkId, ts, id);

    sendJson(res, 200, { ok: true, checkId, status: 'CHECKING' });
    return true;
  }

  // GET /api/accounts/:id/evidence —— 最近一次检测的日志与证据，供界面查看
  if (parts.length === 4 && parts[3] === 'evidence' && method === 'GET') {
    const row = db.prepare('SELECT * FROM platform_account WHERE id = ?').get(id);
    if (!row) {
      sendError(res, 404, 'E_ACCOUNT_NOT_FOUND', '账号不存在', { id });
      return true;
    }
    const check = db
      .prepare(
        `SELECT * FROM account_check WHERE account_id = ?
         ORDER BY requested_at DESC LIMIT 1`
      )
      .get(id) as any;
    const evidences = check
      ? db
          .prepare('SELECT * FROM check_evidence WHERE check_id = ? ORDER BY created_at ASC')
          .all(check.id)
      : [];
    sendJson(res, 200, { check: check ?? null, evidences });
    return true;
  }

  if (parts.length === 3 && method === 'DELETE') {
    const existing = db.prepare('SELECT * FROM platform_account WHERE id = ?').get(id);
    if (!existing) {
      sendError(res, 404, 'E_ACCOUNT_NOT_FOUND', '账号不存在', { id });
      return true;
    }
    const jobCount = db
      .prepare('SELECT COUNT(*) AS c FROM job WHERE platform_account_id = ?')
      .get(id) as any;
    if (Number(jobCount?.c ?? 0) > 0) {
      sendError(res, 409, 'E_ACCOUNT_IN_USE', '该账号已被历史任务引用，无法删除（可禁用对应 Profile）');
      return true;
    }
    db.prepare('DELETE FROM platform_account WHERE id = ?').run(id);
    sendNoContent(res);
    return true;
  }

  sendError(res, 405, 'E_METHOD_NOT_ALLOWED', '不支持的方法');
  return true;
}

// ---------------- Content ----------------

async function handleContents(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  db: DB,
  parts: string[],
  method: string
): Promise<boolean> {
  if (parts.length === 2 && method === 'GET') {
    const rows = db.prepare('SELECT * FROM content ORDER BY created_at DESC').all();
    sendJson(res, 200, { items: rows });
    return true;
  }

  if (parts.length === 2 && method === 'POST') {
    const contentType = String(req.headers['content-type'] || '');
    if (!contentType.includes('multipart/form-data')) {
      sendError(res, 415, 'E_UNSUPPORTED_MEDIA_TYPE', '请使用 multipart/form-data 上传');
      return true;
    }

    let body: Buffer;
    try {
      body = await readBody(req, MAX_VIDEO_BYTES + 8 * 1024 * 1024);
    } catch (e: any) {
      sendError(res, e?.status || 413, 'E_BODY_TOO_LARGE', '上传内容超过 256MB 限制');
      return true;
    }

    let parsed;
    try {
      parsed = parseMultipart(body, contentType);
    } catch (e: any) {
      sendError(res, 400, e?.message || 'E_BAD_MULTIPART', '上传表单解析失败');
      return true;
    }
    const videoFile =
      parsed.files.find((f) => f.name === 'video') ||
      parsed.files.find((f) => f.contentType.startsWith('video/')) ||
      parsed.files[0];
    if (!videoFile) {
      sendError(res, 400, 'E_NO_VIDEO', '缺少 video 文件');
      return true;
    }
    if (!videoFile.data.length) {
      sendError(res, 400, 'E_EMPTY_VIDEO', '视频文件为空');
      return true;
    }
    if (videoFile.data.length > MAX_VIDEO_BYTES) {
      sendError(res, 413, 'E_VIDEO_TOO_LARGE', '视频超过 256MB 限制');
      return true;
    }
    const videoExtRaw = extname(videoFile.filename || '').toLowerCase();
    const videoExt = VIDEO_EXT.has(videoExtRaw)
      ? videoExtRaw
      : VIDEO_MIME_EXT[videoFile.contentType.toLowerCase()] || '';
    if (!videoExt) {
      sendError(res, 415, 'E_UNSUPPORTED_VIDEO', '仅支持 mp4 / mov / webm / m4v 视频');
      return true;
    }

    const coverFile = parsed.files.find(
      (f) => f.name === 'cover' || f.contentType.startsWith('image/')
    );
    let coverExt = '';
    if (coverFile) {
      const coverExtRaw = extname(coverFile.filename || '').toLowerCase();
      coverExt = COVER_EXT.has(coverExtRaw)
        ? coverExtRaw
        : IMAGE_MIME_EXT[coverFile.contentType.toLowerCase()] || '';
      if (!coverExt) {
        sendError(res, 415, 'E_UNSUPPORTED_COVER', '封面仅支持 png / jpg / jpeg / webp');
        return true;
      }
      if (coverFile.data.length > 10 * 1024 * 1024) {
        sendError(res, 413, 'E_COVER_TOO_LARGE', '封面不能超过 10MB');
        return true;
      }
    }

    const id = uuid();
    const videoPath = `${VIDEO_DIR}/${id}${videoExt}`;
    writeFileSync(videoPath, videoFile.data);

    let coverPath: string | null = null;
    if (coverFile) {
      coverPath = `${COVER_DIR}/${id}${coverExt}`;
      writeFileSync(coverPath, coverFile.data);
    }

    const title =
      (parsed.fields.title || '').trim().slice(0, 200) ||
      videoFile.filename.replace(/\.[^.]+$/, '').slice(0, 200) ||
      '未命名视频';
    const description = String(parsed.fields.description || '').slice(0, 5000);
    const hash = sha256(videoFile.data);
    const ts = nowIso();

    db.prepare(
      `INSERT INTO content
       (id, title, description, video_path, cover_path, video_size, duration_ms, video_hash, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 'READY', ?, ?)`
    ).run(id, title, description, videoPath, coverPath, videoFile.data.length, hash, ts, ts);

    sendJson(res, 201, db.prepare('SELECT * FROM content WHERE id = ?').get(id));
    return true;
  }

  const id = parts[2];
  if (parts.length === 3 && method === 'GET') {
    const row = db.prepare('SELECT * FROM content WHERE id = ?').get(id);
    if (!row) {
      sendError(res, 404, 'E_CONTENT_NOT_FOUND', '内容不存在', { id });
      return true;
    }
    sendJson(res, 200, row);
    return true;
  }

  if (parts.length === 3 && method === 'PATCH') {
    const existing = db.prepare('SELECT id FROM content WHERE id = ?').get(id);
    if (!existing) {
      sendError(res, 404, 'E_CONTENT_NOT_FOUND', '内容不存在', { id });
      return true;
    }
    const body = await readJson(req).catch(() => ({}));
    const sets: string[] = [];
    const values: any[] = [];
    for (const key of ['title', 'description', 'status']) {
      if (body[key] !== undefined) {
        if (key === 'title') {
          const title = String(body.title).trim();
          if (!title) {
            sendError(res, 400, 'E_BAD_TITLE', '标题不能为空');
            return true;
          }
          sets.push('title = ?');
          values.push(title.slice(0, 200));
        } else {
          sets.push(`${key} = ?`);
          values.push(body[key]);
        }
      }
    }
    if (!sets.length) {
      sendError(res, 400, 'E_NO_FIELDS', '没有可更新字段');
      return true;
    }
    values.push(nowIso(), id);
    db.prepare(`UPDATE content SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...values);
    sendJson(res, 200, db.prepare('SELECT * FROM content WHERE id = ?').get(id));
    return true;
  }

  if (parts.length === 3 && method === 'DELETE') {
    const row = db
      .prepare('SELECT id, video_path, cover_path FROM content WHERE id = ?')
      .get(id) as any;
    if (!row) {
      sendError(res, 404, 'E_CONTENT_NOT_FOUND', '内容不存在', { id });
      return true;
    }
    const jobCount = db
      .prepare('SELECT COUNT(*) AS c FROM job WHERE content_id = ?')
      .get(id) as any;
    if (Number(jobCount?.c ?? 0) > 0) {
      sendError(res, 409, 'E_CONTENT_IN_USE', '内容已被历史任务引用，无法删除');
      return true;
    }
    db.prepare('DELETE FROM content WHERE id = ?').run(id);
    removeFileQuietly(row.video_path);
    removeFileQuietly(row.cover_path);
    sendNoContent(res);
    return true;
  }

  sendError(res, 405, 'E_METHOD_NOT_ALLOWED', '不支持的方法');
  return true;
}

// ---------------- Batch ----------------

async function handleBatches(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  db: DB,
  parts: string[],
  method: string
): Promise<boolean> {
  if (parts.length === 2 && method === 'GET') {
    const rows = db.prepare('SELECT * FROM batch ORDER BY created_at DESC LIMIT 100').all();
    sendJson(res, 200, { items: rows });
    return true;
  }

  if (parts.length === 2 && method === 'POST') {
    const body = await readJson(req).catch(() => ({}));
    const contentIds: string[] = Array.isArray(body.contentIds) ? body.contentIds : [];
    const platforms: string[] = Array.isArray(body.platforms) ? body.platforms : [];
    const profileIds: string[] = Array.isArray(body.profileIds) ? body.profileIds : [];
    if (!contentIds.length || !platforms.length || !profileIds.length) {
      sendError(res, 400, 'E_BAD_REQUEST', 'contentIds / platforms / profileIds 必填');
      return true;
    }
    const invalidPlatforms = platforms.filter((p) => !isPlatform(p));
    if (invalidPlatforms.length) {
      sendError(res, 400, 'E_BAD_PLATFORM', `不支持的平台：${invalidPlatforms.join(', ')}`);
      return true;
    }

    const idemHeader = String(req.headers['idempotency-key'] || '').trim();
    const idemBase = idemHeader || uuid();
    const options = body.options && typeof body.options === 'object' ? body.options : {};
    const maxAttempts = Math.min(Math.max(Number(options.maxAttempts) || 3, 1), 10);
    const batchId = uuid();
    const traceId = uuid();
    const ts = nowIso();
    const created: any[] = [];
    const missingTargets: any[] = [];

    db.exec('BEGIN');
    try {
      db.prepare(
        `INSERT INTO batch (id, name, status, total_jobs, success_jobs, failed_jobs, created_at)
         VALUES (?, ?, 'DRAFT', 0, 0, 0, ?)`
      ).run(batchId, body.name || `批次 ${ts}`, ts);

      const getContent = db.prepare('SELECT * FROM content WHERE id = ?');
      const getAccount = db.prepare(
        'SELECT * FROM platform_account WHERE profile_id = ? AND platform = ? LIMIT 1'
      );
      const insertJob = db.prepare(
        `INSERT OR IGNORE INTO job
         (id, batch_id, content_id, platform, profile_id, platform_account_id, status, priority,
          attempts, max_attempts, idempotency_key, trace_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 100, 0, ?, ?, ?, ?, ?)`
      );

      for (const contentId of contentIds) {
        const content = getContent.get(contentId);
        if (!content) {
          missingTargets.push({ contentId, reason: 'CONTENT_NOT_FOUND' });
          continue;
        }
        for (const profileId of profileIds) {
          for (const platform of platforms) {
            const account = getAccount.get(profileId, platform) as any;
            if (!account) {
              missingTargets.push({ contentId, profileId, platform, reason: 'ACCOUNT_NOT_FOUND' });
              continue;
            }
            const jobId = uuid();
            const idem = `${idemBase}:${contentId}:${platform}:${profileId}`;
            const result = insertJob.run(
              jobId,
              batchId,
              contentId,
              platform,
              profileId,
              account.id,
              maxAttempts,
              idem,
              traceId,
              ts,
              ts
            );
            if (Number(result.changes) > 0) {
              created.push({
                id: jobId,
                contentId,
                platform,
                profileId,
                accountId: account.id,
              });
            }
          }
        }
      }

      db.prepare('UPDATE batch SET total_jobs = ?, status = ? WHERE id = ?').run(
        created.length,
        created.length ? 'QUEUED' : 'DRAFT',
        batchId
      );
      setSetting(db, `batch_options:${batchId}`, { ...options, maxAttempts });
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }

    sendJson(res, 201, {
      batchId,
      totalJobs: created.length,
      jobs: created,
      missingTargets,
    });
    return true;
  }

  const id = parts[2];
  if (parts.length === 3 && method === 'GET') {
    const row = db.prepare('SELECT * FROM batch WHERE id = ?').get(id);
    if (!row) {
      sendError(res, 404, 'E_BATCH_NOT_FOUND', '批次不存在', { id });
      return true;
    }
    const jobs = db
      .prepare(
        `SELECT j.*, c.title AS content_title, a.display_name AS account_name
         FROM job j
         LEFT JOIN content c ON c.id = j.content_id
         LEFT JOIN platform_account a ON a.id = j.platform_account_id
         WHERE j.batch_id = ? ORDER BY j.created_at, j.platform`
      )
      .all(id);
    sendJson(res, 200, { ...(row as any), jobs });
    return true;
  }

  if (parts.length === 4 && method === 'POST') {
    const action = parts[3];
    const batch = db.prepare('SELECT * FROM batch WHERE id = ?').get(id) as any;
    if (!batch) {
      sendError(res, 404, 'E_BATCH_NOT_FOUND', '批次不存在', { id });
      return true;
    }
    if (!['start', 'resume', 'pause', 'cancel'].includes(action)) {
      sendError(res, 404, 'E_NOT_FOUND', '未知批次操作');
      return true;
    }

    if (action === 'start' || action === 'resume') {
      if (batch.status === 'CANCELLED') {
        sendError(res, 409, 'E_BATCH_CANCELLED', '批次已取消，无法再次启动；请对失败任务单独重试');
        return true;
      }
      if (['COMPLETED', 'PARTIAL_FAILED', 'FAILED'].includes(batch.status)) {
        sendError(res, 409, 'E_BATCH_TERMINAL', '批次已结束，请对失败任务单独重试');
        return true;
      }
      db.prepare(
        `UPDATE batch SET status = 'RUNNING', started_at = COALESCE(started_at, ?) WHERE id = ?`
      ).run(nowIso(), id);
    } else if (action === 'pause') {
      if (['COMPLETED', 'PARTIAL_FAILED', 'FAILED', 'CANCELLED'].includes(batch.status)) {
        sendError(res, 409, 'E_BATCH_TERMINAL', '批次已结束，无法暂停');
        return true;
      }
      db.prepare(`UPDATE batch SET status = 'PAUSED' WHERE id = ?`).run(id);
    } else {
      if (['COMPLETED', 'PARTIAL_FAILED', 'FAILED'].includes(batch.status)) {
        sendError(res, 409, 'E_BATCH_TERMINAL', '批次已结束，无法取消');
        return true;
      }
      if (batch.status !== 'CANCELLED') {
        const ts = nowIso();
        db.prepare(`UPDATE batch SET status = 'CANCELLED', finished_at = ? WHERE id = ?`).run(
          ts,
          id
        );
        db.prepare(
          `UPDATE job SET status = 'CANCELLED', finished_at = ?, updated_at = ?
           WHERE batch_id = ? AND status IN ('PENDING','ASSIGNED')`
        ).run(ts, ts, id);
      }
    }

    refreshBatch(db, id);
    sendJson(res, 200, db.prepare('SELECT * FROM batch WHERE id = ?').get(id));
    return true;
  }

  if (parts.length === 4 && parts[3] === 'jobs' && method === 'GET') {
    const jobs = db
      .prepare(
        `SELECT j.*, c.title AS content_title, a.display_name AS account_name
         FROM job j
         LEFT JOIN content c ON c.id = j.content_id
         LEFT JOIN platform_account a ON a.id = j.platform_account_id
         WHERE j.batch_id = ? ORDER BY j.created_at, j.platform`
      )
      .all(id);
    sendJson(res, 200, { items: jobs });
    return true;
  }

  sendError(res, 405, 'E_METHOD_NOT_ALLOWED', '不支持的方法');
  return true;
}

// ---------------- Job ----------------

async function handleJobs(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  db: DB,
  parts: string[],
  method: string
): Promise<boolean> {
  if (parts.length === 2 && method === 'GET') {
    const conditions: string[] = [];
    const values: any[] = [];
    for (const key of ['status', 'platform', 'profile_id', 'batch_id']) {
      const value = url.searchParams.get(key);
      if (value) {
        conditions.push(`j.${key} = ?`);
        values.push(value);
      }
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.min(Math.max(queryInt(url, 'limit', 50), 1), 200);
    const rows = db
      .prepare(
        `SELECT j.*, c.title AS content_title, a.display_name AS account_name,
                (SELECT COUNT(*) FROM evidence e WHERE e.job_id = j.id) AS evidence_count
         FROM job j
         LEFT JOIN content c ON c.id = j.content_id
         LEFT JOIN platform_account a ON a.id = j.platform_account_id
         ${where}
         ORDER BY j.created_at DESC LIMIT ?`
      )
      .all(...values, limit);
    sendJson(res, 200, { items: rows });
    return true;
  }

  const id = parts[2];
  if (parts.length === 3 && method === 'GET') {
    const row = db
      .prepare(
        `SELECT j.*, c.title AS content_title, c.description AS content_description,
                a.display_name AS account_name, a.target_type, a.target_name
         FROM job j
         LEFT JOIN content c ON c.id = j.content_id
         LEFT JOIN platform_account a ON a.id = j.platform_account_id
         WHERE j.id = ?`
      )
      .get(id);
    if (!row) {
      sendError(res, 404, 'E_JOB_NOT_FOUND', '任务不存在', { id });
      return true;
    }
    sendJson(res, 200, row);
    return true;
  }

  if (parts.length === 4 && parts[3] === 'retry' && method === 'POST') {
    const row = db.prepare('SELECT * FROM job WHERE id = ?').get(id) as any;
    if (!row) {
      sendError(res, 404, 'E_JOB_NOT_FOUND', '任务不存在', { id });
      return true;
    }
    if (!TERMINAL_STATUSES.includes(row.status) || row.status === 'SUCCESS') {
      sendError(res, 409, 'E_JOB_NOT_RETRYABLE', '仅失败类终态任务可重试');
      return true;
    }
    const batch = db.prepare('SELECT status FROM batch WHERE id = ?').get(row.batch_id) as any;
    if (batch?.status === 'CANCELLED') {
      sendError(res, 409, 'E_BATCH_CANCELLED', '所属批次已取消，无法重试任务');
      return true;
    }
    db.prepare(
      `UPDATE job SET status = 'PENDING', scheduled_at = NULL, assigned_at = NULL, started_at = NULL,
         finished_at = NULL, error_code = NULL, error_message = NULL, result_url = NULL,
         attempts = 0, updated_at = ? WHERE id = ?`
    ).run(nowIso(), id);
    if (batch?.status !== 'PAUSED') {
      db.prepare(`UPDATE batch SET status = 'RUNNING' WHERE id = ? AND status != 'CANCELLED'`).run(
        row.batch_id
      );
    }
    addLog(db, id, 'INFO', 'RETRY', '任务已重新入队');
    refreshBatch(db, row.batch_id);
    sendJson(res, 200, { ok: true, id, status: 'PENDING' });
    return true;
  }

  if (parts.length === 4 && parts[3] === 'manual-resolve' && method === 'POST') {
    const body = await readJson(req).catch(() => ({}));
    const result = body.result;
    if (result !== 'SUCCESS' && result !== 'FAILED') {
      sendError(res, 400, 'E_BAD_REQUEST', 'result 必须是 SUCCESS 或 FAILED');
      return true;
    }
    const row = db.prepare('SELECT * FROM job WHERE id = ?').get(id) as any;
    if (!row) {
      sendError(res, 404, 'E_JOB_NOT_FOUND', '任务不存在', { id });
      return true;
    }
    if (!['NEEDS_MANUAL', 'UNVERIFIED'].includes(row.status)) {
      sendError(res, 409, 'E_JOB_NOT_MANUAL', '仅待人工确认的任务可人工判定结果');
      return true;
    }
    db.prepare(
      `UPDATE job SET status = ?, finished_at = ?, error_code = NULL, error_message = NULL, updated_at = ? WHERE id = ?`
    ).run(result, nowIso(), nowIso(), id);
    addLog(db, id, 'INFO', 'MANUAL_RESOLVE', `人工确认结果为 ${result}`);
    refreshBatch(db, row.batch_id);
    sendJson(res, 200, { ok: true, id, status: result });
    return true;
  }

  if (parts.length === 4 && parts[3] === 'logs' && method === 'GET') {
    const rows = db
      .prepare('SELECT * FROM job_log WHERE job_id = ? ORDER BY created_at ASC LIMIT 500')
      .all(id);
    sendJson(res, 200, { items: rows });
    return true;
  }

  if (parts.length === 4 && parts[3] === 'evidence' && method === 'GET') {
    const rows = db
      .prepare('SELECT * FROM evidence WHERE job_id = ? ORDER BY created_at DESC')
      .all(id);
    sendJson(res, 200, { items: rows, dir: EVIDENCE_DIR });
    return true;
  }

  sendError(res, 405, 'E_METHOD_NOT_ALLOWED', '不支持的方法');
  return true;
}

// ---------------- Evidence file ----------------

const EVIDENCE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

/** GET /api/evidence/:id/raw 与 /api/check-evidence/:id/raw，用于界面查看截图/日志证据 */
function handleEvidenceFile(
  res: ServerResponse,
  db: DB,
  parts: string[],
  method: string,
  table: 'evidence' | 'check_evidence'
): boolean {
  const id = parts[2];
  if (method !== 'GET' || parts.length < 3 || !id) {
    sendError(res, 405, 'E_METHOD_NOT_ALLOWED', '不支持的证据接口');
    return true;
  }
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as any;
  if (!row) {
    sendError(res, 404, 'E_EVIDENCE_NOT_FOUND', '证据不存在', { id });
    return true;
  }
  try {
    const data = readFileSync(row.path);
    res.statusCode = 200;
    res.setHeader('Content-Type', row.mime || EVIDENCE_MIME[extname(row.path).toLowerCase()] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', 'inline');
    res.end(data);
  } catch {
    sendError(res, 404, 'E_EVIDENCE_FILE_MISSING', '证据文件已不存在', { id });
  }
  return true;
}

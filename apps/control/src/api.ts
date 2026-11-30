/**
 * 控制面业务 API（Profile / 账号 / 内容 / 批次 / 任务）。
 */
import { writeFileSync } from 'node:fs';
import { extname } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DB } from './db.ts';
import {
  ACTIVE_STATUSES,
  COVER_DIR,
  EVIDENCE_DIR,
  TERMINAL_STATUSES,
  VIDEO_DIR,
  addLog,
  nowIso,
  refreshBatch,
  setSetting,
  sha256,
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
import { closeProfileBrowser, launchProfileBrowser } from './browser.ts';

const MAX_VIDEO_BYTES = 256 * 1024 * 1024;
const VIDEO_EXT = new Set(['.mp4', '.mov', '.webm', '.m4v']);
const COVER_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp']);

function safeExt(filename: string, allowed: Set<string>, fallback: string) {
  const ext = extname(filename || '').toLowerCase();
  return allowed.has(ext) ? ext : fallback;
}

export async function handleApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  db: DB
): Promise<boolean> {
  const method = req.method || 'GET';
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]

  // /api/profiles
  if (parts[1] === 'profiles') return handleProfiles(req, res, url, db, parts, method);
  if (parts[1] === 'accounts') return handleAccounts(req, res, url, db, parts, method);
  if (parts[1] === 'contents') return handleContents(req, res, url, db, parts, method);
  if (parts[1] === 'batches') return handleBatches(req, res, url, db, parts, method);
  if (parts[1] === 'jobs') return handleJobs(req, res, url, db, parts, method);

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
    const rows = db
      .prepare(
        `SELECT p.*,
                (SELECT COUNT(*) FROM platform_account a WHERE a.profile_id = p.id) AS account_count,
                (SELECT COUNT(*) FROM job j WHERE j.profile_id = p.id AND j.status IN ('PENDING','ASSIGNED','OPENING','UPLOADING','FILLING','SUBMITTING','VERIFYING')) AS pending_jobs
         FROM profile p ORDER BY p.id`
      )
      .all();
    const result = (rows as any[]).map((row) => {
      const tokenRow = db
        .prepare('SELECT value_json FROM app_setting WHERE key = ?')
        .get(`agent_token:${row.id}`) as any;
      const session = db
        .prepare('SELECT instance_id, extension_version, last_seen_at FROM agent_session WHERE profile_id = ?')
        .get(row.id) as any;
      const lastSeen = session?.last_seen_at ? Date.parse(session.last_seen_at) : 0;
      return {
        ...row,
        token: tokenRow ? JSON.parse(tokenRow.value_json) : null,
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
    if (!row) return sendError(res, 404, 'E_PROFILE_NOT_FOUND', 'Profile 不存在', { id }), true;
    sendJson(res, 200, row);
    return true;
  }

  if (parts.length === 3 && method === 'PATCH') {
    const body = await readJson(req).catch(() => ({}));
    const allowed = ['name', 'status', 'concurrency', 'daily_limit', 'browser_path', 'proxy_url'];
    const sets: string[] = [];
    const values: any[] = [];
    for (const key of allowed) {
      if (body[key] !== undefined) {
        sets.push(`${key} = ?`);
        values.push(body[key]);
      }
    }
    if (!sets.length) return sendError(res, 400, 'E_NO_FIELDS', '没有可更新字段'), true;
    values.push(nowIso(), id);
    db.prepare(`UPDATE profile SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...values);
    sendJson(res, 200, db.prepare('SELECT * FROM profile WHERE id = ?').get(id));
    return true;
  }

  // POST /api/profiles/:id/launch | close
  if (parts.length === 4 && method === 'POST' && (parts[3] === 'launch' || parts[3] === 'close')) {
    try {
      if (parts[3] === 'launch') {
        const result = launchProfileBrowser(db, id);
        sendJson(res, 200, { ok: true, id, ...result });
      } else {
        const result = closeProfileBrowser(db, id);
        sendJson(res, 200, { ok: true, id, ...result });
      }
    } catch (error: any) {
      sendError(res, error?.status || 500, error?.code || 'E_BROWSER', error?.message || '浏览器操作失败');
    }
    return true;
  }

  if (parts.length === 2 && method === 'POST') {
    const body = await readJson(req);
    const id = body.id || uuid();
    db.prepare(
      `INSERT INTO profile (id, name, user_data_dir, browser_path, status, concurrency, daily_limit, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'OFFLINE', ?, ?, ?, ?)`
    ).run(
      id,
      body.name || id,
      body.userDataDir || `profiles/${id}`,
      body.browserPath || null,
      body.concurrency ?? 1,
      body.dailyLimit ?? 10,
      nowIso(),
      nowIso()
    );
    db.prepare(
      `INSERT OR IGNORE INTO app_setting (key, value_json, updated_at) VALUES (?, ?, ?)`
    ).run(`agent_token:${id}`, JSON.stringify(`dev-token-${id}`), nowIso());
    sendJson(res, 201, db.prepare('SELECT * FROM profile WHERE id = ?').get(id));
    return true;
  }

  sendError(res, 405, 'E_METHOD_NOT_ALLOWED', '不支持的方法');
  return true;
}

// ---------------- Account ----------------

/** 回收长时间无人领取/执行的检测，避免账号永久停在 CHECKING */
function recoverOrphanChecks(db: DB) {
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

  recover(
    db
      .prepare(
        `SELECT id, account_id FROM account_check
         WHERE status = 'PENDING' AND requested_at < ?`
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
    const body = await readJson(req);
    if (!body.profileId || !body.platform) {
      return sendError(res, 400, 'E_BAD_REQUEST', 'profileId 与 platform 必填'), true;
    }
    const id = body.id || uuid();
    db.prepare(
      `INSERT INTO platform_account
       (id, profile_id, platform, display_name, target_type, target_id, target_name, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'UNKNOWN', ?, ?)`
    ).run(
      id,
      body.profileId,
      body.platform,
      body.displayName ?? null,
      body.targetType || 'account',
      body.targetId ?? null,
      body.targetName ?? null,
      nowIso(),
      nowIso()
    );
    sendJson(res, 201, db.prepare('SELECT * FROM platform_account WHERE id = ?').get(id));
    return true;
  }

  const id = parts[2];
  if (parts.length === 3 && method === 'PATCH') {
    const body = await readJson(req).catch(() => ({}));
    const sets: string[] = [];
    const values: any[] = [];
    for (const key of ['display_name', 'target_type', 'target_id', 'target_name', 'status']) {
      if (body[key] !== undefined) {
        sets.push(`${key} = ?`);
        values.push(body[key]);
      }
    }
    if (!sets.length) return sendError(res, 400, 'E_NO_FIELDS', '没有可更新字段'), true;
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

  if (parts.length === 3 && method === 'DELETE') {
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
      return sendError(res, 415, 'E_UNSUPPORTED_MEDIA_TYPE', '请使用 multipart/form-data 上传'), true;
    }

    let body: Buffer;
    try {
      body = await readBody(req, MAX_VIDEO_BYTES + 8 * 1024 * 1024);
    } catch (e: any) {
      return sendError(res, e?.status || 413, 'E_BODY_TOO_LARGE', '上传内容超过 256MB 限制'), true;
    }

    const parsed = parseMultipart(body, contentType);
    const videoFile =
      parsed.files.find((f) => f.name === 'video') ||
      parsed.files.find((f) => f.contentType.startsWith('video/')) ||
      parsed.files[0];
    if (!videoFile) return sendError(res, 400, 'E_NO_VIDEO', '缺少 video 文件'), true;
    if (videoFile.data.length > MAX_VIDEO_BYTES) {
      return sendError(res, 413, 'E_VIDEO_TOO_LARGE', '视频超过 256MB 限制'), true;
    }

    const id = uuid();
    const ext = safeExt(videoFile.filename, VIDEO_EXT, '.mp4');
    const videoPath = `${VIDEO_DIR}/${id}${ext}`;
    writeFileSync(videoPath, videoFile.data);

    let coverPath: string | null = null;
    const coverFile = parsed.files.find(
      (f) => f.name === 'cover' || f.contentType.startsWith('image/')
    );
    if (coverFile) {
      const coverExt = safeExt(coverFile.filename, COVER_EXT, '.jpg');
      coverPath = `${COVER_DIR}/${id}${coverExt}`;
      writeFileSync(coverPath, coverFile.data);
    }

    const title =
      (parsed.fields.title || '').trim() ||
      videoFile.filename.replace(/\.[^.]+$/, '') ||
      '未命名视频';
    const description = parsed.fields.description || '';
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
    if (!row) return sendError(res, 404, 'E_CONTENT_NOT_FOUND', '内容不存在', { id }), true;
    sendJson(res, 200, row);
    return true;
  }

  if (parts.length === 3 && method === 'PATCH') {
    const body = await readJson(req).catch(() => ({}));
    const sets: string[] = [];
    const values: any[] = [];
    for (const key of ['title', 'description', 'status']) {
      if (body[key] !== undefined) {
        sets.push(`${key} = ?`);
        values.push(body[key]);
      }
    }
    if (!sets.length) return sendError(res, 400, 'E_NO_FIELDS', '没有可更新字段'), true;
    values.push(nowIso(), id);
    db.prepare(`UPDATE content SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...values);
    sendJson(res, 200, db.prepare('SELECT * FROM content WHERE id = ?').get(id));
    return true;
  }

  if (parts.length === 3 && method === 'DELETE') {
    db.prepare('DELETE FROM content WHERE id = ?').run(id);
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
    const body = await readJson(req);
    const contentIds: string[] = Array.isArray(body.contentIds) ? body.contentIds : [];
    const platforms: string[] = Array.isArray(body.platforms) ? body.platforms : [];
    const profileIds: string[] = Array.isArray(body.profileIds) ? body.profileIds : [];
    if (!contentIds.length || !platforms.length || !profileIds.length) {
      return sendError(res, 400, 'E_BAD_REQUEST', 'contentIds / platforms / profileIds 必填'), true;
    }

    const idemHeader = String(req.headers['idempotency-key'] || '').trim();
    const idemBase = idemHeader || uuid();
    const options = body.options || {};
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

      for (const contentId of contentIds) {
        const content = db.prepare('SELECT * FROM content WHERE id = ?').get(contentId) as any;
        if (!content) {
          missingTargets.push({ contentId, reason: 'CONTENT_NOT_FOUND' });
          continue;
        }
        for (const profileId of profileIds) {
          for (const platform of platforms) {
            const account = db
              .prepare(
                'SELECT * FROM platform_account WHERE profile_id = ? AND platform = ? LIMIT 1'
              )
              .get(profileId, platform) as any;
            if (!account) {
              missingTargets.push({ contentId, profileId, platform, reason: 'ACCOUNT_NOT_FOUND' });
              continue;
            }
            const jobId = uuid();
            const idem = `${idemBase}:${contentId}:${platform}:${profileId}`;
            const result = db
              .prepare(
                `INSERT OR IGNORE INTO job
                 (id, batch_id, content_id, platform, profile_id, platform_account_id, status, priority,
                  attempts, max_attempts, idempotency_key, trace_id, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 100, 0, ?, ?, ?, ?, ?)`
              )
              .run(
                jobId,
                batchId,
                contentId,
                platform,
                profileId,
                account.id,
                options.maxAttempts ?? 3,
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
      setSetting(db, `batch_options:${batchId}`, options);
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
    if (!row) return sendError(res, 404, 'E_BATCH_NOT_FOUND', '批次不存在', { id }), true;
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
    if (!batch) return sendError(res, 404, 'E_BATCH_NOT_FOUND', '批次不存在', { id }), true;

    if (action === 'start' || action === 'resume') {
      db.prepare(`UPDATE batch SET status = 'RUNNING', started_at = COALESCE(started_at, ?) WHERE id = ?`).run(
        nowIso(),
        id
      );
    } else if (action === 'pause') {
      db.prepare(`UPDATE batch SET status = 'PAUSED' WHERE id = ?`).run(id);
    } else if (action === 'cancel') {
      db.prepare(`UPDATE batch SET status = 'CANCELLED', finished_at = ? WHERE id = ?`).run(
        nowIso(),
        id
      );
      db.prepare(
        `UPDATE job SET status = 'CANCELLED', finished_at = ?, updated_at = ?
         WHERE batch_id = ? AND status IN ('PENDING','ASSIGNED')`
      ).run(nowIso(), nowIso(), id);
    } else {
      return sendError(res, 404, 'E_NOT_FOUND', '未知批次操作'), true;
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
    const limit = Math.min(queryInt(url, 'limit', 50), 200);
    const rows = db
      .prepare(
        `SELECT j.*, c.title AS content_title, a.display_name AS account_name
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
    if (!row) return sendError(res, 404, 'E_JOB_NOT_FOUND', '任务不存在', { id }), true;
    sendJson(res, 200, row);
    return true;
  }

  if (parts.length === 4 && parts[3] === 'retry' && method === 'POST') {
    const row = db.prepare('SELECT * FROM job WHERE id = ?').get(id) as any;
    if (!row) return sendError(res, 404, 'E_JOB_NOT_FOUND', '任务不存在', { id }), true;
    if (!TERMINAL_STATUSES.includes(row.status) || row.status === 'SUCCESS') {
      return sendError(res, 409, 'E_JOB_NOT_RETRYABLE', '仅失败类终态任务可重试'), true;
    }
    db.prepare(
      `UPDATE job SET status = 'PENDING', scheduled_at = NULL, assigned_at = NULL, started_at = NULL,
         finished_at = NULL, error_code = NULL, error_message = NULL, updated_at = ? WHERE id = ?`
    ).run(nowIso(), id);
    db.prepare('UPDATE batch SET status = ? WHERE id = ?').run('RUNNING', row.batch_id);
    addLog(db, id, 'INFO', 'RETRY', '任务已重新入队');
    refreshBatch(db, row.batch_id);
    sendJson(res, 200, { ok: true, id, status: 'PENDING' });
    return true;
  }

  if (parts.length === 4 && parts[3] === 'manual-resolve' && method === 'POST') {
    const body = await readJson(req).catch(() => ({}));
    const result = body.result;
    if (result !== 'SUCCESS' && result !== 'FAILED') {
      return sendError(res, 400, 'E_BAD_REQUEST', 'result 必须是 SUCCESS 或 FAILED'), true;
    }
    const row = db.prepare('SELECT * FROM job WHERE id = ?').get(id) as any;
    if (!row) return sendError(res, 404, 'E_JOB_NOT_FOUND', '任务不存在', { id }), true;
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

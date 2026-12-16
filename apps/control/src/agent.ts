/**
 * Agent 协议：注册、心跳、长轮询领取、状态/日志/证据上报、账号体检上报。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DB } from './db.ts';
import {
  ACTIVE_STATUSES,
  CHECK_EVIDENCE_DIR,
  EVIDENCE_DIR,
  addLog,
  getSetting,
  nowIso,
  refreshBatch,
  sha256,
  todayStartIso,
  uuid,
} from './db.ts';
import {
  parseMultipart,
  readBody,
  readJson,
  sendError,
  sendJson,
  sendNoContent,
} from './http.ts';

const CLAIM_WAIT_MAX_SECONDS = 25;
const CHECK_CLAIM_WAIT_MAX_SECONDS = 20;
const CHECK_STALE_MS = 5 * 60 * 1000;
const INSTANCE_LEASE_MS = 90 * 1000;
const JOB_TIMEOUT_MS = 30 * 60 * 1000;

function instanceOf(req: IncomingMessage): string {
  return String(req.headers['x-agent-instance'] || '').trim();
}

function authorize(req: IncomingMessage, db: DB): string | null {
  const profileId = String(req.headers['x-profile-id'] || '').trim();
  const token = String(req.headers['x-agent-token'] || '').trim();
  if (!profileId || !token) return null;
  const expected = getSetting(db, `agent_token:${profileId}`);
  return typeof expected === 'string' && expected === token ? profileId : null;
}

/** 账号恢复在线后，把此前因掉线暂停的任务重新入队 */
function resumeJobsForAccount(db: DB, accountId: string) {
  const staleBatches = db
    .prepare(
      `SELECT DISTINCT j.batch_id FROM job j
       JOIN batch b ON b.id = j.batch_id
       WHERE j.platform_account_id = ? AND j.status = 'NEEDS_LOGIN' AND b.status != 'CANCELLED'`
    )
    .all(accountId) as any[];
  db.prepare(
    `UPDATE job SET status = 'PENDING', error_code = NULL, error_message = NULL,
       finished_at = NULL, updated_at = ?
     WHERE platform_account_id = ? AND status = 'NEEDS_LOGIN'
       AND batch_id IN (SELECT id FROM batch WHERE status != 'CANCELLED')`
  ).run(nowIso(), accountId);
  for (const row of staleBatches) {
    // 批次此时可能已是 PARTIAL_FAILED / FAILED / COMPLETED，需要重新打开才能被领取
    db.prepare(
      `UPDATE batch SET status = 'RUNNING', finished_at = NULL
       WHERE id = ? AND status != 'CANCELLED'`
    ).run(row.batch_id);
    refreshBatch(db, row.batch_id);
  }
}

/** 超时未回报的检测任务重新排队，避免永久卡在 RUNNING */
function recoverStaleChecks(db: DB) {
  const cutoff = new Date(Date.now() - CHECK_STALE_MS).toISOString();
  const stale = db
    .prepare(
      `SELECT c.id, c.account_id, c.attempt, c.max_attempts
       FROM account_check c WHERE c.status = 'RUNNING' AND c.started_at < ?`
    )
    .all(cutoff) as any[];
  for (const row of stale) {
    if (Number(row.attempt) < Number(row.max_attempts)) {
      db.prepare(
        `UPDATE account_check SET status = 'PENDING', next_attempt_at = ?, started_at = NULL,
           updated_at = ? WHERE id = ?`
      ).run(nowIso(), nowIso(), row.id);
    } else {
      db.prepare(
        `UPDATE account_check SET status = 'FAILED', finished_at = ?, error_code = 'E_CHECK_TIMEOUT',
           error_message = '检测超时未回报', updated_at = ? WHERE id = ?`
      ).run(nowIso(), nowIso(), row.id);
      db.prepare(
        `UPDATE platform_account SET status = 'CHECK_FAILED', last_check_status = 'FAILED',
           last_check_at = ?, last_error = '检测超时未回报', updated_at = ? WHERE id = ?`
      ).run(nowIso(), nowIso(), row.account_id);
    }
  }
}

/** 领取一个账号检测任务 */
function tryClaimCheck(db: DB, profileId: string) {
  const row = db
    .prepare(
      `SELECT c.id, c.account_id, c.platform, c.attempt, c.max_attempts, a.target_type
       FROM account_check c
       JOIN platform_account a ON a.id = c.account_id
       WHERE c.profile_id = ? AND c.status = 'PENDING'
         AND (c.next_attempt_at IS NULL OR c.next_attempt_at <= ?)
       ORDER BY c.requested_at ASC LIMIT 1`
    )
    .get(profileId, nowIso()) as any;
  if (!row) return null;

  const claimed = db
    .prepare(
      `UPDATE account_check SET status = 'RUNNING', attempt = attempt + 1,
         started_at = ?, updated_at = ? WHERE id = ? AND status = 'PENDING'`
    )
    .run(nowIso(), nowIso(), row.id);
  if (Number(claimed.changes) === 0) return null;

  db.prepare(
    `UPDATE platform_account SET status = 'CHECKING', last_check_id = ?,
       last_check_status = 'RUNNING', updated_at = ? WHERE id = ?`
  ).run(row.id, nowIso(), row.account_id);

  return {
    checkId: row.id,
    accountId: row.account_id,
    platform: row.platform,
    targetType: row.target_type,
    attempt: Number(row.attempt) + 1,
    maxAttempts: Number(row.max_attempts),
  };
}

export async function handleAgent(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  db: DB
): Promise<boolean> {
  const method = req.method || 'GET';
  const parts = url.pathname.split('/').filter(Boolean); // ['api','agent',...]
  const action = parts[2];

  if (action === 'register' && method === 'POST') {
    const body = await readJson(req);
    const profileId = String(body.profileId || req.headers['x-profile-id'] || '').trim();
    const token = String(body.token || req.headers['x-agent-token'] || '').trim();
    const expected = getSetting(db, `agent_token:${profileId}`);
    if (!profileId || typeof expected !== 'string' || expected !== token) {
      sendError(res, 401, 'E_AUTH', 'Agent token 无效', { profileId });
      return true;
    }
    const profile = db.prepare('SELECT * FROM profile WHERE id = ?').get(profileId) as any;
    if (!profile) {
      sendError(res, 404, 'E_PROFILE_NOT_FOUND', 'Profile 不存在', { profileId });
      return true;
    }

    const instanceId = String(body.instanceId || instanceOf(req)).trim();
    if (!instanceId) {
      sendError(res, 400, 'E_INSTANCE_REQUIRED', '缺少 Agent 实例 ID');
      return true;
    }

    // 同一个 Profile 只允许一个活跃实例，避免两个浏览器互相覆盖检测结果
    const existing = db
      .prepare('SELECT instance_id, extension_version, last_seen_at FROM agent_session WHERE profile_id = ?')
      .get(profileId) as any;
    if (
      existing?.instance_id &&
      existing.instance_id !== instanceId &&
      Date.now() - Date.parse(existing.last_seen_at) < INSTANCE_LEASE_MS
    ) {
      sendError(res, 409, 'E_AGENT_DUPLICATE', '该 Profile 已被另一个浏览器实例占用', {
        instanceId: existing.instance_id,
        extensionVersion: existing.extension_version,
        lastSeenAt: existing.last_seen_at,
      });
      return true;
    }

    db.prepare(
      `INSERT INTO agent_session (id, profile_id, instance_id, token_hash, extension_version, capabilities_json, last_seen_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(profile_id) DO UPDATE SET
         instance_id = excluded.instance_id,
         token_hash = excluded.token_hash,
         extension_version = excluded.extension_version,
         capabilities_json = excluded.capabilities_json,
         last_seen_at = excluded.last_seen_at`
    ).run(
      uuid(),
      profileId,
      instanceId,
      sha256(token),
      String(body.extensionVersion || 'unknown'),
      JSON.stringify(body.capabilities || []),
      nowIso(),
      nowIso()
    );
    // 注意：profile.status 表示浏览器进程状态（OFFLINE/RUNNING/DISABLED），
    // Agent 是否在线由 agent_session.last_seen_at 计算，不能在这里覆盖浏览器状态。
    sendJson(res, 200, {
      ok: true,
      profileId,
      instanceId,
      serverTime: nowIso(),
      checks: [],
      protocolVersion: 1,
    });
    return true;
  }

  const profileId = authorize(req, db);
  if (!profileId) {
    sendError(res, 401, 'E_AUTH', 'Agent token 无效');
    return true;
  }

  if (action === 'heartbeat' && method === 'POST') {
    const body = await readJson(req).catch(() => ({}));
    const instanceId = instanceOf(req);
    const session = db
      .prepare('SELECT instance_id FROM agent_session WHERE profile_id = ?')
      .get(profileId) as any;
    if (session?.instance_id && instanceId && session.instance_id !== instanceId) {
      sendError(res, 409, 'E_AGENT_DUPLICATE', '该 Profile 已被另一个浏览器实例占用');
      return true;
    }
    db.prepare('UPDATE agent_session SET last_seen_at = ? WHERE profile_id = ?').run(
      nowIso(),
      profileId
    );
    sendJson(res, 200, {
      ok: true,
      serverTime: nowIso(),
      checks: [],
      status: body.status ?? 'UNKNOWN',
    });
    return true;
  }

  if (action === 'claim' && method === 'POST') {
    const body = await readJson(req).catch(() => ({}));
    const waitSeconds = Math.min(Number(body.waitSeconds) || 0, CLAIM_WAIT_MAX_SECONDS);
    const deadline = Date.now() + waitSeconds * 1000;
    const origin = `http://${req.headers.host || '127.0.0.1:17890'}`;

    while (true) {
      const claimed = tryClaim(db, profileId, origin);
      if (claimed?.job) {
        sendJson(res, 200, { job: claimed.job });
        return true;
      }
      if (Date.now() >= deadline || res.destroyed) break;
      // 账号未登录时保持长轮询等待，不消耗任务
      await sleep(claimed?.blocked ? 3000 : 700);
    }

    sendNoContent(res);
    return true;
  }

  if (action === 'checks') {
    // POST /api/agent/checks/claim
    if (parts[3] === 'claim' && method === 'POST') {
      const body = await readJson(req).catch(() => ({}));
      const instanceId = instanceOf(req);
      const session = db
        .prepare('SELECT instance_id FROM agent_session WHERE profile_id = ?')
        .get(profileId) as any;
      if (session?.instance_id && instanceId && session.instance_id !== instanceId) {
        sendError(res, 409, 'E_AGENT_DUPLICATE', '该 Profile 已被另一个浏览器实例占用');
        return true;
      }

      const waitSeconds = Math.min(
        Number(body.waitSeconds) || 0,
        CHECK_CLAIM_WAIT_MAX_SECONDS
      );
      const deadline = Date.now() + waitSeconds * 1000;
      while (true) {
        recoverStaleChecks(db);
        const check = tryClaimCheck(db, profileId);
        if (check) {
          sendJson(res, 200, { check });
          return true;
        }
        if (Date.now() >= deadline || res.destroyed) break;
        await sleep(1000);
      }
      sendNoContent(res);
      return true;
    }

    const checkId = parts[3];
    const check = checkId
      ? (db
          .prepare('SELECT * FROM account_check WHERE id = ? AND profile_id = ?')
          .get(checkId, profileId) as any)
      : null;
    if (checkId && !check) {
      sendError(res, 404, 'E_CHECK_NOT_FOUND', '检测任务不存在');
      return true;
    }

    // POST /api/agent/checks/:id/result
    if (check && parts[4] === 'result' && method === 'POST') {
      const body = await readJson(req);
      const raw = String(body.status || '').toUpperCase();
      const outcome =
        raw === 'ONLINE' ? 'ONLINE' : raw === 'NEEDS_LOGIN' ? 'NEEDS_LOGIN' : 'INCONCLUSIVE';
      const targets = Array.isArray(body.targets) ? body.targets : [];
      const first = targets[0];
      const ts = nowIso();
      const displayName = String(body.displayName || '').trim();
      const errorCode =
        outcome === 'INCONCLUSIVE' ? String(body.errorCode || 'E_CHECK_INCONCLUSIVE') : null;
      const errorMessage =
        outcome === 'ONLINE' ? null : body.errorMessage ?? (outcome === 'NEEDS_LOGIN' ? '需要登录' : '无法确认登录状态');

      if (outcome === 'INCONCLUSIVE' && Number(check.attempt) < Number(check.max_attempts)) {
        const nextAt = new Date(Date.now() + 15_000).toISOString();
        db.prepare(
          `UPDATE account_check SET status = 'PENDING', next_attempt_at = ?, error_code = ?,
             error_message = ?, updated_at = ? WHERE id = ?`
        ).run(nextAt, errorCode, String(errorMessage), ts, check.id);
        db.prepare(
          `UPDATE platform_account SET status = 'CHECK_FAILED', last_error = ?,
             last_check_status = 'RETRYING', updated_at = ? WHERE id = ?`
        ).run(`第 ${check.attempt} 次检测未确认，稍后重试：${errorMessage}`, ts, check.account_id);
        sendJson(res, 200, { ok: true, checkId: check.id, retryScheduledAt: nextAt });
        return true;
      }

      const finalStatus =
        outcome === 'ONLINE' ? 'SUCCESS' : outcome === 'NEEDS_LOGIN' ? 'SUCCESS' : 'FAILED';
      const accountStatus =
        outcome === 'ONLINE' ? 'ONLINE' : outcome === 'NEEDS_LOGIN' ? 'NEEDS_LOGIN' : 'CHECK_FAILED';

      db.prepare(
        `UPDATE account_check SET status = ?, finished_at = ?, result_json = ?,
           error_code = ?, error_message = ?, updated_at = ? WHERE id = ?`
      ).run(
        finalStatus,
        ts,
        JSON.stringify({ outcome, displayName, targets }),
        errorCode,
        errorMessage,
        ts,
        check.id
      );
      db.prepare(
        `UPDATE platform_account SET status = ?, display_name = COALESCE(NULLIF(?, ''), display_name),
           target_type = COALESCE(?, target_type), target_id = COALESCE(?, target_id),
           target_name = COALESCE(?, target_name), last_check_at = ?, last_check_status = ?,
           last_online_at = CASE WHEN ? = 'ONLINE' THEN ? ELSE last_online_at END,
           last_error = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        accountStatus,
        displayName,
        first?.type ?? null,
        first?.id ?? null,
        first?.name ?? null,
        ts,
        finalStatus,
        outcome,
        ts,
        errorMessage,
        ts,
        check.account_id
      );

      if (outcome === 'ONLINE') resumeJobsForAccount(db, check.account_id);
      sendJson(res, 200, { ok: true, checkId: check.id, status: accountStatus });
      return true;
    }

    // POST /api/agent/checks/:id/evidence
    if (check && parts[4] === 'evidence' && method === 'POST') {
      const body = await readJson(req);
      const mime = String(body.mime || 'application/octet-stream');
      const data = Buffer.from(String(body.dataBase64 || ''), 'base64');
      const type = String(body.type || 'EVIDENCE');
      if (!data.length) {
        sendError(res, 400, 'E_EMPTY_EVIDENCE', '证据内容为空');
        return true;
      }
      const dir = `${CHECK_EVIDENCE_DIR}${check.id}`;
      mkdirSync(dir, { recursive: true });
      const filePath = `${dir}/${uuid()}${extForType(mime)}`;
      writeFileSync(filePath, data);
      db.prepare(
        `INSERT INTO check_evidence (id, check_id, type, path, mime, size, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(uuid(), check.id, type, filePath, mime, data.length, nowIso());
      sendJson(res, 200, { ok: true, path: filePath });
      return true;
    }

    sendError(res, 404, 'E_NOT_FOUND', '未知检测接口');
    return true;
  }

  if (action === 'jobs' && method === 'POST') {
    const jobId = parts[3];
    const sub = parts[4];
    const job = db.prepare('SELECT * FROM job WHERE id = ?').get(jobId) as any;
    if (!job || job.profile_id !== profileId) {
      sendError(res, 404, 'E_JOB_NOT_FOUND', '任务不存在或不属于该 Profile', { jobId });
      return true;
    }

    if (sub === 'status') {
      const body = await readJson(req);
      const status = String(body.status || '').toUpperCase();
      const allowed = [
        'ASSIGNED',
        'OPENING',
        'UPLOADING',
        'FILLING',
        'SUBMITTING',
        'VERIFYING',
        'SUCCESS',
        'FAILED',
        'NEEDS_MANUAL',
        'NEEDS_LOGIN',
        'UNVERIFIED',
        'CANCELLED',
      ];
      if (!allowed.includes(status)) {
        sendError(res, 400, 'E_BAD_STATUS', `非法状态 ${status}`);
        return true;
      }
      const terminal = ['SUCCESS', 'FAILED', 'NEEDS_MANUAL', 'NEEDS_LOGIN', 'UNVERIFIED', 'CANCELLED'];
      const errorCode = body.errorCode ? String(body.errorCode) : null;
      const manualCodes = new Set(['E_SELECTOR', 'E_CAPTCHA']);
      const normalizedStatus =
        status === 'FAILED' && errorCode && manualCodes.has(errorCode) ? 'NEEDS_MANUAL' : status;
      const retryable = new Set([
        'E_VIDEO_FETCH',
        'E_TIMEOUT',
        'E_UPLOAD_TIMEOUT',
        'E_AGENT_OFFLINE',
        'E_CAPACITY',
      ]);
      const shouldRetry =
        normalizedStatus === 'FAILED' &&
        Boolean(errorCode) &&
        retryable.has(errorCode!) &&
        Number(job.attempts) < Number(job.max_attempts);
      const backoffSeconds = Math.min(60 * Math.pow(3, Math.max(0, Number(job.attempts) - 1)), 600);
      const nextStatus = shouldRetry ? 'PENDING' : normalizedStatus;
      const isTerminal = terminal.includes(nextStatus);

      // 终态保护：已成功的任务不接受迟到的失败上报；已取消的任务不接受重新进入执行中
      if (
        (job.status === 'SUCCESS' && nextStatus !== 'SUCCESS') ||
        (job.status === 'CANCELLED' && !isTerminal)
      ) {
        sendJson(res, 200, {
          ok: true,
          jobId,
          status: job.status,
          ignored: true,
        });
        return true;
      }
      if (job.status === 'SUCCESS' && nextStatus === 'SUCCESS') {
        sendJson(res, 200, { ok: true, jobId, status: 'SUCCESS', ignored: true });
        return true;
      }
      const scheduledAt = shouldRetry ? new Date(Date.now() + backoffSeconds * 1000).toISOString() : null;

      db.prepare(
        `UPDATE job SET status = ?, result_url = COALESCE(?, result_url),
           error_code = ?, error_message = ?, scheduled_at = ?,
           started_at = COALESCE(started_at, CASE WHEN ? = 'OPENING' THEN ? ELSE NULL END),
           finished_at = CASE WHEN ? = 1 THEN ? WHEN ? = 1 THEN NULL ELSE finished_at END,
           updated_at = ?
         WHERE id = ?`
      ).run(
        nextStatus,
        body.resultUrl ?? null,
        shouldRetry ? null : errorCode,
        shouldRetry ? null : (body.errorMessage ?? body.message ?? null),
        scheduledAt,
        status,
        nowIso(),
        isTerminal ? 1 : 0,
        nowIso(),
        shouldRetry ? 1 : 0,
        nowIso(),
        jobId
      );
      if (body.message || shouldRetry) {
        addLog(
          db,
          jobId,
          errorCode ? 'ERROR' : 'INFO',
          nextStatus,
          shouldRetry
            ? `${body.message || '执行失败'}；${backoffSeconds}s 后自动重试（${job.attempts}/${job.max_attempts}）`
            : String(body.message)
        );
      }
      if (isTerminal) refreshBatch(db, job.batch_id);
      sendJson(res, 200, { ok: true, jobId, status: nextStatus, retryScheduledAt: scheduledAt });
      return true;
    }

    if (sub === 'log') {
      const body = await readJson(req);
      addLog(
        db,
        jobId,
        String(body.level || 'INFO').toUpperCase(),
        body.step ? String(body.step) : null,
        String(body.message || ''),
        body.detail
      );
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (sub === 'evidence') {
      const contentType = String(req.headers['content-type'] || '');
      const jobDir = `${EVIDENCE_DIR}/${jobId}`;
      mkdirSync(jobDir, { recursive: true });

      if (contentType.includes('multipart/form-data')) {
        const raw = await readBody(req, 32 * 1024 * 1024);
        const parsed = parseMultipart(raw, contentType);
        const file = parsed.files[0];
        if (!file) {
          sendError(res, 400, 'E_NO_FILE', '缺少证据文件');
          return true;
        }
        const type = (parsed.fields.type || 'SCREENSHOT').toUpperCase();
        const ext = extForType(file.contentType);
        const path = `${jobDir}/${uuid()}${ext}`;
        writeFileSync(path, file.data);
        insertEvidence(db, jobId, type, path, file.contentType, file.data.length);
        sendJson(res, 200, { ok: true, path });
        return true;
      }

      const body = await readJson(req).catch(() => ({}));
      if (!body.dataBase64) {
        sendError(res, 400, 'E_NO_DATA', '需要 dataBase64 或 multipart 文件');
        return true;
      }
      const mime = String(body.mime || 'image/png');
      const type = String(body.type || 'SCREENSHOT').toUpperCase();
      const data = Buffer.from(String(body.dataBase64), 'base64');
      const path = `${jobDir}/${uuid()}${extForType(mime)}`;
      writeFileSync(path, data);
      insertEvidence(db, jobId, type, path, mime, data.length);
      sendJson(res, 200, { ok: true, path });
      return true;
    }

    sendError(res, 404, 'E_NOT_FOUND', '未知 Agent 任务操作');
    return true;
  }

  if (action === 'accounts' && parts[3] === 'report' && method === 'POST') {
    const body = await readJson(req);
    const platform = String(body.platform || '');
    const account = db
      .prepare('SELECT * FROM platform_account WHERE profile_id = ? AND platform = ? LIMIT 1')
      .get(profileId, platform) as any;
    if (!account) {
      sendError(res, 404, 'E_ACCOUNT_NOT_FOUND', '账号不存在', { profileId, platform });
      return true;
    }
    const targets = Array.isArray(body.targets) ? body.targets : [];
    const first = targets[0];
    const REPORTABLE = ['UNKNOWN', 'ONLINE', 'NEEDS_LOGIN', 'CHECK_FAILED', 'OFFLINE'];
    const rawStatus = String(body.status || 'UNKNOWN').toUpperCase();
    const nextStatus = REPORTABLE.includes(rawStatus) ? rawStatus : 'UNKNOWN';
    db.prepare(
      `UPDATE platform_account SET status = ?, display_name = COALESCE(?, display_name),
         target_type = COALESCE(?, target_type), target_id = COALESCE(?, target_id),
         target_name = COALESCE(?, target_name), last_check_at = ?, last_error = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      nextStatus,
      body.displayName ?? null,
      first?.type ?? null,
      first?.id ?? null,
      first?.name ?? null,
      nowIso(),
      body.errorMessage ?? null,
      nowIso(),
      account.id
    );

    // 账号恢复在线后，把此前因掉线而暂停的任务重新入队
    if (nextStatus === 'ONLINE') resumeJobsForAccount(db, account.id);

    sendJson(res, 200, { ok: true, accountId: account.id, status: nextStatus });
    return true;
  }

  sendError(res, 404, 'E_NOT_FOUND', `未知 Agent 接口 ${req.method} ${url.pathname}`);
  return true;
}

function insertEvidence(
  db: DB,
  jobId: string,
  type: string,
  path: string,
  mime: string,
  size: number
) {
  db.prepare(
    `INSERT INTO evidence (id, job_id, type, path, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(uuid(), jobId, type, path, mime, size, nowIso());
}

function extForType(mime: string) {
  if (mime.includes('jpeg') || mime.includes('jpg')) return '.jpg';
  if (mime.includes('webp')) return '.webp';
  if (mime.includes('json')) return '.json';
  if (mime.includes('html')) return '.html';
  if (mime.includes('text')) return '.txt';
  return '.png';
}

/** 尝试领取一个任务；内部处理账号未登录/达到每日上限的情况 */
function tryClaim(db: DB, profileId: string, origin: string) {
  const profile = db.prepare('SELECT * FROM profile WHERE id = ?').get(profileId) as any;
  if (!profile || profile.status === 'DISABLED') return null;

  // 每日上限：0 表示不限制；统计当天已开始执行且未被取消的任务数
  const dailyLimit = Number(profile.daily_limit || 0);
  if (dailyLimit > 0) {
    const today = db
      .prepare(
        `SELECT COUNT(*) AS c FROM job
         WHERE profile_id = ? AND started_at IS NOT NULL AND started_at >= ? AND status != 'CANCELLED'`
      )
      .get(profileId, todayStartIso()) as any;
    if (Number(today?.c ?? 0) >= dailyLimit) return { blocked: true };
  }

  const active = db
    .prepare(
      `SELECT COUNT(*) AS c FROM job WHERE profile_id = ? AND status IN (${ACTIVE_STATUSES.map(
        () => '?'
      ).join(',')})`
    )
    .get(profileId, ...ACTIVE_STATUSES) as any;
  if (Number(active?.c ?? 0) >= (profile.concurrency || 1)) return null;

  const activeMarks = ACTIVE_STATUSES.map(() => '?').join(',');
  const now = nowIso();
  const job = db
    .prepare(
      `SELECT j.*, c.title, c.description, c.video_path, c.cover_path,
              a.status AS account_status, a.display_name, a.target_type, a.target_id, a.target_name
       FROM job j
       JOIN content c ON c.id = j.content_id
       JOIN platform_account a ON a.id = j.platform_account_id
       JOIN batch b ON b.id = j.batch_id
       WHERE j.profile_id = ?
         AND j.status = 'PENDING'
         AND b.status IN ('QUEUED','RUNNING')
         AND (j.scheduled_at IS NULL OR j.scheduled_at <= ?)
         AND a.status = 'ONLINE'
         AND NOT EXISTS (
           SELECT 1 FROM job j2 WHERE j2.platform_account_id = j.platform_account_id
             AND j2.status IN (${activeMarks})
         )
       ORDER BY j.priority ASC, j.created_at ASC
       LIMIT 1`
    )
    .get(profileId, now, ...ACTIVE_STATUSES) as any;

  if (!job) {
    // 没有可领取的任务时，若存在因账号未登录而无法领取的任务，告知调用方放慢轮询
    const blocked = db
      .prepare(
        `SELECT 1 AS b FROM job j
         JOIN platform_account a ON a.id = j.platform_account_id
         JOIN batch b ON b.id = j.batch_id
         WHERE j.profile_id = ? AND j.status = 'PENDING'
           AND b.status IN ('QUEUED','RUNNING')
           AND (j.scheduled_at IS NULL OR j.scheduled_at <= ?)
           AND a.status != 'ONLINE'
         LIMIT 1`
      )
      .get(profileId, now) as any;
    return blocked ? { blocked: true } : null;
  }

  const options = getSetting(db, `batch_options:${job.batch_id}`) || {};
  db.prepare(
    `UPDATE job SET status = 'ASSIGNED', assigned_at = ?, attempts = attempts + 1, updated_at = ? WHERE id = ?`
  ).run(nowIso(), nowIso(), job.id);
  addLog(db, job.id, 'INFO', 'ASSIGNED', `Profile ${profileId} 领取任务`);

  return {
    job: {
      id: job.id,
      traceId: job.trace_id,
      platform: job.platform,
      contentId: job.content_id,
      videoUrl: `${origin}/media/${job.content_id}`,
      mediaType: 'video',
      title: job.title || '',
      description: job.description || '',
      coverUrl: job.cover_path ? `${origin}/media/${job.content_id}?type=cover` : null,
      target: {
        type: job.target_type,
        id: job.target_id ?? undefined,
        name: job.target_name || job.display_name || undefined,
      },
      options: {
        autoPublish: Boolean(options.autoPublish),
        visibility: options.visibility || 'public',
        tags: options.tags || [],
      },
      timeoutMs: JOB_TIMEOUT_MS,
      attempt: job.attempts + 1,
    },
  };
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

import type { Env } from './env';
import { ensureSchema, hashToken, issueSessionToken, verifyPassword } from './schema';
import { getSessionUser, realtimeEnabled } from './context';
import { addMs, fail, json, nowIso, parseCookies, readJson } from './util';

const SESSION_DAYS = 30;

function sessionCookie(req: Request, token: string, maxAgeSec: number): string {
  const secure = new URL(req.url).protocol === 'https:' ? '; Secure' : '';
  return `streamx_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}${secure}`;
}

export async function handleAuth(req: Request, env: Env, url: URL): Promise<Response> {
  await ensureSchema(env);
  const path = url.pathname.replace(/\/+$/, '');

  if (path === '/api/auth/login' && req.method === 'POST') {
    const body = await readJson<{ username?: string; password?: string }>(req);
    const username = String(body.username || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!username || !password) return fail(400, 'E_VALIDATION', '请输入用户名和密码');
    const user = await env.DB.prepare(`SELECT * FROM users WHERE username = ?`).bind(username).first<any>();
    if (!user || Number(user.disabled) === 1) return fail(401, 'E_INVALID_CREDENTIALS', '用户名或密码错误');
    const okPassword = await verifyPassword(password, user.password_hash);
    if (!okPassword) return fail(401, 'E_INVALID_CREDENTIALS', '用户名或密码错误');

    const { token, tokenHash } = await issueSessionToken();
    const now = nowIso();
    const expiresAt = addMs(SESSION_DAYS * 24 * 60 * 60 * 1000);
    await env.DB.prepare(
      `INSERT INTO sessions (token_hash, user_id, expires_at, created_at, last_seen_at, ip, user_agent)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        tokenHash,
        user.id,
        expiresAt,
        now,
        now,
        req.headers.get('cf-connecting-ip') || '',
        (req.headers.get('user-agent') || '').slice(0, 300)
      )
      .run();
    return json(
      { ok: true, user: { id: user.id, username: user.username, role: user.role }, expiresAt, realtime: realtimeEnabled(env) },
      200,
      { 'set-cookie': sessionCookie(req, token, SESSION_DAYS * 24 * 60 * 60) }
    );
  }

  if (path === '/api/auth/logout' && req.method === 'POST') {
    const token = parseCookies(req)['streamx_session'];
    if (token) {
      const tokenHash = await hashToken(token);
      await env.DB.prepare(`DELETE FROM sessions WHERE token_hash = ?`).bind(tokenHash).run().catch(() => undefined);
    }
    return json({ ok: true }, 200, { 'set-cookie': sessionCookie(req, '', 0) });
  }

  if (path === '/api/auth/me' && req.method === 'GET') {
    const user = await getSessionUser(req, env);
    if (!user) return fail(401, 'E_AUTH_REQUIRED', '未登录或会话已过期');
    return json({ ok: true, user, realtime: realtimeEnabled(env) });
  }

  return fail(404, 'E_NOT_FOUND', '接口不存在');
}

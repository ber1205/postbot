/**
 * Profile 浏览器启动/关闭。
 * 每个 Profile 使用独立 user-data-dir，等价于一个隔离的账号环境。
 * 通过独立的本地调试端口（仅 127.0.0.1）判断浏览器是否存活并可靠关闭，
 * 解决控制面重启后无法关闭旧浏览器、状态停留在 STARTING 的问题。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DB } from './db.ts';
import { DATA_DIR, nowIso } from './db.ts';

const children = new Map<string, ChildProcess>();
const probing = new Map<string, { alive: boolean; at: number }>();
const launching = new Set<string>();
const DEBUG_PORT_BASE = 17910;

function candidateBrowsers(): string[] {
  const localAppData = process.env.LOCALAPPDATA || '';
  return [
    process.env.POSTBOT_BROWSER_PATH || '',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    localAppData ? `${localAppData}\\Google\\Chrome\\Application\\chrome.exe` : '',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);
}

export function detectBrowser(browserPath?: string | null): string | null {
  if (browserPath && existsSync(browserPath)) return browserPath;
  return candidateBrowsers().find((path) => existsSync(path)) || null;
}

function allocateDebugPort(db: DB, profileId: string): number {
  const row = db.prepare('SELECT debug_port FROM profile WHERE id = ?').get(profileId) as any;
  if (row?.debug_port) return Number(row.debug_port);
  const used = new Set(
    (db.prepare('SELECT debug_port FROM profile WHERE debug_port IS NOT NULL').all() as any[]).map(
      (r) => Number(r.debug_port)
    )
  );
  let port = DEBUG_PORT_BASE;
  while (used.has(port)) port += 1;
  db.prepare('UPDATE profile SET debug_port = ? WHERE id = ?').run(port, profileId);
  return port;
}

async function probeDebugPort(port: number, timeoutMs = 800): Promise<boolean> {
  if (!port) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** 带 4 秒缓存的浏览器存活探测，避免控制台轮询时反复请求端口 */
export async function isBrowserAlive(profileId: string, port: number | null | undefined): Promise<boolean> {
  if (!port) return false;
  const cached = probing.get(profileId);
  if (cached && Date.now() - cached.at < 4000) return cached.alive;
  const alive = await probeDebugPort(Number(port));
  probing.set(profileId, { alive, at: Date.now() });
  return alive;
}

/**
 * 同步 Profile 的浏览器状态（启动/关闭、控制面重启、用户手动关闭浏览器等情况）。
 * 在读取 Profile 列表前调用，保证界面状态与真实浏览器一致。
 */
export async function syncBrowserStatus(db: DB): Promise<void> {
  const rows = db
    .prepare("SELECT id, status, debug_port FROM profile WHERE status != 'DISABLED'")
    .all() as any[];
  await Promise.all(
    rows.map(async (row) => {
      const alive = await isBrowserAlive(row.id, row.debug_port);
      const ts = nowIso();
      if (alive && row.status !== 'RUNNING') {
        db.prepare('UPDATE profile SET status = ?, updated_at = ? WHERE id = ?').run(
          'RUNNING',
          ts,
          row.id
        );
      } else if (!alive && ['STARTING', 'RUNNING', 'ONLINE'].includes(row.status)) {
        db.prepare('UPDATE profile SET status = ?, updated_at = ? WHERE id = ?').run(
          'OFFLINE',
          ts,
          row.id
        );
      }
    })
  );
}

async function cdpCloseBrowser(port: number): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: controller.signal,
    });
    const info = (await res.json()) as any;
    const wsUrl = info?.webSocketDebuggerUrl;
    if (!wsUrl) return false;
    await new Promise<void>((resolveDone) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        try {
          ws.close();
        } catch {}
        resolveDone();
      };
      const ws = new WebSocket(wsUrl);
      const guard = setTimeout(finish, 3000);
      ws.onopen = () => {
        try {
          ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
        } catch {
          finish();
        }
      };
      ws.onmessage = () => {
        clearTimeout(guard);
        finish();
      };
      ws.onerror = () => {
        clearTimeout(guard);
        finish();
      };
      ws.onclose = () => {
        clearTimeout(guard);
        finish();
      };
    });
    // 等待调试端口真正释放
    for (let i = 0; i < 15; i += 1) {
      if (!(await probeDebugPort(port, 400))) return true;
      await new Promise((r) => setTimeout(r, 200));
    }
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function launchProfileBrowser(db: DB, profileId: string) {
  const profile = db.prepare('SELECT * FROM profile WHERE id = ?').get(profileId) as any;
  if (!profile) {
    throw Object.assign(new Error('E_PROFILE_NOT_FOUND'), { status: 404 });
  }
  if (profile.status === 'DISABLED') {
    throw Object.assign(new Error('该 Profile 已被禁用'), { status: 409, code: 'E_PROFILE_DISABLED' });
  }

  const browser = detectBrowser(profile.browser_path);
  if (!browser) {
    throw Object.assign(
      new Error('未找到 Chrome 或 Edge 浏览器，请先安装 Chrome/Edge，或设置环境变量 POSTBOT_BROWSER_PATH'),
      { status: 400, code: 'E_BROWSER_NOT_FOUND' }
    );
  }

  const port = allocateDebugPort(db, profileId);
  const userDataDir = resolve(DATA_DIR, profile.user_data_dir.replace(/^[\\/]+/, ''));

  if (await isBrowserAlive(profileId, port)) {
    db.prepare('UPDATE profile SET status = ?, browser_path = ?, updated_at = ? WHERE id = ?').run(
      'RUNNING',
      browser,
      nowIso(),
      profileId
    );
    return { profileId, browser, userDataDir, debugPort: port, alreadyRunning: true };
  }

  if (launching.has(profileId)) {
    throw Object.assign(new Error('浏览器正在启动中，请稍候'), {
      status: 409,
      code: 'E_BROWSER_LAUNCHING',
    });
  }
  launching.add(profileId);
  probing.delete(profileId);

  try {
    const child = spawn(
      browser,
      [
        `--user-data-dir=${userDataDir}`,
        '--profile-directory=Default',
        `--remote-debugging-port=${port}`,
        '--remote-allow-origins=*',
        '--no-first-run',
        '--no-default-browser-check',
        '--new-window',
        'about:blank',
      ],
      { detached: true, stdio: 'ignore' }
    );
    child.unref();
    children.set(profileId, child);
    db.prepare('UPDATE profile SET status = ?, browser_path = ?, updated_at = ? WHERE id = ?').run(
      'STARTING',
      browser,
      nowIso(),
      profileId
    );

    const pid = child.pid;
    child.on('exit', () => {
      if (children.get(profileId) === child) {
        children.delete(profileId);
        probing.delete(profileId);
        try {
          db.prepare('UPDATE profile SET status = ?, updated_at = ? WHERE id = ?').run(
            'OFFLINE',
            nowIso(),
            profileId
          );
        } catch {}
      }
    });

    // 等待调试端口就绪，确认浏览器真正启动成功（最长约 6 秒）
    let ready = false;
    for (let i = 0; i < 24; i += 1) {
      await new Promise((r) => setTimeout(r, 250));
      if (await probeDebugPort(port, 400)) {
        ready = true;
        break;
      }
    }
    if (ready) probing.set(profileId, { alive: true, at: Date.now() });
    db.prepare('UPDATE profile SET status = ?, updated_at = ? WHERE id = ?').run(
      ready ? 'RUNNING' : 'STARTING',
      nowIso(),
      profileId
    );

    return { profileId, browser, userDataDir, debugPort: port, pid, debugReady: ready };
  } finally {
    launching.delete(profileId);
  }
}

export async function closeProfileBrowser(db: DB, profileId: string) {
  const profile = db.prepare('SELECT * FROM profile WHERE id = ?').get(profileId) as any;
  if (!profile) {
    throw Object.assign(new Error('E_PROFILE_NOT_FOUND'), { status: 404 });
  }
  const port = Number(profile.debug_port || 0);
  let closed = false;

  if (port && (await probeDebugPort(port))) {
    closed = await cdpCloseBrowser(port);
  }

  const child = children.get(profileId);
  if (!closed && child?.pid && child.exitCode === null) {
    try {
      if (process.platform === 'win32') {
        // 先请求浏览器正常退出，避免强杀导致 Cookie/会话未落盘
        spawn('taskkill', ['/PID', String(child.pid), '/T'], {
          detached: true,
          stdio: 'ignore',
        }).unref();
        const pid = child.pid;
        setTimeout(() => {
          if (child.exitCode === null) {
            spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
              detached: true,
              stdio: 'ignore',
            }).unref();
          }
        }, 5000).unref();
        closed = true;
      } else {
        process.kill(-child.pid, 'SIGTERM');
        closed = true;
      }
    } catch (error) {
      console.warn('[browser] close failed', error);
    }
  }

  children.delete(profileId);
  probing.delete(profileId);
  db.prepare('UPDATE profile SET status = ?, updated_at = ? WHERE id = ?').run(
    'OFFLINE',
    nowIso(),
    profileId
  );
  return { profileId, status: 'OFFLINE', closed };
}

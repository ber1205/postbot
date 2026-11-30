/**
 * Profile 浏览器启动/关闭。
 * 每个 Profile 使用独立 user-data-dir，等价于一个隔离的账号环境。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DB } from './db.ts';
import { DATA_DIR, nowIso } from './db.ts';

const children = new Map<string, ChildProcess>();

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

export function launchProfileBrowser(db: DB, profileId: string) {
  const profile = db.prepare('SELECT * FROM profile WHERE id = ?').get(profileId) as any;
  if (!profile) {
    throw Object.assign(new Error('E_PROFILE_NOT_FOUND'), { status: 404 });
  }

  const browser = detectBrowser(profile.browser_path);
  if (!browser) {
    throw Object.assign(
      new Error('未找到 Chrome/Edge，请在 workbench 配置 browser_path 或设置 POSTBOT_BROWSER_PATH'),
      { status: 400, code: 'E_BROWSER_NOT_FOUND' }
    );
  }

  const userDataDir = resolve(DATA_DIR, profile.user_data_dir.replace(/^[\\/]+/, ''));
  const child = spawn(
    browser,
    [
      `--user-data-dir=${userDataDir}`,
      '--profile-directory=Default',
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

  return { profileId, browser, userDataDir, pid: child.pid };
}

export function closeProfileBrowser(db: DB, profileId: string) {
  const child = children.get(profileId);
  if (child?.pid) {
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
      } else {
        process.kill(-child.pid, 'SIGTERM');
      }
    } catch (error) {
      console.warn('[browser] close failed', error);
    }
    children.delete(profileId);
  }
  db.prepare('UPDATE profile SET status = ?, updated_at = ? WHERE id = ?').run(
    'OFFLINE',
    nowIso(),
    profileId
  );
  return { profileId, status: 'OFFLINE' };
}

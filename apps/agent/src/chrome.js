import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CHROME_API_BASE, CHROME_VERSION } from './constants.js';
import { CloudError } from './cloud.js';
import { downloadFile } from './net.js';

const __filename = fileURLToPath(import.meta.url);
export const AGENT_ROOT = path.resolve(path.dirname(__filename), '..');

function chromePlatform() {
  if (process.platform === 'win32') {
    return { dir: 'win64', zip: 'chrome-win64.zip', rel: path.join('chrome-win64', 'chrome.exe') };
  }
  if (process.platform === 'darwin') {
    const arm = process.arch === 'arm64';
    const dir = arm ? 'mac-arm64' : 'mac-x64';
    return {
      dir,
      zip: `chrome-${dir}.zip`,
      rel: path.join(`chrome-${dir}`, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
    };
  }
  return { dir: 'linux64', zip: 'chrome-linux64.zip', rel: path.join('chrome-linux64', 'chrome') };
}

export function chromeDownloadUrl() {
  const p = chromePlatform();
  return `${CHROME_API_BASE}/${p.dir}/${p.zip}`;
}

function findInDir(baseDir, rel) {
  const full = path.join(baseDir, rel);
  if (fs.existsSync(full)) return full;
  return null;
}

export function detectChromePath(store) {
  if (process.env.STREAMX_CHROME_PATH && fs.existsSync(process.env.STREAMX_CHROME_PATH)) {
    return process.env.STREAMX_CHROME_PATH;
  }
  const p = chromePlatform();
  const candidates = [
    path.join(store.chromeDir, CHROME_VERSION),
    path.join(AGENT_ROOT, 'resources', 'chrome', 'chrome-' + CHROME_VERSION),
    path.join(AGENT_ROOT, 'resources', 'chrome'),
  ];
  for (const dir of candidates) {
    const found = findInDir(dir, p.rel);
    if (found) return found;
  }
  // 只使用当前指定版本，避免沿用旧版本导致现代平台页面卡死/不兼容
  return '';
}

export function chromeHealth(store) {
  const exe = detectChromePath(store);
  return { installed: Boolean(exe), version: exe ? CHROME_VERSION : '', path: exe || '' };
}

function extractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const attempts = [];
  if (process.platform === 'win32') {
    attempts.push({ cmd: 'tar', args: ['-xf', zipPath, '-C', destDir] });
    attempts.push({
      cmd: 'powershell',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
      ],
    });
  } else {
    attempts.push({ cmd: 'unzip', args: ['-o', '-q', zipPath, '-d', destDir] });
    attempts.push({ cmd: 'tar', args: ['-xf', zipPath, '-C', destDir] });
  }
  const errors = [];
  for (const attempt of attempts) {
    const result = spawnSync(attempt.cmd, attempt.args, { timeout: 180000, windowsHide: true });
    if (result.status === 0) return;
    errors.push(`${attempt.cmd}: ${result.error?.message || result.stderr?.toString().trim() || `exit ${result.status}`}`);
  }
  throw new Error(`解压失败：${errors.join(' | ')}`);
}

export async function ensureChrome(agent) {
  const existing = detectChromePath(agent.store);
  if (existing) return existing;
  if (agent.installTasks.chrome) return agent.installTasks.chrome;
  const task = (async () => {
    const p = chromePlatform();
    const dlDir = path.join(agent.store.chromeDir, 'download');
    fs.mkdirSync(dlDir, { recursive: true });
    const zipPath = path.join(dlDir, `chrome-${CHROME_VERSION}-${p.dir}.zip`);
    const url = chromeDownloadUrl();
    agent.installState.chrome = { stage: 'downloading', percent: 0, received: 0, total: 0, url };
    let lastSave = 0;
    if (!fs.existsSync(zipPath) || fs.statSync(zipPath).size < 1024) {
      await downloadFile(url, zipPath, {
        onProgress: (received, total) => {
          const percent = total ? Math.min(100, Math.round((received / total) * 100)) : 0;
          agent.installState.chrome = { stage: 'downloading', percent, received, total, url };
          if (Date.now() - lastSave > 1000) {
            lastSave = Date.now();
          }
        },
        headers: {
          'user-agent': `StreamX-Agent/${CHROME_VERSION}`,
          accept: '*/*',
        },
        timeoutMs: 180000,
      });
    }
    agent.installState.chrome = { stage: 'extracting', percent: 100, url };
    const targetDir = path.join(agent.store.chromeDir, CHROME_VERSION);
    fs.rmSync(targetDir, { recursive: true, force: true });
    extractZip(zipPath, targetDir);
    const exe = findInDir(targetDir, p.rel);
    if (!exe) throw new Error('解压完成但未找到 Chrome 可执行文件');
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(exe, 0o755);
      } catch {
        /* ignore */
      }
    }
    agent.installState.chrome = { stage: 'done', percent: 100, url };
    return exe;
  })();
  agent.installTasks.chrome = task;
  try {
    return await task;
  } finally {
    delete agent.installTasks.chrome;
  }
}

function readManifest(dir) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    return manifest;
  } catch {
    return null;
  }
}

export function resolveExtensionDir(store) {
  const candidates = [];
  if (process.env.STREAMX_EXTENSION_DIR) candidates.push(process.env.STREAMX_EXTENSION_DIR);
  // v1.4 FIX-03：优先使用已安装到数据目录的扩展，避免被旧的内置/仓库构建目录覆盖
  candidates.push(path.join(store.extensionDir));
  candidates.push(path.join(AGENT_ROOT, 'resources', 'extension'));
  candidates.push(path.join(AGENT_ROOT, '..', 'extension', 'build', 'chrome-mv3-prod'));
  for (const dir of candidates) {
    const manifest = readManifest(dir);
    if (manifest) return { dir: path.resolve(dir), manifest };
  }
  return null;
}

export function extensionHealth(store) {
  const found = resolveExtensionDir(store);
  let buildHash = '';
  let builtAt = '';
  try {
    const infoPath = found ? path.join(found.dir, 'build-info.json') : '';
    if (infoPath && fs.existsSync(infoPath)) {
      const info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
      buildHash = String(info.buildHash || '');
      builtAt = String(info.builtAt || '');
    }
  } catch {
    /* build-info is optional for older installs */
  }
  return {
    installed: Boolean(found),
    version: found?.manifest?.version || '',
    buildHash,
    builtAt,
    path: found?.dir || '',
  };
}

export async function ensureExtension(agent, options = {}) {
  const found = resolveExtensionDir(agent.store);
  if (found && !options.force) return found;
  if (agent.installTasks.extension) return agent.installTasks.extension;
  const task = (async () => {
    agent.installState.extension = { stage: 'downloading', percent: 0 };
    const tmpZip = path.join(agent.store.tmpDir, `streamx-extension-${Date.now()}.zip`);
    let downloaded = false;
    const urls = [`${agent.store.cloudUrl}/downloads/streamx-components.zip?t=${Date.now()}`];
    let lastError = null;
    for (const url of urls) {
      try {
        await downloadFile(url, tmpZip, { timeoutMs: 120000 });
        if (fs.existsSync(tmpZip) && fs.statSync(tmpZip).size > 1024) {
          downloaded = true;
          break;
        }
      } catch (error) {
        lastError = error;
      }
    }
    if (!downloaded) {
      agent.installState.extension = { stage: 'failed', error: lastError?.message || '下载失败' };
      throw new CloudError(`无法获取扩展包：${lastError?.message || '下载失败'}`, 500, 'E_EXTENSION_DOWNLOAD');
    }
    const tmpDir = path.join(agent.store.tmpDir, `extension-${Date.now()}`);
    extractZip(tmpZip, tmpDir);
    if (!readManifest(tmpDir)) {
      throw new CloudError('扩展包内容无效（缺少 manifest.json）', 500, 'E_EXTENSION_INVALID');
    }
    fs.rmSync(agent.store.extensionDir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(agent.store.extensionDir), { recursive: true });
    fs.renameSync(tmpDir, agent.store.extensionDir);
    fs.rmSync(tmpZip, { force: true });
    agent.installState.extension = { stage: 'done', percent: 100 };
    const resolved = resolveExtensionDir(agent.store);
    if (!resolved) throw new CloudError('扩展安装失败', 500, 'E_EXTENSION_INVALID');
    return resolved;
  })();
  agent.installTasks.extension = task;
  try {
    return await task;
  } finally {
    delete agent.installTasks.extension;
  }
}

export function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function httpJson(port, urlPath, timeoutMs = 2000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, { signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function waitForCdp(port, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await httpJson(port, '/json/version', 1500);
    if (info?.webSocketDebuggerUrl) return info;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return null;
}

class WsClient {
  constructor(url) {
    this.url = url;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
  }

  open(timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(this.url);
      this.ws = ws;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(new Error('CDP 连接超时'));
      }, timeoutMs);
      ws.addEventListener('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', (event) => {
        clearTimeout(timer);
        const error = new Error(`CDP 连接失败：${event?.message || 'socket error'}`);
        if (!settled) {
          settled = true;
          reject(error);
        }
        this.failPending(error);
      });
      ws.addEventListener('close', () => {
        this.closed = true;
        this.failPending(new Error('CDP 连接已关闭'));
      });
      ws.addEventListener('message', (event) => {
        let msg;
        try {
          msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
        } catch {
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject, timer: t } = this.pending.get(msg.id);
          clearTimeout(t);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message || 'CDP 命令失败'));
          else resolve(msg.result);
        }
      });
    });
  }

  failPending(error) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.pending.clear();
  }

  send(method, params = {}, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.closed) {
        reject(new Error('CDP 未连接'));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 命令超时：${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
  }
}

async function connectBrowser(port) {
  const info = await httpJson(port, '/json/version', 3000);
  if (!info?.webSocketDebuggerUrl) throw new Error('无法连接到 Chrome 调试端口');
  const client = new WsClient(info.webSocketDebuggerUrl);
  await client.open();
  return client;
}

async function connectPage(port, targetId) {
  const list = (await httpJson(port, '/json/list', 3000)) || [];
  const pages = list.filter((t) => t.type === 'page');
  const page = targetId ? pages.find((t) => t.id === targetId) || pages[0] : pages[0];
  if (!page?.webSocketDebuggerUrl) throw new Error('未找到 Chrome 页面目标');
  const client = new WsClient(page.webSocketDebuggerUrl);
  await client.open();
  return client;
}

export async function navigateUrl(port, url) {
  const list = (await httpJson(port, '/json/list', 3000)) || [];
  const page = list.find((t) => t.type === 'page');
  if (!page) {
    const client = await connectBrowser(port);
    try {
      await client.send('Target.createTarget', { url });
    } finally {
      client.close();
    }
    return;
  }
  const client = new WsClient(page.webSocketDebuggerUrl);
  await client.open();
  try {
    await client.send('Page.navigate', { url });
  } finally {
    client.close();
  }
}

async function windowIdForPage(client) {
  const { targetInfos } = await client.send('Target.getTargets');
  const page = (targetInfos || []).find((t) => t.type === 'page') || targetInfos?.[0];
  if (!page) throw new Error('未找到页面目标');
  const { windowId } = await client.send('Browser.getWindowForTarget', { targetId: page.targetId });
  return { windowId, targetId: page.targetId };
}

export async function minimizeWindow(port) {
  const client = await connectBrowser(port);
  try {
    const { windowId } = await windowIdForPage(client);
    await client.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
  } finally {
    client.close();
  }
}

export async function bringToFront(port) {
  const client = await connectBrowser(port);
  try {
    const { windowId, targetId } = await windowIdForPage(client);
    try {
      const state = await client.send('Browser.getWindowBounds', { windowId });
      if (state?.bounds?.windowState === 'minimized') {
        await client.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      }
    } catch {
      await client.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
    }
    try {
      await client.send('Target.activateTarget', { targetId });
    } catch {
      /* ignore */
    }
  } finally {
    client.close();
  }
}

export function launchChrome({ exePath, profileDir, extensionDir, debugPort, startUrl }) {
  fs.mkdirSync(profileDir, { recursive: true });
  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${debugPort}`,
    '--remote-allow-origins=*',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-sync',
    '--disable-default-apps',
    '--disable-popup-blocking',
    '--disable-session-crashed-bubble',
    '--hide-crash-restore-bubble',
    '--disable-features=Translate,MediaRouter,OptimizationHints,ChromeWhatsNewUI,CalculateNativeWinOcclusion',
    '--window-size=1280,860',
    '--lang=zh-CN',
  ];
  if (extensionDir) {
    args.push(`--load-extension=${extensionDir}`);
    args.push(`--disable-extensions-except=${extensionDir}`);
  }
  args.push(startUrl || 'about:blank');
  const child = spawn(exePath, args, { stdio: 'ignore', windowsHide: false });
  child.on('error', () => undefined);
  return child;
}

export function killChromePid(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10000 });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch {
    /* ignore */
  }
}

export function hostInfo() {
  return {
    hostname: os.hostname(),
    platform: process.platform,
    arch: process.arch,
    release: os.release(),
    cpus: os.cpus()?.length || 0,
    totalMemMb: Math.round((os.totalmem() || 0) / (1024 * 1024)),
  };
}

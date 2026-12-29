import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { IDLE_ENV_MIN_MS, IDLE_ENV_MAX_MS, MAX_RUNNING_ENVS, PLATFORM_LOGIN_URLS } from './constants.js';
import { randomId } from './store.js';
import {
  ensureChrome,
  ensureExtension,
  getFreePort,
  launchChrome,
  killChromePid,
  waitForCdp,
  navigateUrl,
  minimizeWindow,
  bringToFront,
} from './chrome.js';

function randomSecret() {
  return crypto.randomBytes(24).toString('base64url');
}

async function cdpAlive(port) {
  if (!port) return false;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1800);
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: ctrl.signal });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

export class EnvManager {
  constructor(agent) {
    this.agent = agent;
    this.runtime = new Map();
    this.launching = new Map();
  }

  get store() {
    return this.agent.store;
  }

  getEnv(envId) {
    return this.store.state.envs[envId] || null;
  }

  getEnvForAccount(accountId) {
    const envId = this.store.state.accountEnvs[accountId];
    if (envId && this.store.state.envs[envId]) return this.store.state.envs[envId];
    const found = Object.values(this.store.state.envs).find((e) => e.accountId === accountId);
    return found || null;
  }

  /** 新绑定时优先复用此前未绑定成功的同平台临时环境，避免每次重试都新建 profile 丢失登录态 */
  findReusableBindEnv(platform) {
    const list = Object.values(this.store.state.envs).filter(
      (env) =>
        env.platform === platform &&
        !env.accountId &&
        !env.activeBind &&
        !env.pendingCheck &&
        !env.running
    );
    list.sort(
      (a, b) =>
        (Date.parse(b.lastUsedAt || b.createdAt || 0) || 0) -
        (Date.parse(a.lastUsedAt || a.createdAt || 0) || 0)
    );
    return list[0] || null;
  }

  /** 为新建的 YouTube 绑定环境克隆已登录的 YouTube profile，避免同一 Google 账号重复登录 */
  async seedYoutubeProfile(targetEnv) {
    try {
      const skip =
        /[\\/](?:Cache|Code Cache|GPUCache|ShaderCache|GrShaderCache|Service Worker|DawnCache|DawnWebGPUCache|Crashpad|BrowserMetrics|GrShaderCache)[\\/]|[\\/](?:SingletonLock|SingletonCookie|SingletonSocket|lockfile)$/i;
      const candidates = Object.values(this.store.state.envs).filter(
        (env) =>
          env.envId !== targetEnv.envId &&
          env.platform === 'youtube' &&
          env.profileDir &&
          !env.running &&
          fs.existsSync(path.join(env.profileDir, 'Default', 'Network', 'Cookies'))
      );
      candidates.sort(
        (a, b) =>
          Number(Boolean(b.accountId)) - Number(Boolean(a.accountId)) ||
          (Date.parse(b.lastUsedAt || b.createdAt || 0) || 0) -
            (Date.parse(a.lastUsedAt || a.createdAt || 0) || 0)
      );
      const src = candidates[0];
      if (!src) return false;
      fs.mkdirSync(targetEnv.profileDir, { recursive: true });
      fs.cpSync(src.profileDir, targetEnv.profileDir, {
        recursive: true,
        force: true,
        filter: (source) => !skip.test(source),
      });
      this.agent.log(`已复用 YouTube 登录种子环境：${src.envId} → ${targetEnv.envId}`);
      return true;
    } catch (error) {
      this.agent.log(`复用 YouTube 登录环境失败：${error?.message || error}`);
      return false;
    }
  }

  /** 准备绑定会话对应的浏览器环境：账号重登复用原环境；新绑定复用临时环境或克隆 YouTube 登录态 */
  async prepareBindEnv({ accountId, envId, platform, label }) {
    let env = null;
    if (accountId) env = this.getEnvForAccount(accountId);
    if (!env && envId) env = this.getEnv(envId);
    if (!env) env = this.findReusableBindEnv(platform);
    const created = !env;
    if (!env) {
      env = this.createEnv({ platform, label });
      if (accountId) {
        env.accountId = accountId;
        this.store.state.accountEnvs[accountId] = env.envId;
        this.store.save();
      }
    } else {
      let dirty = false;
      if (platform && !env.platform) {
        env.platform = platform;
        dirty = true;
      }
      if (label && env.label !== label) {
        env.label = label;
        dirty = true;
      }
      if (accountId && !env.accountId) {
        env.accountId = accountId;
        this.store.state.accountEnvs[accountId] = env.envId;
        dirty = true;
      }
      if (dirty) this.store.save();
    }
    if (!accountId && platform === 'youtube' && created) {
      await this.seedYoutubeProfile(env);
    }
    return env;
  }

  getRuntime(envId) {
    let rt = this.runtime.get(envId);
    if (!rt) {
      rt = { child: null, queue: [], waiters: [], activeJobs: new Set(), launching: false };
      this.runtime.set(envId, rt);
    }
    return rt;
  }

  createEnv({ envId, accountId, platform, label }) {
    const id = envId || randomId('env', 8);
    const existing = this.store.state.envs[id];
    if (existing) {
      if (platform && !existing.platform) existing.platform = platform;
      if (label) existing.label = label;
      if (accountId && !existing.accountId) existing.accountId = accountId;
      this.store.save();
      return existing;
    }
    const now = new Date().toISOString();
    const env = {
      envId: id,
      secret: randomSecret(),
      accountId: accountId || null,
      platform: platform || '',
      label: label || '',
      profileDir: path.join(this.store.envsDir, id),
      running: false,
      pid: null,
      debugPort: null,
      extensionVersion: '',
      activeBind: null,
      pendingCheck: null,
      lastUsedAt: now,
      lastSeenAt: null,
      createdAt: now,
      idleMs: IDLE_ENV_MIN_MS + Math.floor(Math.random() * (IDLE_ENV_MAX_MS - IDLE_ENV_MIN_MS)),
    };
    this.store.state.envs[id] = env;
    if (accountId) this.store.state.accountEnvs[accountId] = id;
    this.store.save();
    return env;
  }

  touch(env) {
    env.lastUsedAt = new Date().toISOString();
    this.store.save();
  }

  bindEnvTemporary(sessionId, envId) {
    this.store.state.bindEnvs[sessionId] = envId;
    this.store.save();
  }

  getBindEnv(sessionId) {
    const envId = this.store.state.bindEnvs[sessionId];
    return envId ? this.getEnv(envId) : null;
  }

  async launchEnv(env, { loginUrl } = {}) {
    const rt = this.getRuntime(env.envId);
    if (env.running && env.pid && this.isPidAlive(env.pid)) {
      // 进程存活不代表浏览器可用：调试端口无响应时回收并重启，避免任务卡死
      const cdp = await cdpAlive(env.debugPort);
      if (cdp) {
        if (!env.extensionReady) {
          try {
            const params = new URLSearchParams({
              envId: env.envId,
              secret: env.secret,
              platform: env.platform || '',
            });
            await navigateUrl(
              env.debugPort,
              `http://127.0.0.1:${this.agent.port}/local/bootstrap?${params.toString()}`
            );
          } catch {
            /* ignore */
          }
        }
        if (loginUrl) {
          try {
            await navigateUrl(env.debugPort, loginUrl);
          } catch {
            /* ignore */
          }
        }
        return env;
      }
      this.agent.log(`环境调试端口无响应，重新启动：${env.envId}（${env.platform || '-'}）`);
      this.closeEnv(env.envId, 'cdp-hung');
    }
    if (this.launching.has(env.envId)) return this.launching.get(env.envId);
    // 发布/检测启动新环境前先关闭最久空闲环境，控制单设备 Chrome 数量与内存占用
    try {
      this.enforceEnvCap(env.envId);
    } catch {
      /* 释放失败不阻断启动 */
    }
    const promise = (async () => {
      const exePath = await ensureChrome(this.agent);
      const ext = await ensureExtension(this.agent);
      const debugPort = await getFreePort();
      env.profileDir = path.join(this.store.envsDir, env.envId);
      fs.mkdirSync(env.profileDir, { recursive: true });
      // 扩展更新后清理 Chrome 的 Service Worker / 缓存，避免继续执行缓存的旧脚本
      let extFingerprint = String(ext.manifest?.version || '');
      try {
        const bg = path.join(ext.dir, 'static', 'background', 'index.js');
        const st = fs.statSync(bg);
        extFingerprint = `${extFingerprint}:${st.size}:${Math.floor(st.mtimeMs)}`;
      } catch {
        /* ignore */
      }
      const newExtVersion = String(ext.manifest?.version || '');
      const extensionChanged =
        (env.extensionVersion && newExtVersion && env.extensionVersion !== newExtVersion) ||
        (env.extensionFingerprint && env.extensionFingerprint !== extFingerprint) ||
        (!env.extensionFingerprint && Boolean(env.extensionVersion));
      if (extensionChanged) {
        for (const sub of ['Default\\Service Worker', 'Default\\Cache']) {
          try {
            fs.rmSync(path.join(env.profileDir, sub), { recursive: true, force: true });
          } catch {
            /* ignore */
          }
        }
      }
      env.extensionFingerprint = extFingerprint;
      env.extensionReady = false;
      const params = new URLSearchParams({
        envId: env.envId,
        secret: env.secret,
        platform: env.platform || '',
      });
      const bootstrapUrl = `http://127.0.0.1:${this.agent.port}/local/bootstrap?${params.toString()}`;
      const child = launchChrome({
        exePath,
        profileDir: env.profileDir,
        extensionDir: ext.dir,
        debugPort,
        startUrl: bootstrapUrl,
      });
      rt.child = child;
      env.running = true;
      env.pid = child.pid || null;
      env.debugPort = debugPort;
      env.extensionVersion = ext.manifest?.version || env.extensionVersion || '';
      env.lastUsedAt = new Date().toISOString();
      this.store.save();
      child.on('exit', () => {
        env.running = false;
        env.pid = null;
        env.debugPort = null;
        rt.child = null;
        this.store.save();
      });
      const cdp = await waitForCdp(debugPort, 40000);
      if (!cdp) {
        this.closeEnv(env.envId, 'cdp-timeout');
        throw new Error('Chrome 启动后调试端口未就绪');
      }
      // 等待扩展通过 bootstrap 页面完成握手，避免把任务交给尚未连接的扩展
      const readyDeadline = Date.now() + 40000;
      let navRetried = false;
      while (Date.now() < readyDeadline) {
        if (env.extensionReady) break;
        if (!navRetried && Date.now() > readyDeadline - 32000) {
          navRetried = true;
          try {
            await navigateUrl(debugPort, bootstrapUrl);
          } catch {
            /* ignore */
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (!env.extensionReady) {
        this.closeEnv(env.envId, 'extension-timeout');
        throw new Error('启动后扩展未连接');
      }
      const targetUrl = loginUrl || '';
      if (targetUrl) {
        try {
          await navigateUrl(debugPort, targetUrl);
        } catch {
          /* ignore */
        }
      }
      return env;
    })();
    this.launching.set(env.envId, promise);
    try {
      return await promise;
    } finally {
      this.launching.delete(env.envId);
    }
  }

  async ensureEnv(options) {
    let env = null;
    if (options.accountId) env = this.getEnvForAccount(options.accountId);
    if (!env && options.envId) env = this.getEnv(options.envId);
    if (!env) {
      env = this.createEnv({
        envId: options.envId,
        accountId: options.accountId,
        platform: options.platform,
        label: options.label,
      });
    } else {
      let dirty = false;
      if (options.accountId && !env.accountId) {
        env.accountId = options.accountId;
        this.store.state.accountEnvs[options.accountId] = env.envId;
        dirty = true;
      }
      if (options.platform && !env.platform) {
        env.platform = options.platform;
        dirty = true;
      }
      if (options.label && options.label !== env.label) {
        env.label = options.label;
        dirty = true;
      }
      if (dirty) this.store.save();
    }
    await this.launchEnv(env, { loginUrl: options.loginUrl });
    return env;
  }

  markExtensionConnected(envId, info = {}) {
    const env = this.getEnv(envId);
    if (!env) return null;
    env.lastSeenAt = new Date().toISOString();
    env.extensionReady = true;
    if (info.version) env.extensionVersion = String(info.version).slice(0, 40);
    if (info.platform && !env.platform) env.platform = String(info.platform).slice(0, 30);
    this.store.save();
    return env;
  }

  enqueueCommand(envId, command) {
    const rt = this.getRuntime(envId);
    const waiter = rt.waiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ...command, _queuedAt: Date.now() });
      return;
    }
    rt.queue.push({ ...command, _queuedAt: Date.now() });
    if (rt.queue.length > 20) rt.queue.splice(0, rt.queue.length - 20);
  }

  nextCommand(envId, waitMs) {
    const rt = this.getRuntime(envId);
    if (rt.queue.length) return Promise.resolve(rt.queue.shift());
    return new Promise((resolve) => {
      const waiter = { resolve: null, timer: null };
      waiter.resolve = (cmd) => resolve(cmd);
      waiter.timer = setTimeout(() => {
        const idx = rt.waiters.indexOf(waiter);
        if (idx >= 0) rt.waiters.splice(idx, 1);
        resolve(null);
      }, waitMs);
      rt.waiters.push(waiter);
    });
  }

  async minimize(envId) {
    const env = this.getEnv(envId);
    if (!env?.debugPort) return;
    try {
      await minimizeWindow(env.debugPort);
    } catch (error) {
      this.agent.log(`最小化窗口失败（${envId}）：${error?.message || error}`);
    }
  }

  async front(envId) {
    const env = this.getEnv(envId);
    if (!env?.debugPort) return;
    try {
      await bringToFront(env.debugPort);
    } catch (error) {
      this.agent.log(`置前窗口失败（${envId}）：${error?.message || error}`);
    }
  }

  markJobActive(envId, jobId) {
    const rt = this.getRuntime(envId);
    rt.activeJobs.add(jobId);
    const env = this.getEnv(envId);
    if (env) this.touch(env);
  }

  markJobDone(envId, jobId) {
    const rt = this.getRuntime(envId);
    rt.activeJobs.delete(jobId);
    const env = this.getEnv(envId);
    if (env) this.touch(env);
  }

  isBusy(env) {
    const rt = this.getRuntime(env.envId);
    return rt.activeJobs.size > 0 || Boolean(env.activeBind) || Boolean(env.pendingCheck);
  }

  closeEnv(envId, reason = '') {
    const env = this.getEnv(envId);
    const rt = this.runtime.get(envId);
    if (rt) {
      for (const waiter of rt.waiters) {
        clearTimeout(waiter.timer);
        waiter.resolve(null);
      }
      rt.waiters = [];
      rt.queue = [];
    }
    if (env?.pid) {
      killChromePid(env.pid);
    }
    if (env) {
      env.running = false;
      env.pid = null;
      env.debugPort = null;
      env.extensionReady = false;
      if (reason) env.lastCloseReason = reason;
      this.store.save();
    }
  }

  isPidAlive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  reapIdle() {
    const now = Date.now();
    for (const env of Object.values(this.store.state.envs)) {
      if (!env.running) continue;
      if (this.isBusy(env)) continue;
      const last = Date.parse(env.lastUsedAt || env.createdAt || 0) || 0;
      const idleMs = Number(env.idleMs) || 240000;
      if (now - last > idleMs) {
        this.agent.log(`环境空闲超时，关闭 Chrome：${env.envId}（${env.platform || '-'}）`);
        this.closeEnv(env.envId, 'idle');
      }
    }
  }

  /** 立即关闭所有空闲（无 activeJobs / bind / check）的 Chrome 环境，发布前释放内存；可排除当前目标环境。 */
  closeIdleEnvs(reason = 'publish-prep', excludeEnvId = null, maxKeep = 0) {
    const running = Object.values(this.store.state.envs).filter(
      (env) => env.running && env.envId !== excludeEnvId
    );
    const idle = running
      .filter((env) => !this.isBusy(env))
      .sort((a, b) => String(a.lastUsedAt || a.createdAt || '').localeCompare(String(b.lastUsedAt || b.createdAt || '')));
    let closed = 0;
    while (idle.length > maxKeep) {
      const env = idle.shift();
      this.agent.log(`发布前释放空闲 Chrome 环境：${env.envId}（${env.platform || '-'}，原因：${reason}）`);
      this.closeEnv(env.envId, reason);
      closed += 1;
    }
    return closed;
  }

  /** 保证同时存活的 Chrome 环境不超过上限：优先保留当前目标环境与正在执行任务/绑定的环境。 */
  enforceEnvCap(excludeEnvId = null, maxRunning = MAX_RUNNING_ENVS) {
    const running = Object.values(this.store.state.envs).filter((env) => env.running);
    if (running.length < maxRunning) return 0;
    const candidates = running
      .filter((env) => env.envId !== excludeEnvId && !this.isBusy(env))
      .sort((a, b) => String(a.lastUsedAt || a.createdAt || '').localeCompare(String(b.lastUsedAt || b.createdAt || '')));
    let closed = 0;
    while (running.length - closed >= maxRunning && candidates.length) {
      const env = candidates.shift();
      this.agent.log(`Chrome 环境数量达到上限 ${maxRunning}，关闭最久空闲环境：${env.envId}（${env.platform || '-'}）`);
      this.closeEnv(env.envId, 'env-cap');
      closed += 1;
    }
    return closed;
  }

  closeAll() {
    for (const env of Object.values(this.store.state.envs)) {
      if (env.running || env.pid) this.closeEnv(env.envId, 'shutdown');
    }
  }
}

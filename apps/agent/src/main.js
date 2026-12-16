/**
 * StreamX 本地 Agent 主进程。
 * - 监听 http://127.0.0.1:17892（仅本机回环）
 * - 与云端 /api/agent/* 长轮询同步，领取绑定/检测/发布任务
 * - 管理每账号独立的 Chrome for Testing 环境，并通过本地扩展协议下发命令
 * - 视频默认只保存在本机；跨设备时才使用云端 R2 分片临时中转
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  AGENT_VERSION,
  DEFAULT_PORT,
  LOCAL_HOST,
  PLATFORM_LOGIN_URLS,
} from './constants.js';
import { Store, resolveDataDir } from './store.js';
import { CloudClient, CloudError } from './cloud.js';
import { EnvManager } from './envs.js';
import {
  chromeHealth,
  ensureChrome,
  ensureExtension,
  extensionHealth,
  hostInfo,
} from './chrome.js';
import { contentPublicView, ensureContentAvailable } from './media.js';
import { createServer } from './server.js';

const TERMINAL_JOB_STATUSES = ['SUCCESS', 'FAILED', 'NEEDS_MANUAL', 'NEEDS_LOGIN', 'UNVERIFIED', 'CANCELLED'];
const ENDED_BIND_STATUSES = ['CANCELLED', 'EXPIRED', 'FAILED'];
const EVIDENCE_MIMES = ['image/jpeg', 'image/png', 'image/webp'];
const EVIDENCE_MAX_BYTES = 80 * 1024;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class Agent {
  constructor() {
    this.store = new Store(resolveDataDir());
    this.cloud = new CloudClient(this.store);
    this.envs = new EnvManager(this);
    this.port = Number(process.env.STREAMX_PORT) || DEFAULT_PORT;
    this.installState = {};
    this.installTasks = {};
    this.jobTrackers = new Map();
    this.stopping = false;
    this.loopsStarted = false;
    this.syncBusy = false;
    this.logFile = path.join(this.store.logsDir, 'agent.log');
  }

  log(message) {
    const line = `[${new Date().toISOString()}] ${message}`;
    try {
      if (fs.existsSync(this.logFile) && fs.statSync(this.logFile).size > 2 * 1024 * 1024) {
        fs.renameSync(this.logFile, `${this.logFile}.old`);
      }
      fs.appendFileSync(this.logFile, `${line}\n`, 'utf8');
    } catch {
      /* ignore log write errors */
    }
  }

  /* ---------- 配对 ---------- */

  async pair(code, name, cloudUrl) {
    const cleanCode = String(code || '').trim().toUpperCase();
    if (!cleanCode) throw new CloudError('请输入配对码', 400, 'E_PAIRING_CODE');
    const st = this.store.state;
    const prevUrl = st.cloudUrl;
    if (cloudUrl !== undefined && cloudUrl !== null && String(cloudUrl).trim()) {
      st.cloudUrl = String(cloudUrl).trim().replace(/\/+$/, '');
    }
    const deviceName =
      String(name || '').trim().slice(0, 60) || st.deviceName || `StreamX Agent (${os.hostname()})`;
    let data;
    try {
      data = await this.cloud.pair(cleanCode, deviceName, {
        agentVersion: AGENT_VERSION,
        extensionVersion: extensionHealth(this.store).version || '',
      });
    } catch (error) {
      st.cloudUrl = prevUrl;
      this.log(`配对失败：${error?.message || error}`);
      throw error;
    }
    st.deviceId = data.deviceId;
    st.deviceToken = data.deviceToken;
    st.deviceName = data.device?.name || deviceName;
    st.cloudUrl = this.store.cloudUrl;
    st.pairedAt = new Date().toISOString();
    this.store.save();
    this.log(`设备配对成功：${st.deviceId}（${st.deviceName}）→ ${st.cloudUrl}`);
    this.startLoops();
    return { ok: true, device: data.device || null, deviceId: st.deviceId, deviceName: st.deviceName };
  }

  unpair(silent = false) {
    const st = this.store.state;
    const oldId = st.deviceId;
    st.deviceId = null;
    st.deviceToken = null;
    st.deviceName = '';
    st.pairedAt = null;
    this.store.save();
    if (!silent) this.log(`设备已解除配对：${oldId || '-'}`);
  }

  /* ---------- 状态载荷 ---------- */

  healthPayload() {
    return {
      ok: true,
      app: 'StreamX',
      agentVersion: AGENT_VERSION,
      paired: this.store.paired,
      deviceId: this.store.state.deviceId || null,
      deviceName: this.store.state.deviceName || '',
      cloudUrl: this.store.cloudUrl,
      platform: `${process.platform}-${process.arch}`,
      chrome: chromeHealth(this.store),
      extension: extensionHealth(this.store),
      installing: { ...this.installState },
      dataDir: this.store.dataDir,
    };
  }

  statusPayload() {
    const environments = Object.values(this.store.state.envs)
      .map((env) => ({
        envId: env.envId,
        platform: env.platform || '',
        label: env.label || '',
        accountId: env.accountId || null,
        running: Boolean(env.running),
        extensionReady: Boolean(env.extensionReady),
        activeBind: env.activeBind || null,
        pendingCheck: env.pendingCheck || null,
        lastUsedAt: env.lastUsedAt || null,
        lastSeenAt: env.lastSeenAt || null,
        createdAt: env.createdAt || null,
      }))
      .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    const contents = Object.values(this.store.state.contents)
      .map(contentPublicView)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return { ...this.healthPayload(), environments, contents };
  }

  /* ---------- 安装触发 ---------- */

  triggerChromeInstall() {
    if (this.installTasks.chrome) return;
    if (!this.installState.chrome || this.installState.chrome.stage === 'failed') {
      this.installState.chrome = { stage: 'starting', percent: 0 };
    }
    ensureChrome(this)
      .then((exe) => {
        this.log(`Chrome for Testing 就绪：${exe}`);
        this.installState.chrome = { stage: 'done', percent: 100 };
        setTimeout(() => {
          if (this.installState.chrome?.stage === 'done') delete this.installState.chrome;
        }, 4000).unref?.();
      })
      .catch((error) => {
        this.log(`Chrome for Testing 下载失败：${error?.message || error}`);
        this.installState.chrome = { stage: 'failed', percent: 0, error: error?.message || '下载失败' };
      });
  }

  triggerExtensionInstall() {
    if (this.installTasks.extension) return;
    this.installState.extension = { stage: 'starting', percent: 0 };
    ensureExtension(this, { force: true })
      .then((ext) => {
        this.log(`扩展已就绪：${ext.dir}（v${ext.manifest?.version || ''}）`);
        this.installState.extension = { stage: 'done', percent: 100 };
        setTimeout(() => {
          if (this.installState.extension?.stage === 'done') delete this.installState.extension;
        }, 4000).unref?.();
      })
      .catch((error) => {
        this.log(`扩展获取失败：${error?.message || error}`);
        this.installState.extension = { stage: 'failed', percent: 0, error: error?.message || '获取失败' };
      });
  }

  /* ---------- 后台循环 ---------- */

  startLoops() {
    if (this.loopsStarted) return;
    this.loopsStarted = true;
    this.syncLoop().catch((error) => this.log(`syncLoop 异常退出：${error?.stack || error}`));
    this.heartbeatLoop().catch((error) => this.log(`heartbeatLoop 异常退出：${error?.stack || error}`));
    this.bindWatcher().catch((error) => this.log(`bindWatcher 异常退出：${error?.stack || error}`));
    this.reaper().catch((error) => this.log(`reaper 异常退出：${error?.stack || error}`));
  }

  syncInfo() {
    const ext = extensionHealth(this.store);
    const chrome = chromeHealth(this.store);
    const envs = Object.values(this.store.state.envs);
    return {
      waitSeconds: 25,
      platform: `${process.platform}-${process.arch}`,
      agentVersion: AGENT_VERSION,
      extensionVersion: ext.version || '',
      info: {
        ...hostInfo(),
        dataDir: this.store.dataDir,
        chromeVersion: chrome.version || '',
        environments: envs.length,
        runningEnvironments: envs.filter((e) => e.running).length,
        contents: Object.keys(this.store.state.contents).length,
      },
    };
  }

  async syncLoop() {
    while (!this.stopping) {
      if (!this.store.paired) {
        await sleep(2000);
        continue;
      }
      try {
        const res = await this.cloud.sync(this.syncInfo(), 40000);
        if (res?.task) {
          this.dispatch(res.task);
        } else {
          await sleep(250);
        }
      } catch (error) {
        if (error?.status === 401 || error?.code === 'E_DEVICE_AUTH') {
          this.log(`设备凭证失效，已自动解除配对：${error?.message || ''}`);
          this.unpair(true);
          await sleep(3000);
          continue;
        }
        if (error?.code !== 'E_TIMEOUT') this.log(`同步任务失败：${error?.message || error}`);
        await sleep(5000);
      }
    }
  }

  async heartbeatLoop() {
    await sleep(2000);
    while (!this.stopping) {
      if (this.store.paired) {
        try {
          await this.cloud.heartbeat({
            platform: `${process.platform}-${process.arch}`,
            agentVersion: AGENT_VERSION,
            extensionVersion: extensionHealth(this.store).version || '',
            info: this.syncInfo().info,
            capabilities: { relay: true, platforms: ['youtube', 'facebook', 'instagram', 'tiktok', 'x'] },
          });
        } catch (error) {
          if (error?.status === 401) {
            this.log('心跳返回凭证无效，解除配对');
            this.unpair(true);
          }
        }
      }
      await sleep(40000);
    }
  }

  async reaper() {
    while (!this.stopping) {
      await sleep(30000);
      try {
        this.envs.reapIdle();
      } catch (error) {
        this.log(`空闲清理异常：${error?.message || error}`);
      }
    }
  }

  async bindWatcher() {
    while (!this.stopping) {
      await sleep(3000);
      if (!this.store.paired) continue;
      const envs = Object.values(this.store.state.envs).filter((env) => env.activeBind);
      for (const env of envs) {
        const sessionId = env.activeBind;
        try {
          const res = await this.cloud.bindGet(sessionId);
          this.applyBindState(sessionId, res?.bindSession);
        } catch (error) {
          if (error?.status === 404) {
            this.applyBindState(sessionId, { status: 'EXPIRED' });
          }
        }
      }
    }
  }

  /* ---------- 任务分发 ---------- */

  dispatch(task) {
    if (!task || this.stopping) return;
    const kind = task.kind;
    if (kind === 'BIND') {
      this.dispatchBind(task.bindSession).catch((error) =>
        this.log(`处理绑定任务失败：${error?.message || error}`)
      );
    } else if (kind === 'CHECK') {
      this.dispatchCheck(task.check).catch((error) =>
        this.log(`处理检测任务失败：${error?.message || error}`)
      );
    } else if (kind === 'JOB') {
      this.dispatchJob(task.job).catch((error) =>
        this.log(`处理发布任务失败：${error?.message || error}`)
      );
    }
  }

  findOrCreateEnv({ accountId, envId, platform, label }) {
    let env = null;
    if (accountId) env = this.envs.getEnvForAccount(accountId);
    if (!env && envId) env = this.envs.getEnv(envId);
    if (!env) {
      env = this.envs.createEnv({ envId: envId || undefined, accountId, platform, label });
    } else {
      let dirty = false;
      if (accountId && env.accountId !== accountId) {
        env.accountId = accountId;
        this.store.state.accountEnvs[accountId] = env.envId;
        dirty = true;
      }
      if (platform && !env.platform) {
        env.platform = platform;
        dirty = true;
      }
      if (label && label !== env.label) {
        env.label = label;
        dirty = true;
      }
      if (dirty) this.store.save();
    }
    return env;
  }

  async dispatchBind(bs) {
    if (!bs || !bs.id) return;
    const env = this.findOrCreateEnv({
      accountId: bs.accountId || null,
      envId: this.store.state.bindEnvs[bs.id] || null,
      platform: bs.platform,
      label: bs.label || '',
    });
    this.envs.bindEnvTemporary(bs.id, env.envId);
    env.activeBind = bs.id;
    this.store.save();
    this.log(`收到绑定请求：${bs.id}（${bs.platform} / ${bs.label || '-'}）→ 环境 ${env.envId}`);
    try {
      await this.cloud.bindUpdate(bs.id, { status: 'OPENING', envId: env.envId });
    } catch (error) {
      this.log(`上报绑定 OPENING 失败（${bs.id}）：${error?.message || error}`);
    }
    const loginUrl = PLATFORM_LOGIN_URLS[bs.platform] || '';
    this.envs.enqueueCommand(env.envId, {
      type: 'BIND',
      sessionId: bs.id,
      kind: bs.kind || 'bind',
      platform: bs.platform,
      label: bs.label || '',
      loginUrl,
      account: bs.accountId ? { id: bs.accountId } : null,
      expiresAt: bs.expiresAt,
      envId: env.envId,
    });
    try {
      await this.envs.ensureEnv({
        envId: env.envId,
        accountId: bs.accountId || undefined,
        platform: bs.platform,
        label: bs.label || '',
        loginUrl,
      });
      await this.envs.front(env.envId);
    } catch (error) {
      this.log(`启动绑定环境失败（${bs.id}）：${error?.message || error}`);
      env.activeBind = null;
      delete this.store.state.bindEnvs[bs.id];
      this.store.save();
      await this.cloud.bindUpdate(bs.id, { status: 'FAILED', error: error?.message || '环境启动失败' }).catch(() => undefined);
      if (!env.accountId) this.envs.closeEnv(env.envId, 'launch-failed');
    }
  }

  async dispatchCheck(check) {
    if (!check) return;
    const checkId = check.checkId || check.id;
    const env = this.findOrCreateEnv({
      accountId: check.accountId,
      envId: check.envId || null,
      platform: check.platform,
      label: check.label || '',
    });
    env.pendingCheck = checkId;
    this.envs.touch(env);
    this.store.save();
    this.log(`收到账号检测：${checkId}（${check.platform} / ${check.label || check.accountId}）→ 环境 ${env.envId}`);
    this.envs.enqueueCommand(env.envId, {
      type: 'CHECK',
      checkId,
      accountId: check.accountId,
      platform: check.platform,
      label: check.label || '',
      targetId: check.targetId || '',
      targetName: check.targetName || '',
      envId: env.envId,
    });
    try {
      await this.envs.ensureEnv({
        envId: env.envId,
        accountId: check.accountId,
        platform: check.platform,
        label: check.label || '',
        loginUrl: PLATFORM_LOGIN_URLS[check.platform] || '',
      });
      await this.envs.minimize(env.envId);
    } catch (error) {
      this.log(`启动检测环境失败（${checkId}）：${error?.message || error}`);
      env.pendingCheck = null;
      this.store.save();
      await this.cloud
        .checkResult(checkId, {
          status: 'FAILED',
          targets: [],
          errorCode: 'E_ENV_LAUNCH',
          errorMessage: error?.message || '环境启动失败',
        })
        .catch(() => undefined);
    }
  }

  async dispatchJob(job) {
    if (!job || !job.id) return;
    if (this.jobTrackers.has(job.id)) return;
    const account = job.account || {};
    const env = this.findOrCreateEnv({
      accountId: account.id || null,
      envId: account.envId || null,
      platform: job.platform,
      label: account.label || '',
    });

    let content;
    try {
      content = await ensureContentAvailable(this, job.content);
    } catch (error) {
      this.log(`任务 ${job.id} 获取视频失败：${error?.message || error}`);
      await this.cloud
        .jobStatus(job.id, {
          status: 'FAILED',
          step: '获取视频失败',
          errorCode: error?.code || 'E_MEDIA_MISSING',
          errorMessage: error?.message || '本机缺少视频文件',
          leaseId: job.leaseId,
        })
        .catch(() => undefined);
      return;
    }

    const tracker = {
      jobId: job.id,
      batchId: job.batchId,
      leaseId: job.leaseId,
      envId: env.envId,
      contentId: content.id,
      remoteContent: Boolean(content.remote),
      startedAt: Date.now(),
    };
    this.jobTrackers.set(job.id, tracker);
    this.envs.markJobActive(env.envId, job.id);
    this.envs.touch(env);

    const mediaUrl = `http://127.0.0.1:${this.port}/local/media/${encodeURIComponent(content.id)}`;
    const loginUrl = PLATFORM_LOGIN_URLS[job.platform] || '';
    this.envs.enqueueCommand(env.envId, {
      type: 'JOB',
      envId: env.envId,
      jobId: job.id,
      job: {
        id: job.id,
        batchId: job.batchId,
        platform: job.platform,
        attempt: job.attempt,
        leaseId: job.leaseId,
        traceId: job.traceId,
        timeoutMs: job.timeoutMs,
        content: {
          id: content.id,
          title: content.title,
          description: content.description || '',
          filename: content.filename,
          mime: content.mime,
          size: Number(content.size) || 0,
          durationMs: job.content?.durationMs || null,
          hash: job.content?.hash || content.hash || '',
        },
        account: {
          id: account.id,
          label: account.label || '',
          targetType: account.targetType || 'account',
          targetId: account.targetId || '',
          targetName: account.targetName || '',
          envId: env.envId,
          status: account.status || '',
        },
        options: job.options || {},
        expectedIdentity: job.expectedIdentity || {},
      },
      mediaUrl,
      loginUrl,
    });

    this.log(`开始发布任务 ${job.id}：${job.platform} → ${account.label || account.id}（环境 ${env.envId}）`);
    await this.cloud
      .jobStatus(job.id, {
        status: 'OPENING',
        progress: 2,
        step: '打开浏览器环境',
        message: '正在准备独立 Chrome 环境',
        leaseId: job.leaseId,
      })
      .catch(() => undefined);

    try {
      await this.envs.ensureEnv({
        envId: env.envId,
        accountId: account.id,
        platform: job.platform,
        label: account.label || '',
        loginUrl,
      });
      await this.envs.minimize(env.envId);
    } catch (error) {
      this.log(`任务 ${job.id} 启动环境失败：${error?.message || error}`);
      this.jobTrackers.delete(job.id);
      this.envs.markJobDone(env.envId, job.id);
      await this.cloud
        .jobStatus(job.id, {
          status: 'FAILED',
          step: '启动环境失败',
          errorCode: 'E_ENV_LAUNCH',
          errorMessage: error?.message || '环境启动失败',
          leaseId: job.leaseId,
        })
        .catch(() => undefined);
    }
  }

  /* ---------- 绑定状态同步 ---------- */

  applyBindState(sessionId, bindSession) {
    if (!bindSession || !bindSession.status) return;
    const status = String(bindSession.status || '').toUpperCase();
    if (status === 'CONFIRMED') {
      const env =
        this.envs.getBindEnv(sessionId) ||
        (bindSession.account?.envId ? this.envs.getEnv(bindSession.account.envId) : null) ||
        (bindSession.accountId ? this.envs.getEnvForAccount(bindSession.accountId) : null);
      const account = bindSession.account;
      if (env) {
        env.activeBind = null;
        delete this.store.state.bindEnvs[sessionId];
        if (account) {
          env.accountId = account.id;
          if (account.label) env.label = account.label;
          if (account.platform && !env.platform) env.platform = account.platform;
          this.store.state.accountEnvs[account.id] = env.envId;
          this.log(`绑定已确认：${account.platform || env.platform}「${account.label || account.id}」→ 环境 ${env.envId}`);
        }
        this.store.save();
        this.envs.minimize(env.envId).catch(() => undefined);
      }
      return;
    }
    if (ENDED_BIND_STATUSES.includes(status)) {
      const env =
        this.envs.getBindEnv(sessionId) ||
        Object.values(this.store.state.envs).find((e) => e.activeBind === sessionId) ||
        null;
      if (env) {
        env.activeBind = null;
        delete this.store.state.bindEnvs[sessionId];
        this.store.save();
        if (!env.accountId) {
          this.envs.closeEnv(env.envId, `bind-${status.toLowerCase()}`);
        } else {
          this.envs.minimize(env.envId).catch(() => undefined);
        }
        this.log(`绑定会话 ${sessionId} 已结束：${status}`);
      }
    }
  }

  /* ---------- 扩展回调处理 ---------- */

  async handleExtensionJobStatus(env, jobId, body = {}) {
    const tracker = this.jobTrackers.get(jobId);
    const leaseId = body.leaseId || tracker?.leaseId || null;
    const status = String(body.status || '').toUpperCase();
    const payload = {
      status,
      progress: body.progress,
      step: body.step,
      message: body.message,
      resultUrl: body.resultUrl,
      errorCode: body.errorCode,
      errorMessage: body.errorMessage,
      leaseId,
    };
    let res;
    try {
      res = await this.cloud.jobStatus(jobId, payload);
    } catch (error) {
      if (error instanceof CloudError && error.status >= 400 && error.status < 500) {
        this.log(`任务 ${jobId} 状态上报被拒绝（${status}）：${error.code || error.status} ${error.message}`);
        return { ok: false, code: error.code || 'E_CONFLICT', message: error.message };
      }
      throw error;
    }
    const isTerminal = TERMINAL_JOB_STATUSES.includes(status) || Boolean(res?.duplicate);
    if (isTerminal) {
      this.envs.markJobDone(env.envId, jobId);
      if (tracker) {
        if (tracker.remoteContent && tracker.contentId) {
          this.cloud
            .relayCleanup(tracker.contentId)
            .then(() => {
              const c = this.store.state.contents[tracker.contentId];
              if (c) {
                c.relayStatus = 'DELETED';
                c.updatedAt = new Date().toISOString();
                this.store.save();
              }
            })
            .catch((error) => this.log(`清理云端临时中转失败（${tracker.contentId}）：${error?.message || error}`));
        }
        this.jobTrackers.delete(jobId);
      }
      this.store.save();
      this.log(`任务 ${jobId} 结束：${status}${body.message ? `（${body.message}）` : ''}`);
      if (status === 'NEEDS_MANUAL' || status === 'NEEDS_LOGIN') {
        this.envs.front(env.envId).catch(() => undefined);
      } else {
        this.envs.minimize(env.envId).catch(() => undefined);
      }
    } else if (status === 'NEEDS_LOGIN') {
      this.envs.front(env.envId).catch(() => undefined);
    }
    return res || { ok: true };
  }

  async handleExtensionJobLog(env, jobId, body = {}) {
    const payload = {
      level: body.level || 'info',
      step: body.step || '',
      message: String(body.message || '').slice(0, 500),
      detail: body.detail,
    };
    if (!payload.message) return { ok: true };
    const res = await this.cloud.jobLog(jobId, payload).catch((error) => {
      this.log(`任务 ${jobId} 日志上报失败：${error?.message || error}`);
      return { ok: false };
    });
    return res || { ok: true };
  }

  async handleExtensionJobEvidence(env, jobId, body = {}) {
    const mime = String(body.mime || '').toLowerCase();
    if (!EVIDENCE_MIMES.includes(mime)) {
      return { ok: true, stored: false, reason: 'UNSUPPORTED_MIME' };
    }
    const dataBase64 = String(body.dataBase64 || '');
    if (!dataBase64) return { ok: true, stored: false, reason: 'EMPTY' };
    const approxBytes = Math.floor((dataBase64.length * 3) / 4);
    if (approxBytes > EVIDENCE_MAX_BYTES + 4096) {
      return { ok: true, stored: false, reason: 'TOO_LARGE' };
    }
    const res = await this.cloud.jobEvidence(jobId, {
      type: body.type || 'screenshot',
      mime,
      dataBase64,
    });
    return res || { ok: true };
  }

  async handleExtensionCheckResult(env, checkId, body = {}) {
    const res = await this.cloud.checkResult(checkId, {
      status: body.status,
      targets: Array.isArray(body.targets) ? body.targets : [],
      displayName: body.displayName,
      targetId: body.targetId,
      errorCode: body.errorCode,
      errorMessage: body.errorMessage,
    });
    if (env.pendingCheck === checkId) env.pendingCheck = null;
    this.envs.touch(env);
    this.log(`账号检测结果 ${checkId}：${body.status}`);
    return res || { ok: true };
  }

  async handleExtensionBindResult(env, body = {}) {
    const sessionId = body.sessionId;
    if (!sessionId) return { ok: false, code: 'E_VALIDATION', message: '缺少绑定会话 ID' };
    const status = String(body.status || '').toUpperCase();
    const payload = {
      status,
      envId: env.envId,
      detectedId: body.detectedId,
      detectedName: body.detectedName,
      targets: body.targets,
      error: body.error,
    };
    const res = await this.cloud.bindUpdate(sessionId, payload);
    if (status === 'FAILED') {
      env.activeBind = null;
      delete this.store.state.bindEnvs[sessionId];
      this.store.save();
      if (!env.accountId) {
        this.envs.closeEnv(env.envId, 'bind-failed');
      }
    } else if (status === 'DETECTED') {
      this.log(`绑定会话 ${sessionId} 检测到身份：${body.detectedName || body.detectedId || '-'}`);
    } else if (status === 'WAITING_LOGIN') {
      this.envs.front(env.envId).catch(() => undefined);
    }
    return res || { ok: true };
  }

  async handleExtensionBindGet(env, sessionId) {
    const res = await this.cloud.bindGet(sessionId);
    this.applyBindState(sessionId, res?.bindSession);
    return res || { ok: true, bindSession: null };
  }

  shutdown() {
    this.stopping = true;
    try {
      this.envs.closeAll();
    } catch {
      /* ignore */
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

async function main() {
  const agent = new Agent();
  process.on('uncaughtException', (error) => {
    agent.log(`未捕获异常：${error?.stack || error}`);
  });
  process.on('unhandledRejection', (reason) => {
    agent.log(`未处理的 Promise 拒绝：${reason?.stack || reason}`);
  });

  const server = createServer(agent);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(agent.port, LOCAL_HOST, resolve);
  });
  agent.log(`StreamX Agent v${AGENT_VERSION} 已启动：http://${LOCAL_HOST}:${agent.port}，数据目录 ${agent.store.dataDir}`);
  console.log(`[StreamX Agent] v${AGENT_VERSION} 正在运行：http://${LOCAL_HOST}:${agent.port}`);
  console.log(`[StreamX Agent] 数据目录：${agent.store.dataDir}`);
  console.log(
    agent.store.paired
      ? `[StreamX Agent] 已配对设备：${agent.store.state.deviceName || ''}（${agent.store.state.deviceId}）→ ${agent.store.cloudUrl}`
      : `[StreamX Agent] 尚未配对，请在浏览器打开 http://${LOCAL_HOST}:${agent.port} 输入配对码`
  );
  if (agent.store.paired) agent.startLoops();

  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    agent.log('收到退出信号，正在关闭本地环境…');
    agent.shutdown();
    try {
      server.close();
    } catch {
      /* ignore */
    }
    setTimeout(() => process.exit(0), 300).unref?.();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return agent;
}

if (isMain) {
  main().catch((error) => {
    console.error(`[StreamX Agent] 启动失败：${error?.message || error}`);
    process.exit(1);
  });
}

export { main };

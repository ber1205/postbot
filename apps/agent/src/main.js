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
import { contentPublicView, ensureContentAvailable, uploadRelay } from './media.js';
import { buildCopySnapshot } from './copy.js';
import { runCleanupSweep, assertSystemHealthy, runSelfCheck } from './cleanup.js';
import { startKeepAwake, stopKeepAwake, keepAwakeStatus } from './keepAwake.js';
import { localizeEpisodeTitle } from './localize.js';
import { verifyPromoLink } from './linkHealth.js';
import { createServer } from './server.js';

const TERMINAL_JOB_STATUSES = ['SUCCESS', 'FAILED', 'NEEDS_MANUAL', 'NEEDS_LOGIN', 'UNVERIFIED', 'CANCELLED'];
const ENDED_BIND_STATUSES = ['CANCELLED', 'EXPIRED', 'FAILED'];
const EVIDENCE_MIMES = ['image/jpeg', 'image/png', 'image/webp'];
const EVIDENCE_MAX_BYTES = 80 * 1024;
// 任务跟踪超过该时长仍未收到终态，视为失联（云端租约 25 分钟），强制释放并发闸门
const JOB_TRACKER_STALE_MS = 45 * 60 * 1000;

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
    this.checkTimers = new Map();
    this.stopping = false;
    this.loopsStarted = false;
    this.syncBusy = false;
    this.inFlightDispatches = 0;
    this.logFile = path.join(this.store.logsDir, 'agent.log');
  }

  log(message) {
    const line = `[${new Date().toISOString()}] ${message}`;
    try {
      if (fs.existsSync(this.logFile) && fs.statSync(this.logFile).size > 2 * 1024 * 1024) {
        fs.renameSync(this.logFile, `${this.logFile}.old`);
      }
      fs.appendFileSync(this.logFile, `${line}\n`, 'utf8');
    } catch (error) {
      // 文件写入失败时降级到 stderr，避免静默丢失诊断信息
      try {
        process.stderr.write(`[StreamX Agent log-fallback] ${line}\n`);
      } catch {
        /* ignore */
      }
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
        extensionBuildHash: extensionHealth(this.store).buildHash || '',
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

  autoPauseStatus() {
    const cached = this._storageCache?.value?.autoPause;
    const stored = this.store.state.autoPause;
    const base = cached || stored || { paused: false, reasons: [], at: null };
    return {
      paused: Boolean(base.paused),
      reasons: Array.isArray(base.reasons) ? base.reasons : [],
      at: base.at || null,
    };
  }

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
      keepAwake: keepAwakeStatus(),
      autoPause: this.autoPauseStatus(),
      offline: Boolean(this._cloudOffline),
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
    // 夜间韧性：后台循环启动即开启防休眠，避免无人值守时系统睡眠中断任务
    startKeepAwake((message) => this.log(message));
    this.reconcileStaleLocks(true);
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
      extensionBuildHash: ext.buildHash || '',
      info: {
        ...hostInfo(),
        dataDir: this.store.dataDir,
        chromeVersion: chrome.version || '',
        environments: envs.length,
        runningEnvironments: envs.filter((e) => e.running).length,
        contents: Object.keys(this.store.state.contents).length,
        autoPause: this.autoPauseStatus(),
      },
    };
  }

  async syncLoop() {
    while (!this.stopping) {
      if (!this.store.paired) {
        await sleep(2000);
        continue;
      }
      // P1 串行化：发布/检测/绑定同一时刻只处理一个，避免并发启动多个 Chrome 压垮本机内存
      this.reconcileStaleLocks();
      if (this.hasActiveWork()) {
        await sleep(1500);
        continue;
      }
      try {
        const res = await this.cloud.sync(this.syncInfo(), 40000);
        if (this._cloudOffline) {
          this._cloudOffline = false;
          this._offlineStreak = 0;
          this.log('云端连接已恢复，继续领取任务');
        }
        if (res?.task) {
          this.dispatch(res.task);
        } else {
          await sleep(250);
        }
      } catch (error) {
        if (error?.code === 'E_SERVICE_PAUSED' || error?.status === 503) {
          this.log('云端已暂停服务，停止领取任务，等待人工恢复');
          await sleep(5 * 60 * 1000);
          continue;
        }
        if (error?.status === 401 || error?.code === 'E_DEVICE_AUTH') {
          this.log(`设备凭证失效，已自动解除配对：${error?.message || ''}`);
          this.unpair(true);
          await sleep(3000);
          continue;
        }
        this._offlineStreak = Number(this._offlineStreak || 0) + 1;
        if (error?.code !== 'E_TIMEOUT') {
          // 代理/网络抖动时降低日志噪音，退避重试；进行中任务的租约到期后由云端自动回收为 PENDING
          if (this._offlineStreak === 1 || this._offlineStreak % 12 === 0) {
            this.log(`同步任务失败（连续 ${this._offlineStreak} 次）：${error?.message || error}`);
          }
          if (this._offlineStreak >= 3 && !this._cloudOffline) {
            this._cloudOffline = true;
            this.log('云端连续不可达（疑似代理断线），进入离线退避重试，本机任务状态保持不丢');
          }
        }
        await sleep(Math.min(30000, 5000 + this._offlineStreak * 1000));
      }
    }
  }

  /** v2.3 FIX-23.1：Agent 重启会丢失 checkTimers，遗留 pendingCheck 会让 syncLoop 永久停摆。 */
  reconcileStaleLocks(force = false) {
    const now = Date.now();
    let changed = false;
    for (const env of Object.values(this.store.state.envs || {})) {
      if (!env.pendingCheck) continue;
      const last = Date.parse(String(env.lastUsedAt || '')) || 0;
      // timer 在 ensureEnv 期间可能尚未建立，不能仅凭“无 timer”就清掉刚启动的检测。
      // 只有超过 6 分钟的遗留锁才视为卡死残留；Agent 重启时内存 timer 全丢失，强制清理。
      if (!force && now - last < 6 * 60 * 1000) continue;
      this.log(`清理遗留账号检测锁：${env.pendingCheck}（环境 ${env.envId}，lastUsedAt=${env.lastUsedAt || '无'}）`);
      env.pendingCheck = null;
      if (!env.activeBind) env.running = false;
      changed = true;
    }
    if (changed) this.store.save();
  }

  hasActiveWork() {
    if (Number(this.inFlightDispatches || 0) > 0) return true;
    const now = Date.now();
    for (const tracker of this.jobTrackers.values()) {
      if (now - Number(tracker.startedAt || 0) < JOB_TRACKER_STALE_MS) return true;
    }
    const envs = Object.values(this.store.state.envs || {});
    return envs.some((e) => Boolean(e.activeBind) || Boolean(e.pendingCheck));
  }

  reapStaleTrackers() {
    const now = Date.now();
    for (const [jobId, tracker] of [...this.jobTrackers.entries()]) {
      if (now - Number(tracker.startedAt || 0) <= JOB_TRACKER_STALE_MS) continue;
      this.jobTrackers.delete(jobId);
      const rt = this.envs.getRuntime(tracker.envId);
      if (rt && rt.activeJobs && typeof rt.activeJobs.has === 'function' && rt.activeJobs.has(jobId)) {
        this.envs.markJobDone(tracker.envId, jobId);
      }
      this.log(`清理超时的任务跟踪：${jobId}（超过 ${Math.round(JOB_TRACKER_STALE_MS / 60000)} 分钟未结束，已释放并发闸门）`);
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
            extensionBuildHash: extensionHealth(this.store).buildHash || '',
            info: this.syncInfo().info,
            capabilities: { relay: true, platforms: ['youtube', 'facebook', 'instagram', 'tiktok', 'x'] },
          });
        } catch (error) {
          if (error?.code === 'E_SERVICE_PAUSED' || error?.status === 503) {
            this.log('云端已暂停服务，停止心跳和任务拉取，等待人工恢复');
            await sleep(5 * 60 * 1000);
            continue;
          }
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
      try {
        await runCleanupSweep(this, { trigger: 'auto' });
      } catch (error) {
        this.log(`自动清理异常：${error?.message || error}`);
      }
      try {
        await runSelfCheck(this, { force: false });
      } catch (error) {
        this.log(`每日自检异常：${error?.message || error}`);
      }
      try {
        this.reapStaleTrackers();
      } catch (error) {
        this.log(`任务跟踪清理异常：${error?.message || error}`);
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
    this.inFlightDispatches = Number(this.inFlightDispatches || 0) + 1;
    const release = () => {
      this.inFlightDispatches = Math.max(0, Number(this.inFlightDispatches || 0) - 1);
    };
    if (kind === 'BIND') {
      this.dispatchBind(task.bindSession)
        .catch((error) => this.log(`处理绑定任务失败：${error?.message || error}`))
        .finally(release);
    } else if (kind === 'CHECK') {
      this.dispatchCheck(task.check)
        .catch((error) => this.log(`处理检测任务失败：${error?.message || error}`))
        .finally(release);
    } else if (kind === 'JOB') {
      this.dispatchJob(task.job)
        .catch((error) => this.log(`处理发布任务失败：${error?.stack || error?.message || error}`))
        .finally(release);
    } else {
      release();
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
    const env = await this.envs.prepareBindEnv({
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
      this.envs.closeEnv(env.envId, 'launch-failed');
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
    const previous = this.checkTimers.get(checkId);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      this.checkTimers.delete(checkId);
      if (env.pendingCheck !== checkId) return;
      env.pendingCheck = null;
      this.store.save();
      this.log(`账号检测超时：${checkId}（${check.platform}）`);
      this.cloud
        .checkResult(checkId, {
          status: 'FAILED',
          targets: [],
          errorCode: 'E_CHECK_TIMEOUT',
          errorMessage: '检测超时，已自动结束；请重试或检查网络/页面是否可正常打开',
        })
        .catch(() => undefined);
      const rt = this.envs.getRuntime(env.envId);
      if (!env.activeBind && rt.activeJobs.size === 0) {
        this.envs.closeEnv(env.envId, 'check-timeout');
      }
    }, 130000);
    timer.unref?.();
    this.checkTimers.set(checkId, timer);
    try {
      // 检测页由扩展按平台自动打开；这里不再预导航登录页，避免重定向/页面卡死
      await this.envs.ensureEnv({
        envId: env.envId,
        accountId: check.accountId,
        platform: check.platform,
        label: check.label || '',
      });
      await this.envs.front(env.envId);
    } catch (error) {
      const t = this.checkTimers.get(checkId);
      if (t) clearTimeout(t);
      this.checkTimers.delete(checkId);
      this.log(`启动检测环境失败（${checkId}）：${error?.message || error}`);
      env.pendingCheck = null;
      this.store.save();
      if (!env.activeBind) this.envs.closeEnv(env.envId, 'check-launch-failed');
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

  async reportCancelledBeforeUpload(job) {
    this.log(`任务 ${job.id} 在开始上传前收到停止请求，已按停止语义取消`);
    await this.cloud
      .jobStatus(job.id, {
        status: 'CANCELLED',
        step: '已按停止请求取消',
        errorCode: 'E_STOP_REQUESTED',
        errorMessage: '会话已请求停止，任务尚未开始上传，已取消',
        leaseId: job.leaseId,
      })
      .catch(() => undefined);
  }

  async dispatchJob(job) {
    if (!job || !job.id) return;
    if (this.jobTrackers.has(job.id)) return;
    this.log(
      `dispatchJob 进入：${job.id}（platform=${job.platform || '-'} env=${job.account?.envId || '-'} content=${job.content?.id || '-'}）`
    );
    if (Number(job.cancelRequested || 0) === 1) {
      await this.reportCancelledBeforeUpload(job);
      return;
    }
    // 发布期间先释放空闲 Chrome 环境；若内存仍低于阈值，再尝试强制回收一次空闲环境后复检。
    try {
      this.envs.closeIdleEnvs('publish-prep', job.account?.envId || null);
    } catch {
      /* ignore */
    }
    let healthError = null;
    try {
      await assertSystemHealthy(this, '发布任务');
    } catch (error) {
      healthError = error;
      try {
        this.envs.closeIdleEnvs('memory-reclaim', job.account?.envId || null);
        await assertSystemHealthy(this, '发布任务');
        healthError = null;
      } catch (retryError) {
        healthError = retryError;
      }
    }
    if (healthError) {
      const msg = `${healthError?.message || '系统自检异常，已暂停发布'}（仅暂停当前任务，其他任务/账号继续执行）`;
      this.log(`任务 ${job.id} 被系统自检阻止：${msg}`);
      await this.cloud
        .jobStatus(job.id, {
          status: 'FAILED',
          step: '系统自检暂停当前任务',
          errorCode: healthError?.code || 'E_SYSTEM_PAUSED',
          errorMessage: msg,
          leaseId: job.leaseId,
        })
        .catch(() => undefined);
      return;
    }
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

    const localContent = this.store.state.contents?.[content.id] || {};
    const mergedContent = {
      ...content,
      ...localContent,
      // v2.3 FIX-23.9：历史内容标题仍可能带中文“第N集”，发布前按语种本地化。
      title: localizeEpisodeTitle(content.title || localContent.title, localContent.language || job.content?.language || ''),
      description: localContent.description || content.description || '',
      language: localContent.language || job.content?.language || '',
      dramaKey: localContent.dramaKey || job.content?.dramaKey || '',
      promoGoUrl: localContent.promoGoUrl || job.content?.promoGoUrl || '',
      promoLandingUrl: localContent.promoLandingUrl || job.content?.promoLandingUrl || '',
      ownerSubId: localContent.ownerSubId || job.content?.ownerSubId || 'op_001',
      source: localContent.source || job.content?.source || 'local',
      sourceRef: localContent.sourceRef || job.content?.sourceRef || '',
      apexSource: localContent.apexSource || job.content?.apexSource || '',
      apexBaseId: localContent.apexBaseId || job.content?.apexBaseId || '',
    };
    const copySnapshot = buildCopySnapshot(mergedContent, job.options || {});
    const isApex = mergedContent.source === 'apexslide';
    if (isApex && !copySnapshot.validation?.ok) {
      const msg = `推广文案/链接校验失败：${(copySnapshot.validation?.errors || []).join('；') || '链接数量异常'}`;
      this.log(`任务 ${job.id} 被阻止：${msg}`);
      await this.cloud
        .jobStatus(job.id, {
          status: 'FAILED',
          step: '推广链接校验失败',
          errorCode: 'E_PROMO_INVALID',
          errorMessage: msg,
          leaseId: job.leaseId,
          copySnapshot,
        })
        .catch(() => undefined);
      return;
    }
    if (isApex) {
      const check = await verifyPromoLink(this, {
        promoGoUrl: copySnapshot.promoGoUrl || mergedContent.promoGoUrl,
        promoLandingUrl: copySnapshot.promoLandingUrl || mergedContent.promoLandingUrl,
        apexSource: mergedContent.apexSource || '',
        apexBaseId: mergedContent.apexBaseId || '',
        language: mergedContent.language || '',
        ownerSubId: mergedContent.ownerSubId || this.store.state.apexSubId || 'op_001',
      }).catch((error) => ({ ok: false, code: 'E_LINK_CHECK', reason: error?.message || String(error) }));
      if (!check.ok) {
        const msg = `推广链接实测未通过（${check.code || 'E_LINK_UNHEALTHY'}）：${check.reason || '链接不可用'}；已阻止发布，请换同语种健康剧目`;
        this.log(`任务 ${job.id} 被阻止：${msg}`);
        await this.cloud
          .jobStatus(job.id, {
            status: 'FAILED',
            step: '推广链接实测未通过',
            errorCode: 'E_PROMO_LINK_UNHEALTHY',
            errorMessage: msg,
            leaseId: job.leaseId,
            copySnapshot,
          })
          .catch(() => undefined);
        return;
      }
    }

    // FIX-08：进入上传前做最后一次停止检查，避免已请求停止的会话启动新的上传
    try {
      const state = await this.cloud.jobState(job.id);
      if (state?.cancelRequested || state?.status === 'CANCELLED') {
        await this.reportCancelledBeforeUpload(job);
        return;
      }
    } catch (error) {
      this.log(`任务 ${job.id} 停止状态查询失败（继续执行）：${error?.message || error}`);
    }

    const tracker = {
      jobId: job.id,
      batchId: job.batchId,
      leaseId: job.leaseId,
      envId: env.envId,
      contentId: content.id,
      remoteContent: Boolean(content.remote),
      copySnapshot,
      startedAt: Date.now(),
    };
    this.jobTrackers.set(job.id, tracker);
    this.envs.markJobActive(env.envId, job.id);
    this.envs.touch(env);

    // 本机直取（默认）：扩展与 Agent 同机，直接走 127.0.0.1 的 Range+CORS 媒体服务，不再上传云端中转；
    // 仅在跨设备远程内容或显式配置 mediaDelivery=relay 时才使用云端临时中转。
    const localMediaUrl = `http://127.0.0.1:${this.port}/local/media/${encodeURIComponent(content.id)}`;
    let mediaUrl = localMediaUrl;
    const deliveryMode = String(process.env.STREAMX_MEDIA_DELIVERY || this.store.state.settings?.mediaDelivery || 'local').toLowerCase();
    try {
      if (content.remote) {
        mediaUrl = `${this.cloud.base}/api/media/relay/${encodeURIComponent(content.id)}`;
      } else if (deliveryMode !== 'relay') {
        const existing = this.store.state.contents?.[content.id];
        const localPath = existing?.localPath || content.localPath || '';
        const localReady = Boolean(localPath && fs.existsSync(localPath) && fs.statSync(localPath).size > 0);
        if (localReady) {
          this.log(`使用本机媒体直取：${content.id}`);
        } else {
          // 本地文件缺失时才回退云端中转（若中转准备失败则保持本机地址并让任务明确报错）
          const existing2 = this.store.state.contents?.[content.id];
          let relayReady = existing2?.relayStatus === 'READY';
          if (relayReady) {
            try {
              await this.cloud.relayMeta(content.id);
            } catch {
              relayReady = false;
            }
          }
          if (!relayReady) {
            const uploaded = await uploadRelay(this, content.id);
            this.log(`本机媒体文件缺失，已上传云端临时中转：${content.id}（${uploaded.chunks} 个分片）`);
          }
          mediaUrl = `${this.cloud.base}/api/media/relay/${encodeURIComponent(content.id)}`;
        }
      } else {
        const existing = this.store.state.contents?.[content.id];
        let relayReady = existing?.relayStatus === 'READY';
        if (relayReady) {
          try {
            await this.cloud.relayMeta(content.id);
          } catch {
            relayReady = false;
          }
        }
        if (!relayReady) {
          const uploaded = await uploadRelay(this, content.id);
          this.log(`视频已上传云端临时中转：${content.id}（${uploaded.chunks} 个分片）`);
        }
        mediaUrl = `${this.cloud.base}/api/media/relay/${encodeURIComponent(content.id)}`;
      }
    } catch (error) {
      this.log(`云端中转准备失败，回退本机媒体地址：${error?.message || error}`);
      mediaUrl = localMediaUrl;
    }
    const loginUrl = PLATFORM_LOGIN_URLS[job.platform] || '';
    // FIX-08：先上报 OPENING 并确认未被停止（尚未进入上传，可安全取消），再下发扩展命令
    const openingRes = await this.cloud
      .jobStatus(job.id, {
        status: 'OPENING',
        progress: 2,
        step: '打开浏览器环境',
        message: '正在准备独立 Chrome 环境',
        leaseId: job.leaseId,
      })
      .catch(() => null);
    if (openingRes?.cancelled || openingRes?.status === 'CANCELLED') {
      this.log(`任务 ${job.id} 在打开环境前收到停止请求，已取消且不再下发扩展命令`);
      this.jobTrackers.delete(job.id);
      this.envs.markJobDone(env.envId, job.id);
      return;
    }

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
          title: copySnapshot.title || content.title,
          description: copySnapshot.description || content.description || '',
          filename: content.filename,
          mime: content.mime,
          size: Number(content.size) || 0,
          durationMs: job.content?.durationMs || null,
          hash: job.content?.hash || content.hash || '',
          language: mergedContent.language || '',
          promoGoUrl: copySnapshot.promoGoUrl || '',
          promoLandingUrl: copySnapshot.promoLandingUrl || '',
          coverUrl: `http://127.0.0.1:${this.port}/local/covers/${encodeURIComponent(content.id)}`,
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
        options: {
          ...(job.options || {}),
          title: copySnapshot.title || job.options?.title || '',
          description: copySnapshot.description || job.options?.description || '',
          xText: copySnapshot.xText || '',
          promoGoUrl: copySnapshot.promoGoUrl || '',
          promoLandingUrl: copySnapshot.promoLandingUrl || '',
          copySnapshot,
        },
        expectedIdentity: job.expectedIdentity || {},
      },
      mediaUrl,
      loginUrl,
    });

    this.log(`开始发布任务 ${job.id}：${job.platform} → ${account.label || account.id}（环境 ${env.envId}）`);

    try {
      await this.envs.ensureEnv({
        envId: env.envId,
        accountId: account.id,
        platform: job.platform,
        label: account.label || '',
      });
      // 发布期间保持窗口正常显示，且不再预导航登录页（避免额外标签页抢占焦点/抢走激活态）
      await this.envs.front(env.envId);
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
        // 绑定确认后关闭浏览器，刷新并落盘登录态；后续发布按需自动重启该环境
        this.envs.closeEnv(env.envId, 'bind-confirmed');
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
        // 绑定/重登结束后关闭对应浏览器环境，避免遗留多个登录窗口占用并发
        this.envs.closeEnv(env.envId, `bind-${status.toLowerCase()}`);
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
      visibility: body.visibility,
      scheduledAt: body.scheduledAt,
      scheduleVerified: body.scheduleVerified,
      media: body.media,
      readback: body.readback,
      baseline: body.baseline,
      leaseId,
      copySnapshot: tracker?.copySnapshot || body.copySnapshot || undefined,
    };
    let res;
    try {
      res = await this.cloud.jobStatus(jobId, payload);
    } catch (error) {
      if (error instanceof CloudError && error.status >= 400 && error.status < 500) {
        this.log(`任务 ${jobId} 状态上报被拒绝（${status}）：${error.code || error.status} ${error.message}`);
        // 云端已不认这条任务（如已判 NEEDS_MANUAL/结束）：本地必须结束跟踪并释放，避免占住并发闸门
        if (tracker && TERMINAL_JOB_STATUSES.includes(status)) {
          this.envs.markJobDone(tracker.envId || env.envId, jobId);
          this.jobTrackers.delete(jobId);
          this.store.save();
          this.log(`任务 ${jobId} 云端已终结，本地结束跟踪并释放环境`);
        }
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
      // 发布后回读一致（SUCCESS）才触发清理；FAILED / UNVERIFIED / NEEDS_MANUAL 等其他终态一律不清理，保留素材待核对
      if (status === 'SUCCESS') {
        runCleanupSweep(this, { trigger: 'terminal:SUCCESS' }).catch((error) =>
          this.log(`终态后清理检查失败：${error?.message || error}`)
        );
      }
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

    // v2.3 FIX-23.10：证据必须能从 job 详情 API 读取；默认上传云端并保留本地副本。
    // 只有显式 STREAMX_EVIDENCE_LOCAL_ONLY=1 才关闭云端上传。
    let localPath = '';
    try {
      const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
      const safeJob = String(jobId || 'job').replace(/[^A-Za-z0-9_-]/g, '_');
      const stamp = Date.now();
      const fileName = `${safeJob}-${stamp}.${ext}`;
      const file = path.join(this.store.evidenceDir, fileName);
      fs.mkdirSync(this.store.evidenceDir, { recursive: true });
      const buf = Buffer.from(dataBase64, 'base64');
      fs.writeFileSync(file, buf);
      localPath = file;
      if (!Array.isArray(this.store.state.evidence)) this.store.state.evidence = [];
      this.store.state.evidence.push({
        id: fileName,
        jobId: safeJob,
        file: fileName,
        mime,
        size: buf.length,
        type: String(body.type || 'screenshot').slice(0, 40),
        createdAt: new Date(stamp).toISOString(),
      });
      if (this.store.state.evidence.length > 600) {
        this.store.state.evidence.splice(0, this.store.state.evidence.length - 600);
      }
      this.store.save();
      this.log(`已保存证据截图：${file}（${approxBytes} 字节）`);
    } catch (error) {
      this.log(`证据截图本地保存失败：${error?.message || error}`);
    }

    const cloudEnabled = String(process.env.STREAMX_EVIDENCE_LOCAL_ONLY || '').trim() !== '1';
    if (!cloudEnabled) {
      return { ok: true, stored: Boolean(localPath), localPath, cloud: false };
    }
    const res = await this.cloud.jobEvidence(jobId, {
      type: body.type || 'screenshot',
      mime,
      dataBase64,
    });
    return { ...(res || { ok: true }), localPath, cloud: true };
  }

  listLocalEvidence(jobId = '') {
    const wanted = String(jobId || '').trim();
    const meta = Array.isArray(this.store.state.evidence) ? this.store.state.evidence : [];
    const seen = new Set();
    const items = [];
    const pushItem = (item) => {
      if (!item || !item.file || seen.has(item.file)) return;
      if (wanted && item.jobId !== wanted) return;
      const shared = path.join(this.store.evidenceDir, item.file);
      if (!fs.existsSync(shared)) return;
      seen.add(item.file);
      items.push({ ...item, url: `/local/evidence/file/${encodeURIComponent(item.file)}` });
    };
    for (const item of meta) pushItem(item);
    // 兼容升级前已落盘、但尚未写入元数据的截图文件（文件名格式：<jobId>-<时间戳>.<ext>）
    try {
      if (fs.existsSync(this.store.evidenceDir)) {
        for (const name of fs.readdirSync(this.store.evidenceDir)) {
          if (seen.has(name) || !/\.(jpg|png|webp)$/i.test(name)) continue;
          const dash = name.lastIndexOf('-');
          const jobIdPart = dash > 0 ? name.slice(0, dash) : '';
          if (wanted && jobIdPart !== wanted) continue;
          const full = path.join(this.store.evidenceDir, name);
          const st = fs.statSync(full);
          const ext = name.split('.').pop().toLowerCase();
          pushItem({
            id: name,
            jobId: jobIdPart,
            file: name,
            mime: ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg',
            size: st.size,
            type: 'screenshot',
            createdAt: st.mtime.toISOString(),
          });
        }
      }
    } catch {
      /* ignore */
    }
    items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return items;
  }

  async handleExtensionCheckResult(env, checkId, body = {}) {
    const timer = this.checkTimers.get(checkId);
    if (timer) clearTimeout(timer);
    this.checkTimers.delete(checkId);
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
    // P1：检测结束立即释放该环境的 Chrome，避免批量检测时几十个 Chrome 同时驻留吃光内存
    const rt = this.envs.getRuntime(env.envId);
    if (!env.activeBind && (!rt || rt.activeJobs.size === 0)) {
      this.envs.closeEnv(env.envId, 'check-done');
    }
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
      stopKeepAwake();
    } catch {
      /* ignore */
    }
    try {
      this.envs.closeAll();
    } catch {
      /* ignore */
    }
  }
}

// STREAMX_NO_AUTOSTART 供夹具/单测引入 Agent 类时避免启动本地服务
const isMain =
  process.env.STREAMX_NO_AUTOSTART !== '1' &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

async function main() {
  const agent = new Agent();
  process.on('uncaughtException', (error) => {
    agent.log(`未捕获异常：${error?.stack || error}`);
  });
  process.on('unhandledRejection', (reason) => {
    agent.log(`未处理的 Promise 拒绝：${reason?.stack || reason}`);
  });

  const server = createServer(agent);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(agent.port, LOCAL_HOST, resolve);
    });
  } catch (error) {
    // R4：单实例保护，避免计划任务/手工启动重复占用端口
    if (error?.code === 'EADDRINUSE') {
      agent.log(`端口 ${agent.port} 已被占用（可能已有 Agent 实例在运行），本次启动退出`);
      console.log(`[StreamX Agent] 端口 ${agent.port} 已被占用，可能已有实例在运行`);
      return null;
    }
    throw error;
  }
  agent.log(
    `StreamX Agent v${AGENT_VERSION} 已启动：http://${LOCAL_HOST}:${agent.port}，数据目录 ${agent.store.dataDir}，PID ${process.pid}，Node ${process.version}，平台 ${process.platform}-${process.arch}`
  );
  const extInfo = extensionHealth(agent.store);
  const chromeInfo = chromeHealth(agent.store);
  agent.log(
    `运行环境：扩展 ${extInfo.installed ? `v${extInfo.version} @ ${extInfo.path}` : '未安装'}；Chrome ${
      chromeInfo.installed ? `${chromeInfo.version || ''} @ ${chromeInfo.path || ''}`.trim() : '未安装'
    }`
  );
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

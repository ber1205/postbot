/**
 * Agent 生命周期：注册、心跳、任务领取、账号检测领取。
 * 运行在扩展 Service Worker 中，由 alarms 定时唤醒。
 */
import { loadAgentConfig } from './config';
import { claim, claimCheck, heartbeat, registerAgent } from './client';
import { checkAccount, executeJob } from './executor';

const HEARTBEAT_ALARM = 'postbot-agent-heartbeat';
const CLAIM_ALARM = 'postbot-agent-claim';
const CHECK_ALARM = 'postbot-agent-check';
const CONFIG_KEYS = ['agentBaseUrl', 'agentProfileId', 'agentToken', 'agentEnabled'];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let initialized = false;
let claimBusy = false;
let checkLoopBusy = false;
/** checking 只表示“正在执行检测”，不包含等待领取 */
let checking = false;
let currentJobId: string | null = null;

export function startAgent(): void {
  if (initialized) return;
  initialized = true;

  chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: 0.5 });
  chrome.alarms.create(CLAIM_ALARM, { periodInMinutes: 0.5 });
  chrome.alarms.create(CHECK_ALARM, { periodInMinutes: 0.5 });

  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === HEARTBEAT_ALARM) void heartbeatOnce();
    if (alarm.name === CLAIM_ALARM) void claimLoop();
    if (alarm.name === CHECK_ALARM) void checkLoop();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (CONFIG_KEYS.some((key) => key in changes)) void bootstrap();
  });

  void bootstrap();
}

async function bootstrap(): Promise<void> {
  const config = await loadAgentConfig();
  if (!config.enabled) {
    console.log('[agent] 已禁用');
    return;
  }
  try {
    await registerAgent(config, chrome.runtime.getManifest().version);
    console.log('[agent] 注册成功', config.profileId, config.instanceId);
  } catch (error: any) {
    console.warn('[agent] 注册失败，将按心跳重试', error?.code || error);
  }
  await heartbeatOnce();
  void claimLoop();
  void checkLoop();
}

async function heartbeatOnce(): Promise<void> {
  const config = await loadAgentConfig();
  if (!config.enabled) return;
  try {
    await heartbeat(config, {
      status: currentJobId || checking ? 'BUSY' : 'IDLE',
      currentJobId,
    });
  } catch (error: any) {
    if (error?.code === 'E_AGENT_DUPLICATE') {
      console.error('[agent] 当前 Profile 已被另一个浏览器实例占用，请关闭多余的浏览器或修改 Profile');
    } else {
      console.warn('[agent] 心跳失败', error?.code || error);
    }
  }
}

async function claimLoop(): Promise<void> {
  if (claimBusy) return;
  claimBusy = true;

  try {
    while (true) {
      const config = await loadAgentConfig();
      if (!config.enabled) break;
      // 检测进行中时先不领任务，避免账号状态未确认
      if (checking) {
        await sleep(2000);
        continue;
      }

      let data: any = null;
      try {
        data = await claim(config, 25);
      } catch (error: any) {
        if (error?.code === 'E_AGENT_DUPLICATE') {
          console.error('[agent] 领取任务失败：当前 Profile 已被另一个浏览器实例占用');
          await sleep(15000);
          continue;
        }
        console.warn('[agent] 领取任务失败', error);
        await sleep(5000);
        continue;
      }

      if (!data?.job) {
        await sleep(1200);
        continue;
      }

      // 若此时正在执行检测，等待检测结束后再执行任务
      while (checking) await sleep(500);
      currentJobId = data.job.id;
      console.log('[agent] 收到任务', data.job.id, data.job.platform);
      try {
        await executeJob(config, data.job);
      } catch (error) {
        console.warn('[agent] 执行任务异常', error);
      } finally {
        currentJobId = null;
      }
    }
  } finally {
    claimBusy = false;
    scheduleRetry(claimLoop);
  }
}

/** 仅在 Agent 处于启用状态时安排重试，禁用后不再空转定时器 */
async function scheduleRetry(fn: () => Promise<void>) {
  const config = await loadAgentConfig();
  if (!config.enabled) return;
  setTimeout(() => {
    void (async () => {
      const latest = await loadAgentConfig();
      if (latest.enabled) await fn();
    })();
  }, 5000);
}

/** 检测任务独立领取，不再依赖心跳批量下发 */
async function checkLoop(): Promise<void> {
  if (checkLoopBusy) return;
  checkLoopBusy = true;

  try {
    while (true) {
      const config = await loadAgentConfig();
      if (!config.enabled) break;
      // 有发布任务时优先执行任务
      if (currentJobId) {
        await sleep(2000);
        continue;
      }

      let data: any = null;
      try {
        data = await claimCheck(config, 20);
      } catch (error: any) {
        if (error?.code === 'E_AGENT_DUPLICATE') {
          console.error('[agent] 检测领取失败：Profile 被其他浏览器实例占用');
          await sleep(15000);
        } else {
          console.warn('[agent] 领取检测任务失败', error?.code || error);
          await sleep(5000);
        }
        continue;
      }

      if (!data?.check) {
        await sleep(1200);
        continue;
      }

      // 领取后若刚好来了发布任务，先等任务完成
      while (currentJobId) await sleep(500);

      console.log('[agent] 收到检测任务', data.check.platform, data.check.checkId);
      checking = true;
      try {
        await checkAccount(config, data.check);
      } catch (error) {
        console.warn('[agent] 检测执行异常', error);
      } finally {
        checking = false;
      }
    }
  } finally {
    checkLoopBusy = false;
    scheduleRetry(checkLoop);
  }
}

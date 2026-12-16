/**
 * StreamX 扩展后台 Agent：每个 Chrome 环境通过 bootstrap 注入 envId/envSecret 后，
 * 仅轮询本地 Agent（http://127.0.0.1:17892）领取并执行 BIND / CHECK / JOB 命令。
 */
import { loadEnvConfig, type EnvConfig } from './config';
import { hello, heartbeat, nextCommand, type ExtensionCommand } from './client';
import { executeBind, executeCheck, executeJob, resetExecutorState } from './executor';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let loopStarted = false;
let currentEnvId = '';
let helloDone = false;

function extensionVersion(): string {
  try {
    return chrome.runtime.getManifest().version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

async function handleCommand(env: EnvConfig, command: ExtensionCommand) {
  if (!command || !command.type) return;
  try {
    if (command.type === 'BIND') {
      await executeBind(env, command);
    } else if (command.type === 'CHECK') {
      await executeCheck(env, command);
    } else if (command.type === 'JOB') {
      await executeJob(env, command);
    }
  } catch (error) {
    console.warn('[streamx] command failed', command.type, error);
  }
}

async function envLoop() {
  while (true) {
    const env = await loadEnvConfig();
    if (!env) {
      currentEnvId = '';
      helloDone = false;
      await sleep(2500);
      continue;
    }
    if (currentEnvId !== env.envId) {
      resetExecutorState();
      currentEnvId = env.envId;
      helloDone = false;
      console.log(`[streamx] 环境已切换：${env.envId}（${env.platform || 'unknown'}）`);
    }
    try {
      if (!helloDone) {
        await hello(env, extensionVersion());
        helloDone = true;
      }
      const res = await nextCommand(env, 25);
      if (res?.command) {
        await handleCommand(env, res.command);
      } else {
        await sleep(300);
      }
    } catch (error: any) {
      helloDone = false;
      console.warn('[streamx] agent loop error', error?.message || error);
      await sleep(4000);
    }
  }
}

function startKeepalive() {
  try {
    chrome.alarms.create('streamx-agent-keepalive', { periodInMinutes: 0.5 });
    chrome.alarms.onAlarm.addListener(async (alarm) => {
      if (alarm.name !== 'streamx-agent-keepalive') return;
      const env = await loadEnvConfig().catch(() => null);
      if (env) {
        await heartbeat(env, extensionVersion()).catch(() => undefined);
      }
    });
  } catch {
    /* ignore alarms errors */
  }
}

export function startAgent() {
  if (loopStarted) return;
  loopStarted = true;

  try {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message?.type === 'STREAMX_ENV_READY') {
        currentEnvId = '';
        helloDone = false;
        sendResponse({ ok: true });
      }
      return false;
    });
  } catch {
    /* ignore */
  }

  startKeepalive();
  envLoop().catch((error) => console.warn('[streamx] env loop exited', error));
}

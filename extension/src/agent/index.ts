/**
 * StreamX 扩展后台 Agent：每个 Chrome 环境通过 bootstrap 注入 envId/envSecret 后，
 * 仅轮询本地 Agent（http://127.0.0.1:17892）领取并执行 BIND / CHECK / JOB 命令。
 */
import { loadEnvConfig, type EnvConfig } from './config';
import { hello, heartbeat, nextCommand, type ExtensionCommand } from './client';
import { captureEvidence, executeBind, executeCheck, executeJob, resetExecutorState } from './executor';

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
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (message?.type === 'STREAMX_ENV_READY') {
        currentEnvId = '';
        helloDone = false;
        sendResponse({ ok: true });
        return false;
      }
      if (message?.type === 'STREAMX_CDP_INSERT_TEXT') {
        const tabId = sender?.tab?.id;
        const text = String(message.text || '');
        if (!tabId) {
          sendResponse({ ok: false, error: 'missing-tab' });
          return false;
        }
        void (async () => {
          try {
            await new Promise<void>((resolve, reject) => {
              chrome.debugger.attach({ tabId }, '1.3', () => {
                const err = chrome.runtime.lastError;
                if (err) reject(new Error(err.message || 'attach-failed'));
                else resolve();
              });
            });
            await new Promise<void>((resolve, reject) => {
              chrome.debugger.sendCommand({ tabId }, 'Input.insertText', { text }, () => {
                const err = chrome.runtime.lastError;
                if (err) reject(new Error(err.message || 'insert-failed'));
                else resolve();
              });
            });
            await new Promise<void>((resolve) => chrome.debugger.detach({ tabId }, () => resolve()));
            sendResponse({ ok: true });
          } catch (error: any) {
            try {
              await new Promise<void>((resolve) => chrome.debugger.detach({ tabId }, () => resolve()));
            } catch {
              /* ignore */
            }
            sendResponse({ ok: false, error: String(error?.message || error).slice(0, 160) });
          }
        })();
        return true;
      }
      if (message?.type === 'STREAMX_CROP_EVIDENCE') {
        const jobId = String(message.jobId || '');
        const tabId = sender?.tab?.id;
        if (!jobId || !tabId) {
          sendResponse({ ok: false, error: 'missing-job-or-tab' });
          return false;
        }
        void (async () => {
          try {
            const env = await loadEnvConfig();
            if (!env) {
              sendResponse({ ok: false, error: 'no-env' });
              return;
            }
            const res = await captureEvidence(env, jobId, tabId, 'CROP_SCREENSHOT', '已保存裁剪页截图');
            sendResponse(res);
          } catch (error: any) {
            sendResponse({ ok: false, error: String(error?.message || error).slice(0, 160) });
          }
        })();
        return true;
      }
      return false;
    });
    // 页面 CSP 严格（如 TikTok/YouTube）时，发布器通过长连接由后台拉取视频再分片回传
    chrome.runtime.onConnect.addListener((port) => {
      if (port.name !== 'streamx-media') return;
      let aborted = false;
      port.onDisconnect.addListener(() => {
        aborted = true;
      });
      port.onMessage.addListener((msg) => {
        if (msg?.type !== 'FETCH') return;
        const url = String(msg.url || '');
        if (!/^https?:\/\//i.test(url)) {
          port.postMessage({ type: 'ERROR', message: 'E_MEDIA_FETCH:invalid-url' });
          return;
        }
        const timeoutMs = Math.max(5000, Math.min(900000, Number(msg.timeoutMs) || 300000));
        const retryRaw = Number(msg.retries);
        const retries = Number.isFinite(retryRaw) ? Math.max(0, Math.min(3, Math.floor(retryRaw))) : 1;
        void (async () => {
          let lastError: any = null;
          for (let attempt = 0; attempt <= retries; attempt += 1) {
            if (aborted) return;
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            try {
              const res = await fetch(url, { cache: 'no-store', signal: controller.signal });
              if (!res.ok) throw new Error(`E_MEDIA_FETCH:${res.status}`);
              const buf = new Uint8Array(await res.arrayBuffer());
              clearTimeout(timer);
              const chunk = 1024 * 1024;
              for (let off = 0; off < buf.length; off += chunk) {
                if (aborted) return;
                const part = buf.subarray(off, Math.min(buf.length, off + chunk));
                let binary = '';
                for (let i = 0; i < part.length; i += 0x8000) {
                  binary += String.fromCharCode(...part.subarray(i, i + 0x8000));
                }
                port.postMessage({ type: 'CHUNK', data: btoa(binary) });
                await new Promise((resolve) => setTimeout(resolve, 0));
              }
              if (!aborted) port.postMessage({ type: 'DONE', size: buf.length });
              return;
            } catch (error: any) {
              clearTimeout(timer);
              lastError = error?.name === 'AbortError' ? new Error('E_MEDIA_TIMEOUT') : error;
              if (attempt < retries && !aborted) {
                await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)));
              }
            }
          }
          if (!aborted) port.postMessage({ type: 'ERROR', message: String(lastError?.message || lastError || 'E_MEDIA_FETCH') });
        })();
      });
    });
  } catch {
    /* ignore */
  }

  startKeepalive();
  envLoop().catch((error) => console.warn('[streamx] env loop exited', error));
}

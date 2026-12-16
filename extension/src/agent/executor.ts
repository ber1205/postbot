/**
 * 环境执行器：接收本地 Agent 下发的 BIND / CHECK / JOB 命令，
 * 在对应平台的标签页中注入发布器/检测器，并通过本地协议上报状态、日志与小体积 JPEG 截图证据。
 */
import type { BindCommand, CheckCommand, EnvConfig, JobCommand } from './client';
import {
  getBindSession,
  reportBindResult,
  reportCheckResult,
  reportEvidence,
  reportLog,
  reportStatus,
} from './client';

import youtubeSelectors from '~media/publisher/selectors/youtube.json';
import tiktokSelectors from '~media/publisher/selectors/tiktok.json';
import facebookSelectors from '~media/publisher/selectors/facebook.json';
import instagramSelectors from '~media/publisher/selectors/instagram.json';
import xSelectors from '~media/publisher/selectors/x.json';

import { youtubePublish } from '~media/publisher/platform/en/youtube.publisher';
import { tiktokPublish } from '~media/publisher/platform/en/tiktok.publisher';
import { facebookPublish } from '~media/publisher/platform/en/facebook.publisher';
import { instagramPublish } from '~media/publisher/platform/en/instagram.publisher';
import { xPublish } from '~media/publisher/platform/en/x.publisher';

import { youtubeMeta } from '~media/meta/en/youtube.meta';
import { tiktokMeta } from '~media/meta/en/tiktok.meta';
import { facebookMeta } from '~media/meta/en/facebook.meta';
import { instagramMeta } from '~media/meta/en/instagram.meta';
import { xMeta } from '~media/meta/en/x.meta';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Adapter {
  selectors: any;
  publish: (ctx: any) => Promise<any>;
  meta: (ctx: any) => Promise<any>;
}

const ADAPTERS: Record<string, Adapter> = {
  youtube: { selectors: youtubeSelectors, publish: youtubePublish, meta: youtubeMeta },
  tiktok: { selectors: tiktokSelectors, publish: tiktokPublish, meta: tiktokMeta },
  facebook: { selectors: facebookSelectors, publish: facebookPublish, meta: facebookMeta },
  instagram: { selectors: instagramSelectors, publish: instagramPublish, meta: instagramMeta },
  x: { selectors: xSelectors, publish: xPublish, meta: xMeta },
};

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/** 需要登录/人工处理时保留的标签页（按 env+平台） */
const keepTabs = new Map<string, number>();

function tabKey(env: EnvConfig, platform: string): string {
  return `${env.envId}:${platform}`;
}

async function openTab(url: string, active = false): Promise<number> {
  const tab = await chrome.tabs.create({ url, active });
  if (!tab.id) throw Object.assign(new Error('E_TAB_CREATE'), { code: 'E_EXECUTOR' });
  return tab.id;
}

async function waitForTab(tabId: number, timeoutMs = 60000, expectUrl?: string): Promise<void> {
  const start = Date.now();
  const expectHost = expectUrl ? hostOf(expectUrl) : '';
  while (Date.now() - start < timeoutMs) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw Object.assign(new Error('E_TAB_CLOSED'), { code: 'E_EXECUTOR' });
    if (tab.status === 'complete') {
      if (!expectHost || !tab.url || hostOf(tab.url) === expectHost) return;
    }
    await sleep(500);
  }
  throw Object.assign(new Error('E_PAGE_LOAD_TIMEOUT'), { code: 'E_TIMEOUT' });
}

async function closeTab(tabId: number | null) {
  if (tabId === null) return;
  await chrome.tabs.remove(tabId).catch(() => undefined);
}

async function focusTab(tabId: number) {
  try {
    const tab = await chrome.tabs.get(tabId);
    await chrome.tabs.update(tabId, { active: true });
    if (tab.windowId) {
      await chrome.windows.update(tab.windowId, { focused: true, state: 'normal' }).catch(() => undefined);
    }
  } catch {
    /* ignore */
  }
}

async function inject(tabId: number, func: (ctx: any) => Promise<any>, args: any[]) {
  const results = await chrome.scripting.executeScript({ target: { tabId }, func: func as any, args });
  return results?.[0]?.result;
}

function withTimeout<T>(promise: Promise<T>, ms: number, code = 'E_TIMEOUT'): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error(code), { code })), Math.max(1000, ms));
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** 把截图压缩为 ≤80KB 的 JPEG（云端仅接受小缩略图） */
async function shrinkJpeg(dataUrl: string, maxBytes = 76 * 1024): Promise<string | null> {
  try {
    const blob = await (await fetch(dataUrl)).blob();
    if (typeof OffscreenCanvas === 'undefined') {
      if (blob.size <= maxBytes) {
        const comma = dataUrl.indexOf(',');
        return comma > 0 ? dataUrl.slice(comma + 1) : null;
      }
      return null;
    }
    const bitmap = await createImageBitmap(blob);
    let maxDim = 1200;
    let quality = 0.78;
    for (let i = 0; i < 8; i += 1) {
      const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = new OffscreenCanvas(width, height);
      const ctx2d = canvas.getContext('2d');
      if (!ctx2d) return null;
      ctx2d.drawImage(bitmap, 0, 0, width, height);
      const out = await canvas.convertToBlob({ type: 'image/jpeg', quality });
      if (out.size <= maxBytes) {
        return bytesToBase64(new Uint8Array(await out.arrayBuffer()));
      }
      maxDim = Math.round(maxDim * 0.75);
      quality = Math.max(0.4, quality - 0.08);
    }
    bitmap.close?.();
  } catch (error) {
    console.warn('[streamx] shrink screenshot failed', error);
  }
  return null;
}

/** 截图证据：JPEG 缩略图 ≤80KB；失败不阻塞任务 */
async function captureEvidence(env: EnvConfig, jobId: string, tabId: number) {
  try {
    await focusTab(tabId);
    await sleep(400);
    const tab = await chrome.tabs.get(tabId);
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 82 });
    const base64 = await shrinkJpeg(dataUrl);
    if (base64) {
      await reportEvidence(env, jobId, 'SCREENSHOT', 'image/jpeg', base64);
    }
  } catch (error) {
    console.warn('[streamx] screenshot failed', error);
  }
}

function normalizeLogLevel(level?: string): string {
  const value = String(level || 'info').toLowerCase();
  if (value === 'error') return 'error';
  if (value === 'warn' || value === 'warning') return 'warn';
  if (value === 'debug') return 'debug';
  return 'info';
}

function buildJobContext(cmd: JobCommand, adapter: Adapter) {
  const job = cmd.job;
  const content = job.content || ({} as any);
  const account = job.account || ({} as any);
  return {
    jobId: job.id,
    id: job.id,
    batchId: job.batchId,
    platform: job.platform,
    attempt: job.attempt,
    traceId: job.traceId,
    timeoutMs: job.timeoutMs,
    videoUrl: cmd.mediaUrl,
    content,
    fileName: content.filename,
    mediaType: content.mime,
    title: content.title,
    description: content.description || '',
    durationMs: content.durationMs ?? undefined,
    options: job.options || {},
    account,
    target: {
      type: account.targetType || 'account',
      id: account.targetId || '',
      name: account.targetName || account.label || '',
    },
    expectedIdentity: job.expectedIdentity || {},
    selectors: adapter.selectors,
  };
}

/** 执行一条发布任务，完整上报状态；异常也转成 FAILED 上报 */
export async function executeJob(env: EnvConfig, cmd: JobCommand): Promise<void> {
  const job = cmd.job;
  const jobId = job.id;
  const leaseId = job.leaseId;
  const adapter = ADAPTERS[job.platform];
  if (!adapter) {
    await reportStatus(env, jobId, {
      status: 'NEEDS_MANUAL',
      errorCode: 'E_PLATFORM_NOT_IMPLEMENTED',
      errorMessage: `平台 ${job.platform} 尚未实现`,
      leaseId,
    }).catch(() => undefined);
    return;
  }

  let tabId: number | null = null;
  let keepTab = false;
  try {
    await reportStatus(env, jobId, {
      status: 'OPENING',
      progress: 5,
      step: '打开平台发布页',
      message: '正在打开平台发布页',
      leaseId,
    }).catch(() => undefined);

    const publishUrl = adapter.selectors.urls?.publish || 'https://www.google.com/';
    tabId = await openTab(publishUrl, true);
    await waitForTab(tabId);

    await reportStatus(env, jobId, {
      status: 'UPLOADING',
      progress: 20,
      step: '注入发布器',
      message: '页面已加载，开始执行发布流程',
      leaseId,
    }).catch(() => undefined);

    const ctx = buildJobContext(cmd, adapter);
    const output = await withTimeout(
      inject(tabId, adapter.publish, [ctx]),
      Math.min(Number(job.timeoutMs) || 30 * 60 * 1000, 30 * 60 * 1000)
    );

    const logs: string[] = Array.isArray(output?.logs) ? output.logs.slice(0, 300) : [];
    for (const line of logs) {
      await reportLog(env, jobId, 'info', 'PUBLISHER', String(line).slice(0, 480)).catch(() => undefined);
    }

    const status = String(output?.status || 'UNVERIFIED').toUpperCase();
    await reportStatus(env, jobId, {
      status,
      progress: status === 'SUCCESS' ? 100 : 90,
      step: status === 'SUCCESS' ? '发布成功' : '等待处理',
      resultUrl: output?.resultUrl,
      errorCode: output?.errorCode,
      errorMessage: output?.errorMessage || output?.message,
      message: output?.message,
      leaseId,
    }).catch(() => undefined);

    if (status !== 'SUCCESS') await captureEvidence(env, jobId, tabId);
    if (status === 'NEEDS_LOGIN' || status === 'NEEDS_MANUAL') {
      keepTab = true;
      keepTabs.set(tabKey(env, job.platform), tabId);
      await focusTab(tabId);
    } else {
      keepTabs.delete(tabKey(env, job.platform));
    }
  } catch (error: any) {
    const code = error?.code || (String(error?.message).startsWith('E_') ? error.message : 'E_EXECUTOR');
    await reportStatus(env, jobId, {
      status: 'FAILED',
      errorCode: code,
      errorMessage: String(error?.message || error),
      leaseId,
    }).catch(() => undefined);
    if (tabId !== null) await captureEvidence(env, jobId, tabId);
  } finally {
    if (tabId !== null && !keepTab) await closeTab(tabId);
  }
}

async function openReusableTab(
  env: EnvConfig,
  platform: string,
  url: string,
  active = true
): Promise<number> {
  const key = tabKey(env, platform);
  const existing = keepTabs.get(key);
  if (existing) {
    try {
      await chrome.tabs.get(existing);
      await chrome.tabs.update(existing, { url, active });
      await sleep(400);
      return existing;
    } catch {
      keepTabs.delete(key);
    }
  }
  return openTab(url, active);
}

function normalizeCheckStatus(value: string): 'ONLINE' | 'NEEDS_LOGIN' | 'INCONCLUSIVE' {
  if (value === 'ONLINE') return 'ONLINE';
  if (value === 'NEEDS_LOGIN') return 'NEEDS_LOGIN';
  return 'INCONCLUSIVE';
}

/** 账号检测：打开平台页面，返回明确结果；无法确认时返回 INCONCLUSIVE */
export async function executeCheck(env: EnvConfig, cmd: CheckCommand): Promise<void> {
  const adapter = ADAPTERS[cmd.platform];
  if (!adapter) {
    await reportCheckResult(env, cmd.checkId, {
      status: 'FAILED',
      targets: [],
      errorCode: 'E_PLATFORM_NOT_IMPLEMENTED',
      errorMessage: `平台 ${cmd.platform} 尚未实现检测`,
    }).catch(() => undefined);
    return;
  }

  let tabId: number | null = null;
  let keepTab = false;
  try {
    const checkUrl =
      adapter.selectors.urls?.check || adapter.selectors.urls?.publish || 'https://www.google.com/';
    tabId = await openReusableTab(env, cmd.platform, checkUrl, true);
    await waitForTab(tabId, 60000, checkUrl);
    await focusTab(tabId);
    const output = await withTimeout(
      inject(tabId, adapter.meta, [{ platform: cmd.platform }]),
      90000
    );
    const status = normalizeCheckStatus(String(output?.status || ''));

    await reportCheckResult(env, cmd.checkId, {
      status,
      displayName: output?.displayName,
      targetId: output?.targetId || output?.handle || output?.targets?.[0]?.id,
      targets: Array.isArray(output?.targets) ? output.targets : [],
      errorCode: status === 'INCONCLUSIVE' ? String(output?.errorCode || 'E_CHECK_INCONCLUSIVE') : undefined,
      errorMessage:
        status === 'INCONCLUSIVE' ? output?.errorMessage || '无法确认登录状态' : output?.errorMessage,
    });

    if (status === 'NEEDS_LOGIN') {
      keepTab = true;
      keepTabs.set(tabKey(env, cmd.platform), tabId);
      await focusTab(tabId);
    } else if (status === 'ONLINE') {
      keepTabs.delete(tabKey(env, cmd.platform));
    }
  } catch (error: any) {
    await reportCheckResult(env, cmd.checkId, {
      status: 'FAILED',
      targets: [],
      errorCode: error?.code || 'E_CHECK_FAILED',
      errorMessage: String(error?.message || error),
    }).catch(() => undefined);
  } finally {
    if (tabId !== null && !keepTab) await closeTab(tabId);
  }
}

/** 绑定流程：打开登录页，周期性检测身份并上报 DETECTED，等待控制台确认 */
export async function executeBind(env: EnvConfig, cmd: BindCommand): Promise<void> {
  const adapter = ADAPTERS[cmd.platform];
  const sessionId = cmd.sessionId;
  if (!adapter) {
    await reportBindResult(env, {
      sessionId,
      status: 'FAILED',
      error: `平台 ${cmd.platform} 尚未实现绑定`,
    }).catch(() => undefined);
    return;
  }

  let tabId: number | null = null;
  let keepTab = true;
  try {
    const loginUrl =
      cmd.loginUrl ||
      adapter.selectors.urls?.login ||
      adapter.selectors.urls?.check ||
      adapter.selectors.urls?.publish ||
      'https://www.google.com/';
    tabId = await openReusableTab(env, cmd.platform, loginUrl, true);
    await waitForTab(tabId, 60000);
    await focusTab(tabId);
    await reportBindResult(env, { sessionId, status: 'WAITING_LOGIN' }).catch(() => undefined);

    const expiresAt = cmd.expiresAt ? Date.parse(cmd.expiresAt) : NaN;
    const deadline = Math.min(
      Date.now() + 10 * 60 * 1000,
      Number.isFinite(expiresAt) ? expiresAt : Number.POSITIVE_INFINITY
    );

    let lastDetectedKey = '';
    while (Date.now() < deadline) {
      const session = await getBindSession(env, sessionId).catch(() => null);
      const status = session?.bindSession?.status || '';
      if (status === 'CONFIRMED') {
        keepTab = false;
        keepTabs.delete(tabKey(env, cmd.platform));
        return;
      }
      if (status === 'CANCELLED' || status === 'EXPIRED' || status === 'FAILED') {
        // 控制台取消/过期：若没有保留账号页则关闭
        keepTab = false;
        return;
      }

      try {
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (tab && tab.url && !tab.url.startsWith('http://127.0.0.1')) {
          const output = await withTimeout(
            inject(tabId, adapter.meta, [{ platform: cmd.platform }]),
            60000
          ).catch(() => null);
          if (output?.status === 'ONLINE') {
            const targets = Array.isArray(output.targets) ? output.targets : [];
            const detectedId =
              output.targetId || output.handle || targets[0]?.id || output.displayName || '';
            const detectedName = output.displayName || targets[0]?.name || detectedId;
            const key = `${detectedId}|${targets.map((t: any) => `${t.type}:${t.id}`).join(',')}`;
            if (key !== lastDetectedKey) {
              lastDetectedKey = key;
              await reportBindResult(env, {
                sessionId,
                status: 'DETECTED',
                detectedId,
                detectedName,
                targets,
              }).catch(() => undefined);
            }
          }
        }
      } catch {
        /* 页面正在跳转或注入失败，下轮重试 */
      }
      await sleep(3000);
    }
  } catch (error: any) {
    await reportBindResult(env, {
      sessionId,
      status: 'FAILED',
      error: String(error?.message || error),
    }).catch(() => undefined);
    keepTab = false;
  } finally {
    if (tabId !== null && !keepTab) await closeTab(tabId);
  }
}

export function resetExecutorState() {
  keepTabs.clear();
}

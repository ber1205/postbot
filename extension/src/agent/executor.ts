/**
 * 任务执行器：开标签页 -> 注入对应平台 publisher -> 回收结果 -> 上报状态/日志/证据。
 */
import type { AccountCheck, ClaimedJob } from './client';
import type { AgentConfig } from './config';
import {
  reportCheckEvidence,
  reportCheckResult,
  reportEvidence,
  reportLog,
  reportStatus,
} from './client';

import youtubeSelectors from '~media/publisher/selectors/youtube.json';
import tiktokSelectors from '~media/publisher/selectors/tiktok.json';
import facebookSelectors from '~media/publisher/selectors/facebook.json';
import instagramSelectors from '~media/publisher/selectors/instagram.json';

import { youtubePublish } from '~media/publisher/platform/en/youtube.publisher';
import { tiktokPublish } from '~media/publisher/platform/en/tiktok.publisher';
import { facebookPublish } from '~media/publisher/platform/en/facebook.publisher';
import { instagramPublish } from '~media/publisher/platform/en/instagram.publisher';

import { youtubeMeta } from '~media/meta/en/youtube.meta';
import { tiktokMeta } from '~media/meta/en/tiktok.meta';
import { facebookMeta } from '~media/meta/en/facebook.meta';
import { instagramMeta } from '~media/meta/en/instagram.meta';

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
};

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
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
      // 复用标签页时，必须确认已经导航到目标站点，避免把旧页面的 complete 当成加载完成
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

/** 截图 + DOM 快照 + 当前 URL，便于人工定位 */
async function captureEvidence(config: AgentConfig, jobId: string, tabId: number) {
  try {
    await chrome.tabs.update(tabId, { active: true });
    await sleep(500);
    const tab = await chrome.tabs.get(tabId);
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    const comma = dataUrl.indexOf(',');
    if (comma > 0) {
      await reportEvidence(config, jobId, 'SCREENSHOT', 'image/png', dataUrl.slice(comma + 1));
    }
  } catch (error) {
    console.warn('[agent] screenshot failed', error);
  }

  try {
    const snapshot = await inject(
      tabId,
      async () => ({
        url: location.href,
        title: document.title,
        html: document.documentElement.outerHTML.slice(0, 200000),
      }),
      []
    );
    if (snapshot?.html) {
      await reportEvidence(
        config,
        jobId,
        'DOM_SNAPSHOT',
        'text/html',
        btoa(unescape(encodeURIComponent(JSON.stringify(snapshot))))
      );
    }
  } catch (error) {
    console.warn('[agent] dom snapshot failed', error);
  }
}

/** 执行一个任务，完整上报状态；异常也转成 FAILED 上报 */
export async function executeJob(config: AgentConfig, job: ClaimedJob): Promise<void> {
  const adapter = ADAPTERS[job.platform];
  if (!adapter) {
    await reportStatus(config, job.id, {
      status: 'NEEDS_MANUAL',
      errorCode: 'E_PLATFORM_NOT_IMPLEMENTED',
      errorMessage: `平台 ${job.platform} 尚未实现`,
    });
    return;
  }

  let tabId: number | null = null;
  try {
    await reportStatus(config, job.id, { status: 'OPENING', message: '打开平台发布页' });
    tabId = await openTab(adapter.selectors.urls?.publish || 'https://www.google.com/');
    await waitForTab(tabId);

    await reportStatus(config, job.id, { status: 'UPLOADING', message: '页面已加载，注入发布器' });
    const ctx = { ...job, jobId: job.id, selectors: adapter.selectors };
    const output = await withTimeout(
      inject(tabId, adapter.publish, [ctx]),
      Math.min(job.timeoutMs || 30 * 60 * 1000, 30 * 60 * 1000)
    );

    const logs: string[] = Array.isArray(output?.logs) ? output.logs.slice(0, 300) : [];
    for (const line of logs) {
      await reportLog(config, job.id, 'INFO', 'PUBLISHER', String(line)).catch(() => undefined);
    }

    const status = output?.status || 'UNVERIFIED';
    await reportStatus(config, job.id, {
      status,
      resultUrl: output?.resultUrl,
      errorCode: output?.errorCode,
      errorMessage: output?.errorMessage || output?.message,
      message: output?.message,
    });

    if (status !== 'SUCCESS') await captureEvidence(config, job.id, tabId);
    if (status === 'NEEDS_LOGIN') {
      // 保留登录页并置前，用户登录后下次任务/检测可复用同一标签页
      loginTabs.set(job.platform, tabId);
      await chrome.tabs.update(tabId, { active: true }).catch(() => undefined);
    } else if (status === 'NEEDS_MANUAL') {
      await chrome.tabs.update(tabId, { active: true }).catch(() => undefined);
    } else {
      await closeTab(tabId);
    }
    tabId = null;
  } catch (error: any) {
    const code = error?.code || (String(error?.message).startsWith('E_') ? error.message : 'E_EXECUTOR');
    await reportStatus(config, job.id, {
      status: 'FAILED',
      errorCode: code,
      errorMessage: String(error?.message || error),
    }).catch(() => undefined);
    if (tabId !== null) {
      await captureEvidence(config, job.id, tabId);
      await closeTab(tabId);
    }
  }
}

/** 需要登录时保留的标签页，方便用户直接完成登录 */
const loginTabs = new Map<string, number>();

async function openCheckTab(platform: string, url: string): Promise<number> {
  const existing = loginTabs.get(platform);
  if (existing) {
    try {
      await chrome.tabs.get(existing);
      // 更新后等待导航真正开始，避免 waitForTab 读到旧页面的 complete 状态
      await chrome.tabs.update(existing, { url, active: true });
      await sleep(400);
      return existing;
    } catch {
      loginTabs.delete(platform);
    }
  }
  return openTab(url, true);
}

async function captureCheckEvidence(config: AgentConfig, checkId: string, tabId: number) {
  try {
    const tab = await chrome.tabs.get(tabId);
    await chrome.tabs.update(tabId, { active: true });
    await sleep(500);
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    const comma = dataUrl.indexOf(',');
    if (comma > 0) {
      await reportCheckEvidence(
        config,
        checkId,
        'SCREENSHOT',
        'image/png',
        dataUrl.slice(comma + 1)
      );
    }
  } catch (error) {
    console.warn('[agent] check screenshot failed', error);
  }

  try {
    const snapshot = await inject(
      tabId,
      async () => ({
        url: location.href,
        title: document.title,
        html: document.documentElement.outerHTML.slice(0, 200000),
      }),
      []
    );
    if (snapshot?.html) {
      await reportCheckEvidence(
        config,
        checkId,
        'DOM_SNAPSHOT',
        'text/html',
        btoa(unescape(encodeURIComponent(JSON.stringify(snapshot))))
      );
    }
  } catch (error) {
    console.warn('[agent] check dom snapshot failed', error);
  }
}

/** 账号检测：打开平台页面，返回明确结果；无法确认时返回 INCONCLUSIVE */
export async function checkAccount(config: AgentConfig, check: AccountCheck): Promise<void> {
  const adapter = ADAPTERS[check.platform];
  if (!adapter) {
    await reportCheckResult(config, check.checkId, {
      status: 'INCONCLUSIVE',
      errorCode: 'E_PLATFORM_NOT_IMPLEMENTED',
      errorMessage: `平台 ${check.platform} 尚未实现检测`,
    }).catch(() => undefined);
    return;
  }

  let tabId: number | null = null;
  let keepTab = false;
  try {
    const checkUrl = adapter.selectors.urls?.check || adapter.selectors.urls?.publish;
    tabId = await openCheckTab(check.platform, checkUrl);
    await waitForTab(tabId, 60000, checkUrl);
    await chrome.tabs.update(tabId, { active: true }).catch(() => undefined);
    const output = await withTimeout(
      inject(tabId, adapter.meta, [{ platform: check.platform }]),
      90000
    );

    const status =
      output?.status === 'ONLINE'
        ? 'ONLINE'
        : output?.status === 'NEEDS_LOGIN'
          ? 'NEEDS_LOGIN'
          : 'INCONCLUSIVE';

    await reportCheckResult(config, check.checkId, {
      status,
      displayName: output?.displayName,
      targets: output?.targets || [],
      errorCode:
        status === 'INCONCLUSIVE' ? String(output?.errorCode || 'E_CHECK_INCONCLUSIVE') : undefined,
      errorMessage: status === 'INCONCLUSIVE' ? output?.errorMessage || '无法确认登录状态' : output?.errorMessage,
      logs: output?.logs,
    });

    if (status === 'NEEDS_LOGIN') {
      // 保留登录页，用户可直接完成登录；下次检测会复用该标签页
      keepTab = true;
      loginTabs.set(check.platform, tabId);
    } else if (status === 'INCONCLUSIVE') {
      await captureCheckEvidence(config, check.checkId, tabId);
    } else {
      loginTabs.delete(check.platform);
    }
  } catch (error: any) {
    await reportCheckResult(config, check.checkId, {
      status: 'INCONCLUSIVE',
      errorCode: error?.code || 'E_CHECK_FAILED',
      errorMessage: String(error?.message || error),
    }).catch(() => undefined);
    if (tabId !== null) await captureCheckEvidence(config, check.checkId, tabId);
  } finally {
    if (tabId !== null && !keepTab) await closeTab(tabId);
  }
}

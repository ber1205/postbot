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

import { youtubePublish, youtubeVerify } from '~media/publisher/platform/en/youtube.publisher';
import { tiktokPublish, tiktokVerify } from '~media/publisher/platform/en/tiktok.publisher';
import { facebookPublish, facebookVerify, facebookSnapshot } from '~media/publisher/platform/en/facebook.publisher';
import { instagramPublish, instagramVerify, instagramSnapshot } from '~media/publisher/platform/en/instagram.publisher';
import { xPublish, xVerify } from '~media/publisher/platform/en/x.publisher';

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
  verify?: (ctx: any) => Promise<any>;
  snapshot?: (ctx: any) => Promise<any>;
}

const ADAPTERS: Record<string, Adapter> = {
  youtube: { selectors: youtubeSelectors, publish: youtubePublish, meta: youtubeMeta, verify: youtubeVerify },
  tiktok: { selectors: tiktokSelectors, publish: tiktokPublish, meta: tiktokMeta, verify: tiktokVerify },
  facebook: { selectors: facebookSelectors, publish: facebookPublish, meta: facebookMeta, verify: facebookVerify, snapshot: facebookSnapshot },
  instagram: { selectors: instagramSelectors, publish: instagramPublish, meta: instagramMeta, verify: instagramVerify, snapshot: instagramSnapshot },
  x: { selectors: xSelectors, publish: xPublish, meta: xMeta, verify: xVerify },
};

/** 发布成功后仍需回读内容页确认的平台（回读一致才算成功、才允许清理素材） */
const READBACK_PLATFORMS = new Set(['facebook', 'instagram', 'x']);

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

/** YouTube 已选定品牌频道后，把当前页导航到 Studio 做最终确认 */
async function navigateToYouTubeStudio(tabId: number, timeoutMs = 30000) {
  await chrome.tabs.update(tabId, { url: 'https://studio.youtube.com/' }).catch(() => undefined);
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return;
    const url = String(tab.url || '');
    if (tab.status === 'complete' && /^https?:\/\//i.test(url)) return;
    await sleep(500);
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

/** 截图证据：JPEG 缩略图 ≤80KB；失败会重试并把原因写入任务日志 */
export async function captureEvidence(
  env: EnvConfig,
  jobId: string,
  tabId: number,
  type = 'SCREENSHOT',
  label = '已保存核对截图'
): Promise<{ ok: boolean; error?: string }> {
  let lastError = '';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await focusTab(tabId);
      await sleep(500 + attempt * 500);
      const tab = await chrome.tabs.get(tabId);
      if (!tab.windowId) throw new Error('E_NO_WINDOW');
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 82 });
      const base64 = await shrinkJpeg(dataUrl);
      if (!base64) throw new Error('E_SHRINK_FAILED');
      await reportEvidence(env, jobId, type, 'image/jpeg', base64);
      await reportLog(env, jobId, 'info', 'EVIDENCE', label).catch(() => undefined);
      return { ok: true };
    } catch (error: any) {
      lastError = String(error?.message || error);
      await sleep(700);
    }
  }
  console.warn('[streamx] screenshot failed', lastError);
  await reportLog(
    env,
    jobId,
    'warn',
    'EVIDENCE',
    `${label}失败：${lastError.slice(0, 200)}`
  ).catch(() => undefined);
  return { ok: false, error: lastError };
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
  const options = job.options || {};
  const optionTitle = typeof options.title === 'string' ? options.title.trim() : '';
  const optionDescription = typeof options.description === 'string' ? options.description : '';
  return {
    jobId: job.id,
    id: job.id,
    batchId: job.batchId,
    platform: job.platform,
    attempt: job.attempt,
    traceId: job.traceId,
    timeoutMs: job.timeoutMs,
    videoUrl: cmd.mediaUrl,
    coverUrl: content.coverUrl || '',
    content,
    fileName: content.filename,
    mediaType: content.mime,
    title: optionTitle || content.title,
    description: optionDescription || content.description || '',
    durationMs: content.durationMs ?? undefined,
    publishAt: typeof options.publishAt === 'string' ? options.publishAt : undefined,
    timezone: typeof options.timezone === 'string' ? options.timezone : undefined,
    nativeSchedule: Boolean(options.nativeSchedule),
    options,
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

/** Facebook 指定公共主页时直接打开该主页，其余平台使用默认发布入口 */
function publishUrlFor(job: JobCommand['job'], adapter: Adapter): string {
  const base = adapter.selectors.urls?.publish || 'https://www.google.com/';
  if (job.platform === 'facebook') {
    const account = job.account || ({} as any);
    const type = String(account.targetType || '').toLowerCase();
    const id = String(account.targetId || '').trim();
    if (type === 'page' && id) {
      if (/^profile\.php\?id=\d+$/i.test(id)) return `https://www.facebook.com/${id}`;
      if (/^\d+$/.test(id)) return `https://www.facebook.com/profile.php?id=${id}`;
      // R2：target_id 必须是合法主页 slug；显示名（含空格/中文）直接拒绝，避免拼出非法 URL
      if (/^[A-Za-z0-9._-]{2,80}$/.test(id)) return `https://www.facebook.com/${encodeURIComponent(id)}`;
      return '';
    }
  }
  if (job.platform === 'youtube') {
    // 2026 版 Studio：/upload 会重定向到当前频道并自动弹出上传对话框（直接拼 channel 路径只会进入内容列表）
    return 'https://www.youtube.com/upload';
  }
  return base;
}

/** Facebook 回读先进入公共主页的 Reels/视频列表；数字主页使用 profile.php?id=...&sk=reels。 */
function facebookVerifyUrl(job: JobCommand['job'], adapter: Adapter): string {
  const account = job.account || ({} as any);
  const name = String(account.targetName || '').trim();
  const id = String(account.targetId || '').trim();
  // v2.3 FIX-23.6：优先公开主页 slug 的 Reels 网格；数字 profile.php 会落入管理后台且只有单条。
  if (/^[A-Za-z0-9._-]{2,80}$/.test(name)) {
    return `https://www.facebook.com/${encodeURIComponent(name)}/reels/`;
  }
  const base = publishUrlFor(job, adapter);
  if (base) {
    if (/profile\.php\?id=\d+/i.test(base)) return `${base}&sk=reels`;
    if (/\/$/.test(base)) return `${base}reels/`;
    return `${base}/reels/`;
  }
  // target_id 不可用时再退回 target_name（仅接受合法 slug，避免中文显示名拼出非法 URL）
  if (/^[A-Za-z0-9._-]{2,80}$/.test(name)) {
    return `https://www.facebook.com/${encodeURIComponent(name)}/reels/`;
  }
  if (/^[A-Za-z0-9._-]{2,80}$/.test(id)) {
    return `https://www.facebook.com/${encodeURIComponent(id)}/reels/`;
  }
  return 'https://www.facebook.com/';
}

/** 发布前记录基线（IG 临时打开主页；FB 临时打开 Reels 列表），失败不阻断发布但回读会退化为文本匹配。 */
async function capturePublishBaseline(job: JobCommand['job'], adapter: Adapter, ctx: any): Promise<any> {
  if (!adapter.snapshot || !['instagram', 'facebook'].includes(job.platform)) return null;
  const targetId = String(ctx.target?.id || '').trim();
  let snapTab: number | null = null;
  try {
    if (job.platform === 'instagram') {
      if (!targetId || !/^[A-Za-z0-9._]{1,60}$/.test(targetId)) return null;
      snapTab = await openTab(`https://www.instagram.com/${encodeURIComponent(targetId)}/`, false);
    } else {
      const verifyUrl = facebookVerifyUrl(job, adapter);
      if (!verifyUrl) return null;
      snapTab = await openTab(verifyUrl, false);
    }
    await waitForTab(snapTab, 60000);
    await sleep(2500);
    return await withTimeout(inject(snapTab, adapter.snapshot, [ctx]), 60000);
  } catch {
    return null;
  } finally {
    if (snapTab !== null) await closeTab(snapTab);
  }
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

    const ctx = buildJobContext(cmd, adapter);
    const publishUrl = publishUrlFor(job, adapter);
    if (!publishUrl) {
      await reportStatus(env, jobId, {
        status: 'NEEDS_MANUAL',
        progress: 90,
        step: '等待处理',
        errorCode: 'E_TARGET_INVALID_ID',
        errorMessage:
          '目标公共主页 ID 不合法（疑似显示名），请重新检测账号并选择带唯一 ID 的公共主页后再发布',
        leaseId,
      }).catch(() => undefined);
      return;
    }
    tabId = await openTab(publishUrl, true);
    await waitForTab(tabId);
    ctx.baseline = await capturePublishBaseline(job, adapter, ctx);
    await reportStatus(env, jobId, {
      status: 'UPLOADING',
      progress: 20,
      step: '注入发布器',
      message: '页面已加载，开始执行发布流程',
      leaseId,
    }).catch(() => undefined);

    let output: any;
    const preLogs: string[] = [];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        output = await withTimeout(
          inject(tabId, adapter.publish, [ctx]),
          Math.min(Number(job.timeoutMs) || 30 * 60 * 1000, 30 * 60 * 1000)
        );
      } catch (injectError: any) {
        const reason = String(injectError?.message || injectError);
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        const pageGone = /(frame|context|navigat|destroyed|closed|cannot access|no tab|receiving end|ipc)/i.test(reason);
        // TikTok Studio 清理旧草稿或异常恢复时可能整页刷新，重载一次再注入重试
        if (job.platform === 'tiktok' && pageGone && attempt === 0) {
          preLogs.push(`${new Date().toISOString()} 发布脚本因页面刷新中断，重新加载后重试：${reason.slice(0, 160)}`);
          await chrome.tabs.update(tabId, { url: publishUrl });
          await waitForTab(tabId, 90000, publishUrl);
          await sleep(4000);
          continue;
        }
        // YouTube 点击发布后页面跳转可能销毁注入上下文，转为核验流程而不是直接判失败
        if (job.platform === 'youtube' && tab && pageGone) {
          output = {
            status: 'UNVERIFIED',
            logs: [`${new Date().toISOString()} 发布脚本因页面跳转中断：${reason.slice(0, 160)}`],
            message: '页面在提交过程中跳转，转入结果核验',
          };
          break;
        }
        throw injectError;
      }
      const reloadable =
        attempt === 0 &&
        (output?.errorCode === 'E_PAGE_RELOAD' || (job.platform === 'tiktok' && output?.status === 'FAILED'));
      if (reloadable) {
        preLogs.push(
          `${new Date().toISOString()} 发布页状态异常（${output?.errorCode || output?.errorMessage || 'E_PAGE_RELOAD'}），重新加载后重试一次`
        );
        await chrome.tabs.update(tabId, { url: publishUrl });
        await waitForTab(tabId, 90000, publishUrl);
        await sleep(4000);
        continue;
      }
      break;
    }

    let logs: string[] = [...preLogs, ...(Array.isArray(output?.logs) ? output.logs.slice(0, 300) : [])];
    if (output === undefined || output === null) {
      logs.push(
        `${new Date().toISOString()} 警告：发布脚本未返回值（页面可能已跳转），转入结果核验`
      );
    }

    let status = String(output?.status || 'UNVERIFIED').toUpperCase();
    let resultUrl: string | undefined = output?.resultUrl;
    let errorCode: string | undefined = output?.errorCode;
    let errorMessage: string | undefined = output?.errorMessage || output?.message;
    let message: string | undefined = output?.message;
    let visibility: string | undefined = output?.visibility ? String(output.visibility) : undefined;
    let scheduleVerified = output?.scheduleVerified === true;
    let scheduledAt: string | undefined;
    let media: any = output?.media || null;
    let readback: any = null;
    ctx.media = media;
    if (!message) {
      if (status === 'UNVERIFIED') message = '发布脚本未返回明确结果，等待人工核对';
      else if (status === 'SUCCESS') message = '发布成功';
      else message = status;
    }

    // R6 + Phase 3：提交后在平台内容管理页/主页回读，按标题核验内容是否真实存在
    // - YouTube / TikTok：UNVERIFIED 时进入 Studio 内容列表核验
    // - Facebook / Instagram / X：发布成功后也必须回读主页/内容页，回读一致才算成功（才允许清理素材）
    const needsReadback = READBACK_PLATFORMS.has(job.platform);
    const skipVerify =
      !adapter.verify ||
      (status === 'SUCCESS' && !needsReadback) ||
      status === 'FAILED' ||
      status === 'NEEDS_LOGIN' ||
      (status === 'NEEDS_MANUAL' && !!output?.errorCode);
    if (adapter.verify && !skipVerify) {
      try {
        await sleep(needsReadback ? 4000 : 6000);
        const targetId = String(ctx.target?.id || '').trim();
        let verifyUrl: string;
        if (job.platform === 'tiktok') {
          verifyUrl = String(
            (adapter.selectors as any)?.urls?.content ||
              (adapter.selectors as any)?.urls?.check ||
              'https://www.tiktok.com/tiktokstudio/content'
          );
        } else if (job.platform === 'facebook') {
          verifyUrl = facebookVerifyUrl(job, adapter) || 'https://www.facebook.com/';
        } else if (job.platform === 'instagram') {
          verifyUrl = targetId && /^[A-Za-z0-9._]{1,60}$/.test(targetId)
            ? `https://www.instagram.com/${encodeURIComponent(targetId)}/`
            : 'https://www.instagram.com/';
        } else if (job.platform === 'x') {
          verifyUrl = targetId && /^[A-Za-z0-9_]{1,30}$/.test(targetId)
            ? `https://x.com/${encodeURIComponent(targetId)}`
            : 'https://x.com/home';
        } else {
          verifyUrl = targetId
            ? `https://studio.youtube.com/channel/${encodeURIComponent(targetId)}/videos/upload`
            : 'https://studio.youtube.com/';
        }
        if (tabId !== null) {
          await chrome.tabs.update(tabId, { url: verifyUrl });
          await waitForTab(tabId, 60000, verifyUrl);
        }
        await sleep(4000);
        const verified =
          tabId !== null
            ? await withTimeout(inject(tabId, adapter.verify, [ctx]), 150000)
            : null;
        if (Array.isArray(verified?.logs)) {
          logs = logs.concat(verified.logs.slice(0, 100)).slice(0, 300);
        }
        if (verified?.visibility) visibility = String(verified.visibility);
        if (verified?.scheduleVerified === true) scheduleVerified = true;
        if (verified?.media) media = { ...(media || {}), ...verified.media };
        if (verified?.readbackMode || verified?.errorCode) {
          readback = {
            mode: verified?.readbackMode || '',
            baselineCount: verified?.baselineCount ?? null,
            errorCode: verified?.errorCode || '',
          };
        }
        if (verified?.status === 'SUCCESS') {
          status = 'SUCCESS';
          resultUrl = verified.resultUrl || resultUrl;
          message = verified.message || '核验成功';
          errorCode = undefined;
          errorMessage = undefined;
        } else if (verified?.status === 'NEEDS_LOGIN') {
          status = 'NEEDS_LOGIN';
          errorCode = verified.errorCode || 'E_ACCOUNT_OFFLINE';
          errorMessage = verified.errorMessage || verified.message || '核验时未登录';
          message = errorMessage;
        } else if (verified?.status === 'NEEDS_MANUAL' && verified?.errorCode) {
          status = 'NEEDS_MANUAL';
          errorCode = verified.errorCode;
          errorMessage = verified.errorMessage || verified.message || '核验需人工确认';
          message = errorMessage;
          resultUrl = verified.resultUrl || resultUrl;
        } else {
          status = 'UNVERIFIED';
          resultUrl = verified?.resultUrl || resultUrl;
          const where =
            job.platform === 'facebook'
              ? 'Facebook 主页/内容页'
              : job.platform === 'instagram'
                ? 'Instagram 主页'
                : job.platform === 'x'
                  ? 'X 主页'
                  : job.platform === 'tiktok'
                    ? 'TikTok Studio'
                    : 'YouTube Studio';
          message = verified?.message || `发布后回读未确认成功，请人工查看 ${where}`;
          errorCode = verified?.errorCode;
          errorMessage = verified?.errorMessage || message;
        }
      } catch (verifyError: any) {
        const reason = String(verifyError?.message || verifyError).slice(0, 160);
        logs.push(`${new Date().toISOString()} 发布后核验失败：${reason}`);
        status = 'UNVERIFIED';
        message = `发布后核验失败：${reason}，请人工确认`;
        errorMessage = message;
      }
    }

    // Phase 2：原生排期必须回读确认“已排期”才算成功；未确认不标成功、不占额度（不伪造）
    const nativeRequested = Boolean(ctx.nativeSchedule);
    if (nativeRequested) {
      const visText = String(visibility || '').toLowerCase();
      const scheduledOk =
        scheduleVerified || visText.includes('已排期') || visText.includes('scheduled') || visText.includes('定时发布');
      if (status === 'SUCCESS') {
        if (scheduledOk) {
          scheduleVerified = true;
          scheduledAt = ctx.publishAt || undefined;
        } else {
          status = 'NEEDS_MANUAL';
          errorCode = 'E_SCHEDULE_NOT_VERIFIED';
          errorMessage = `原生排期未回读确认（平台状态：${visibility || '未知'}），未计入已排期与额度，请人工核对`;
          message = errorMessage;
          scheduleVerified = false;
        }
      } else {
        scheduleVerified = false;
      }
    }

    for (const line of logs) {
      await reportLog(env, jobId, 'info', 'PUBLISHER', String(line).slice(0, 480)).catch(() => undefined);
    }

    // R3：先截图再上报终态（成功与失败都留证），且必须在关闭标签页之前完成
    if (tabId !== null) {
      const tabAlive = await chrome.tabs.get(tabId).catch(() => null);
      if (tabAlive) await captureEvidence(env, jobId, tabId);
    }

    await reportStatus(env, jobId, {
      status,
      progress: status === 'SUCCESS' ? 100 : 90,
      step: status === 'SUCCESS' ? (nativeRequested ? '已排期确认' : '发布成功') : '等待处理',
      resultUrl,
      errorCode,
      errorMessage,
      message,
      visibility,
      scheduledAt,
      scheduleVerified,
      media,
      readback,
      baseline: ctx.baseline
        ? {
            ok: ctx.baseline.ok !== false,
            sawFeed: Boolean(ctx.baseline.sawFeed ?? ctx.baseline.sawGrid),
            sawGrid: Boolean(ctx.baseline.sawGrid ?? ctx.baseline.sawFeed),
            linkCount: Array.isArray(ctx.baseline.links) ? ctx.baseline.links.length : 0,
            postCount: Number(ctx.baseline.postCount ?? (Array.isArray(ctx.baseline.links) ? ctx.baseline.links.length : 0)),
            links: Array.isArray(ctx.baseline.links)
              ? ctx.baseline.links.slice(0, 50).map((u: any) => String(u || '').split('?')[0])
              : [],
            href: ctx.baseline.href || '',
            at: ctx.baseline.at || '',
          }
        : null,
      leaseId,
    }).catch(() => undefined);

    if (status !== 'SUCCESS') {
      keepTab = true;
      keepTabs.set(tabKey(env, job.platform), tabId as number);
    } else {
      keepTabs.delete(tabKey(env, job.platform));
    }
  } catch (error: any) {
    const code = error?.code || (String(error?.message).startsWith('E_') ? error.message : 'E_EXECUTOR');
    if (tabId !== null) {
      const tabAlive = await chrome.tabs.get(tabId).catch(() => null);
      if (tabAlive) await captureEvidence(env, jobId, tabId);
    }
    await reportStatus(env, jobId, {
      status: 'FAILED',
      errorCode: code,
      errorMessage: String(error?.message || error),
      leaseId,
    }).catch(() => undefined);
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
  // 复用同一环境内已打开的同域名标签页（例如启动时已导航到登录页），避免重复标签页
  try {
    const targetHost = new URL(url).hostname.toLowerCase();
    const tabs = await chrome.tabs.query({});
    const reusable = tabs.find((tab) => {
      if (!tab.id || !tab.url || !/^https?:/i.test(tab.url)) return false;
      if (tab.url.startsWith('http://127.0.0.1')) return false;
      try {
        return new URL(tab.url).hostname.toLowerCase() === targetHost;
      } catch {
        return false;
      }
    });
    if (reusable?.id) {
      await chrome.tabs.update(reusable.id, { url, active });
      await sleep(400);
      return reusable.id;
    }
  } catch {
    /* ignore and fall back to opening a new tab */
  }
  const opened = await openTab(url, active);
  // 启动页可能稍后才跳转到同一登录页：短暂等待后关闭同域名的重复标签页
  try {
    const host = new URL(url).hostname.toLowerCase();
    await sleep(1800);
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (!tab.id || tab.id === opened || !tab.url) continue;
      if (tab.url.startsWith('http://127.0.0.1')) continue;
      try {
        if (new URL(tab.url).hostname.toLowerCase() === host) {
          await chrome.tabs.remove(tab.id);
        }
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  return opened;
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
    // 检测页可能被重定向（未登录时跳到首页/登录页）：等加载结束后交给 meta 判定登录态，不再强制等待目标域名
    const checkStarted = Date.now();
    while (Date.now() - checkStarted < 45000) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) break;
      const url = String(tab.url || '');
      if (tab.status === 'complete' && /^https?:\/\//i.test(url)) break;
      await sleep(500);
    }
    await focusTab(tabId);
    let output = await withTimeout(
      inject(tabId, adapter.meta, [{ platform: cmd.platform }]),
      90000
    );
    // YouTube 首页已确认选中品牌频道时，自动进入 Studio 再判定一次
    if (cmd.platform === 'youtube' && output?.needsStudio) {
      await navigateToYouTubeStudio(tabId);
      await sleep(1500);
      const again = await withTimeout(
        inject(tabId, adapter.meta, [{ platform: cmd.platform }]),
        90000
      ).catch(() => null);
      if (again) output = again;
    }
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
    let lastStudioNavigate = 0;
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
          if (cmd.platform === 'youtube' && output?.needsStudio) {
            // 已在 YouTube 首页识别到具体品牌频道：自动进入 Studio 做最终验证
            if (Date.now() - lastStudioNavigate > 8000) {
              lastStudioNavigate = Date.now();
              lastDetectedKey = '';
              await reportBindResult(env, {
                sessionId,
                status: 'WAITING_LOGIN',
                error: '',
              }).catch(() => undefined);
              await navigateToYouTubeStudio(tabId);
              await sleep(1200);
              continue;
            }
          } else if (output?.status === 'ONLINE') {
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
                error: '',
              }).catch(() => undefined);
            }
          } else if (
            output?.status === 'NEEDS_LOGIN' &&
            output?.errorCode === 'E_NO_CHANNEL' &&
            output?.errorMessage &&
            String(output.errorMessage) !== lastDetectedKey
          ) {
            // 仅在需要用户处理（如未切换 YouTube 品牌频道）时把原因回显到绑定卡片
            lastDetectedKey = String(output.errorMessage);
            await reportBindResult(env, {
              sessionId,
              status: 'WAITING_LOGIN',
              error: String(output.errorMessage),
            }).catch(() => undefined);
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

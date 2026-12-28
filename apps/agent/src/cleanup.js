// 存储生命周期与磁盘门禁：StreamX 只清理自己的工作副本 + 通知 ApexSlide 释放源文件。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CloudError } from './cloud.js';
import { linkHealthSummary } from './linkHealth.js';

const execFileAsync = promisify(execFile);

const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;

function defaultManifestPath() {
  if (process.platform === 'win32') return 'D:\\ApexSlideData\\handoff\\manifest.json';
  return '/var/lib/apexslide/handoff/manifest.json';
}

function manifestPathOf(agent) {
  return String(process.env.STREAMX_APEX_MANIFEST || agent.store.state.apexManifestPath || defaultManifestPath());
}

function handoffDirOf(agent) {
  return path.dirname(manifestPathOf(agent));
}

async function dirStats(dir) {
  let files = 0;
  let bytes = 0;
  const walk = async (d) => {
    const entries = await fsp.readdir(d, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const fp = path.join(d, e.name);
      if (e.isDirectory()) {
        await walk(fp);
      } else if (e.isFile()) {
        const st = await fsp.stat(fp).catch(() => null);
        if (st) {
          files += 1;
          bytes += st.size;
        }
      }
    }
  };
  await walk(dir);
  return { files, bytes };
}

function policyOf(agent) {
  const base = {
    warnFreeBytes: 15 * GB,
    blockFreeBytes: 10 * GB,
    emergencyFreeBytes: 8 * GB,
    purgeGraceMs: 3 * 60 * 1000,
    failedRetentionMs: 72 * 3600 * 1000,
    evidenceRetentionDays: 14,
  };
  return { ...base, ...(agent.store.state.storagePolicy || {}) };
}

function diskOf(dir) {
  try {
    const st = fs.statfsSync(dir);
    const total = Number(st.blocks) * Number(st.bsize || st.frsize || 4096);
    const free = Number(st.bavail) * Number(st.bsize || st.frsize || 4096);
    return { total, free, used: Math.max(0, total - free) };
  } catch {
    return { total: 0, free: 0, used: 0 };
  }
}

function driveLabel(dir) {
  const root = path.parse(path.resolve(dir || '.')).root;
  return root.replace(/[\\/]+$/, '') || root;
}

function levelForDisk(disk, policy) {
  if (!disk.total) return 'unknown';
  if (disk.free < policy.emergencyFreeBytes) return 'emergency';
  if (disk.free < policy.blockFreeBytes) return 'block';
  if (disk.free < policy.warnFreeBytes) return 'warn';
  return 'ok';
}

const LEVEL_RANK = { ok: 1, warn: 2, block: 3, emergency: 4, unknown: 5 };

async function readMemoryHealth(agent) {
  const now = Date.now();
  if (agent._memoryCache && now - agent._memoryCache.at < 30000) return agent._memoryCache.value;
  let value = {
    platform: process.platform,
    freePhysBytes: os.freemem(),
    totalPhysBytes: os.totalmem(),
    freeCommitBytes: 0,
    totalCommitBytes: 0,
    wudfHostBytes: 0,
    wudfProcessCount: 0,
    source: 'os',
  };
  if (process.platform === 'win32') {
    try {
      const script = [
        '$os=Get-CimInstance Win32_OperatingSystem;',
        '$w=@(Get-Process WUDFHost -ErrorAction SilentlyContinue);',
        '$wmax=($w | Measure-Object PrivateMemorySize64 -Maximum).Maximum;',
        '[pscustomobject]@{freePhys=[int64]$os.FreePhysicalMemory*1024;totalPhys=[int64]$os.TotalVisibleMemorySize*1024;freeVirt=[int64]$os.FreeVirtualMemory*1024;totalVirt=[int64]$os.TotalVirtualMemorySize*1024;wudf=if($wmax){[int64]$wmax}else{0};wudfCount=$w.Count} | ConvertTo-Json -Compress',
      ].join(' ');
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        timeout: 8000,
        windowsHide: true,
        maxBuffer: 64 * 1024,
      });
      const parsed = JSON.parse(String(stdout || '{}').trim() || '{}');
      value = {
        platform: 'win32',
        freePhysBytes: Number(parsed.freePhys) || value.freePhysBytes,
        totalPhysBytes: Number(parsed.totalPhys) || value.totalPhysBytes,
        freeCommitBytes: Number(parsed.freeVirt) || 0,
        totalCommitBytes: Number(parsed.totalVirt) || 0,
        wudfHostBytes: Number(parsed.wudf) || 0,
        wudfProcessCount: Number(parsed.wudfCount) || 0,
        source: 'windows',
      };
    } catch (error) {
      agent.log(`读取 Windows 内存健康信息失败（回退 os）：${error?.message || error}`);
    }
  } else if (process.platform === 'linux') {
    try {
      const raw = fs.readFileSync('/proc/meminfo', 'utf8');
      const kb = (name) => Number((raw.match(new RegExp(`^${name}:\\s+(\\d+)`, 'm')) || [])[1] || 0) * 1024;
      value.freeCommitBytes = kb('CommitLimit') - kb('Committed_AS');
      value.totalCommitBytes = kb('CommitLimit');
      value.source = 'proc';
    } catch {
      /* ignore */
    }
  }
  agent._memoryCache = { at: now, value };
  return value;
}

async function readApexOrphanHealth(agent) {
  const now = Date.now();
  if (agent._apexHealthCache && now - agent._apexHealthCache.at < 60000) return agent._apexHealthCache.value;
  const result = {
    storageRoot: '',
    blobFiles: 0,
    blobBytes: 0,
    orphanFiles: 0,
    orphanBytes: 0,
    userFiles: 0,
    pendingReleaseFiles: 0,
    pendingAckFiles: 0,
    cleanupRetries: Object.keys(agent.store.state.cleanupRetries || {}).length,
  };
  try {
    const handoffDir = handoffDirOf(agent);
    result.pendingReleaseFiles = listDirSafe(path.join(handoffDir, 'release')).filter((n) => n.endsWith('.json')).length;
    result.pendingAckFiles = listDirSafe(path.join(handoffDir, 'ack')).filter((n) => n.endsWith('.json')).length;
    const manifest = JSON.parse(fs.readFileSync(manifestPathOf(agent), 'utf8').replace(/^\uFEFF/, ''));
    result.storageRoot = String(manifest.storage_root || '');
    if (result.storageRoot && fs.existsSync(result.storageRoot)) {
      const userInodes = new Set();
      const usersRoot = path.join(result.storageRoot, 'users');
      const walkUsers = (dir) => {
        for (const e of listDirSafe(dir)) {
          const fp = path.join(dir, e);
          const st = fs.statSync(fp, { throwIfNoEntry: false });
          if (!st) continue;
          if (st.isDirectory()) walkUsers(fp);
          else if (st.isFile()) {
            result.userFiles += 1;
            userInodes.add(`${st.dev}:${st.ino}`);
          }
        }
      };
      walkUsers(usersRoot);
      const blobRoot = path.join(result.storageRoot, 'blobs');
      const walkBlobs = (dir, depth = 0) => {
        if (depth > 3) return;
        for (const e of listDirSafe(dir)) {
          if (e === 'tmp' || e === 'subs') continue;
          const fp = path.join(dir, e);
          const st = fs.statSync(fp, { throwIfNoEntry: false });
          if (!st) continue;
          if (st.isDirectory()) walkBlobs(fp, depth + 1);
          else if (st.isFile()) {
            result.blobFiles += 1;
            result.blobBytes += st.size;
            const referenced = Number(st.nlink || 1) > 1 || userInodes.has(`${st.dev}:${st.ino}`);
            if (!referenced) {
              result.orphanFiles += 1;
              result.orphanBytes += st.size;
            }
          }
        }
      };
      walkBlobs(blobRoot);
    }
  } catch {
    /* manifest 尚未生成时忽略 */
  }
  agent._apexHealthCache = { at: now, value: result };
  return result;
}

export function autoPauseReasonOf(status, health, now = Date.now()) {
  const reasons = [];
  const memory = health.memory || {};
  if (Number(memory.wudfHostBytes || 0) > 4 * GB) {
    reasons.push({
      code: 'E_WUDF_MEMORY',
      message: `WUDFHost 私有内存 ${(memory.wudfHostBytes / GB).toFixed(1)}GB（≥4GB），疑似 Windows 驱动宿主泄漏`,
      steps: '保存工作后重启 Windows 释放内存；重启前不要启动新的发布/导入任务',
    });
  }
  if (Number(memory.freeCommitBytes || 0) > 0 && Number(memory.freeCommitBytes) < 2 * GB) {
    reasons.push({
      code: 'E_SYSTEM_MEMORY',
      message: `系统可用提交内存仅 ${(memory.freeCommitBytes / GB).toFixed(2)}GB（<2GB）`,
      steps: '关闭未使用的 Chrome/程序并重启 Windows；确认内存恢复后再发布',
    });
  }
  if (status.level === 'emergency') {
    reasons.push({
      code: 'E_DISK_CRITICAL',
      message: `本地磁盘空间进入紧急水位（${Number(status.disk?.freeGB || 0).toFixed(2)}GB）`,
      steps: '立即清理已完成素材与缓存，确认 D 盘可用空间恢复后再继续',
    });
  }
  const orphanBytes = Number(health.apexOrphan?.orphanBytes || 0);
  if (orphanBytes > 10 * GB) {
    reasons.push({
      code: 'E_APEX_ORPHAN_BLOBS',
      message: `ApexSlide 无引用 blob 约 ${(orphanBytes / GB).toFixed(1)}GB（>10GB），回收链路可能未生效`,
      steps: '确认 ApexSlide 无活跃下载后运行 GC/清理孤儿 blob，再继续新任务',
    });
  }
  return {
    paused: reasons.length > 0,
    reasons,
    at: new Date(now).toISOString(),
  };
}

export async function assertSystemHealthy(agent, actionLabel = '新任务') {
  const status = await storageStatus(agent, { bypassCache: true });
  if (!status.autoPause?.paused) return;
  const first = status.autoPause.reasons[0];
  const lines = status.autoPause.reasons.map((r) => `${r.message}；建议：${r.steps}`).join(' | ');
  throw new CloudError(
    `系统自检异常，已自动暂停${actionLabel}：${lines}`,
    503,
    first.code || 'E_SYSTEM_PAUSED',
    { autoPause: status.autoPause, health: status.health }
  );
}

export async function runSelfCheck(agent, { force = false } = {}) {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
  const last = agent.store.state.lastSelfCheck;
  if (!force && last && last.date === day && last.status) return last;
  const status = await storageStatus(agent, { bypassCache: true });
  const report = {
    date: day,
    generatedAt: new Date().toISOString(),
    status: status.autoPause?.paused ? 'paused' : 'ok',
    level: status.level,
    disks: status.disks,
    memory: status.health?.memory || {},
    apexOrphan: status.health?.apexOrphan || {},
    linkHealth: status.health?.linkHealth || {},
    autoPause: status.autoPause || { paused: false, reasons: [] },
    cleanupStats: status.cleanupStats || {},
    thresholds: status.thresholds,
  };
  const dir = path.join(agent.store.dataDir, 'reports');
  const file = path.join(dir, `selfcheck-${day}.json`);
  try {
    writeJsonAtomicSync(file, report);
    agent.log(`已生成每日自检报告：${file}（status=${report.status}）`);
  } catch (error) {
    agent.log(`写入每日自检报告失败：${error?.message || error}`);
  }
  agent.store.state.lastSelfCheck = {
    date: day,
    at: report.generatedAt,
    status: report.status,
    alerts: report.autoPause.reasons.length,
    file,
  };
  agent.store.save();
  return { ...agent.store.state.lastSelfCheck, report };
}

export async function storageStatus(agent, { bypassCache = false } = {}) {
  const now = Date.now();
  if (!bypassCache && agent._storageCache && now - agent._storageCache.at < 12000) {
    return agent._storageCache.value;
  }
  const policy = policyOf(agent);
  const dataDisk = diskOf(agent.store.dataDir);
  const [contents, covers, evidence, chrome, logs] = await Promise.all([
    dirStats(agent.store.contentsDir),
    dirStats(agent.store.coversDir),
    dirStats(agent.store.evidenceDir),
    dirStats(agent.store.chromeDir),
    dirStats(agent.store.logsDir),
  ]);
  let apexStorageRoot = '';
  let apex = { files: 0, bytes: 0, exists: false };
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPathOf(agent), 'utf8').replace(/^\uFEFF/, ''));
    apexStorageRoot = String(manifest.storage_root || '');
    if (apexStorageRoot && fs.existsSync(apexStorageRoot)) {
      apex = await dirStats(apexStorageRoot);
      apex.exists = true;
    }
  } catch {
    /* manifest 尚未生成时忽略 */
  }
  const apexDiskRaw = apexStorageRoot && fs.existsSync(apexStorageRoot) ? diskOf(apexStorageRoot) : null;
  const diskView = (disk, label, root) => ({
    ...disk,
    label,
    drive: driveLabel(root),
    root,
    freeBytes: disk.free,
    freeGB: Number((disk.free / GB).toFixed(2)),
    totalGB: Number((disk.total / GB).toFixed(2)),
    level: levelForDisk(disk, policy),
  });
  const dataView = diskView(dataDisk, 'StreamX 工作盘', agent.store.dataDir);
  const apexView = apexDiskRaw ? diskView(apexDiskRaw, 'ApexSlide 源盘', apexStorageRoot) : null;
  // 同一盘符只展示一次，避免工作盘与源盘同盘时重复
  const disks = apexView && apexView.drive.toLowerCase() !== dataView.drive.toLowerCase() ? [dataView, apexView] : [dataView];
  const worst = disks.reduce((acc, d) => (LEVEL_RANK[d.level] > LEVEL_RANK[acc.level] || (LEVEL_RANK[d.level] === LEVEL_RANK[acc.level] && d.free < acc.free) ? d : acc), disks[0]);
  const level = worst?.level || 'unknown';
  const [memory, apexOrphan] = await Promise.all([readMemoryHealth(agent), readApexOrphanHealth(agent)]);
  const linkHealth = linkHealthSummary(agent);
  const health = { memory, apexOrphan, linkHealth };
  const value = {
    ok: true,
    disk: dataView,
    apexDisk: apexView,
    disks,
    level,
    thresholds: policy,
    usage: {
      contents,
      covers,
      evidence,
      chrome,
      logs,
      apex,
      apexStorageRoot,
    },
    health,
    linkHealth,
    autoPause: { paused: false, reasons: [], at: new Date(now).toISOString() },
    lastSelfCheck: agent.store.state.lastSelfCheck || null,
    cleanupStats: agent.store.state.cleanupStats || { totalFiles: 0, totalBytes: 0, lastAt: null, lastRun: null },
    contentsCount: Object.keys(agent.store.state.contents || {}).length,
    updatedAt: new Date(now).toISOString(),
  };
  value.autoPause = autoPauseReasonOf(value, health, now);
  const prevPause = JSON.stringify(agent.store.state.autoPause || null);
  const nextPause = JSON.stringify({ paused: value.autoPause.paused, codes: value.autoPause.reasons.map((r) => r.code) });
  if (JSON.stringify({ paused: (agent.store.state.autoPause || {}).paused || false, codes: (agent.store.state.autoPause || { reasons: [] }).reasons?.map((r) => r.code) || [] }) !== nextPause) {
    agent.store.state.autoPause = {
      paused: value.autoPause.paused,
      at: value.autoPause.at,
      reasons: value.autoPause.reasons,
    };
    agent.store.save();
    agent.log(
      value.autoPause.paused
        ? `系统自检进入自动暂停：${value.autoPause.reasons.map((r) => r.code).join(',')}`
        : '系统自检恢复正常，自动暂停已解除'
    );
  } else if (prevPause === 'null' && value.autoPause.paused) {
    agent.store.state.autoPause = { paused: true, at: value.autoPause.at, reasons: value.autoPause.reasons };
    agent.store.save();
  }
  agent._storageCache = { at: now, value };
  return value;
}

export function invalidateStorageCache(agent) {
  agent._storageCache = null;
}

export async function assertDiskForImport(agent, bytes) {
  const status = await storageStatus(agent, { bypassCache: true });
  const policy = status.thresholds;
  const needed = Math.ceil(Math.max(0, Number(bytes) || 0) * 1.2);
  const disks = (status.disks || [status.disk]).filter((d) => d && d.total > 0);
  const hit = disks.find((d) => d.free < policy.blockFreeBytes || d.free - needed < policy.blockFreeBytes);
  if (hit) {
    throw new CloudError(
      `磁盘空间不足（${hit.label || hit.drive || '本机磁盘'} ${hit.drive || ''}）：当前可用 ${(hit.free / GB).toFixed(2)}GB，本次素材约需 ${(needed / GB).toFixed(2)}GB，需至少保留 ${(policy.blockFreeBytes / GB).toFixed(2)}GB 安全余量；请先清理已完成素材/缓存`,
      507,
      'E_DISK_LOW',
      {
        freeBytes: hit.free,
        requiredBytes: needed,
        safeReserveBytes: policy.blockFreeBytes,
        disk: hit,
        status,
      }
    );
  }
}

function writeJsonAtomicSync(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function listDirSafe(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function safeReleaseKey(assetKey) {
  return String(assetKey || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
}

async function purgeLocalContent(agent, contentId, info) {
  const content = agent.store.state.contents[contentId];
  if (!content) return null;
  const dir = path.join(agent.store.contentsDir, contentId);
  let unlinkedBytes = 0;
  if (fs.existsSync(dir)) {
    const st = await dirStats(dir);
    unlinkedBytes = st.bytes;
  }
  const retries = agent.store.state.cleanupRetries || (agent.store.state.cleanupRetries = {});
  // 先通知云端标记 PURGED；失败则保留本地文件并进入重试队列，绝不先删本地造成云端/本地不一致
  try {
    await agent.cloud.markContentPurged(contentId, {
      reason: info?.reason || 'all_success',
      freedBytes: unlinkedBytes,
      unlinkedBytes,
      copies: info?.copies || [],
    });
  } catch (e) {
    retries[contentId] = {
      stage: 'mark_failed',
      attempts: Number(retries[contentId]?.attempts || 0) + 1,
      lastError: String(e?.message || e),
      nextAt: new Date(Date.now() + 60 * 1000).toISOString(),
      info: { reason: info?.reason || 'all_success', copies: info?.copies || [] },
    };
    agent.store.save();
    agent.log(`标记内容已清理失败，已保留本地文件并加入重试队列（${contentId}）：${e?.message || e}`);
    return null;
  }
  try {
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    retries[contentId] = {
      stage: 'local_delete_failed',
      attempts: Number(retries[contentId]?.attempts || 0) + 1,
      lastError: String(e?.message || e),
      nextAt: new Date(Date.now() + 60 * 1000).toISOString(),
      contentId,
    };
    agent.store.save();
    agent.log(`云端已标记 PURGED 但本地删除失败，已加入重试队列（${contentId}）：${e?.message || e}`);
    return null;
  }
  delete retries[contentId];
  // 若启用了 R2 临时中转，清理云端分片
  if (content.relayStatus && content.relayStatus !== 'NONE' && content.relayStatus !== 'DELETED') {
    await agent.cloud.relayCleanup(contentId).catch(() => undefined);
  }

  // 只有 ApexSlide 来源素材才发释放回执；ApexSlide 负责删源文件与 blob 回收
  if (content.source === 'apexslide' && content.sourceRef) {
    const assetKey = safeReleaseKey(content.sourceRef);
    if (assetKey) {
      const handoffDir = handoffDirOf(agent);
      const releaseFile = path.join(handoffDir, 'release', `${assetKey}.json`);
      writeJsonAtomicSync(releaseFile, {
        schema: 'apexslide.handoff.release.v1',
        asset_key: assetKey,
        owner_sub_id: content.ownerSubId || '',
        content_id: contentId,
        drama_key: content.dramaKey || '',
        language: content.language || '',
        status: info?.reason === 'retention_expired' ? 'EXPIRED' : 'PUBLISHED',
        reason: info?.reason || 'all_success',
        copies: (info?.copies || []).map((c) => ({
          platform: c.platform || '',
          account_id: c.agentAccountId || c.accountId || '',
          job_id: c.jobId || '',
          result_url: c.resultUrl || '',
          finished_at: c.finishedAt || '',
        })),
        released_at: new Date().toISOString(),
      });
      agent.log(`已写入 ApexSlide 释放回执：${assetKey}`);
    }
  }

  delete agent.store.state.contents[contentId];
  const stats = agent.store.state.cleanupStats || (agent.store.state.cleanupStats = { totalFiles: 0, totalBytes: 0, lastAt: null, lastRun: null });
  stats.totalFiles = Number(stats.totalFiles || 0) + 1;
  // 硬链接工作副本删除只减少链接数，不直接释放磁盘空间；实际释放以 ApexSlide ack 为准
  stats.totalUnlinkedBytes = Number(stats.totalUnlinkedBytes || 0) + unlinkedBytes;
  stats.totalReleased = Number(stats.totalReleased || 0) + (content.source === 'apexslide' ? 1 : 0);
  stats.lastAt = new Date().toISOString();
  agent.store.save();
  invalidateStorageCache(agent);
  agent.log(`已解除本地工作副本链接 ${contentId}（${(unlinkedBytes / MB).toFixed(1)}MB），等待 ApexSlide 释放源文件并回执`);
  return { contentId, unlinkedBytes };
}

// 消费 ApexSlide 的释放回执（ack）：更新台账、统计实际释放字节并归档
export function consumeAcks(agent, nowMs = Date.now()) {
  const handoffDir = handoffDirOf(agent);
  const ackDir = path.join(handoffDir, 'ack');
  const archiveDir = path.join(ackDir, 'archive');
  const stats = agent.store.state.cleanupStats || (agent.store.state.cleanupStats = { totalFiles: 0, totalBytes: 0, lastAt: null, lastRun: null });
  const released = agent.store.state.releasedAssets && typeof agent.store.state.releasedAssets === 'object' ? agent.store.state.releasedAssets : (agent.store.state.releasedAssets = {});
  let consumed = 0;
  let diskFreedBytes = 0;
  let unlinkedBytes = 0;
  const names = listDirSafe(ackDir).filter((n) => n.endsWith('.json'));
  for (const name of names) {
    const fp = path.join(ackDir, name);
    let ack = null;
    try {
      ack = JSON.parse(fs.readFileSync(fp, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      continue;
    }
    if (!ack || ack.schema !== 'apexslide.handoff.ack.v1') continue;
    const key = safeReleaseKey(ack.asset_key);
    if (!key) continue;
    const diskFreed = Number(ack.disk_freed_bytes !== undefined ? ack.disk_freed_bytes : ack.freed_bytes) || 0;
    const unlinked = Number(ack.unlinked_bytes) || 0;
    released[key] = {
      assetKey: key,
      ownerSubId: String(ack.owner_sub_id || ''),
      contentId: String(ack.content_id || ''),
      status: String(ack.status || ''),
      releaseStatus: String(ack.release_status || ''),
      reason: String(ack.reason || ''),
      diskFreedBytes: diskFreed,
      unlinkedBytes: unlinked,
      blobsReclaimed: ack.blobs_reclaimed || { files: 0, bytes: 0 },
      manifestUpdatedAt: String(ack.manifest_updated_at || ''),
      processedAt: String(ack.processed_at || ''),
    };
    consumed += 1;
    diskFreedBytes += diskFreed;
    unlinkedBytes += unlinked;
    try {
      fs.mkdirSync(archiveDir, { recursive: true });
      fs.renameSync(fp, path.join(archiveDir, name));
    } catch {
    }
  }
  // 归档只保留 14 天，避免长期堆积
  const archiveCutoff = nowMs - 14 * 24 * 3600 * 1000;
  for (const name of listDirSafe(archiveDir)) {
    const fp = path.join(archiveDir, name);
    const st = fs.statSync(fp, { throwIfNoEntry: false });
    if (st?.isFile() && st.mtimeMs < archiveCutoff) fs.rmSync(fp, { force: true });
  }
  // 保留最近 500 条释放记录
  const keys = Object.keys(released);
  if (keys.length > 500) {
    keys.sort((a, b) => String(released[a].processedAt || '').localeCompare(String(released[b].processedAt || '')));
    for (const k of keys.slice(0, keys.length - 500)) delete released[k];
  }
  if (consumed) {
    stats.apexReleasedCount = Number(stats.apexReleasedCount || 0) + consumed;
    stats.apexDiskFreedBytes = Number(stats.apexDiskFreedBytes || 0) + diskFreedBytes;
    stats.apexUnlinkedBytes = Number(stats.apexUnlinkedBytes || 0) + unlinkedBytes;
    stats.lastAckAt = new Date(nowMs).toISOString();
    agent.log(`已消费 ApexSlide 释放回执 ${consumed} 条，实际释放 ${(diskFreedBytes / MB).toFixed(1)}MB`);
  }
  return { consumed, diskFreedBytes, unlinkedBytes };
}

// 检查发出后长时间未收到 ack 的释放请求（只告警，不删除请求文件）
export function pendingReleases(agent, nowMs = Date.now(), staleMs = 10 * 60 * 1000) {
  const releaseDir = path.join(handoffDirOf(agent), 'release');
  const stale = [];
  for (const name of listDirSafe(releaseDir).filter((n) => n.endsWith('.json'))) {
    const fp = path.join(releaseDir, name);
    const st = fs.statSync(fp, { throwIfNoEntry: false });
    if (!st?.isFile() || nowMs - st.mtimeMs < staleMs) continue;
    stale.push({ assetKey: name.replace(/\.json$/i, ''), waitingMs: nowMs - st.mtimeMs });
  }
  return stale;
}

async function cleanupExpiredLocal(agent) {
  const policy = policyOf(agent);
  const now = Date.now();
  let deletedFiles = 0;
  let freedBytes = 0;

  // 证据截图按保留期与元数据清理
  const evidenceDays = Math.max(1, Number(policy.evidenceRetentionDays) || 14);
  const evidenceCutoff = now - evidenceDays * 24 * 3600 * 1000;
  const keepEvidence = [];
  for (const item of Array.isArray(agent.store.state.evidence) ? agent.store.state.evidence : []) {
    const created = Date.parse(item.createdAt || '') || 0;
    const fp = path.join(agent.store.evidenceDir, String(item.file || ''));
    if (created && created < evidenceCutoff) {
      const st = fs.statSync(fp, { throwIfNoEntry: false });
      if (st) {
        fs.rmSync(fp, { force: true });
        deletedFiles += 1;
        freedBytes += st.size;
      }
      continue;
    }
    keepEvidence.push(item);
  }
  agent.store.state.evidence = keepEvidence;
  // 清理磁盘上超过保留期的孤立证据文件
  for (const name of listDirSafe(agent.store.evidenceDir)) {
    const fp = path.join(agent.store.evidenceDir, name);
    const st = fs.statSync(fp, { throwIfNoEntry: false });
    if (st?.isFile() && st.mtimeMs < evidenceCutoff) {
      fs.rmSync(fp, { force: true });
      deletedFiles += 1;
      freedBytes += st.size;
    }
  }
  // 证据总量上限 2GB：超过时优先删除最旧的
  const EVIDENCE_CAP = 2 * GB;
  const evidenceFiles = listDirSafe(agent.store.evidenceDir)
    .map((name) => ({ name, fp: path.join(agent.store.evidenceDir, name), st: fs.statSync(path.join(agent.store.evidenceDir, name), { throwIfNoEntry: false }) }))
    .filter((x) => x.st?.isFile())
    .sort((a, b) => a.st.mtimeMs - b.st.mtimeMs);
  let evidenceTotal = evidenceFiles.reduce((sum, x) => sum + x.st.size, 0);
  for (const x of evidenceFiles) {
    if (evidenceTotal <= EVIDENCE_CAP) break;
    fs.rmSync(x.fp, { force: true });
    deletedFiles += 1;
    freedBytes += x.st.size;
    evidenceTotal -= x.st.size;
  }
  // 临时文件/下载残留 24h 过期（递归清理 tmp，保留目录本身）
  const tmpCutoff = now - 24 * 3600 * 1000;
  const sweepTmp = (dir) => {
    for (const name of listDirSafe(dir)) {
      const fp = path.join(dir, name);
      const st = fs.statSync(fp, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isDirectory()) {
        sweepTmp(fp);
        const left = listDirSafe(fp);
        if (!left.length) fs.rmdirSync(fp);
        continue;
      }
      if (st.isFile() && st.mtimeMs < tmpCutoff) {
        fs.rmSync(fp, { force: true });
        deletedFiles += 1;
        freedBytes += st.size;
      }
    }
  };
  sweepTmp(agent.store.tmpDir);
  // Chrome 环境只清缓存目录与下载残留，保留 Cookies / Login Data / Preferences 等登录态
  const CHROME_CACHE_DIRS = new Set(['Cache', 'Code Cache', 'GPUCache', 'ShaderCache', 'GrShaderCache', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'CacheStorage', 'ScriptCache']);
  const sweepChrome = (dir, depth = 0) => {
    if (depth > 7) return;
    for (const name of listDirSafe(dir)) {
      const fp = path.join(dir, name);
      const st = fs.statSync(fp, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (CHROME_CACHE_DIRS.has(name)) {
          const before = dirStatsSync(fp);
          fs.rmSync(fp, { recursive: true, force: true });
          deletedFiles += before.files;
          freedBytes += before.bytes;
          continue;
        }
        sweepChrome(fp, depth + 1);
      } else if (st.isFile() && /\.(tmp|crdownload|part)$/i.test(name) && st.mtimeMs < tmpCutoff) {
        fs.rmSync(fp, { force: true });
        deletedFiles += 1;
        freedBytes += st.size;
      }
    }
  };
  sweepChrome(agent.store.chromeDir);
  // 封面快照保留 180 天，供发布台账封面预览
  const coverCutoff = now - 180 * 24 * 3600 * 1000;
  for (const name of listDirSafe(agent.store.coversDir)) {
    const fp = path.join(agent.store.coversDir, name);
    const st = fs.statSync(fp, { throwIfNoEntry: false });
    if (st?.isFile() && st.mtimeMs < coverCutoff) {
      fs.rmSync(fp, { force: true });
      deletedFiles += 1;
      freedBytes += st.size;
    }
  }
  return { deletedFiles, freedBytes };
}

function dirStatsSync(dir) {
  let files = 0;
  let bytes = 0;
  const walk = (d) => {
    for (const name of listDirSafe(d)) {
      const fp = path.join(d, name);
      const st = fs.statSync(fp, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isDirectory()) walk(fp);
      else if (st.isFile()) {
        files += 1;
        bytes += st.size;
      }
    }
  };
  walk(dir);
  return { files, bytes };
}

export async function runCleanupSweep(agent, { trigger = 'auto', _retry = 0 } = {}) {
  if (agent._cleanupRunning) return { skipped: true, reason: 'busy' };
  agent._cleanupRunning = true;
  try {
    const policy = policyOf(agent);
    const summary = {
      ok: true,
      trigger,
      checked: 0,
      purged: [],
      purgedCount: 0,
      unlinkedBytes: 0,
      freedBytes: 0,
      expiredEvidence: { deletedFiles: 0, freedBytes: 0 },
      acks: { consumed: 0, diskFreedBytes: 0, unlinkedBytes: 0 },
      pendingReleases: [],
      status: null,
      at: new Date().toISOString(),
    };
    // 重试队列：处理 cloud 已 PURGED 但本地删除失败的残留目录
    const retries = agent.store.state.cleanupRetries || {};
    for (const [cid, entry] of Object.entries(retries)) {
      if (entry?.stage !== 'local_delete_failed') continue;
      try {
        const dir = path.join(agent.store.contentsDir, cid);
        if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
        delete retries[cid];
        const content = agent.store.state.contents[cid];
        if (content) {
          if (content.relayStatus && content.relayStatus !== 'NONE' && content.relayStatus !== 'DELETED') {
            await agent.cloud.relayCleanup(cid).catch(() => undefined);
          }
          delete agent.store.state.contents[cid];
        }
        agent.log(`清理重试成功：${cid}`);
      } catch (e) {
        entry.attempts = Number(entry.attempts || 0) + 1;
        entry.lastError = String(e?.message || e);
        entry.nextAt = new Date(Date.now() + 60 * 1000).toISOString();
      }
    }
    // 包含 localPath 已缺失但 state.contents 仍残留的记录，避免永远不清理/不发 release
    const localIds = Object.values(agent.store.state.contents || {})
      .filter((c) => c && c.id)
      .map((c) => c.id);
    summary.checked = localIds.length;
    if (agent.store.paired && localIds.length) {
      try {
        const result = await agent.cloud.contentsPurgeable(localIds);
        for (const item of result?.items || []) {
          if (!item.purgeable) continue;
          const done = await purgeLocalContent(agent, item.contentId, item);
          if (done) {
            summary.purged.push({ ...done, reason: item.reason, assetKey: item.assetKey || '' });
            summary.purgedCount += 1;
            summary.unlinkedBytes += done.unlinkedBytes || 0;
          }
        }
      } catch (error) {
        if (error?.status === 401) {
          agent.log('清理查询返回凭证无效，跳过本轮');
        } else {
          agent.log(`清理查询失败：${error?.message || error}`);
        }
      }
    }
    const local = await cleanupExpiredLocal(agent);
    summary.expiredEvidence = local;
    summary.freedBytes += local.freedBytes || 0;
    // 消费 ApexSlide 释放回执，实际释放字节以 ack 为准
    const acks = consumeAcks(agent, Date.now());
    summary.acks = acks;
    summary.pendingReleases = pendingReleases(agent, Date.now());
    if (summary.pendingReleases.length) {
      agent.log(`有 ${summary.pendingReleases.length} 条释放请求超过 10 分钟未收到 ApexSlide 回执`);
    }
    summary.freedBytes += acks.diskFreedBytes || 0;
    const stats = agent.store.state.cleanupStats || (agent.store.state.cleanupStats = { totalFiles: 0, totalBytes: 0, totalReleased: 0, lastAt: null, lastRun: null });
    stats.lastRun = summary.at;
    if (summary.purgedCount || local.deletedFiles || acks.consumed) {
      stats.totalBytes = Number(stats.totalBytes || 0) + (local.freedBytes || 0) + (acks.diskFreedBytes || 0);
      stats.totalFiles = Number(stats.totalFiles || 0) + (local.deletedFiles || 0);
      stats.lastAt = summary.at;
    }
    agent.store.save();
    invalidateStorageCache(agent);
    summary.status = await storageStatus(agent, { bypassCache: true });
    return summary;
  } finally {
    agent._cleanupRunning = false;
  }
}

export async function cleanupManual(agent) {
  return runCleanupSweep(agent, { trigger: 'manual' });
}

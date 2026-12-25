// 存储生命周期与磁盘门禁：StreamX 只清理自己的工作副本 + 通知 ApexSlide 释放源文件。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { CloudError } from './cloud.js';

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
    cleanupStats: agent.store.state.cleanupStats || { totalFiles: 0, totalBytes: 0, lastAt: null, lastRun: null },
    contentsCount: Object.keys(agent.store.state.contents || {}).length,
    updatedAt: new Date(now).toISOString(),
  };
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
  let freedBytes = 0;
  if (fs.existsSync(dir)) {
    const st = await dirStats(dir);
    freedBytes = st.bytes;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // 若启用了 R2 临时中转，清理云端分片
  if (content.relayStatus && content.relayStatus !== 'NONE' && content.relayStatus !== 'DELETED') {
    await agent.cloud.relayCleanup(contentId).catch(() => undefined);
  }
  await agent.cloud.markContentPurged(contentId, {
    reason: info?.reason || 'all_success',
    freedBytes,
    copies: info?.copies || [],
  }).catch((e) => agent.log(`标记内容已清理失败（${contentId}）：${e?.message || e}`));

  // 只有 ApexSlide 来源素材才发释放回执；ApexSlide 负责删源文件与 blob 回收
  if (content.source === 'apexslide' && content.sourceRef) {
    const assetKey = safeReleaseKey(content.sourceRef);
    if (assetKey) {
      const handoffDir = handoffDirOf(agent);
      const releaseFile = path.join(handoffDir, 'release', `${assetKey}.json`);
      writeJsonAtomicSync(releaseFile, {
        schema: 'apexslide.handoff.release.v1',
        asset_key: assetKey,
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
  stats.totalBytes = Number(stats.totalBytes || 0) + freedBytes;
  stats.totalReleased = Number(stats.totalReleased || 0) + (content.source === 'apexslide' ? 1 : 0);
  stats.lastAt = new Date().toISOString();
  agent.store.save();
  invalidateStorageCache(agent);
  agent.log(`已清理本地工作副本 ${contentId}（${(freedBytes / MB).toFixed(1)}MB），等待 ApexSlide 释放源文件`);
  return { contentId, freedBytes };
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
  // 临时文件 24h 过期
  const tmpCutoff = now - 24 * 3600 * 1000;
  for (const name of listDirSafe(agent.store.tmpDir)) {
    const fp = path.join(agent.store.tmpDir, name);
    const st = fs.statSync(fp, { throwIfNoEntry: false });
    if (st?.isFile() && st.mtimeMs < tmpCutoff) {
      fs.rmSync(fp, { force: true });
      deletedFiles += 1;
      freedBytes += st.size;
    }
  }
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
      freedBytes: 0,
      expiredEvidence: { deletedFiles: 0, freedBytes: 0 },
      status: null,
      at: new Date().toISOString(),
    };
    const localIds = Object.values(agent.store.state.contents || {})
      .filter((c) => c && c.localPath && fs.existsSync(c.localPath))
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
            summary.freedBytes += done.freedBytes || 0;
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
    const stats = agent.store.state.cleanupStats || (agent.store.state.cleanupStats = { totalFiles: 0, totalBytes: 0, totalReleased: 0, lastAt: null, lastRun: null });
    stats.lastRun = summary.at;
    if (summary.purgedCount || local.deletedFiles) {
      stats.totalBytes = Number(stats.totalBytes || 0) + (local.freedBytes || 0);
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

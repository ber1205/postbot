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
  let unlinkedBytes = 0;
  if (fs.existsSync(dir)) {
    const st = await dirStats(dir);
    unlinkedBytes = st.bytes;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // 若启用了 R2 临时中转，清理云端分片
  if (content.relayStatus && content.relayStatus !== 'NONE' && content.relayStatus !== 'DELETED') {
    await agent.cloud.relayCleanup(contentId).catch(() => undefined);
  }
  await agent.cloud.markContentPurged(contentId, {
    reason: info?.reason || 'all_success',
    freedBytes: 0,
    unlinkedBytes,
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

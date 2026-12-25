import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { MAX_VIDEO_BYTES, RELAY_CHUNK_SIZE, MAX_RELAY_CHUNKS } from './constants.js';
import { randomId, sanitizeFilename } from './store.js';
import { CloudError } from './cloud.js';

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

export function contentPublicView(content, store = null) {
  const coverPath = content.coverPath || '';
  const coverExists = Boolean(coverPath && fs.existsSync(coverPath));
  return {
    id: content.id,
    title: content.title,
    description: content.description || '',
    filename: content.filename,
    mime: content.mime || '',
    size: Number(content.size) || 0,
    hash: content.hash || '',
    local: fs.existsSync(content.localPath || ''),
    relayStatus: content.relayStatus || 'NONE',
    source: content.source || 'local',
    sourceRef: content.sourceRef || '',
    language: content.language || '',
    dramaKey: content.dramaKey || '',
    promoGoUrl: content.promoGoUrl || '',
    promoLandingUrl: content.promoLandingUrl || '',
    ownerSubId: content.ownerSubId || '',
    coverUrl: coverExists ? `/local/covers/${encodeURIComponent(content.id)}` : '',
    coverAvailable: coverExists,
    createdAt: content.createdAt,
    updatedAt: content.updatedAt,
  };
}

export function coverFileFor(store, contentId) {
  const id = String(contentId || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!id) return '';
  const names = fs.readdirSync(store.coversDir).filter((n) => n.startsWith(`${id}.`));
  return names.length ? path.join(store.coversDir, names[0]) : '';
}

export async function saveUploadedContent(agent, req, url) {
  if (!agent.store.paired) {
    throw new CloudError('请先配对设备后再上传视频', 409, 'E_NOT_PAIRED');
  }
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > MAX_VIDEO_BYTES) {
    throw new CloudError('视频超过 1GB 上限', 413, 'E_TOO_LARGE');
  }
  const title = String(url.searchParams.get('title') || req.headers['x-streamx-title'] || '').trim().slice(0, 300);
  const description = String(url.searchParams.get('description') || '').trim().slice(0, 10000);
  const rawFilename = decodeURIComponent(String(url.searchParams.get('filename') || req.headers['x-streamx-filename'] || 'video.mp4'));
  const filename = sanitizeFilename(rawFilename);
  const mime = String(url.searchParams.get('mime') || req.headers['content-type'] || 'application/octet-stream').slice(0, 80);
  const contentId = randomId('cnt', 8);
  const tmpPath = path.join(agent.store.tmpDir, `${contentId}.part`);
  const dir = path.join(agent.store.contentsDir, contentId);
  const finalPath = path.join(dir, filename);

  let size = 0;
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(tmpPath);
    let done = false;
    const fail = (error) => {
      if (done) return;
      done = true;
      out.destroy();
      reject(error);
    };
    out.on('error', fail);
    req.on('aborted', () => fail(new CloudError('上传被中断', 499, 'E_ABORTED')));
    req.on('error', fail);
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_VIDEO_BYTES) {
        req.destroy();
        fail(new CloudError('视频超过 1GB 上限', 413, 'E_TOO_LARGE'));
        return;
      }
      hash.update(chunk);
      if (!out.write(chunk)) {
        req.pause();
        out.once('drain', () => req.resume());
      }
    });
    req.on('end', () => {
      if (done) return;
      out.end(() => {
        done = true;
        resolve();
      });
    });
  }).catch(async (error) => {
    await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  });

  if (size <= 0) {
    await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
    throw new CloudError('文件内容为空', 400, 'E_EMPTY_FILE');
  }

  const digest = hash.digest('hex');
  fs.mkdirSync(dir, { recursive: true });
  fs.renameSync(tmpPath, finalPath);
  const now = new Date().toISOString();
  const content = {
    id: contentId,
    title: title || filename.replace(/\.[^.]+$/, ''),
    description,
    filename,
    mime,
    size,
    hash: digest,
    localPath: finalPath,
    source: 'local',
    relayStatus: 'NONE',
    createdAt: now,
    updatedAt: now,
  };

  try {
    await agent.cloud.registerContent({
      id: contentId,
      title: content.title,
      description: content.description,
      filename: content.filename,
      mime: content.mime,
      size: content.size,
      hash: content.hash,
    });
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }

  agent.store.state.contents[contentId] = content;
  agent.store.save();
  return content;
}

export async function removeLocalContent(agent, contentId) {
  const content = agent.store.state.contents[contentId];
  const dir = path.join(agent.store.contentsDir, contentId);
  fs.rmSync(dir, { recursive: true, force: true });
  if (content) {
    delete agent.store.state.contents[contentId];
    agent.store.save();
  }
  return { removed: Boolean(content), contentId };
}

export async function uploadRelay(agent, contentId) {
  if (!agent.store.paired) throw new CloudError('设备未配对', 409, 'E_NOT_PAIRED');
  const content = agent.store.state.contents[contentId];
  if (!content) throw new CloudError('本地不存在该视频', 404, 'E_NOT_FOUND');
  if (!content.localPath || !fs.existsSync(content.localPath)) throw new CloudError('本地视频文件已丢失', 404, 'E_NOT_FOUND');
  const size = fs.statSync(content.localPath).size;
  if (size <= 0) throw new CloudError('视频文件为空', 400, 'E_EMPTY_FILE');
  const chunks = Math.ceil(size / RELAY_CHUNK_SIZE);
  if (chunks > MAX_RELAY_CHUNKS) throw new CloudError('视频分片过多，无法中转', 400, 'E_TOO_LARGE');
  const hash = content.hash || (await sha256File(content.localPath));
  await agent.cloud.relayInit(contentId, { size, chunks, hash });
  // 同步封面快照到云端中转，供远程执行设备在发布后台账展示封面
  try {
    const coverPath = content.coverPath || coverFileFor(agent.store, contentId);
    if (coverPath && fs.existsSync(coverPath)) {
      const coverStat = fs.statSync(coverPath);
      if (coverStat.size > 0 && coverStat.size <= 2 * 1024 * 1024) {
        const lower = coverPath.toLowerCase();
        const mime = lower.endsWith('.png') ? 'image/png' : lower.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
        await agent.cloud.relayCoverUpload(contentId, fs.readFileSync(coverPath), mime).catch((e) => agent.log(`封面上传中转失败（忽略）：${e?.message || e}`));
      }
    }
  } catch (error) {
    agent.log(`封面上传中转异常（忽略）：${error?.message || error}`);
  }
  const fd = fs.openSync(content.localPath, 'r');
  try {
    for (let index = 0; index < chunks; index += 1) {
      const offset = index * RELAY_CHUNK_SIZE;
      const length = Math.min(RELAY_CHUNK_SIZE, size - offset);
      const buf = Buffer.allocUnsafe(length);
      fs.readSync(fd, buf, 0, length, offset);
      await agent.cloud.relayChunk(contentId, index, buf);
    }
  } finally {
    fs.closeSync(fd);
  }
  await agent.cloud.relayComplete(contentId);
  content.relayStatus = 'READY';
  content.updatedAt = new Date().toISOString();
  agent.store.save();
  return { ok: true, message: `已上传 ${chunks} 个分片到云端临时中转`, relayStatus: 'READY', chunks };
}

export async function cleanupRelay(agent, contentId) {
  if (!agent.store.paired) throw new CloudError('设备未配对', 409, 'E_NOT_PAIRED');
  await agent.cloud.relayCleanup(contentId);
  const content = agent.store.state.contents[contentId];
  if (content) {
    content.relayStatus = 'DELETED';
    content.updatedAt = new Date().toISOString();
    agent.store.save();
  }
  return { ok: true, message: '云端临时中转文件已清理', relayStatus: 'DELETED' };
}

export async function ensureContentAvailable(agent, jobContent) {
  if (!jobContent || !jobContent.id) throw new CloudError('任务缺少视频内容', 400, 'E_MEDIA_MISSING');
  const contentId = jobContent.id;
  const existing = agent.store.state.contents[contentId];
  if (existing?.localPath && fs.existsSync(existing.localPath)) {
    return { ...existing, remote: false };
  }
  const isRemote = jobContent.deviceId && jobContent.deviceId !== agent.store.state.deviceId;
  if (!isRemote) {
    throw new CloudError('本设备上找不到该视频文件，请重新上传', 409, 'E_MEDIA_MISSING');
  }
  // 跨设备：从云端 R2 临时中转拉取完整视频到本地
  const metaRes = await agent.cloud.relayMeta(contentId);
  const meta = metaRes.meta;
  const chunks = Number(meta.chunks) || 0;
  if (chunks <= 0) throw new CloudError('中转文件尚未就绪', 409, 'E_RELAY_NOT_READY');
  const filename = sanitizeFilename(meta.filename || jobContent.filename || 'video.mp4');
  const dir = path.join(agent.store.contentsDir, contentId);
  fs.mkdirSync(dir, { recursive: true });
  const finalPath = path.join(dir, filename);
  const tmpPath = `${finalPath}.download`;
  const hash = crypto.createHash('sha256');
  let size = 0;
  const out = fs.createWriteStream(tmpPath);
  try {
    for (let index = 0; index < chunks; index += 1) {
      const chunk = await agent.cloud.relayDownloadChunk(contentId, index);
      size += chunk.length;
      hash.update(chunk);
      if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve));
    }
  } catch (error) {
    out.destroy();
    await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
  await new Promise((resolve, reject) => {
    out.on('error', reject);
    out.end(resolve);
  });
  fs.renameSync(tmpPath, finalPath);
  let coverLocal = '';
  try {
    const cover = await agent.cloud.relayCoverDownload(contentId);
    if (cover?.buffer?.length && cover.buffer.length <= 2 * 1024 * 1024) {
      const ct = String(cover.contentType || '').toLowerCase();
      const ext = ct.includes('png') ? '.png' : ct.includes('webp') ? '.webp' : '.jpg';
      fs.mkdirSync(agent.store.coversDir, { recursive: true });
      coverLocal = path.join(agent.store.coversDir, `${contentId}${ext}`);
      fs.writeFileSync(coverLocal, cover.buffer);
    }
  } catch (error) {
    agent.log(`下载远程内容封面失败（忽略）：${error?.message || error}`);
  }
  const now = new Date().toISOString();
  const content = {
    id: contentId,
    title: meta.title || jobContent.title || filename,
    description: meta.description || jobContent.description || '',
    filename,
    mime: meta.mime || jobContent.mime || '',
    size,
    hash: hash.digest('hex'),
    localPath: finalPath,
    source: jobContent.source || 'relay',
    sourceRef: jobContent.sourceRef || '',
    language: jobContent.language || '',
    dramaKey: jobContent.dramaKey || '',
    promoGoUrl: jobContent.promoGoUrl || '',
    promoLandingUrl: jobContent.promoLandingUrl || '',
    ownerSubId: jobContent.ownerSubId || '',
    apexSource: jobContent.apexSource || '',
    apexBaseId: jobContent.apexBaseId || '',
    coverPath: coverLocal,
    attributionReady: jobContent.attributionReady !== false,
    relayStatus: 'READY',
    createdAt: now,
    updatedAt: now,
  };
  agent.store.state.contents[contentId] = content;
  agent.store.save();
  return { ...content, remote: true };
}

export function parseRange(rangeHeader, size) {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
  if (!match) return null;
  const [, startStr, endStr] = match;
  let start;
  let end;
  if (startStr === '' && endStr === '') return null;
  if (startStr === '') {
    const suffix = Number(endStr);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(startStr);
    end = endStr === '' ? size - 1 : Math.min(Number(endStr), size - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= size) return null;
  return { start, end };
}

export function serveMedia(req, res, store, contentId) {
  const content = store.state.contents[contentId];
  const filePath = content?.localPath;
  if (!filePath || !fs.existsSync(filePath)) {
    res.writeHead(404, {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
    });
    res.end(JSON.stringify({ code: 'E_NOT_FOUND', message: '视频不存在' }));
    return;
  }
  const stat = fs.statSync(filePath);
  const size = stat.size;
  const mime = content.mime || 'application/octet-stream';
  const baseHeaders = {
    'content-type': mime,
    'accept-ranges': 'bytes',
    'access-control-allow-origin': '*',
    'access-control-expose-headers': 'content-length, content-range, accept-ranges',
    'cache-control': 'no-store',
  };
  if (req.method === 'HEAD') {
    res.writeHead(200, { ...baseHeaders, 'content-length': String(size) });
    res.end();
    return;
  }
  const range = parseRange(req.headers.range, size);
  if (req.headers.range && !range) {
    res.writeHead(416, { ...baseHeaders, 'content-range': `bytes */${size}` });
    res.end();
    return;
  }
  if (range) {
    const { start, end } = range;
    res.writeHead(206, {
      ...baseHeaders,
      'content-range': `bytes ${start}-${end}/${size}`,
      'content-length': String(end - start + 1),
    });
    const stream = fs.createReadStream(filePath, { start, end });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
    return;
  }
  res.writeHead(200, { ...baseHeaders, 'content-length': String(size) });
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

export function streamRequestToFile(req, destPath, maxBytes) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(destPath);
    let size = 0;
    let failed = false;
    out.on('error', (error) => {
      failed = true;
      reject(error);
    });
    req.on('error', (error) => {
      if (!failed) reject(error);
    });
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > maxBytes) {
        failed = true;
        req.destroy();
        out.destroy();
        reject(new CloudError('文件过大', 413, 'E_TOO_LARGE'));
        return;
      }
      if (!out.write(chunk)) {
        req.pause();
        out.once('drain', () => req.resume());
      }
    });
    req.on('end', () => {
      if (failed) return;
      out.end(() => resolve(size));
    });
  });
}

export { Readable };

/**
 * ApexSlide manifest v1 读取与素材导入（本地 catalog / import）。
 * 只读取 manifest 指定的 storage_root 内的相对路径，拒绝越界路径与缺失文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { CloudError } from './cloud.js';
import { randomId, sanitizeFilename } from './store.js';

const SUPPORTED_SCHEMA = 'apexslide.handoff.v1';

function defaultManifestPath() {
  if (process.platform === 'win32') return 'D:\\ApexSlideData\\handoff\\manifest.json';
  return '/var/lib/apexslide/handoff/manifest.json';
}

export function resolveManifestPath(agent) {
  return String(process.env.STREAMX_APEX_MANIFEST || agent.store.state.apexManifestPath || defaultManifestPath());
}

export function isSafeRelPath(rel) {
  const raw = String(rel || '');
  if (!raw || raw.includes('\0')) return false;
  if (raw.includes('\\')) return false;
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return false;
  const parts = raw.split('/');
  if (parts.some((p) => p === '..' || p === '.' || p === '')) return false;
  return true;
}

function resolveInside(rootDir, rel) {
  if (!isSafeRelPath(rel)) return null;
  const root = path.resolve(rootDir);
  const full = path.resolve(root, rel);
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  return full;
}

function loadManifest(agent) {
  const manifestPath = resolveManifestPath(agent);
  if (!fs.existsSync(manifestPath)) {
    throw new CloudError(
      `未找到素材清单文件：${manifestPath}。请确认素材程序已启动并完成一次同步。`,
      404,
      'E_MANIFEST_MISSING'
    );
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    throw new CloudError(`素材清单解析失败：${error?.message || error}`, 400, 'E_MANIFEST_INVALID');
  }
  if (!manifest || manifest.schema !== SUPPORTED_SCHEMA) {
    throw new CloudError(`素材清单版本不兼容（需要 ${SUPPORTED_SCHEMA}）`, 400, 'E_MANIFEST_INVALID');
  }
  if (typeof manifest.storage_root !== 'string' || !manifest.storage_root) {
    throw new CloudError('素材清单缺少存储根目录', 400, 'E_MANIFEST_INVALID');
  }
  return { manifest, manifestPath, storageRoot: manifest.storage_root };
}

function dramaKeyOf(drama) {
  return String(drama.drama_key || `${drama.source || 'apex'}:${drama.base_id || drama.name || ''}`);
}

function episodeTitle(drama, ep) {
  const base = drama.name_cn || drama.name || drama.primary_title || '素材';
  const no = ep.series_no !== undefined && ep.series_no !== null ? ep.series_no : '';
  return no !== '' ? `${base} 第${no}集` : `${base} 第${ep.asset_key || ''}条`;
}

function promoOf(drama) {
  const promo = drama.promo || {};
  const attributionReady = promo.attribution_ready !== undefined ? Boolean(promo.attribution_ready) : Boolean(promo.go_url);
  return {
    linkStatus: String(promo.link_status || (promo.go_url ? 'ok' : 'missing')),
    goUrl: String(promo.go_url || ''),
    landingUrl: String(promo.landing_url || ''),
    dramaUrl: String(promo.drama_url || ''),
    appUrl: String(promo.app_url || ''),
    attributionReady,
  };
}

function dubOf(drama) {
  const dub = drama.dub || {};
  return {
    verifiedLangs: Array.isArray(dub.verified_langs) ? dub.verified_langs : [],
    platformLangs: Array.isArray(dub.platform_langs) ? dub.platform_langs : [],
    confidence: dub.confidence !== undefined ? dub.confidence : null,
    source: String(dub.source || ''),
  };
}

export function listApexCatalog(agent) {
  const { manifest, manifestPath, storageRoot } = loadManifest(agent);
  const contents = Object.values(agent.store.state.contents || {});
  const importedByRef = new Map();
  for (const c of contents) {
    if (c && c.sourceRef) importedByRef.set(String(c.sourceRef), c.id);
  }
  const dramas = (Array.isArray(manifest.dramas) ? manifest.dramas : []).map((drama) => {
    const promo = promoOf(drama);
    const dub = dubOf(drama);
    const dKey = dramaKeyOf(drama);
    const episodes = (Array.isArray(drama.episodes) ? drama.episodes : []).map((ep) => {
      const full = resolveInside(storageRoot, ep.file);
      const exists = Boolean(full && fs.existsSync(full));
      const sizeBytes = exists ? fs.statSync(full).size : Number(ep.size_bytes) || 0;
      return {
        assetKey: String(ep.asset_key || ''),
        seriesNo: ep.series_no !== undefined ? ep.series_no : null,
        file: String(ep.file || ''),
        title: episodeTitle(drama, ep),
        sizeBytes,
        sha256: String(ep.sha256 || ''),
        exists,
        importedContentId: importedByRef.get(String(ep.asset_key || '')) || null,
      };
    });
    const coverFull = drama.cover ? resolveInside(storageRoot, drama.cover) : null;
    return {
      dramaKey: dKey,
      source: String(drama.source || ''),
      baseId: String(drama.base_id || ''),
      name: String(drama.name || ''),
      nameCn: String(drama.name_cn || ''),
      lang: String(drama.lang || '').toLowerCase(),
      theme: String(drama.theme || ''),
      description: String(drama.description || ''),
      cover: drama.cover && coverFull && fs.existsSync(coverFull) ? coverFull : '',
      promo,
      attributionReady: promo.attributionReady,
      dub,
      episodes,
      episodeCount: episodes.length,
      missingFiles: episodes.filter((e) => !e.exists).length,
      updatedAt: drama.updated_at || manifest.generated_at || '',
    };
  });
  return {
    ok: true,
    manifestPath,
    schema: manifest.schema,
    generatedAt: manifest.generated_at || '',
    storageRoot,
    storageExists: fs.existsSync(storageRoot),
    owner: manifest.owner || null,
    stats: manifest.stats || {
      dramas: dramas.length,
      episodes: dramas.reduce((sum, d) => sum + d.episodes.length, 0),
      missing_promo: dramas.filter((d) => !d.attributionReady).length,
    },
    dramas,
  };
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function deterministicContentId(assetKey) {
  const digest = crypto.createHash('sha256').update(`apex:${assetKey}`).digest('hex').slice(0, 16);
  return `cnt_${digest}`;
}

function buildDescription(drama, promo) {
  const parts = [];
  const desc = String(drama.description || '').trim();
  if (desc) parts.push(desc);
  if (promo.attributionReady && promo.goUrl) parts.push(promo.goUrl);
  return parts.join('\n').slice(0, 10000);
}

export async function importApexAssets(agent, body = {}) {
  if (!agent.store.paired) {
    throw new CloudError('请先配对设备后再导入素材', 409, 'E_NOT_PAIRED');
  }
  const { manifest, storageRoot } = loadManifest(agent);
  const wantedKeys = new Set((Array.isArray(body.assetKeys) ? body.assetKeys : []).map(String).filter(Boolean));
  const wantedDramas = new Set((Array.isArray(body.dramaKeys) ? body.dramaKeys : []).map(String).filter(Boolean));
  const wantedLang = String(body.language || '').toLowerCase();
  const mode = body.mode === 'copy' ? 'copy' : 'hardlink';
  const limit = Math.max(1, Math.min(200, Number(body.max) || 200));
  const importAll = Boolean(body.all);

  const results = [];
  const errors = [];
  const existingContents = agent.store.state.contents || (agent.store.state.contents = {});
  const byRef = new Map();
  for (const c of Object.values(existingContents)) {
    if (c && c.sourceRef) byRef.set(String(c.sourceRef), c.id);
  }

  let processed = 0;
  for (const drama of Array.isArray(manifest.dramas) ? manifest.dramas : []) {
    const dKey = dramaKeyOf(drama);
    const lang = String(drama.lang || '').toLowerCase();
    if (wantedLang && lang !== wantedLang) continue;
    if (!importAll && wantedDramas.size && !wantedDramas.has(dKey)) continue;
    const promo = promoOf(drama);
    const description = buildDescription(drama, promo);
    const episodes = Array.isArray(drama.episodes) ? drama.episodes : [];
    for (const ep of episodes) {
      if (processed >= limit) break;
      const assetKey = String(ep.asset_key || '');
      if (!assetKey) continue;
      if (!importAll && wantedKeys.size && !wantedKeys.has(assetKey)) continue;
      if (!importAll && !wantedKeys.size && !wantedDramas.size) {
        errors.push({ assetKey, error: '未指定要导入的素材' });
        continue;
      }
      processed += 1;
      try {
        const existingId = byRef.get(assetKey);
        if (existingId && existingContents[existingId]) {
          const existing = existingContents[existingId];
          if (existing.localPath && fs.existsSync(existing.localPath)) {
            results.push({ assetKey, contentId: existingId, skipped: true, title: existing.title });
            continue;
          }
        }
        const src = resolveInside(storageRoot, ep.file);
        if (!src || !fs.existsSync(src) || !fs.statSync(src).isFile()) {
          errors.push({ assetKey, error: '源文件不存在或路径不安全' });
          continue;
        }
        const contentId = existingId || deterministicContentId(assetKey);
        const filename = sanitizeFilename(path.basename(ep.file));
        const dir = path.join(agent.store.contentsDir, contentId);
        fs.mkdirSync(dir, { recursive: true });
        const target = path.join(dir, filename);
        if (!fs.existsSync(target)) {
          let linked = false;
          if (mode === 'hardlink') {
            try {
              fs.linkSync(src, target);
              linked = true;
            } catch {
              linked = false;
            }
          }
          if (!linked) {
            fs.copyFileSync(src, target);
          }
        }
        const stat = fs.statSync(target);
        const hash = await sha256File(target);
        const now = new Date().toISOString();
        const content = {
          id: contentId,
          title: episodeTitle(drama, ep),
          description,
          filename,
          mime: 'video/mp4',
          size: stat.size,
          hash,
          localPath: target,
          source: 'apexslide',
          sourceRef: assetKey,
          language: lang,
          dramaKey: dKey,
          coverPath: drama.cover ? resolveInside(storageRoot, drama.cover) || '' : '',
          promoGoUrl: promo.goUrl,
          attributionReady: promo.attributionReady,
          relayStatus: 'NONE',
          createdAt: existingContents[contentId]?.createdAt || now,
          updatedAt: now,
        };
        await agent.cloud.registerContent({
          id: contentId,
          title: content.title,
          description: content.description,
          filename: content.filename,
          mime: content.mime,
          size: content.size,
          hash: content.hash,
          source: 'apexslide',
          sourceRef: assetKey,
          language: lang,
          dramaKey: dKey,
          coverPath: content.coverPath,
          promoGoUrl: promo.goUrl,
          attributionReady: promo.attributionReady,
        });
        existingContents[contentId] = content;
        agent.store.save();
        byRef.set(assetKey, contentId);
        results.push({
          assetKey,
          contentId,
          skipped: false,
          title: content.title,
          mode: fs.statSync(src).ino && stat.ino && fs.statSync(src).ino === stat.ino ? 'hardlink' : 'copy',
        });
      } catch (error) {
        errors.push({ assetKey, error: error?.message || String(error) });
      }
    }
    if (processed >= limit) break;
  }

  return {
    ok: true,
    manifestPath: resolveManifestPath(agent),
    storageRoot,
    total: results.length,
    imported: results.filter((r) => !r.skipped).length,
    skipped: results.filter((r) => r.skipped).length,
    errors,
    items: results,
  };
}
